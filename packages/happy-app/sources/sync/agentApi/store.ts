import {
    parseAgentWireKnownEvent,
    type AgentWireAgent,
    type AgentWireBlock,
    type AgentWireBootstrap,
    type AgentWireDraft,
    type AgentWireDraftValue,
    type AgentWireEventEnvelope,
    type AgentWireKnownEvent,
    type AgentWireMessage,
    type AgentWireQuestion,
    type AgentWireRun,
} from '@slopus/happy-wire';
import { dedupeAgentWireRuns } from './runDedupe';
import { AgentApiError, HappyAgentApiClient, type AgentApiSendBody, type AgentApiSendEndpoint } from './client';
import type { AgentHarnessConfig } from './config';

/**
 * Availability of the Happy Harness Agent API for one session.
 *
 * `unsupported` is sticky for a target/address generation: the session stays on the legacy
 * protocol and renderer. `unavailable` is transient (network/daemon down) and keeps the last
 * loaded snapshot so an offline screen does not go blank.
 */
export type AgentApiAvailability = 'unknown' | 'available' | 'unsupported' | 'unavailable';

/**
 * Local delivery state for an optimistic user message. The wire contract only knows
 * pending/accepted; the App adds this so a send that cannot reach the daemon stays visible in
 * the Happy Harness transcript as a retryable failed bubble instead of disappearing silently.
 */
export type AgentApiLocalSend = {
    status: 'sending' | 'failed';
    error?: string;
};

export type AgentApiPendingMessage = AgentWireMessage & {
    localSend?: AgentApiLocalSend;
};

export type AgentApiSessionState = {
    sessionId: string;
    availability: AgentApiAvailability;
    bootstrap: AgentWireBootstrap | null;
    /** Secret-free provider/account directory from GET /v0/config, when the daemon serves it. */
    config?: AgentHarnessConfig | null;
    runs: AgentWireRun[];
    /** User messages accepted by `send` but not yet taken by a run (queued/steering). */
    pending: AgentWireMessage[];
    questions: Record<string, AgentWireQuestion>;
    loading: boolean;
    error: string | null;
    lastCursor: string | null;
    lastSyncedAt: number | null;
    /** Last applied per-message Agent API event sequence, used to reject stale partials/deltas. */
    messageEventSeq: Record<string, number>;
    /** The daemon has runs older than the loaded window. */
    hasMore: boolean;
    /** An older-history page is in flight. */
    loadingOlder: boolean;
    /** The last older-history page failed; the reader can retry from the top of the transcript. */
    olderError: string | null;
};

export function createAgentApiInitialState(sessionId: string): AgentApiSessionState {
    return {
        sessionId,
        availability: 'unknown',
        bootstrap: null,
        config: null,
        runs: [],
        pending: [],
        questions: {},
        loading: false,
        error: null,
        lastCursor: null,
        lastSyncedAt: null,
        messageEventSeq: {},
        hasMore: false,
        loadingOlder: false,
        olderError: null,
    };
}

function cloneAgent(agent: AgentWireAgent): AgentWireAgent {
    return { ...agent };
}

/** Earliest snapshot cursor so events during the two reads replay rather than disappear. */
function isMainAgentEvent(state: AgentApiSessionState, agentId: unknown): boolean {
    const mainId = state.bootstrap?.agent.id;
    if (!mainId || typeof agentId !== 'string' || agentId.length === 0) return true;
    return agentId === mainId;
}

function snapshotCursor(bootstrapCursor: string | null | undefined, messagesCursor: string | null | undefined): string | null {
    if (!bootstrapCursor) return messagesCursor ?? null;
    if (!messagesCursor) return bootstrapCursor;
    if (/^\d+$/.test(bootstrapCursor) && /^\d+$/.test(messagesCursor)) {
        return String(Math.min(Number(bootstrapCursor), Number(messagesCursor)));
    }
    return messagesCursor;
}

function normalizeMessageContent(message: AgentWireMessage): AgentWireMessage {
    const raw = (message as { content?: unknown }).content;
    if (!Array.isArray(raw)) {
        return { ...message, content: [] };
    }
    const content = raw.filter((block): block is AgentWireBlock =>
        block !== null && block !== undefined && typeof block === 'object');
    return content.length === raw.length ? message : { ...message, content };
}

function normalizeRun(run: AgentWireRun): AgentWireRun {
    if (!run.messages) return run;
    return {
        ...run,
        messages: run.messages.map(normalizeMessageContent),
    };
}

function mergeRun(existing: AgentWireRun | undefined, incoming: AgentWireRun): AgentWireRun {
    const normalized = normalizeRun(incoming);
    if (!existing) return { ...normalized, messages: normalized.messages ? [...normalized.messages] : normalized.messages };
    return {
        ...existing,
        ...normalized,
        // A run update often omits (or sends an empty) message list; never wipe a loaded
        // transcript with it. A non-empty incoming list is authoritative.
        messages: normalized.messages !== undefined && normalized.messages !== null && normalized.messages.length > 0
            ? [...normalized.messages]
            : existing.messages,
    };
}

function upsertRun(runs: AgentWireRun[], incoming: AgentWireRun): AgentWireRun[] {
    const index = runs.findIndex((run) => run.id === incoming.id);
    if (index === -1) return [...runs, mergeRun(undefined, incoming)];
    const next = [...runs];
    next[index] = mergeRun(runs[index], incoming);
    return next;
}

/**
 * Reconcile the newest page into the held transcript without throwing away older pages the
 * reader already loaded. Existing runs in the overlapping range keep live-updated messages;
 * runs before the overlap stay at the front, and runs created live but not in the snapshot are
 * kept at the end.
 */
function mergeLatestRuns(
    existing: AgentWireRun[],
    incoming: AgentWireRun[],
): { runs: AgentWireRun[]; preservedOlder: boolean } {
    if (existing.length === 0) return { runs: incoming, preservedOlder: false };
    const incomingIds = new Set(incoming.map((run) => run.id));
    const overlapIndex = existing.findIndex((run) => incomingIds.has(run.id));
    if (overlapIndex === -1) return { runs: incoming, preservedOlder: false };
    const prefix = existing.slice(0, overlapIndex);
    const prefixIds = new Set(prefix.map((run) => run.id));
    const existingById = new Map(existing.map((run) => [run.id, run]));
    const reconciled = incoming.map((run) => {
        const previous = existingById.get(run.id);
        return previous ? mergeRun(previous, run) : run;
    });
    const tail = existing.filter((run) => !incomingIds.has(run.id) && !prefixIds.has(run.id));
    return {
        runs: [...prefix, ...reconciled, ...tail],
        preservedOlder: prefix.length > 0,
    };
}

