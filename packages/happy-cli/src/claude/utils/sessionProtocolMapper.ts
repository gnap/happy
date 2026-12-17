import { createId } from '@paralleldrive/cuid2';
import type { RawJSONLines } from '@/claude/types';
import type { SubagentState } from '@/api/types';
import { logger } from '@/lib';
import {
    createEnvelope,
    type SessionEnvelope,
    type SessionInferenceUsage,
    type SessionTurnEndStatus,
} from '@slopus/happy-wire';

export type ClaudeSessionProtocolState = {
    currentTurnId: string | null;
    /** The app message that opened the next turn, set when the launcher consumes it. */
    turnPromptId?: string | null;
    /**
     * Why the next turn starts when no user typed it. Carried onto the `turn-start` so the App
     * can draw the turn separately and mark it with the origin's icon.
     */
    pendingTurnOrigin?: string;
    /** A prompt was injected into this turn; its footer says Steered. */
    turnWasSteered?: boolean;
    uuidToProviderSubagent?: Map<string, string>;
    taskPromptToSubagents?: Map<string, string[]>;
    providerSubagentToSessionSubagent?: Map<string, string>;
    subagentTitles?: Map<string, string>;
    bufferedSubagentMessages?: Map<string, RawJSONLines[]>;
    hiddenParentToolCalls?: Set<string>;
    startedSubagents?: Set<string>;
    activeSubagents?: Set<string>;
    taskCallBySubagent?: Map<string, string>; // session subagent cuid -> Task provider tool call ID
    bgTaskIdToCallId?: Map<string, string>; // background task_id → Bash call ID
    lastTaskCreateCallId?: string; // most recent TaskCreate call ID for Agent remapping
    /** SDK task ID ("1", "2", …) → provider tool call ID (TaskUpdate/TaskGet remapping). */
    sdkTaskIdToCallId?: Map<string, string>;
    /** Provider call IDs that are TaskCreate calls (for result parsing in user handler). */
    taskCreateCallIds?: Set<string>;
    /**
     * Tool call id → tool name, kept until the result arrives.
     *
     * A `tool_result` block carries only the call id; the result payload does not name its tool.
     * Knowing the name is what lets the result be trimmed to what the App actually draws.
     */
    toolNamesByCall?: Map<string, string>;
    /** Number of upcoming non-sidechain user text messages to suppress (e.g. inbox turn prompts). */
    suppressNextUserTextCount?: number;
    /**
     * `message.id` of the last API call whose usage rode on an envelope. Claude emits one
     * record per content block and every record of one call repeats the same numbers, so this
     * is what keeps the App from reprocessing them block by block.
     */
    lastUsageMessageId?: string;
    /** Latest model reported on a main-thread assistant record; the default model a Task inherits. */
    lastMainModel?: string;
    /** Prompt and startup/current model per sub-agent id, collected for the sub-agent registry. */
    subagentMetadata?: Map<string, ClaudeSubagentMetadata>;
    /** Sub-agent metadata ids that changed since the last drain. */
    dirtySubagentMetadata?: Set<string>;
};

/** Sub-agent launch metadata the mapper reads from records the App never sees (hidden Task cards). */
export type ClaudeSubagentMetadata = {
    id: string;
    prompt?: string;
    startModel?: string;
    model?: string;
};

type ClaudeMapperResult = {
    currentTurnId: string | null;
    envelopes: SessionEnvelope[];
};

function pickProviderSubagent(message: RawJSONLines): string | undefined {
    const raw = message as { parent_tool_use_id?: unknown; parentToolUseId?: unknown };
    if (typeof raw.parent_tool_use_id === 'string' && raw.parent_tool_use_id.length > 0) {
        return raw.parent_tool_use_id;
    }
    if (typeof raw.parentToolUseId === 'string' && raw.parentToolUseId.length > 0) {
        return raw.parentToolUseId;
    }
    return undefined;
}

/**
 * A message another Claude session delivered over its inbox socket.
 *
 * Claude Code stores these as synthetic user turns (`origin.kind === 'peer'`) that carry a fixed
 * framing paragraph. The framing is addressed to the model, not to the person reading the App, so
 * the mapped envelope keeps the sender and drops the wrapper.
 */
function peerOriginOf(message: RawJSONLines): { from?: string } | null {
    const raw = message as {
        origin?: { kind?: unknown; from?: unknown };
        message?: { origin?: { kind?: unknown; from?: unknown } };
    };
    const origin = raw.origin ?? raw.message?.origin;
    if (!origin || origin.kind !== 'peer') {
        return null;
    }
    return { from: typeof origin.from === 'string' && origin.from.length > 0 ? origin.from : undefined };
}

/**
 * Why a synthetic user record exists, in the vocabulary the App draws an icon for.
 *
 * Claude Code marks its injected prompts differently depending on who injected them: a tool round
 * is `isSynthetic`, an inbox notification is `isMeta`, a task completion carries
 * `origin.kind === 'task-notification'`, and cron/peer turns name their origin directly. The App
 * cannot see any of this once the prompt text is suppressed, so the reason travels on the
 * turn-start that the injected prompt opens.
 */
function syntheticOriginOf(message: RawJSONLines): string | undefined {
    const raw = message as {
        origin?: { kind?: unknown } | string;
        message?: { origin?: { kind?: unknown } | string };
        isMeta?: boolean;
        isSynthetic?: boolean;
    };
    const origin = raw.origin ?? raw.message?.origin;
    const kind = origin !== null && typeof origin === 'object' ? origin.kind : origin;
    if (kind === 'task-notification') return 'background-task';
    if (kind === 'auto-continuation') return 'cron';
    if (kind === 'peer') return 'peer';
    if (raw.isSynthetic) return 'tool';
    if (raw.isMeta) return 'meta';
    return undefined;
}

const PEER_MESSAGE_PREFIX = 'Another Claude session sent a message:';
const PEER_SAFETY_MARKER = 'This came from another Claude session';

function peerVisibleText(content: string): string {
    let text = content;
    if (text.startsWith(PEER_MESSAGE_PREFIX)) {
        text = text.slice(PEER_MESSAGE_PREFIX.length);
        if (text.startsWith('\n')) {
            text = text.slice(1);
        }
    }
    const safety = text.indexOf(PEER_SAFETY_MARKER);
    if (safety >= 0) {
        text = text.slice(0, safety);
    }
    return text.trim();
}

function emitPeerUserMessage(
    peer: { from?: string },
    state: ClaudeSessionProtocolState,
    envelopes: SessionEnvelope[],
    text: string,
): void {
    if (!text) {
        return;
    }
    closeTurn(state, 'completed', envelopes);
    envelopes.push(createEnvelope('user', { t: 'text', text }, {
        meta: {
            origin: 'peer',
            ...(peer.from ? { peerFrom: peer.from } : {}),
        },
    }));
}

function getUuidToProviderSubagent(state: ClaudeSessionProtocolState): Map<string, string> {
    if (!state.uuidToProviderSubagent) {
        state.uuidToProviderSubagent = new Map<string, string>();
    }
    return state.uuidToProviderSubagent;
}

function getTaskPromptToSubagents(state: ClaudeSessionProtocolState): Map<string, string[]> {
    if (!state.taskPromptToSubagents) {
        state.taskPromptToSubagents = new Map<string, string[]>();
    }
    return state.taskPromptToSubagents;
}

function getProviderSubagentToSessionSubagent(state: ClaudeSessionProtocolState): Map<string, string> {
    if (!state.providerSubagentToSessionSubagent) {
        state.providerSubagentToSessionSubagent = new Map<string, string>();
    }
    return state.providerSubagentToSessionSubagent;
}

function getSessionSubagentIdForProviderSubagent(
    state: ClaudeSessionProtocolState,
    providerSubagent: string,
): string | undefined {
    return getProviderSubagentToSessionSubagent(state).get(providerSubagent);
}

function ensureSessionSubagentIdForProviderSubagent(
    state: ClaudeSessionProtocolState,
    providerSubagent: string,
): string {
    const existing = getSessionSubagentIdForProviderSubagent(state, providerSubagent);
    if (existing) {
        return existing;
    }

    const created = createId();
    getProviderSubagentToSessionSubagent(state).set(providerSubagent, created);
    return created;
}

/**
 * Restore the provider-call → sub-agent identity from records a previous process persisted.
 *
 * A resumed background sub-agent keeps the Task/Agent `parent_tool_use_id` of the call that
 * originally launched it, while this process's mapper starts with empty maps. Without restoring
 * that link, its first messages after a restart are treated as an unknown child, buffered forever,
 * and the App shows no running sub-agent and no transcript.
 */
export function hydrateClaudeSubagentState(
    state: ClaudeSessionProtocolState,
    records: readonly SubagentState[] | undefined,
): void {
    if (!records || records.length === 0) return;
    for (const record of records) {
        if (!record.taskCall) continue;
        if (!getProviderSubagentToSessionSubagent(state).has(record.taskCall)) {
            getProviderSubagentToSessionSubagent(state).set(record.taskCall, record.id);
        }
        if (!getTaskCallBySubagent(state).has(record.id)) {
            getTaskCallBySubagent(state).set(record.id, record.taskCall);
        }
    }
}

function getSubagentTitles(state: ClaudeSessionProtocolState): Map<string, string> {
    if (!state.subagentTitles) {
        state.subagentTitles = new Map<string, string>();
    }
    return state.subagentTitles;
}

function getBufferedSubagentMessages(state: ClaudeSessionProtocolState): Map<string, RawJSONLines[]> {
    if (!state.bufferedSubagentMessages) {
        state.bufferedSubagentMessages = new Map<string, RawJSONLines[]>();
    }
    return state.bufferedSubagentMessages;
}

function getHiddenParentToolCalls(state: ClaudeSessionProtocolState): Set<string> {
    if (!state.hiddenParentToolCalls) {
        state.hiddenParentToolCalls = new Set<string>();
    }
    return state.hiddenParentToolCalls;
}

function bufferSubagentMessage(state: ClaudeSessionProtocolState, subagent: string, message: RawJSONLines): void {
    const buffer = getBufferedSubagentMessages(state);
    const queue = buffer.get(subagent) ?? [];
    queue.push(message);
    buffer.set(subagent, queue);
}

function consumeBufferedSubagentMessages(state: ClaudeSessionProtocolState, subagent: string): RawJSONLines[] {
    const buffer = getBufferedSubagentMessages(state);
    const queue = buffer.get(subagent) ?? [];
    buffer.delete(subagent);
    return queue;
}

function getStartedSubagents(state: ClaudeSessionProtocolState): Set<string> {
    if (!state.startedSubagents) {
        state.startedSubagents = new Set<string>();
    }
    return state.startedSubagents;
}

function getActiveSubagents(state: ClaudeSessionProtocolState): Set<string> {
    if (!state.activeSubagents) {
        state.activeSubagents = new Set<string>();
    }
    return state.activeSubagents;
}

function getTaskCallBySubagent(state: ClaudeSessionProtocolState): Map<string, string> {
    if (!state.taskCallBySubagent) {
        state.taskCallBySubagent = new Map<string, string>();
    }
    return state.taskCallBySubagent;
}

function ensureBgTaskIdToCallId(state: ClaudeSessionProtocolState): Map<string, string> {
    if (!state.bgTaskIdToCallId) {
        state.bgTaskIdToCallId = new Map<string, string>();
    }
    return state.bgTaskIdToCallId;
}

function ensureSdkTaskIdToCallId(state: ClaudeSessionProtocolState): Map<string, string> {
    if (!state.sdkTaskIdToCallId) {
        state.sdkTaskIdToCallId = new Map<string, string>();
    }
    return state.sdkTaskIdToCallId;
}

function ensureTaskCreateCallIds(state: ClaudeSessionProtocolState): Set<string> {
    if (!state.taskCreateCallIds) {
        state.taskCreateCallIds = new Set<string>();
    }
    return state.taskCreateCallIds;
}

function toolNamesByCall(state: ClaudeSessionProtocolState): Map<string, string> {
    if (!state.toolNamesByCall) {
        state.toolNamesByCall = new Map<string, string>();
    }
    return state.toolNamesByCall;
}

/**
 * Result fields the App never draws for a tool.
 *
 * Claude's Edit/Write results carry the provider's own copies of what the request already said: the
 * whole file before the change, a structured patch of it, and the old and new strings again. The App
 * draws an edit's diff from the tool's *arguments* (`EditViewFull` reads `old_string`/`new_string`),
 * and nothing reads these fields — checked across the App, not assumed.
 *
 * They are dropped from the wire rather than made lazy: there is nothing to fetch them back for, and
 * a lazy marker would buy an RPC on opening the card for data no view shows. Measured on a Claude
 * session, this is the larger half of the tool result payload, and it travels over the relay on
 * every page read.
 */
const UNUSED_RESULT_FIELDS_BY_TOOL: Record<string, readonly string[]> = {
    Edit: ['oldString', 'newString', 'originalFile', 'structuredPatch'],
    MultiEdit: ['oldString', 'newString', 'originalFile', 'structuredPatch'],
    Write: ['content', 'originalFile', 'structuredPatch'],
};

function trimUnusedResultFields(toolName: string | undefined, result: unknown): unknown {
    if (!toolName || !result || typeof result !== 'object') return result;
    const fields = UNUSED_RESULT_FIELDS_BY_TOOL[toolName];
    if (!fields) return result;
    const source = result as Record<string, unknown>;
    let trimmed: Record<string, unknown> | null = null;
    for (const field of fields) {
        if (Object.prototype.hasOwnProperty.call(source, field)) {
            trimmed ??= { ...source };
            delete trimmed[field];
        }
    }
    return trimmed ?? result;
}