/** Prepend an older page, keeping the current live state for any overlapping run. */
function mergeOlderRuns(older: AgentWireRun[], current: AgentWireRun[]): AgentWireRun[] {
    const seen = new Set<string>();
    const merged: AgentWireRun[] = [];
    for (const run of older) {
        if (seen.has(run.id)) continue;
        seen.add(run.id);
        merged.push(run);
    }
    for (const run of current) {
        if (seen.has(run.id)) continue;
        seen.add(run.id);
        merged.push(run);
    }
    return merged;
}

function findRunIndexForMessage(runs: AgentWireRun[], message: AgentWireMessage, runId?: string | null): number {
    const candidate = runId ?? message.runId ?? null;
    if (candidate) {
        const index = runs.findIndex((run) => run.id === candidate);
        if (index !== -1) return index;
    }
    const containing = runs.findIndex((run) => run.messages?.some((item) => item.id === message.id));
    return containing;
}

function upsertMessage(
    runs: AgentWireRun[],
    message: AgentWireMessage,
    runId?: string | null,
    now = Date.now(),
): AgentWireRun[] {
    const normalized = normalizeMessageContent(message);
    const originalIndex = findRunIndexForMessage(runs, normalized, runId);
    const targetId = originalIndex !== -1
        ? runs[originalIndex]!.id
        : (runId ?? normalized.runId ?? `run:${normalized.id}`);
    const withoutDuplicate = runs.map((run) => {
        if (!run.messages?.some((item) => item.id === normalized.id)) return run;
        return { ...run, messages: run.messages.filter((item) => item.id !== normalized.id) };
    });
    let targetIndex = withoutDuplicate.findIndex((run) => run.id === targetId);
    if (targetIndex === -1) {
        // A live event can arrive before its run snapshot. Keep the message in a synthetic run
        // so the renderer never drops streamed output; the later run.started merges by id.
        // One-shot notice roles have no turn lifecycle of their own: a standalone service notice
        // must not become a permanently running run (and live turn) at the end of the transcript.
        const isOneShotNotice = normalized.role === 'service' || normalized.role === 'system';
        const createdAt = normalized.createdAt ?? now;
        const synthetic: AgentWireRun = isOneShotNotice
            ? {
                id: targetId,
                kind: 'standalone',
                status: 'completed',
                startedAt: createdAt,
                endedAt: createdAt,
                messages: [],
            }
            : {
                id: targetId,
                status: 'running',
                startedAt: createdAt,
                messages: [],
            };
        targetIndex = withoutDuplicate.length;
        withoutDuplicate.push(synthetic);
    }
    const target = withoutDuplicate[targetIndex]!;
    const messages = [...(target.messages ?? [])];
    const messageIndex = messages.findIndex((item) => item.id === normalized.id);
    const nextMessage = messageIndex === -1
        ? normalized
        : normalizeMessageContent({ ...messages[messageIndex]!, ...normalized });
    if (messageIndex === -1) messages.push(nextMessage);
    else messages[messageIndex] = nextMessage;
    const next = [...withoutDuplicate];
    next[targetIndex] = { ...target, messages };
    return next;
}

function deleteMessage(runs: AgentWireRun[], messageId: string): AgentWireRun[] {
    let changed = false;
    const next = runs.map((run) => {
        if (!run.messages?.some((item) => item.id === messageId)) return run;
        changed = true;
        return { ...run, messages: run.messages.filter((item) => item.id !== messageId) };
    });
    return changed ? next : runs;
}

function applyDelta(
    state: AgentApiSessionState,
    event: Extract<AgentWireKnownEvent, { type: 'message.delta' }>,
): AgentApiSessionState {
    const payload = event.payload;
    const seq = typeof payload.seq === 'number' ? payload.seq : undefined;
    const previousSeq = state.messageEventSeq[payload.messageId];
    if (seq !== undefined && previousSeq !== undefined && seq <= previousSeq) {
        return state;
    }
    const nextSeq = seq !== undefined
        ? { ...state.messageEventSeq, [payload.messageId]: seq }
        : state.messageEventSeq;
    let runs = state.runs;
    const existing = runs.flatMap((run) => run.messages ?? []).find((message) => message.id === payload.messageId);
    if (!existing) {
        const createdAt = Date.now();
        const content: AgentWireBlock[] = [{ type: 'text', text: payload.append }];
        const message: AgentWireMessage = {
            id: payload.messageId,
            role: 'agent',
            createdAt,
            metadata: {},
            content,
            ...(payload.runId ? { runId: payload.runId } : {}),
        } as AgentWireMessage;
        return { ...state, runs: upsertMessage(runs, message, payload.runId, createdAt), messageEventSeq: nextSeq };
    }
    const existingContent = normalizeMessageContent(existing).content;
    const nextContent = [...existingContent];
    // A skipped snapshot or replayed stream can leave us without the intermediate blocks. Never
    // write into the hole — a sparse content array later crashes every block walker. Clamp the
    // late delta to the next dense slot; the next partial/updated snapshot repairs the middle.
    const blockIndex = payload.blockIndex >= 0 && payload.blockIndex <= nextContent.length
        ? payload.blockIndex
        : nextContent.length;
    const current = nextContent[blockIndex];
    if (
        current
        && (current.type === 'text' || current.type === 'reasoning')
        && payload.append.length > 0
        && payload.offset <= current.text.length
        && current.text.slice(payload.offset, payload.offset + payload.append.length) === payload.append
    ) {
        // A partial/updated snapshot already contains this chunk (or this delta is a redelivery).
        return { ...state, messageEventSeq: nextSeq };
    }
    const nextBlock = current && (current.type === 'text' || current.type === 'reasoning')
        ? (() => {
            const offset = payload.offset;
            const text = current.text;
            const nextText = offset <= text.length
                ? `${text.slice(0, offset)}${payload.append}${text.slice(offset)}`
                : `${text}${payload.append}`;
            return { ...current, text: nextText } as AgentWireBlock;
        })()
        : ({ type: 'text', text: payload.append } as AgentWireBlock);
    nextContent[blockIndex] = nextBlock;
    return {
        ...state,
        runs: upsertMessage(runs, { ...existing, content: nextContent }, payload.runId ?? existing.runId),
        messageEventSeq: nextSeq,
    };
}

function applyDraftSnapshot(state: AgentApiSessionState, draft: AgentWireDraft | null): AgentApiSessionState {
    if (!state.bootstrap) return state;
    const current = state.bootstrap.draft ?? null;
    if (
        draft && current
        && typeof draft.updatedAt === 'number'
        && typeof current.updatedAt === 'number'
        && draft.updatedAt < current.updatedAt
    ) {
        return state;
    }
    return { ...state, bootstrap: { ...state.bootstrap, draft } };
}

function upsertPending(pending: AgentWireMessage[], message: AgentWireMessage): AgentWireMessage[] {
    const index = pending.findIndex((item) => item.id === message.id);
    if (index === -1) return [...pending, message];
    const next = [...pending];
    next[index] = { ...pending[index], ...message };
    return next;
}

function removePending(pending: AgentWireMessage[], ids: ReadonlySet<string>): AgentWireMessage[] {
    if (pending.length === 0) return pending;
    const next = pending.filter((message) => !ids.has(message.id));
    return next.length === pending.length ? pending : next;
}

/** A freshly sent optimistic bubble can outlive the controller that was streaming for it. */
const PENDING_SNAPSHOT_GRACE_MS = 15 * 60_000;

/**
 * Cold opens fetch only the latest runs. Over the relay the full 50-run projection can be
 * multi-megabyte and take 15s+ to download and parse on a long session, while this page is a
 * couple hundred KB. Older runs stay available through loadOlder().
 */
export const AGENT_API_INITIAL_MESSAGES_LIMIT = 5;
const AGENT_API_RECENT_MESSAGES_LIMIT = 5;
const AGENT_API_FULL_MESSAGES_LIMIT = 50;
/** A failed local send stays retryable across reconnects/controller recreation for a day. */
const FAILED_PENDING_SNAPSHOT_GRACE_MS = 24 * 60 * 60_000;

function messageIdsInRuns(runs: readonly AgentWireRun[]): Set<string> {
    const ids = new Set<string>();
    for (const run of runs) {
        for (const message of run.messages ?? []) ids.add(message.id);
    }
    return ids;
}

function contentBlocksForSend(body: AgentApiSendBody): AgentWireBlock[] {
    const blocks: AgentWireBlock[] = [];
    const text = typeof body.text === 'string' ? body.text : '';
    if (text.trim().length > 0) blocks.push({ type: 'text', text } as AgentWireBlock);
    if (Array.isArray(body.content)) {
        for (const raw of body.content) {
            if (!raw || typeof raw !== 'object') continue;
            const record = raw as Record<string, unknown>;
            if (record.type === 'text' && typeof record.text === 'string' && record.text.trim().length > 0) {
                blocks.push({ type: 'text', text: record.text } as AgentWireBlock);
            } else if (record.type === 'image' && typeof record.mimeType === 'string' && typeof record.data === 'string') {
                blocks.push({
                    type: 'image',
                    mimeType: record.mimeType,
                    data: record.data,
                    ...(typeof record.width === 'number' ? { width: record.width } : {}),
                    ...(typeof record.height === 'number' ? { height: record.height } : {}),
                } as AgentWireBlock);
            } else if (record.type === 'tool_call_request' && typeof record.name === 'string') {
                const args = record.arguments && typeof record.arguments === 'object' && !Array.isArray(record.arguments)
                    ? record.arguments as Record<string, unknown>
                    : undefined;
                blocks.push({
                    type: 'tool_call_request',
                    name: record.name,
                    ...(args ? { arguments: args } : {}),
                } as AgentWireBlock);
            } else if (record.type === 'file' && typeof record.name === 'string' && typeof record.mimeType === 'string') {
                blocks.push({
                    type: 'file',
                    attachment: typeof record.attachment === 'string' ? record.attachment : record.name,
                    name: record.name,
                    mimeType: record.mimeType,
                    ...(typeof record.size === 'number' ? { size: record.size } : {}),
                    ...(typeof record.data === 'string' ? { data: record.data } : {}),
                    ...(typeof record.width === 'number' ? { width: record.width } : {}),
                    ...(typeof record.height === 'number' ? { height: record.height } : {}),
                } as AgentWireBlock);
            }
        }
    }
    return blocks;
}

function createOptimisticSendMessage(
    body: AgentApiSendBody,
    id: string,
    now: number,
    createdAt?: number,
): AgentApiPendingMessage {
    const profile = typeof body.profile === 'string' ? body.profile : null;
    const clientMetadata = body.clientMetadata && typeof body.clientMetadata === 'object' && !Array.isArray(body.clientMetadata)
        ? body.clientMetadata as Record<string, unknown>
        : null;
    return {
        id,
        role: 'user',
        createdAt: createdAt ?? now,
        metadata: {},
        content: contentBlocksForSend(body),
        status: 'pending',
        delivery: body.delivery === 'steer' ? 'steer' : 'queue',
        mode: body.mode !== undefined && body.mode !== null && typeof body.mode === 'object'
            ? body.mode as AgentWireMessage['mode']
            : null,
        runId: null,
        profile,
        ...(clientMetadata ? { clientMetadata } : {}),
        localSend: { status: 'sending' },
    } as AgentApiPendingMessage;
}

/**
 * Rebuild the HTTP send body from a failed optimistic bubble so retry reuses the same local id
 * (server/CLI idempotency) without keeping a second copy of attachments in the snapshot cache.
 */