function parseTaskCreateResult(result: unknown): { id: string; subject: string } | null {
    if (typeof result !== 'string') return null;
    try {
        const parsed = JSON.parse(result);
        if (parsed?.task?.id && typeof parsed.task.id === 'string') {
            return { id: parsed.task.id, subject: parsed.task.subject || '' };
        }
    } catch {}
    // Fallback: interactive mode text "Task #N created successfully: ..."
    const m = result.match(/^Task #(\d+) created(?: successfully)?:\s*(.*)/i);
    if (m) {
        return { id: m[1], subject: (m[2] || '').trim() };
    }
    return null;
}

function extractBackgroundTaskId(block: Record<string, unknown>, message: RawJSONLines): string | undefined {
    // Try toolUseResult first (JSONL format)
    const tur = message.toolUseResult as Record<string, unknown> | undefined;
    if (tur) {
        if (typeof tur.backgroundTaskId === 'string') return tur.backgroundTaskId;
        if (typeof tur.taskId === 'string') return tur.taskId;
    }
    // Try tool_use_result (raw stream format)
    const tur2 = (message as Record<string, unknown>).tool_use_result as Record<string, unknown> | undefined;
    if (tur2) {
        if (typeof tur2.backgroundTaskId === 'string') return tur2.backgroundTaskId;
        if (typeof tur2.taskId === 'string') return tur2.taskId;
    }
    // Fallback: parse from content string "Command running in background with ID: xxx"
    const content = block.content;
    if (typeof content === 'string') {
        const m = content.match(/background with ID:\s*(\w+)/);
        if (m) return m[1];
    }
    return undefined;
}

function pickUuid(message: RawJSONLines): string | undefined {
    const raw = message as { uuid?: unknown };
    if (typeof raw.uuid === 'string' && raw.uuid.length > 0) {
        return raw.uuid;
    }
    return undefined;
}

function pickParentUuid(message: RawJSONLines): string | undefined {
    const raw = message as { parentUuid?: unknown; parentUUID?: unknown };
    if (typeof raw.parentUuid === 'string' && raw.parentUuid.length > 0) {
        return raw.parentUuid;
    }
    if (typeof raw.parentUUID === 'string' && raw.parentUUID.length > 0) {
        return raw.parentUUID;
    }
    return undefined;
}

function isSidechainMessage(message: RawJSONLines): boolean {
    const raw = message as { isSidechain?: unknown; parent_tool_use_id?: unknown };
    // Legacy interactive mode sets isSidechain:true; SDK remote mode uses parent_tool_use_id.
    return raw.isSidechain === true
        || (raw.parent_tool_use_id !== undefined && raw.parent_tool_use_id !== null);
}

function normalizePrompt(prompt: string): string {
    return prompt.trim();
}

function queueTaskPromptSubagent(state: ClaudeSessionProtocolState, prompt: string, subagent: string): void {
    const normalized = normalizePrompt(prompt);
    if (normalized.length === 0) {
        return;
    }

    const promptMap = getTaskPromptToSubagents(state);
    const queue = promptMap.get(normalized) ?? [];
    if (!queue.includes(subagent)) {
        queue.push(subagent);
    }
    promptMap.set(normalized, queue);
}

function isKnownTaskPrompt(state: ClaudeSessionProtocolState, prompt: string): boolean {
    const normalized = normalizePrompt(prompt);
    if (normalized.length === 0) return false;
    return getTaskPromptToSubagents(state).has(normalized);
}

function consumeTaskPromptSubagent(state: ClaudeSessionProtocolState, prompt: string): string | undefined {
    const normalized = normalizePrompt(prompt);
    if (normalized.length === 0) {
        return undefined;
    }

    const promptMap = getTaskPromptToSubagents(state);
    const queue = promptMap.get(normalized);
    if (!queue || queue.length === 0) {
        return undefined;
    }

    const subagent = queue.shift();
    if (queue.length === 0) {
        promptMap.delete(normalized);
    }
    return subagent;
}

function consumeSinglePendingTaskSubagent(state: ClaudeSessionProtocolState): string | undefined {
    const promptMap = getTaskPromptToSubagents(state);
    let candidateKey: string | null = null;
    let candidateSubagent: string | null = null;

    for (const [prompt, queue] of promptMap.entries()) {
        if (queue.length === 0) {
            continue;
        }

        if (candidateKey !== null) {
            return undefined;
        }

        candidateKey = prompt;
        candidateSubagent = queue[0] ?? null;
    }

    if (!candidateKey || !candidateSubagent) {
        return undefined;
    }

    const queue = promptMap.get(candidateKey);
    if (!queue || queue.length === 0) {
        return undefined;
    }

    queue.shift();
    if (queue.length === 0) {
        promptMap.delete(candidateKey);
    }

    return candidateSubagent;
}

function pickSidechainRootPrompt(message: RawJSONLines): string | undefined {
    if (message.type !== 'user') {
        return undefined;
    }

    if (typeof message.message?.content === 'string') {
        const normalized = normalizePrompt(message.message.content);
        return normalized.length > 0 ? normalized : undefined;
    }

    return undefined;
}

function resolveProviderSubagent(message: RawJSONLines, state: ClaudeSessionProtocolState): string | undefined {
    const explicitSubagent = pickProviderSubagent(message);
    if (explicitSubagent) {
        return explicitSubagent;
    }

    // Only a sidechain message can belong to a subagent. Asked before the parent chain is
    // followed: the SDK converter chains `parentUuid` across the whole stream, so the message
    // right after a subagent record carries that record's uuid — and a main-thread reply read
    // as a subagent's is buffered until a card that already exists consumes it, i.e. lost
    // (a background Agent's card is from an earlier turn, and the turn boundary cleared the
    // mapping). Inheritance stays for the legacy shape, which marks sidechain messages with
    // `isSidechain` and no `parent_tool_use_id`.
    if (!isSidechainMessage(message)) {
        return undefined;
    }

    const parentUuid = pickParentUuid(message);
    if (parentUuid) {
        const inheritedSubagent = getUuidToProviderSubagent(state).get(parentUuid);
        if (inheritedSubagent) {
            return inheritedSubagent;
        }
    }

    const prompt = pickSidechainRootPrompt(message);
    if (prompt) {
        const matchedSubagent = consumeTaskPromptSubagent(state, prompt);
        if (matchedSubagent) {
            return matchedSubagent;
        }
    }

    if (!parentUuid) {
        return consumeSinglePendingTaskSubagent(state);
    }

    return undefined;
}

function rememberSubagentForMessage(message: RawJSONLines, state: ClaudeSessionProtocolState, providerSubagent: string | undefined): void {
    if (!providerSubagent) {
        return;
    }

    const uuid = pickUuid(message);
    if (!uuid) {
        return;
    }

    getUuidToProviderSubagent(state).set(uuid, providerSubagent);
}

function pickTaskPrompt(input: unknown): string | undefined {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
        return undefined;
    }

    const prompt = (input as { prompt?: unknown }).prompt;
    if (typeof prompt !== 'string') {
        return undefined;
    }

    const normalized = normalizePrompt(prompt);
    return normalized.length > 0 ? normalized : undefined;
}

function pickTaskModel(input: unknown): string | undefined {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
        return undefined;
    }
    const model = (input as { model?: unknown }).model;
    if (typeof model !== 'string') {
        return undefined;
    }
    const trimmed = model.trim();
    return trimmed.length > 0 ? trimmed : undefined;
}

function getSubagentMetadata(state: ClaudeSessionProtocolState): Map<string, ClaudeSubagentMetadata> {
    if (!state.subagentMetadata) {
        state.subagentMetadata = new Map<string, ClaudeSubagentMetadata>();
    }
    return state.subagentMetadata;
}