export function sendBodyFromPendingMessage(message: AgentWireMessage): AgentApiSendBody {
    const textParts: string[] = [];
    const content: unknown[] = [];
    const blocks = Array.isArray(message.content) ? message.content : [];
    for (const block of blocks) {
        if (!block || typeof block !== 'object') continue;
        if (block.type === 'text') {
            textParts.push(block.text);
        } else if (block.type === 'image' && typeof block.data === 'string') {
            content.push({
                type: 'image',
                mimeType: block.mimeType,
                data: block.data,
                ...(typeof block.width === 'number' ? { width: block.width } : {}),
                ...(typeof block.height === 'number' ? { height: block.height } : {}),
            });
        } else if (block.type === 'file' && typeof block.name === 'string' && typeof block.mimeType === 'string') {
            const data = (block as unknown as { data?: unknown }).data;
            content.push({
                type: 'file',
                name: block.name,
                size: block.size ?? 0,
                mimeType: block.mimeType,
                ...(typeof data === 'string' ? { data } : {}),
                ...(typeof (block as { width?: unknown }).width === 'number' ? { width: (block as { width: number }).width } : {}),
                ...(typeof (block as { height?: unknown }).height === 'number' ? { height: (block as { height: number }).height } : {}),
            });
        } else if (block.type === 'tool_call_request' && typeof block.name === 'string') {
            const args = (block as unknown as { arguments?: unknown }).arguments;
            content.push({
                type: 'tool_call_request',
                name: block.name,
                ...(args && typeof args === 'object' && !Array.isArray(args)
                    ? { arguments: args as Record<string, unknown> }
                    : {}),
            });
        }
    }
    return {
        id: message.id,
        text: textParts.join('\n'),
        ...(content.length > 0 ? { content } : {}),
        delivery: message.delivery === 'steer' ? 'steer' : 'queue',
        ...(message.mode !== null && message.mode !== undefined ? { mode: message.mode } : {}),
        profile: message.profile ?? null,
        ...(message.clientMetadata ? { clientMetadata: message.clientMetadata } : {}),
    };
}

function withoutLocalSend(message: AgentApiPendingMessage): AgentWireMessage {
    const { localSend: _localSend, ...rest } = message;
    return rest;
}

/** Keep a failed optimistic user bubble visible, unless a live run/snapshot already accepted it. */
export function markPendingSendFailed(
    state: AgentApiSessionState,
    messageId: string,
    error: string,
    fallback?: AgentApiPendingMessage,
): AgentApiSessionState {
    if (messageIdsInRuns(state.runs).has(messageId)) return state;
    const existing = state.pending.find((message) => message.id === messageId) as AgentApiPendingMessage | undefined;
    if (existing?.status === 'accepted') return state;
    const base = existing ?? fallback;
    if (!base) return state;
    const failed: AgentApiPendingMessage = {
        ...base,
        localSend: { status: 'failed', error },
    };
    return {
        ...state,
        pending: upsertPending(state.pending, failed),
    };
}

/** Add a failed optimistic send to a retained snapshot when no controller can carry it. */
export function createFailedPendingSendState(
    state: AgentApiSessionState,
    body: AgentApiSendBody,
    error: string,
    now = Date.now(),
): AgentApiSessionState {
    const id = typeof body.id === 'string' && body.id.length > 0
        ? body.id
        : `local-${now}-${Math.random().toString(36).slice(2, 8)}`;
    const existing = state.pending.find((message) => message.id === id);
    const optimistic = createOptimisticSendMessage(body, id, now, existing?.createdAt);
    return markPendingSendFailed(state, id, error, optimistic);
}

/**
 * Reconcile pending user bubbles when a bootstrap snapshot lands.
 *
 * The snapshot often lags an in-flight send (the legacy log projection only gains the message a
 * moment later) and older daemons do not report queued messages in bootstrap at all. Replacing
 * `pending` outright made the bubble disappear between controller recreation on a route change
 * and the next snapshot. Keep recent optimistic sends until a run/snapshot actually adopts them;
 * anything already present in a run is removed so it is not drawn twice.
 */
function reconcilePendingSnapshot(
    previous: readonly AgentWireMessage[],
    snapshot: readonly AgentWireMessage[] | null | undefined,
    runs: readonly AgentWireRun[],
    now: number,
): AgentWireMessage[] {
    const inRuns = messageIdsInRuns(runs);
    const snapshotIds = new Set<string>();
    for (const message of snapshot ?? []) {
        if (message && typeof message.id === 'string') snapshotIds.add(message.id);
    }
    const seen = new Set<string>();
    const next: AgentWireMessage[] = [];
    for (const message of previous) {
        if (!message || typeof message.id !== 'string' || seen.has(message.id) || inRuns.has(message.id)) continue;
        // The daemon has a fresher copy (pending/accepted); let the snapshot replace any local
        // failed marker instead of pinning the bubble to a stale error.
        if (snapshotIds.has(message.id)) continue;
        const createdAt = typeof message.createdAt === 'number' && Number.isFinite(message.createdAt)
            ? message.createdAt
            : now;
        const grace = (message as AgentApiPendingMessage).localSend?.status === 'failed'
            ? FAILED_PENDING_SNAPSHOT_GRACE_MS
            : PENDING_SNAPSHOT_GRACE_MS;
        if (now - createdAt > grace) continue;
        seen.add(message.id);
        next.push(normalizeMessageContent(message));
    }
    for (const message of snapshot ?? []) {
        if (!message || typeof message.id !== 'string' || seen.has(message.id) || inRuns.has(message.id)) continue;
        seen.add(message.id);
        next.push(normalizeMessageContent(message));
    }
    return next;
}

function acceptPendingMessages(
    state: AgentApiSessionState,
    run: AgentWireRun,
    accepted: readonly string[] | null | undefined,
): AgentApiSessionState {
    if (!accepted || accepted.length === 0) return state;
    const acceptedSet = new Set(accepted);
    const pending = removePending(state.pending, acceptedSet);
    let runs = upsertRun(state.runs, run);
    const target = runs.find((candidate) => candidate.id === run.id);
    if (!target) return { ...state, pending, runs };
    const existingIds = new Set((target.messages ?? []).map((message) => message.id));
    const moved = state.pending
        .filter((message) => acceptedSet.has(message.id) && !existingIds.has(message.id))
        .map((message) => ({ ...message, status: 'accepted' as const, runId: run.id }));
    if (moved.length > 0) {
        runs = upsertRun(runs, { ...target, messages: [...(target.messages ?? []), ...moved] });
    }
    return { ...state, pending, runs };
}