function getDirtySubagentMetadata(state: ClaudeSessionProtocolState): Set<string> {
    if (!state.dirtySubagentMetadata) {
        state.dirtySubagentMetadata = new Set<string>();
    }
    return state.dirtySubagentMetadata;
}

/**
 * Record prompt/model facts the App otherwise never sees. Prompt and startup model are fixed at
 * launch; `model` is the provider's latest report and can move when a child falls back.
 */
function noteSubagentMetadata(
    state: ClaudeSessionProtocolState,
    subagent: string | undefined,
    patch: { prompt?: string; startModel?: string; model?: string },
): void {
    if (!subagent) return;
    const metadata = getSubagentMetadata(state);
    const previous = metadata.get(subagent) ?? { id: subagent };
    const prompt = previous.prompt ?? patch.prompt;
    const startModel = previous.startModel ?? patch.startModel;
    const model = patch.model ?? previous.model;
    const next: ClaudeSubagentMetadata = {
        id: subagent,
        ...(prompt !== undefined ? { prompt } : {}),
        ...(startModel !== undefined ? { startModel } : {}),
        ...(model !== undefined ? { model } : {}),
    };
    if (previous.prompt === next.prompt
        && previous.startModel === next.startModel
        && previous.model === next.model) {
        return;
    }
    metadata.set(subagent, next);
    getDirtySubagentMetadata(state).add(subagent);
}

/**
 * Drain sub-agent metadata changed while mapping the last record. The API client merges these
 * into its SubagentRegistry before publishing envelopes, so the log carries the same model.
 */
export function takeClaudeSubagentMetadata(state: ClaudeSessionProtocolState): ClaudeSubagentMetadata[] {
    const dirty = state.dirtySubagentMetadata;
    if (!dirty || dirty.size === 0) return [];
    const metadata = getSubagentMetadata(state);
    const updates: ClaudeSubagentMetadata[] = [];
    for (const id of dirty) {
        const update = metadata.get(id);
        if (update) updates.push(update);
    }
    dirty.clear();
    return updates;
}

function pickTaskTitle(input: unknown): string | undefined {
    if (!input || typeof input !== 'object' || Array.isArray(input)) {
        return undefined;
    }

    const record = input as Record<string, unknown>;
    // Prefer explicit human-readable title fields; never use subagent_type ("claude", "opus", etc.)
    for (const key of ['description', 'title']) {
        const value = record[key];
        if (typeof value === 'string' && value.trim().length > 0) {
            return value.trim();
        }
    }
    // Fall back to a truncated prompt so the card has something descriptive.
    const prompt = record['prompt'];
    if (typeof prompt === 'string' && prompt.trim().length > 0) {
        const trimmed = prompt.trim().replace(/\s+/g, ' ');
        return trimmed.length > 60 ? `${trimmed.slice(0, 57)}...` : trimmed;
    }

    return undefined;
}

function setSubagentTitle(state: ClaudeSessionProtocolState, subagent: string, title: string | undefined): void {
    if (!title || title.trim().length === 0) {
        return;
    }
    getSubagentTitles(state).set(subagent, title.trim());
}

function maybeEmitSubagentStart(
    state: ClaudeSessionProtocolState,
    turn: string | undefined,
    subagent: string | undefined,
    envelopes: SessionEnvelope[],
): void {
    if (!subagent) {
        return;
    }

    const started = getStartedSubagents(state);
    if (started.has(subagent)) {
        return;
    }

    const title = getSubagentTitles(state).get(subagent);
    const taskCall = getTaskCallBySubagent(state).get(subagent);
    envelopes.push(createEnvelope('agent', {
        t: 'start',
        ...(title ? { title } : {}),
    }, { ...(turn !== undefined ? { turn } : {}), subagent, ...(taskCall ? { taskCall } : {}) }));
    started.add(subagent);
    getActiveSubagents(state).add(subagent);
}

function maybeEmitSubagentStop(
    state: ClaudeSessionProtocolState,
    turn: string | undefined,
    subagent: string,
    envelopes: SessionEnvelope[],
): void {
    const active = getActiveSubagents(state);
    if (!active.has(subagent)) {
        return;
    }

    const taskCall = getTaskCallBySubagent(state).get(subagent);
    envelopes.push(createEnvelope('agent', { t: 'stop' }, { ...(turn !== undefined ? { turn } : {}), subagent, ...(taskCall ? { taskCall } : {}) }));
    active.delete(subagent);
}

/**
 * Drops what belonged to the turn that just closed.
 *
 * The provider-call → sub-agent identity, its task call and its started/active markers survive:
 * a background sub-agent keeps producing messages (and can be resumed by SendMessage) in later
 * turns, and forgetting its identity made those messages buffer against a call that would never
 * come back. Keeping the same id also lets the App append later turns to the same transcript.
 */
function clearSubagentTracking(state: ClaudeSessionProtocolState): void {
    getUuidToProviderSubagent(state).clear();
    getTaskPromptToSubagents(state).clear();
    getHiddenParentToolCalls(state).clear();
    if (state.bgTaskIdToCallId) state.bgTaskIdToCallId.clear();
    if (state.sdkTaskIdToCallId) state.sdkTaskIdToCallId.clear();
    if (state.taskCreateCallIds) state.taskCreateCallIds.clear();
    state.lastTaskCreateCallId = undefined;
}

function ensureTurn(state: ClaudeSessionProtocolState, envelopes: SessionEnvelope[]): string {
    if (state.currentTurnId) {
        return state.currentTurnId;
    }

    const turnId = createId();
    const origin = state.pendingTurnOrigin;
    envelopes.push(createEnvelope('agent', {
        t: 'turn-start',
        ...(state.turnPromptId ? { prompt: state.turnPromptId } : {}),
        ...(origin ? { origin } : {}),
    }, { turn: turnId }));
    state.currentTurnId = turnId;
    state.turnPromptId = null;
    state.pendingTurnOrigin = undefined;
    return turnId;
}

function closeTurn(
    state: ClaudeSessionProtocolState,
    status: SessionTurnEndStatus,
    envelopes: SessionEnvelope[],
    extras?: Record<string, unknown>,
): void {
    if (!state.currentTurnId) {
        return;
    }

    const reason = state.turnWasSteered
        ? 'steering'
        : status === 'cancelled'
            ? 'aborted'
            : status === 'failed'
                ? 'error'
                : 'completed';
    envelopes.push(createEnvelope('agent', { t: 'turn-end', status, reason, ...(extras ?? {}) }, { turn: state.currentTurnId }));
    state.currentTurnId = null;
    state.turnPromptId = null;
    state.turnWasSteered = false;
    state.pendingTurnOrigin = undefined;
    clearSubagentTracking(state);
    // Usage dedupe is per call id; ids never repeat, but a turn boundary is the natural place
    // to drop the reference so it cannot pin state across turns.
    state.lastUsageMessageId = undefined;
}

/**
 * Usage of the API call behind an assistant record, when this record is the one that reports it.
 *
 * Returns undefined for sidechain calls — a subagent's prompt is not this session's context —
 * and for records repeating a call that already reported (same `message.id`). The caller attaches
 * the value to the first envelope the record actually produces: a record whose blocks are all
 * suppressed (thinking-only, a hidden Task card) must not consume it, or the call goes
 * unreported until the next one.
 *
 * `output_tokens` is deliberately omitted: the assistant stream reports zero for every content
 * block, so the turn-end rollup remains the only source for it.
 */