function applyKnownEvent(
    state: AgentApiSessionState,
    event: AgentWireKnownEvent,
): AgentApiSessionState {
    const cursor = typeof event.cursor === 'string' ? event.cursor : state.lastCursor;
    switch (event.type) {
        case 'message.created':
        case 'message.updated':
        case 'message.partial': {
            if (!isMainAgentEvent(state, event.payload.agentId)) return { ...state, lastCursor: cursor };
            const { message, runId } = event.payload;
            const seq = typeof event.payload.seq === 'number' ? event.payload.seq : undefined;
            if (event.type === 'message.partial' && message.role !== 'agent') {
                return { ...state, lastCursor: cursor };
            }
            // Both partial and updated carry the producer's per-message sequence. A late snapshot
            // from a replayed stream must not rewind content a newer delta already advanced.
            if (
                (event.type === 'message.partial' || event.type === 'message.updated')
                && seq !== undefined
                && state.messageEventSeq[message.id] !== undefined
                && seq <= state.messageEventSeq[message.id]!
            ) {
                return { ...state, lastCursor: cursor };
            }
            const nextSeq = seq !== undefined
                ? { ...state.messageEventSeq, [message.id]: Math.max(seq, state.messageEventSeq[message.id] ?? -Infinity) }
                : state.messageEventSeq;
            if (message.role === 'user' && message.status === 'pending' && !runId) {
                const withoutRunRow = deleteMessage(state.runs, message.id);
                const incoming = {
                    ...withoutLocalSend(normalizeMessageContent(message) as AgentApiPendingMessage),
                    localSend: undefined,
                } as AgentWireMessage;
                return {
                    ...state,
                    runs: withoutRunRow,
                    pending: upsertPending(state.pending, incoming),
                    lastCursor: cursor,
                    messageEventSeq: nextSeq,
                };
            }
            const normalized = normalizeMessageContent(message);
            const nextMessage = (normalized.runId ?? runId)
                ? { ...normalized, ...(normalized.runId ? {} : { runId: runId ?? null }) }
                : normalized;
            return {
                ...state,
                runs: upsertMessage(state.runs, nextMessage, runId),
                pending: removePending(state.pending, new Set([message.id])),
                lastCursor: cursor,
                messageEventSeq: nextSeq,
            };
        }
        case 'message.deleted':
            return { ...state, runs: deleteMessage(state.runs, event.payload.messageId), lastCursor: cursor };
        case 'message.delta': {
            if (!isMainAgentEvent(state, event.payload.agentId)) return { ...state, lastCursor: cursor };
            const next = applyDelta(state, event);
            return next === state ? { ...state, lastCursor: cursor } : { ...next, lastCursor: cursor };
        }
        case 'run.started': {
            if (!isMainAgentEvent(state, event.payload.agentId)) return { ...state, lastCursor: cursor };
            const run = event.payload.run;
            const accepted = event.payload.acceptedMessageIds;
            let runs = upsertRun(state.runs, run);
            const pendingLen = state.pending.length;
            if (accepted && accepted.length > 0) {
                const acceptedSet = new Set(accepted);
                const drained = new Set<string>();
                runs = runs.map((candidate) => {
                    if (candidate.id === run.id) return candidate;
                    const own = candidate.messages ?? [];
                    const held = own.filter((message) => acceptedSet.has(message.id));
                    if (held.length === 0) return candidate;
                    const remaining = own.filter((message) => !acceptedSet.has(message.id));
                    if (remaining.length === 0) drained.add(candidate.id);
                    return { ...candidate, messages: remaining };
                });
                // A synthetic run created only to hold a message that has now moved into the
                // real run must not linger as an empty row in the transcript.
                if (drained.size > 0) runs = runs.filter((candidate) => !drained.has(candidate.id));
                const target = runs.find((candidate) => candidate.id === run.id)!;
                const existingIds = new Set((target.messages ?? []).map((message) => message.id));
                const held = state.runs
                    .flatMap((candidate) => candidate.messages ?? [])
                    .filter((message) => acceptedSet.has(message.id) && !existingIds.has(message.id))
                    .map((message) => ({ ...message, runId: run.id }));
                if (held.length > 0) {
                    runs = upsertRun(runs, { ...target, messages: [...(target.messages ?? []), ...held] });
                }
            }
            const next = { ...state, runs, lastCursor: cursor };
            return pendingLen > 0 ? acceptPendingMessages(next, run, accepted) : next;
        }
        case 'run.boundary': {
            if (!isMainAgentEvent(state, event.payload.agentId)) return { ...state, lastCursor: cursor };
            let runs = upsertRun(state.runs, event.payload.startedRun);
            if (event.payload.finishedRun) {
                runs = upsertRun(runs, event.payload.finishedRun);
            }
            const next = { ...state, runs, lastCursor: cursor };
            return acceptPendingMessages(next, event.payload.startedRun, event.payload.acceptedMessageIds);
        }
        case 'run.finished':
            if (!isMainAgentEvent(state, event.payload.agentId)) return { ...state, lastCursor: cursor };
            return { ...state, runs: upsertRun(state.runs, event.payload.run), lastCursor: cursor };
        case 'agent.created': {
            if (!state.bootstrap) return { ...state, lastCursor: cursor };
            const agent = cloneAgent(event.payload.agent);
            if (agent.id === state.bootstrap.agent.id) {
                return { ...state, bootstrap: { ...state.bootstrap, agent }, lastCursor: cursor };
            }
            const subagents = state.bootstrap.subagents ? [...state.bootstrap.subagents] : [];
            const index = subagents.findIndex((item) => item.id === agent.id);
            if (index === -1) subagents.push(agent);
            else subagents[index] = agent;
            return { ...state, bootstrap: { ...state.bootstrap, subagents }, lastCursor: cursor };
        }
        case 'agent.updated': {
            if (!state.bootstrap) return { ...state, lastCursor: cursor };
            const changes = event.payload.changes;
            const agentId = event.payload.agentId ?? state.sessionId;
            const modeChange = changes.mode;
            const nextBootstrap: AgentWireBootstrap = { ...state.bootstrap };
            if (modeChange && typeof modeChange === 'object') {
                nextBootstrap.mode = modeChange as AgentWireBootstrap['mode'];
            }
            const applyChanges = (agent: AgentWireAgent): AgentWireAgent => {
                const { mode: _mode, ...rest } = changes;
                return { ...agent, ...rest };
            };
            if (agentId === state.bootstrap.agent.id || !event.payload.agentId) {
                nextBootstrap.agent = applyChanges(state.bootstrap.agent);
            }
            if (nextBootstrap.subagents) {
                nextBootstrap.subagents = nextBootstrap.subagents.map((agent) =>
                    agent.id === agentId ? applyChanges(agent) : agent,
                );
            }
            return { ...state, bootstrap: nextBootstrap, lastCursor: cursor };
        }
        case 'agent.context.updated':
            if (!state.bootstrap || !isMainAgentEvent(state, event.payload.agentId)) {
                return { ...state, lastCursor: cursor };
            }
            return {
                ...state,
                bootstrap: { ...state.bootstrap, context: event.payload.context },
                lastCursor: cursor,
            };
        case 'agent.draft.updated':
            if (!state.bootstrap || !isMainAgentEvent(state, event.payload.agentId)) {
                return { ...state, lastCursor: cursor };
            }
            return { ...applyDraftSnapshot(state, event.payload.draft ?? null), lastCursor: cursor };
        case 'agent.slash_commands.updated':
            if (!state.bootstrap || !isMainAgentEvent(state, event.payload.agentId)) {
                return { ...state, lastCursor: cursor };
            }
            return {
                ...state,
                bootstrap: { ...state.bootstrap, slashCommands: event.payload.slashCommands },
                lastCursor: cursor,
            };
        case 'question.created': {
            if (!isMainAgentEvent(state, event.payload.question.agentId)) return { ...state, lastCursor: cursor };
            return {
                ...state,
                questions: { ...state.questions, [event.payload.question.id]: event.payload.question },
                lastCursor: cursor,
            };
        }
        case 'question.updated': {
            const existing = state.questions[event.payload.questionId];
            if (!existing) return { ...state, lastCursor: cursor };
            const changes = event.payload.changes;
            return {
                ...state,
                questions: {
                    ...state.questions,
                    [event.payload.questionId]: {
                        ...existing,
                        ...(changes.status !== undefined ? { status: changes.status } : {}),
                        ...(changes.answers !== undefined ? { answers: changes.answers } : {}),
                    },
                },
                lastCursor: cursor,
            };
        }
        default:
            return { ...state, lastCursor: cursor };
    }
}