function pendingInferenceUsage(
    state: ClaudeSessionProtocolState,
    message: RawJSONLines,
    providerSubagent: string | undefined,
): { usage: SessionInferenceUsage; messageId?: string } | undefined {
    if (providerSubagent) return undefined;
    if (message.type !== 'assistant') return undefined;
    const usage = message.message?.usage;
    if (!usage) return undefined;
    const rawId = (message.message as { id?: unknown }).id;
    const messageId = typeof rawId === 'string' && rawId.length > 0 ? rawId : undefined;
    if (messageId && messageId === state.lastUsageMessageId) return undefined;
    return {
        usage: {
            input_tokens: usage.input_tokens,
            cache_read_input_tokens: usage.cache_read_input_tokens ?? 0,
            cache_creation_input_tokens: usage.cache_creation_input_tokens ?? 0,
            ...(usage.cache_creation ? { cache_creation: usage.cache_creation } : {}),
            ...(typeof message.message?.model === 'string' ? { model: message.message.model } : {}),
        },
        messageId,
    };
}

function toolTitle(name: string, input: unknown): string {
    if (input && typeof input === 'object') {
        const description = (input as { description?: unknown }).description;
        if (typeof description === 'string' && description.trim().length > 0) {
            return description.length > 80 ? `${description.slice(0, 77)}...` : description;
        }
        // Models sometimes skip the optional `description` (sonnet does this often for Bash);
        // fall back to a short echo of the primary input so the App card has something
        // descriptive instead of the generic "Bash call".
        const fallbackKeys = ['command', 'cmd', 'query', 'pattern', 'file_path', 'path', 'url'];
        for (const key of fallbackKeys) {
            const value = (input as Record<string, unknown>)[key];
            if (typeof value === 'string' && value.trim().length > 0) {
                const trimmed = value.trim().replace(/\s+/g, ' ');
                return trimmed.length > 80 ? `${trimmed.slice(0, 77)}...` : trimmed;
            }
        }
    }
    return `${name} call`;
}

function toToolArgs(input: unknown): Record<string, unknown> {
    if (input && typeof input === 'object' && !Array.isArray(input)) {
        return input as Record<string, unknown>;
    }
    if (input === undefined) {
        return {};
    }
    return { input };
}

/** Mark the next N non-sidechain user text messages as internal CLI prompts to suppress. */
export function suppressNextUserText(state: ClaudeSessionProtocolState, count = 1): void {
    state.suppressNextUserTextCount = (state.suppressNextUserTextCount ?? 0) + count;
}

export function closeClaudeTurnWithStatus(
    state: ClaudeSessionProtocolState,
    status: SessionTurnEndStatus,
    extras?: Record<string, unknown>,
): ClaudeMapperResult {
    const envelopes: SessionEnvelope[] = [];
    closeTurn(state, status, envelopes, extras);
    return {
        currentTurnId: state.currentTurnId,
        envelopes,
    };
}

/**
 * The models a safeguard fallback names, under either spelling the SDK has used.
 *
 * The stream-json record carries `original_model`/`fallback_model`; some wrappers and older
 * fixtures use camelCase. Reading only one spelling loses the pair and leaves the App with a
 * generic safeguard notice it cannot compare against the answering model.
 */
export function readModelRefusalFallback(system: Record<string, unknown>): {
    originalModel?: string;
    fallbackModel?: string;
    scope?: 'session' | 'message';
} | undefined {
    const stringField = (value: unknown): string | undefined =>
        typeof value === 'string' && value.length > 0 ? value : undefined;
    const originalModel = stringField(system.originalModel) ?? stringField(system.original_model);
    const fallbackModel = stringField(system.fallbackModel) ?? stringField(system.fallback_model);
    const scope = system.scope === 'session' || system.scope === 'message' ? system.scope : undefined;
    if (originalModel === undefined && fallbackModel === undefined && scope === undefined) {
        return undefined;
    }
    return {
        ...(originalModel !== undefined ? { originalModel } : {}),
        ...(fallbackModel !== undefined ? { fallbackModel } : {}),
        ...(scope !== undefined ? { scope } : {}),
    };
}

export function mapClaudeLogMessageToSessionEnvelopes(
    message: RawJSONLines,
    state: ClaudeSessionProtocolState,
): ClaudeMapperResult {
    return mapClaudeLogMessageToSessionEnvelopesInternal(message, state);
}