/**
 * Apply one Agent API event envelope. Unknown future event types and malformed payloads are
 * ignored (the cursor still advances), matching the shared contract's forward-compatible rule.
 */
export function reduceAgentApiEvent(
    state: AgentApiSessionState,
    envelope: AgentWireEventEnvelope,
): AgentApiSessionState {
    const known = parseAgentWireKnownEvent(envelope);
    if (!known) {
        return typeof envelope.cursor === 'string'
            ? { ...state, lastCursor: envelope.cursor }
            : state;
    }
    return applyKnownEvent(state, known);
}

export type AgentApiSessionStoreOptions = {
    /** The App's own row key; state stays addressed by this even when the daemon name is aliased. */
    sessionId: string;
    /**
     * The identity the daemon's `/v0/agents/:id` routes resolve for this session. A row that was
     * created before a server delete/recreate can keep an older row id while its current server id,
     * daemon tag and lineage uid have all moved on; the daemon resolves those aliases but not the
     * stale row key, so wire calls use this while state lookup keeps `sessionId`.
     */
    agentId?: string;
    client: HappyAgentApiClient;
    now?: () => number;
    /** Last rendered snapshot for this session, restored while a fresh snapshot loads. */
    initialState?: AgentApiSessionState;
};

/**
 * Per-session Agent API state. The store is deliberately independent of sync's legacy reducer:
 * Phase 2's Happy Harness renderer consumes it, while legacy sessions continue to use the old
 * model. Nothing here is constructed for a non-happy-agent session.
 */
export class AgentApiSessionStore {
    private state: AgentApiSessionState;
    private readonly listeners = new Set<() => void>();
    private readonly now: () => number;
    private readonly agentId: string;
    private draftRevision = 0;
    private localDraftAt = 0;

    constructor(private readonly options: AgentApiSessionStoreOptions) {
        this.agentId = options.agentId ?? options.sessionId;
        const base = createAgentApiInitialState(options.sessionId);
        this.state = options.initialState
            ? {
                ...base,
                ...options.initialState,
                sessionId: options.sessionId,
                questions: { ...options.initialState.questions },
                pending: options.initialState.pending.map(normalizeMessageContent),
                runs: options.initialState.runs.map(normalizeRun),
                messageEventSeq: { ...options.initialState.messageEventSeq },
                loading: false,
            }
            : base;
        this.now = options.now ?? Date.now;
    }

    getState = (): AgentApiSessionState => this.state;

    subscribe = (listener: () => void): (() => void) => {
        this.listeners.add(listener);
        return () => { this.listeners.delete(listener); };
    };

    private setState(next: AgentApiSessionState): void {
        if (next === this.state) return;
        this.state = next;
        for (const listener of this.listeners) listener();
    }

    private markError(error: unknown): void {
        if (error instanceof AgentApiError && error.code === 'unsupported') {
            this.setState({
                ...this.state,
                availability: 'unsupported',
                loading: false,
                error: error.message,
            });
            return;
        }
        this.setState({
            ...this.state,
            availability: this.state.availability === 'unsupported' ? 'unsupported' : 'unavailable',
            loading: false,
            error: error instanceof Error ? error.message : String(error),
        });
    }