function mapClaudeLogMessageToSessionEnvelopesInternal(
    message: RawJSONLines,
    state: ClaudeSessionProtocolState,
): ClaudeMapperResult {
    const envelopes: SessionEnvelope[] = [];
    const providerSubagent = resolveProviderSubagent(message, state);
    const subagent = providerSubagent
        ? getSessionSubagentIdForProviderSubagent(state, providerSubagent)
        : undefined;
    rememberSubagentForMessage(message, state, providerSubagent);

    if (providerSubagent && !subagent) {
        bufferSubagentMessage(state, providerSubagent, message);
        return {
            currentTurnId: state.currentTurnId,
            envelopes: [],
        };
    }

    if (message.type === 'summary') {
        return {
            currentTurnId: state.currentTurnId,
            envelopes,
        };
    }

    if (message.type === 'attachment') {
        // /goal condition arm/resolve events. Not attached to a turn: the final
        // judgement runs asynchronously after the turn's Stop hook, by which point
        // currentTurnId may already be closed.
        const attachment = (message as Record<string, unknown>).attachment as Record<string, unknown> | undefined;
        if (attachment?.type === 'goal_status' && typeof attachment.condition === 'string' && typeof attachment.met === 'boolean') {
            envelopes.push(createEnvelope('agent', {
                t: 'goal-status',
                condition: attachment.condition,
                met: attachment.met,
                sentinel: typeof attachment.sentinel === 'boolean' ? attachment.sentinel : undefined,
                failed: typeof attachment.failed === 'boolean' ? attachment.failed : undefined,
                reason: typeof attachment.reason === 'string' ? attachment.reason : undefined,
                iterations: typeof attachment.iterations === 'number' ? attachment.iterations : undefined,
                durationMs: typeof attachment.durationMs === 'number' ? attachment.durationMs : undefined,
                tokens: typeof attachment.tokens === 'number' ? attachment.tokens : undefined,
            }));
        }
        return {
            currentTurnId: state.currentTurnId,
            envelopes,
        };
    }

    if (message.type === 'system') {
        const system = message as Record<string, unknown>;
        const subtype = system.subtype;
        const toolUseId = system.tool_use_id;
        const taskId = system.task_id;
        const nonEmptyString = (value: unknown): string | undefined =>
            typeof value === 'string' && value.length > 0 ? value : undefined;

        /**
         * A safeguard refusal is an event, not a log line.
         *
         * Claude writes `model_refusal_fallback` when its safeguards refuse a request and
         * another model answers instead; the `informational` notice right before it says the
         * response above was stopped and retried once. Both used to be dropped here, so the App
         * only saw the model change in its header with no explanation. They carry no turn of
         * their own — they happen inside the turn that hit the refusal.
         */
        if (subtype === 'model_refusal_fallback') {
            const fallback = readModelRefusalFallback(system);
            envelopes.push(createEnvelope('agent', {
                t: 'safeguard',
                kind: 'fallback',
                ...(fallback?.originalModel ? { originalModel: fallback.originalModel } : {}),
                ...(fallback?.fallbackModel ? { fallbackModel: fallback.fallbackModel } : {}),
                ...(nonEmptyString(system.apiRefusalCategory) ? { category: nonEmptyString(system.apiRefusalCategory) } : {}),
                ...(nonEmptyString(system.apiRefusalExplanation) ? { explanation: nonEmptyString(system.apiRefusalExplanation) } : {}),
                ...(fallback?.scope ? { scope: fallback.scope } : {}),
                ...(nonEmptyString(system.content) ? { detail: nonEmptyString(system.content) } : {}),
            }, { turn: state.currentTurnId ?? undefined }));
            return { currentTurnId: state.currentTurnId, envelopes };
        }
        if (subtype === 'informational') {
            const content = nonEmptyString(system.content);
            if (content && /safeguards stopped the response/i.test(content)) {
                // The notice names the model by its display name ("Opus 5.5's safeguards …");
                // there is no model code on this record, so keep whatever it says.
                const named = content.match(/^(.+?)'s safeguards stopped the response/i);
                envelopes.push(createEnvelope('agent', {
                    t: 'safeguard',
                    kind: 'stopped',
                    ...(named ? { originalModel: named[1] } : {}),
                    detail: content,
                }, { turn: state.currentTurnId ?? undefined }));
                return { currentTurnId: state.currentTurnId, envelopes };
            }
        }

        /**
         * A task lifecycle frame is not a tool result.
         *
         * Every Bash call — foreground or background — produces `task_started` and
         * `task_notification` for the same tool_use_id the assistant already opened. The tool
         * call has its own `tool_result` record (for a background command, the immediate
         * "running in background" answer), and that record is what ends its card. Mapping these
         * frames to tool-call-end marked the card finished when the command merely started, then
         * again when it settled, and the duplicates were the source of tool rows that flickered
         * between running and finished. They carry no result the App does not already receive.
         */
        if (subtype === 'task_started' || subtype === 'task_notification'
            || subtype === 'task_progress' || subtype === 'task_updated') {
            logger.debug(`[mapper] SYSTEM ${subtype} tool_use_id=${toolUseId} task_id=${taskId}`);

            /**
             * A completion that races the end of a turn wakes Claude in a turn nobody typed.
             *
             * The SDK does not echo the synthetic `<task-notification>` user record that the
             * transcript carries, so the origin cannot be read from a user message here. This
             * frame is the marker: the previous turn is already closed, and the next assistant
             * record opens the wake-up turn. An in-flight user prompt owns its turn instead, so
             * never take the origin from under it.
             */
            if (subtype === 'task_notification'
                && state.currentTurnId === null
                && !state.turnPromptId
                && state.pendingTurnOrigin === undefined) {
                state.pendingTurnOrigin = 'background-task';
            }
        }

        return {
            currentTurnId: state.currentTurnId,
            envelopes,
        };
    }

    if (message.type === 'assistant') {
        const turnId: string | undefined = providerSubagent && state.currentTurnId === null
            ? undefined
            : ensureTurn(state, envelopes);
        const claudeUuid = pickUuid(message);
        const taskCallId = subagent ? getTaskCallBySubagent(state).get(subagent) : undefined;
        maybeEmitSubagentStart(state, turnId, subagent, envelopes);
        const rawModel = typeof message.message?.model === 'string' ? message.message.model.trim() : '';
        const assistantModel = rawModel.length > 0 && rawModel !== '<synthetic>' ? rawModel : undefined;
        if (providerSubagent) {
            if (subagent && assistantModel) {
                noteSubagentMetadata(state, subagent, { model: assistantModel });
            }
        } else if (assistantModel) {
            state.lastMainModel = assistantModel;
        }
        const blocks = Array.isArray(message.message?.content) ? message.message.content : [];
        // Usage rides on the first envelope this record produces (see pendingInferenceUsage).
        const pendingUsage = pendingInferenceUsage(state, message, providerSubagent);
        let usageAttached = false;
        const takeUsage = (): { usage?: SessionInferenceUsage } => {
            if (!pendingUsage || usageAttached) return {};
            usageAttached = true;
            state.lastUsageMessageId = pendingUsage.messageId;
            return { usage: pendingUsage.usage };
        };

        for (const block of blocks) {
            if (block.type === 'text' && typeof block.text === 'string') {
                envelopes.push(createEnvelope('agent', { t: 'text', text: block.text }, { ...(turnId !== undefined ? { turn: turnId } : {}), subagent, ...(taskCallId ? { taskCall: taskCallId } : {}), ...(claudeUuid ? { claudeUuid } : {}), ...takeUsage() }));
                continue;
            }

            if (block.type === 'thinking' && typeof block.thinking === 'string') {
                // Thinking blocks are intentionally not surfaced to the App:
                // they flood the chat, waste bandwidth, and break the assistant's
                // signed-thinking contract when echoed back. Cursor does the same.
                // (Re-suppress: this had landed via d8ff7d8e and was reverted by
                // 768d5d90's rebase. See also fallback toolTitle below.)
                continue;
            }

            if (block.type === 'tool_use') {
                const call = typeof block.id === 'string' && block.id.length > 0 ? block.id : createId();
                const name = typeof block.name === 'string' && block.name.length > 0 ? block.name : 'unknown';
                toolNamesByCall(state).set(call, name);
                const args = toToolArgs(block.input);
                const title = toolTitle(name, block.input);
                const sessionSubagentForCall = ensureSessionSubagentIdForProviderSubagent(state, call);
                const launchPrompt = pickTaskPrompt(block.input);
                const launchModel = pickTaskModel(block.input) ?? assistantModel ?? state.lastMainModel;
                if (name === 'Task') {
                    noteSubagentMetadata(state, sessionSubagentForCall, {
                        ...(launchPrompt !== undefined ? { prompt: launchPrompt } : {}),
                        ...(launchModel !== undefined ? { startModel: launchModel } : {}),
                    });
                    getHiddenParentToolCalls(state).add(call);
                    continue;
                }

                // Track most recent TaskCreate for Agent remapping, and register
                // the call ID so we can parse its result (SDK task ID) later.
                if (name === 'TaskCreate') {
                    state.lastTaskCreateCallId = call;
                    ensureTaskCreateCallIds(state).add(call);
                }

                // TaskOutput/TaskStop: link to original Bash card via bgTaskId
                if (name === 'TaskOutput' || name === 'TaskStop') {
                    const taskId = (block.input as Record<string, unknown>)?.task_id as string | undefined;
                    if (taskId && state.bgTaskIdToCallId) {
                        const bashCallId = state.bgTaskIdToCallId.get(taskId);
                        if (bashCallId) {
                            getTaskCallBySubagent(state).set(sessionSubagentForCall, bashCallId);
                        }
                    }
                }

                // TaskUpdate / TaskGet: remap to the original TaskCreate card via SDK task ID.
                if (name === 'TaskUpdate' || name === 'TaskGet') {
                    const inputTaskId = (block.input as Record<string, unknown>)?.taskId as string | undefined;
                    if (inputTaskId && state.sdkTaskIdToCallId) {
                        const taskCreateCallId = state.sdkTaskIdToCallId.get(inputTaskId);
                        if (taskCreateCallId) {
                            getTaskCallBySubagent(state).set(sessionSubagentForCall, taskCreateCallId);
                        }
                    }
                }

                // TaskGet / TaskList: read-only management ops — absorb like TaskUpdate.
                // Emit tool-call-start so tool-call-end can link; App will hide the card.

                // Agent: setup subagent tracking so child messages link via taskCall.
                // Hide the card only when a TaskCreate exists to remap children to.
                if (name === 'Agent') {
                    const prompt = launchPrompt;
                    if (prompt) {
                        queueTaskPromptSubagent(state, prompt, call);
                    }
                    noteSubagentMetadata(state, sessionSubagentForCall, {
                        ...(prompt !== undefined ? { prompt } : {}),
                        ...(launchModel !== undefined ? { startModel: launchModel } : {}),
                    });
                    setSubagentTitle(state, sessionSubagentForCall, pickTaskTitle(block.input) ?? prompt);
                    const mappedTaskCall = state.lastTaskCreateCallId ?? call;
                    getTaskCallBySubagent(state).set(sessionSubagentForCall, mappedTaskCall);

                    const buffered = consumeBufferedSubagentMessages(state, call);
                    for (const bufferedMessage of buffered) {
                        const replay = mapClaudeLogMessageToSessionEnvelopesInternal(bufferedMessage, state);
                        envelopes.push(...replay.envelopes);
                    }
                    if (state.lastTaskCreateCallId) {
                        getHiddenParentToolCalls(state).add(call);
                        continue;
                    }
                    // No TaskCreate (e.g. inbox turn): fall through to emit card.
                }

                envelopes.push(createEnvelope('agent', {
                    t: 'tool-call-start',
                    call,
                    name,
                    title,
                    description: title,
                    args,
                }, { ...(turnId !== undefined ? { turn: turnId } : {}), subagent, ...(taskCallId ? { taskCall: taskCallId } : {}), ...takeUsage() }));
                const buffered = consumeBufferedSubagentMessages(state, call);
                for (const bufferedMessage of buffered) {
                    const replay = mapClaudeLogMessageToSessionEnvelopesInternal(bufferedMessage, state);
                    envelopes.push(...replay.envelopes);
                }
            }
        }

        return {
            currentTurnId: state.currentTurnId,
            envelopes,
        };
    }

    if (message.type === 'user') {
        const claudeUuid = pickUuid(message);
        const taskCallId = subagent ? getTaskCallBySubagent(state).get(subagent) : undefined;
        const peer = peerOriginOf(message);
        if (typeof message.message.content === 'string') {
            if (peer) {
                // A peer message is a user turn that the App did not type. It is synthetic, so it
                // has to be handled before the meta/synthetic suppression below to stay visible.
                emitPeerUserMessage(peer, state, envelopes, peerVisibleText(message.message.content));
                state.pendingTurnOrigin = 'peer';
            } else if (message.isSidechain) {
                // Don't emit the sub-agent prompt as a visible text bubble in the
                // main conversation.  The prompt is internal metadata for the
                // delegation — the user shouldn't see it as a standalone message.
                // Keep it beside the sub-agent record when the Task card was hidden and its input
                // was never mapped to the App.
                if (subagent) {
                    const prompt = normalizePrompt(message.message.content);
                    if (prompt.length > 0) {
                        noteSubagentMetadata(state, subagent, { prompt });
                    }
                }
                if (!isKnownTaskPrompt(state, message.message.content)) {
                    const turnId: string | undefined = providerSubagent && state.currentTurnId === null
                        ? undefined
                        : ensureTurn(state, envelopes);
                    if (turnId !== undefined) state.pendingTurnOrigin = 'subagent';
                    maybeEmitSubagentStart(state, turnId, subagent, envelopes);
                    envelopes.push(createEnvelope('agent', { t: 'text', text: message.message.content }, { ...(turnId !== undefined ? { turn: turnId } : {}), subagent, ...(taskCallId ? { taskCall: taskCallId } : {}), ...(claudeUuid ? { claudeUuid } : {}) }));
                }
            } else if (
                (message as any).origin?.kind === 'auto-continuation' ||
                (message as any).origin === 'auto-continuation'
            ) {
                // Cron/loop wakeup — show as a user message with origin metadata
                // so the App can render it as an auto-continuation marker.
                closeTurn(state, 'completed', envelopes);
                envelopes.push(createEnvelope('user', { t: 'text', text: message.message.content }, {
                    ...(claudeUuid ? { claudeUuid } : {}),
                    meta: { origin: 'auto-continuation', cronId: (message as any).cronId },
                }));
                state.pendingTurnOrigin = 'cron';
            } else if (message.isMeta || message.isSynthetic) {
                // isMeta: internal prompts (e.g. inbox turn notifications)
                // isSynthetic: SDK-injected prompts (e.g. Skill invocations)
                // Suppress these so they don't appear as standalone user bubbles, but keep why
                // the following turn exists: the App draws that turn and marks its origin.
                state.pendingTurnOrigin = syntheticOriginOf(message) ?? 'meta';
            } else if ((state.suppressNextUserTextCount ?? 0) > 0) {
                state.pendingTurnOrigin = 'meta';
                // Suppress internal CLI-injected prompts (e.g. inbox turn notifications)
                // that were registered via suppressNextUserText() before the turn started.
                state.suppressNextUserTextCount = (state.suppressNextUserTextCount ?? 1) - 1;
            } else if (syntheticOriginOf(message)) {
                // A task-completion wake-up or another internal prompt: keep it out of the
                // transcript, but remember why the following turn exists.
                state.pendingTurnOrigin = syntheticOriginOf(message);
            } else {
                closeTurn(state, 'completed', envelopes);
                state.pendingTurnOrigin = undefined;
                envelopes.push(createEnvelope('user', { t: 'text', text: message.message.content }, claudeUuid ? { claudeUuid } : {}));
            }

            return {
                currentTurnId: state.currentTurnId,
                envelopes,
            };
        }

        const blocks = Array.isArray(message.message.content) ? message.message.content : [];
        if (blocks.length === 0) {
            return {
                currentTurnId: state.currentTurnId,
                envelopes,
            };
        }

        if (peer) {
            // Peer text can arrive as content blocks too; keep it visible while dropping any
            // non-text blocks the peer protocol does not carry to the App.
            const text = blocks
                .filter((block): block is { type: 'text'; text: string } =>
                    block.type === 'text' && typeof (block as { text?: unknown }).text === 'string')
                .map((block) => block.text)
                .join('\n');
            emitPeerUserMessage(peer, state, envelopes, peerVisibleText(text));
            return {
                currentTurnId: state.currentTurnId,
                envelopes,
            };
        }

        // For synthetic/meta user messages (e.g. Skill invocations, resolved
        // permission results like AskUserQuestion), the user text is suppressed
        // but tool_result blocks must be emitted as tool-call-end so the App
        // can replay the result (e.g. display the selected answer).
        if (message.isMeta || message.isSynthetic) {
            if (!providerSubagent) {
                state.pendingTurnOrigin = syntheticOriginOf(message) ?? 'meta';
            }
            const turnId: string | undefined = providerSubagent && state.currentTurnId === null
                ? undefined
                : ensureTurn(state, envelopes);
            for (const block of blocks) {
                if (block.type === 'tool_result' && typeof block.tool_use_id === 'string' && block.tool_use_id.length > 0) {
                    const bgTaskId = extractBackgroundTaskId(block, message);
                    if (bgTaskId) {
                        ensureBgTaskIdToCallId(state).set(bgTaskId, block.tool_use_id);
                    }
                    const sessionSubagentForToolResult = getSessionSubagentIdForProviderSubagent(state, block.tool_use_id);
                    envelopes.push(createEnvelope('agent', {
                        t: 'tool-call-end',
                        call: block.tool_use_id,
                        result: block.content,
                    }, { ...(turnId !== undefined ? { turn: turnId } : {}), ...(sessionSubagentForToolResult ? { subagent: sessionSubagentForToolResult } : {}) }));
                }
            }
        }

        // Suppress meta / synthetic / CLI-injected user text prompts.
        // Only suppress user-type messages — sub-agent output
        // (assistant messages with tool_use blocks) must pass.
        const isUserText = message.type === 'user';
        if (message.isMeta || message.isSynthetic || (isUserText && (state.suppressNextUserTextCount ?? 0) > 0)) {
            if (!message.isMeta && !message.isSynthetic && isUserText) {
                state.suppressNextUserTextCount = (state.suppressNextUserTextCount ?? 1) - 1;
            }
            return { currentTurnId: state.currentTurnId, envelopes };
        }

        // Process tool_result blocks first (subagent stop, tool-call-end)
        // before closeTurn, which clears subagent tracking.
        const messageOrigin = syntheticOriginOf(message);
        if (messageOrigin) {
            state.pendingTurnOrigin = messageOrigin;
        }
        const turnId: string | undefined = providerSubagent && state.currentTurnId === null
            ? undefined
            : ensureTurn(state, envelopes);
        const isChain = isSidechainMessage(message);
        if (isChain) {
            maybeEmitSubagentStart(state, turnId, subagent, envelopes);
        }
        for (const block of blocks) {
            if (block.type === 'tool_result' && typeof block.tool_use_id === 'string' && block.tool_use_id.length > 0) {
                // One result per call: take the name with the result, so the map does not grow for
                // the life of the session.
                const resultToolName = toolNamesByCall(state).get(block.tool_use_id);
                toolNamesByCall(state).delete(block.tool_use_id);
                const bgTaskId = extractBackgroundTaskId(block, message);
                if (bgTaskId) {
                    ensureBgTaskIdToCallId(state).set(bgTaskId, block.tool_use_id);
                }
                // Parse TaskCreate results to extract the SDK-assigned task ID
                // (e.g. {"task":{"id":"1","subject":"Fix bug"}} → sdkTaskIdToCallId).
                if (state.taskCreateCallIds?.has(block.tool_use_id)) {
                    const taskInfo = parseTaskCreateResult(block.content);
                    if (taskInfo) {
                        ensureSdkTaskIdToCallId(state).set(taskInfo.id, block.tool_use_id);
                        state.taskCreateCallIds?.delete(block.tool_use_id);
                    }
                }
                const sessionSubagentForToolResult = getSessionSubagentIdForProviderSubagent(state, block.tool_use_id);
                if (!isChain) {
                    if (getHiddenParentToolCalls(state).has(block.tool_use_id)) {
                        if (sessionSubagentForToolResult) {
                            // Sub-agent output lives in the tool_result content.
                            // Only emit the last text block as the summary.
                            const subagentResult = typeof block.content === 'string'
                                ? block.content
                                : Array.isArray(block.content)
                                    ? (() => {
                                        for (let i = block.content.length - 1; i >= 0; i--) {
                                            const c = block.content[i];
                                            if (typeof c === 'object' && c !== null && 'text' in (c as object)) {
                                                return (c as { text: string }).text;
                                            }
                                        }
                                        return '';
                                    })()
                                    : undefined;
                            envelopes.push(createEnvelope('agent', {
                                t: 'tool-call-end',
                                call: block.tool_use_id,
                                ...(subagentResult ? { result: subagentResult } : {}),
                            }, { ...(turnId !== undefined ? { turn: turnId } : {}), subagent: sessionSubagentForToolResult,
                                ...(taskCallId ? { taskCall: taskCallId } : {}) }));
                            maybeEmitSubagentStop(state, turnId, sessionSubagentForToolResult, envelopes);
                        }
                        getHiddenParentToolCalls(state).delete(block.tool_use_id);
                        continue;
                    }
                    if (sessionSubagentForToolResult) {
                        maybeEmitSubagentStop(state, turnId, sessionSubagentForToolResult, envelopes);
                    }
                }
                // Prefer structured toolUseResult (from Workflow/Agent/Monitor async_launched)
                // over the plain-text content so the App's isIntermediate check works.
                const tur = (message as Record<string, unknown>).toolUseResult;
                const resultContent = trimUnusedResultFields(resultToolName, tur ?? block.content);
                if (tur) {
                    logger.debug(`[mapper] Using toolUseResult for call=${block.tool_use_id} hasStatus=${(tur as any).status}`);
                }
                envelopes.push(createEnvelope('agent', {
                    t: 'tool-call-end',
                    call: block.tool_use_id,
                    result: resultContent,
                }, { ...(turnId !== undefined ? { turn: turnId } : {}), subagent, ...(taskCallId ? { taskCall: taskCallId } : {}) }));
                continue;
            }
        }

        // Sidechain text blocks (sub-agent prompts, internal delegations) should never
        // appear as standalone user bubbles in the main conversation.
        const textBlocks = blocks.filter(b => b.type === 'text' && typeof b.text === 'string' && b.text.trim().length > 0);
        const userText = textBlocks.map(b => (b as { text: string }).text).join('\n');
        if (isChain) {
            // Suppress known task prompts; emit others as agent text so they link to the subagent.
            if (userText && !isKnownTaskPrompt(state, userText)) {
                envelopes.push(createEnvelope('agent', { t: 'text', text: userText }, { ...(turnId !== undefined ? { turn: turnId } : {}), subagent, ...(taskCallId ? { taskCall: taskCallId } : {}) }));
            }
        } else if (userText) {
            // A real user prompt closes the previous turn. A bare tool_result is not a prompt:
            // it is part of the turn still running, and closing there drew a Completed line in
            // the App after every tool round while the agent kept going.
            closeTurn(state, 'completed', envelopes);
            envelopes.push(createEnvelope('user', { t: 'text', text: userText }, claudeUuid ? { claudeUuid } : {}));
        }

        return {
            currentTurnId: state.currentTurnId,
            envelopes,
        };
    }

    return {
        currentTurnId: state.currentTurnId,
        envelopes,
    };
}