    /**
     * Probe and load the session's Agent API snapshot. Capability refusal is sticky; a transient
     * failure keeps any previously loaded snapshot for offline viewing.
     */
    async initialize(): Promise<AgentApiAvailability> {
        if (this.state.availability === 'unsupported') return 'unsupported';
        this.setState({ ...this.state, loading: true, error: null });
        try {
            // The per-agent bootstrap route is itself the capability probe: an old daemon answers
            // 404/405/501 and the client maps that to `unsupported`, so a separate health round
            // trip only adds latency to every session open.
            // A cold open always needs the latest runs page, so start it beside bootstrap; the
            // shared credential helper deduplicates the handshake and we save one relay round trip.
            const initialMessages = this.state.bootstrap === null
                ? this.options.client.messages(this.agentId, { limit: AGENT_API_INITIAL_MESSAGES_LIMIT })
                : null;
            // Config is additive: an old daemon or a failed config read must never make the
            // session look unavailable. It shares the request with bootstrap so the provider
            // selector is populated by the time the transcript opens.
            const configPromise = this.options.client.config(this.agentId)
                .then((response) => response.config)
                .catch(() => null);
            let bootstrap: AgentWireBootstrap;
            try {
                bootstrap = await this.options.client.bootstrap(this.agentId);
            } catch (error) {
                if (initialMessages) void initialMessages.catch(() => undefined);
                throw error;
            }
            // The daemon's event cursor is per session: if it still equals the cursor our held
            // snapshot was taken at, no Agent API event landed since then, so the transcript is
            // already current. Fetching the full messages projection in that case cost seconds
            // on a long session just to receive the same runs again.
            const cachedCursor = this.state.bootstrap !== null ? this.state.lastCursor : null;
            const snapshotCurrent = typeof bootstrap.cursor === 'string'
                && cachedCursor !== null
                && bootstrap.cursor === cachedCursor;
            let runs = this.state.runs;
            let hasMore = this.state.hasMore;
            let messagesCursor = bootstrap.cursor ?? null;
            if (!snapshotCurrent) {
                const hadSnapshot = this.state.bootstrap !== null && this.state.runs.length > 0;
                if (!hadSnapshot) {
                    const full = initialMessages
                        ? await initialMessages
                        : await this.options.client.messages(this.agentId, { limit: AGENT_API_INITIAL_MESSAGES_LIMIT });
                    runs = full.runs;
                    hasMore = full.hasMore;
                    messagesCursor = full.cursor ?? null;
                } else {
                    // A cached transcript can be long (hundreds of KB). The latest page is enough
                    // to pick up new or still-streaming runs while the cached older prefix stays
                    // put; only fall back to a full page when the gap is so large that the pages
                    // no longer overlap (or the old runs vanished).
                    const recent = await this.options.client.messages(this.agentId, { limit: AGENT_API_RECENT_MESSAGES_LIMIT });
                    const existingIds = new Set(this.state.runs.map((run) => run.id));
                    const overlaps = recent.runs.some((run) => existingIds.has(run.id));
                    if (overlaps) {
                        runs = mergeLatestRuns(this.state.runs, recent.runs).runs;
                        hasMore = this.state.hasMore;
                        messagesCursor = recent.cursor ?? null;
                    } else {
                        const full = await this.options.client.messages(this.agentId, { limit: AGENT_API_FULL_MESSAGES_LIMIT });
                        runs = full.runs;
                        hasMore = full.hasMore;
                        messagesCursor = full.cursor ?? null;
                    }
                }
            }
            const questions: Record<string, AgentWireQuestion> = {};
            for (const question of bootstrap.questions ?? []) {
                questions[question.id] = question;
            }
            runs = dedupeAgentWireRuns(runs);
            const snapshotPending = (bootstrap.pending ?? []).filter((message) => message.status === 'pending');
            const config = (await configPromise) ?? this.state.config ?? null;
            this.setState({
                ...this.state,
                availability: 'available',
                bootstrap,
                config,
                runs,
                pending: reconcilePendingSnapshot(this.state.pending, snapshotPending, runs, this.now()),
                questions,
                loading: false,
                error: null,
                lastCursor: snapshotCursor(bootstrap.cursor, messagesCursor) ?? this.state.lastCursor,
                lastSyncedAt: this.now(),
                hasMore,
                loadingOlder: false,
                olderError: null,
            });
            return 'available';
        } catch (error) {
            this.markError(error);
            return this.state.availability;
        }
    }

    /** Refetch the provider directory (config.updated, reconnect, or opening the selector). */
    async refreshConfig(): Promise<void> {
        if (this.state.availability !== 'available') return;
        try {
            const response = await this.options.client.config(this.agentId);
            if (this.state.availability !== 'available') return;
            this.setState({ ...this.state, config: response.config });
        } catch {
            // Additive metadata: keep the previous directory when a read fails.
        }
    }

    async refreshMessages(limit = AGENT_API_RECENT_MESSAGES_LIMIT): Promise<void> {
        if (this.state.availability !== 'available') return;
        try {
            let messages = await this.options.client.messages(this.agentId, { limit });
            if (limit < AGENT_API_FULL_MESSAGES_LIMIT && this.state.runs.length > 0) {
                const existingIds = new Set(this.state.runs.map((run) => run.id));
                if (!messages.runs.some((run) => existingIds.has(run.id))) {
                    // The session moved further than the small latest page can overlap with the
                    // held transcript; take the regular page instead of replacing everything.
                    messages = await this.options.client.messages(this.agentId, { limit: AGENT_API_FULL_MESSAGES_LIMIT });
                }
            }
            const merged = mergeLatestRuns(this.state.runs, messages.runs);
            const runs = dedupeAgentWireRuns(merged.runs);
            this.setState({
                ...this.state,
                runs,
                pending: removePending(this.state.pending, messageIdsInRuns(runs)),
                lastCursor: messages.cursor ?? this.state.lastCursor,
                lastSyncedAt: this.now(),
                hasMore: merged.preservedOlder ? this.state.hasMore : messages.hasMore,
                error: null,
            });
        } catch (error) {
            this.markError(error);
        }
    }

    /**
     * Load one older page before the oldest held run. The daemon pages runs by id
     * (`before=<oldest>`), so the response prepends in chronological order. Errors stay on the
     * transcript as a retryable paging footer instead of hiding the session.
     */
    async loadOlder(limit = AGENT_API_FULL_MESSAGES_LIMIT): Promise<void> {
        const initial = this.state;
        if (initial.availability !== 'available' || initial.loadingOlder || !initial.hasMore) return;
        const oldest = initial.runs[0]?.id;
        if (!oldest) {
            this.setState({ ...initial, hasMore: false });
            return;
        }
        this.setState({ ...initial, loadingOlder: true, olderError: null });
        try {
            const page = await this.options.client.messages(this.agentId, { before: oldest, limit });
            const current = this.state;
            if (current.availability !== 'available') return;
            this.setState({
                ...current,
                runs: dedupeAgentWireRuns(mergeOlderRuns(page.runs, current.runs)),
                hasMore: page.hasMore && page.runs.length > 0,
                loadingOlder: false,
                olderError: null,
            });
        } catch (error) {
            const current = this.state;
            this.setState({
                ...current,
                loadingOlder: false,
                olderError: error instanceof Error ? error.message : String(error),
            });
        }
    }

    async send(
        body: AgentApiSendBody,
        options?: { sendEndpoints?: readonly AgentApiSendEndpoint[] },
    ): Promise<AgentWireMessage | null> {
        const optimisticId = typeof body.id === 'string' && body.id.length > 0
            ? body.id
            : `local-${this.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const existingPending = this.state.pending.find((message) => message.id === optimisticId);
        const optimistic = createOptimisticSendMessage(
            { ...body, id: optimisticId },
            optimisticId,
            this.now(),
            existingPending?.createdAt,
        );
        this.setState({
            ...this.state,
            pending: upsertPending(this.state.pending, optimistic),
            error: null,
        });
        try {
            const response = await this.options.client.send(this.agentId, { ...body, id: optimisticId }, options?.sendEndpoints);
            const accepted = response.message && response.message.role === 'user'
                ? withoutLocalSend(response.message)
                : withoutLocalSend(optimistic);
            const acceptedPending = { ...accepted, localSend: undefined } as AgentWireMessage;
            // The SSE stream can accept this message into a run before the HTTP response lands.
            // Re-adding it to pending then would draw a second copy beside the accepted one.
            const acceptedIds = new Set([optimisticId, accepted.id]);
            const alreadyInRun = this.state.runs.some((run) =>
                (run.messages ?? []).some((message) => acceptedIds.has(message.id)));
            this.setState({
                ...this.state,
                pending: alreadyInRun
                    ? removePending(this.state.pending, acceptedIds)
                    : upsertPending(this.state.pending, acceptedPending),
                error: null,
            });
            return accepted;
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            // Keep the optimistic bubble as a visible failed send. The composer stays clear and
            // the user retries from the bubble instead of losing all feedback while offline.
            this.setState(markPendingSendFailed(this.state, optimisticId, message, optimistic));
            throw error;
        }
    }

    /** Retry a failed optimistic send with the same local id and original content/mode. */
    async retrySend(
        messageId: string,
        options?: { sendEndpoints?: readonly AgentApiSendEndpoint[] },
    ): Promise<AgentWireMessage | null> {
        const pending = this.state.pending.find((message) => message.id === messageId) as AgentApiPendingMessage | undefined;
        if (!pending || pending.localSend?.status !== 'failed') return null;
        const body = sendBodyFromPendingMessage(pending);
        return await this.send(body, options);
    }

    async answerQuestion(questionId: string, answers: Record<string, string[]>): Promise<void> {
        if (this.state.availability !== 'available') {
            throw new AgentApiError('Happy Harness Agent API is not available', 'unsupported');
        }
        const response = await this.options.client.answerQuestion(this.agentId, questionId, answers);
        const existing = this.state.questions[questionId];
        if (!existing) return;
        const updated = response.question ?? {
            ...existing,
            status: 'answered',
            answers,
        };
        this.setState({
            ...this.state,
            questions: { ...this.state.questions, [questionId]: updated },
            error: null,
        });
    }

    async saveDraft(draft: AgentWireDraftValue | null, updatedAt?: number): Promise<AgentWireDraft | null> {
        if (this.state.availability !== 'available' || !this.state.bootstrap) {
            throw new AgentApiError('Happy Harness Agent API is not available', 'unsupported');
        }
        const current = this.state.bootstrap.draft ?? null;
        const at = updatedAt ?? Math.max(this.now(), (current?.updatedAt ?? 0) + 1, this.localDraftAt + 1);
        this.localDraftAt = at;
        const previous = current;
        const optimistic: AgentWireDraft = { value: draft, updatedAt: at };
        this.draftRevision += 1;
        const revision = this.draftRevision;
        this.setState({
            ...this.state,
            bootstrap: { ...this.state.bootstrap, draft: optimistic },
        });
        try {
            const response = await this.options.client.saveDraft(this.agentId, draft, at);
            if (revision === this.draftRevision && response.draft && this.state.bootstrap) {
                const currentDraft = this.state.bootstrap.draft ?? null;
                const responseAt = response.draft.updatedAt ?? at;
                const currentAt = currentDraft?.updatedAt ?? at;
                if (responseAt >= currentAt) {
                    this.setState({
                        ...this.state,
                        bootstrap: { ...this.state.bootstrap, draft: response.draft },
                    });
                }
            }
            return response.draft ?? optimistic;
        } catch (error) {
            if (revision === this.draftRevision && this.state.bootstrap) {
                this.setState({
                    ...this.state,
                    bootstrap: { ...this.state.bootstrap, draft: previous },
                });
            }
            throw error;
        }
    }

    async abort(expectedRunId?: string): Promise<void> {
        if (this.state.availability !== 'available') {
            throw new AgentApiError('Happy Harness Agent API is not available', 'unsupported');
        }
        await this.options.client.abort(
            this.agentId,
            expectedRunId !== undefined ? { expectedRunId } : {},
        );
    }

    async retryFailedTurn(messageId: string): Promise<void> {
        if (this.state.availability !== 'available') {
            throw new AgentApiError('Happy Harness Agent API is not available', 'unsupported');
        }
        await this.options.client.retryFailedTurn(this.agentId, messageId);
    }

    async switchAndContinue(
        messageId: string,
        providerId: string,
        modelId: string,
        modelLabel?: string,
        mutationId?: string,
    ): Promise<void> {
        if (this.state.availability !== 'available') {
            throw new AgentApiError('Happy Harness Agent API is not available', 'unsupported');
        }
        await this.options.client.switchAndContinue(this.agentId, messageId, {
            providerId,
            modelId,
            ...(modelLabel ? { model: modelLabel } : {}),
            ...(mutationId ? { mutationId } : {}),
        });
    }

    async compact(): Promise<void> {
        if (this.state.availability !== 'available') {
            throw new AgentApiError('Happy Harness Agent API is not available', 'unsupported');
        }
        await this.options.client.compact(this.agentId);
    }

    async invokeSlashCommand(name: string, body: { arguments?: string; mode: unknown }): Promise<void> {
        if (this.state.availability !== 'available') {
            throw new AgentApiError('Happy Harness Agent API is not available', 'unsupported');
        }
        await this.options.client.invokeSlashCommand(this.agentId, name, body);
    }

    applyEvent(envelope: AgentWireEventEnvelope): void {
        const next = reduceAgentApiEvent(this.state, envelope);
        if (next !== this.state) this.setState({ ...next, lastSyncedAt: this.now() });
        if (envelope.type === 'config.updated') {
            void this.refreshConfig();
        }
    }

    reset(): void {
        this.setState(createAgentApiInitialState(this.options.sessionId));
    }
}
