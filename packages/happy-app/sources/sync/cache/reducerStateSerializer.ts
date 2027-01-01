/**
 * ReducerState Serializer
 *
 * Handles serialization and deserialization of ReducerState for SQLite persistence.
 * The ReducerState uses Map and Set objects which are not JSON-serializable, so we
 * convert them to arrays of [key, value] pairs or plain arrays.
 *
 * This is critical for incremental message merging: a deserialized ReducerState
 * preserves cross-request continuity for stateful messages (thinking streams,
 * running tool calls, task sidechains).
 */

import { ReducerState, createReducer } from '../reducer/reducer';
import { TracerState, createTracer } from '../reducer/reducerTracer';
import type { NormalizedMessage } from '../typesRaw';
import type { MessageFile, ToolCall } from '../typesMessage';
import type { MessageMeta } from '../typesMessageMeta';
import type { AgentEvent, UsageData } from '../typesRaw';

// ---------------------------------------------------------------------------
// Serializable versions of internal types (Maps → [k,v][] arrays)
// ---------------------------------------------------------------------------

export interface PersistedReducerMessage {
    id: string;
    realID: string | null;
    localId?: string | null;
    createdAt: number;
    role: 'user' | 'agent';
    /**
     * The server's seq. Persisted because the state is now what the window keeps: the display
     * messages are materialised from it, and their seq is what dedup and paging compare.
     */
    seq?: number;
    text: string | null;
    isThinking?: boolean;
    /** Local optimistic user bubble not yet settled by an echo. */
    pending?: boolean;
    event: AgentEvent | null;
    tool: ToolCall | null;
    meta?: MessageMeta;
    /** Attachments on a user message — the display projection reads them from the state. */
    files?: MessageFile[];
    /** Turn-end usage rollup on a ready event; optional so older cached states still restore. */
    usage?: UsageData;
}

interface PersistedStoredPermission {
    tool: string;
    arguments: unknown;
    createdAt: number;
    completedAt?: number;
    status: 'pending' | 'approved' | 'denied' | 'canceled';
    reason?: string;
    mode?: string;
    allowedTools?: string[];
    decision?: 'approved' | 'approved_for_session' | 'denied' | 'abort';
}

export interface PersistedTracerState {
    taskTools: [string, { messageId: string; prompt: string }][];
    promptToTaskId: [string, string][];
    uuidToSidechainId: [string, string][];
    toolCallToMessageId: [string, string][];
    orphanMessages: [string, NormalizedMessage[]][];
    processedIds: string[];
}

export interface PersistedReducerState {
    schemaVersion: number;
    toolIdToMessageId: [string, string][];
    sidechainToolIdToMessageId: [string, string][];
    permissions: [string, PersistedStoredPermission][];
    /** Optional so states written before this field existed still restore (as none resolved). */
    resolvedPermissionIds?: string[];
    localIds: [string, string][];
    messageIds: [string, string][];
    /** Optional so a state written before this map existed still restores (as empty). */
    messageLocalIds?: [string, string][];
    /** Streamed text block id -> internal message id; optional for old cached states. */
    streamMessages?: [string, string][];
    /** Compaction id -> internal message id; optional for old cached states. */
    compactionMessages?: [string, string][];
    lastThinkingMessageId: string | null;
    messages: [string, PersistedReducerMessage][];
    sidechains: [string, PersistedReducerMessage[]][];
    tracerState: PersistedTracerState;
    latestTodos?: {
        todos: Array<{
            content: string;
            status: 'pending' | 'in_progress' | 'completed';
            priority: 'high' | 'medium' | 'low';
            id: string;
        }>;
        timestamp: number;
    };
    latestTasks?: {
        tasks: Array<{
            id: string;
            content: string;
            status: 'pending' | 'in_progress' | 'completed';
        }>;
        timestamp: number;
    };
    latestUsage?: {
        inputTokens: number;
        outputTokens: number;
        cacheCreation: number;
        cacheRead: number;
        contextSize: number;
        contextWindowTokens?: number;
        /** Provider-reported model, kept so a cold start does not fall back to the configured one. */
        model?: string;
        /** Canonical model-usage key from the result; used for init-vs-result comparison. */
        modelKey?: string;
        timestamp: number;
    };
}

/**
 * The persisted shape's version.
 *
 * 3 is the shape whose reducer messages carry `seq` and `files`, because the hot window now keeps
 * the state and derives the messages from it rather than storing both. A state of any other
 * version is ignored and the reducer starts fresh — the message rows are unaffected, so the only
 * loss is cross-request continuity for a tool call that was running across the upgrade.
 *
 * (2 is skipped on purpose: an earlier build on this device wrote that number with a different
 * message shape, and accepting it as this one would restore fields it never had.)
 */
export const SERIALIZER_SCHEMA_VERSION = 3;

// ---------------------------------------------------------------------------
// Serialization
// ---------------------------------------------------------------------------

export function serializeTracerState(state: TracerState): PersistedTracerState {
    return {
        taskTools: Array.from(state.taskTools.entries()),
        promptToTaskId: Array.from(state.promptToTaskId.entries()),
        uuidToSidechainId: Array.from(state.uuidToSidechainId.entries()),
        toolCallToMessageId: Array.from(state.toolCallToMessageId.entries()),
        orphanMessages: Array.from(state.orphanMessages.entries()),
        processedIds: Array.from(state.processedIds),
    };
}

export function serializeReducerState(state: ReducerState): PersistedReducerState {
    return {
        schemaVersion: SERIALIZER_SCHEMA_VERSION,
        toolIdToMessageId: Array.from(state.toolIdToMessageId.entries()),
        sidechainToolIdToMessageId: Array.from(state.sidechainToolIdToMessageId.entries()),
        permissions: Array.from(state.permissions.entries()),
        resolvedPermissionIds: Array.from(state.resolvedPermissionIds),
        localIds: Array.from(state.localIds.entries()),
        messageIds: Array.from(state.messageIds.entries()),
        messageLocalIds: Array.from(state.messageLocalIds.entries()),
        streamMessages: Array.from(state.streamMessages.entries()),
        compactionMessages: Array.from(state.compactionMessages.entries()),
        lastThinkingMessageId: state.lastThinkingMessageId,
        messages: Array.from(state.messages.entries()),
        sidechains: Array.from(state.sidechains.entries()),
        tracerState: serializeTracerState(state.tracerState),
        latestTodos: state.latestTodos,
        latestTasks: state.latestTasks,
        latestUsage: state.latestUsage,
    };
}

/**
 * The state that belongs to the messages a load would actually hand back.
 *
 * What is persisted is read on every open, as one string across the bridge — and it grew with the
 * session rather than with the window: three megabytes for a session whose window is sixty messages,
 * measured at 1.8s of the 1.9s an open cost. The entries for messages outside that window cannot be
 * used by anything that reads this back, because they describe messages that will not be there.
 *
 * So it is trimmed by message id, which is what these maps are keyed or valued on. The maps whose
 * keys mean something else (`permissions`, `sidechains`, `taskTools`) are small and are kept whole.
 */
export function trimReducerState(state: ReducerState, keepIds: Set<string>): ReducerState {
    type StateMessage = ReducerState['messages'] extends Map<string, infer M> ? M : never;
    const keep = new Set(keepIds);
    const keptRealIds = new Set<string>();
    for (const message of state.messages.values()) {
        if (keep.has(message.id) && message.realID) keptRealIds.add(message.realID);
    }
    // A kept tool message carries its sub-agent children inside `sidechains`, keyed by the parent
    // wire id. Those children are display messages too: keep their ids and wire/local identities so
    // a later streamed chunk, tool result or sidechain redelivery updates them instead of starting
    // a second bubble or losing the mapping.
    const sidechains = new Map<string, StateMessage[]>();
    const keepChain = (key: string): void => {
        if (sidechains.has(key)) return;
        const chain = state.sidechains.get(key);
        if (!chain) return;
        sidechains.set(key, chain);
        for (const message of chain) {
            keep.add(message.id);
            if (message.realID) {
                keptRealIds.add(message.realID);
                keepChain(message.realID);
            }
        }
    };
    for (const key of state.sidechains.keys()) {
        if (keep.has(key) || keptRealIds.has(key)) keepChain(key);
    }
    for (const message of state.messages.values()) {
        if (keep.has(message.id) && message.realID) keptRealIds.add(message.realID);
    }
    const isKeptId = (id: string): boolean => keep.has(id) || keptRealIds.has(id);
    const byValue = <K>(entries: Iterable<[K, string]>) => new Map([...entries].filter(([, messageId]) => isKeptId(messageId)));
    const byIdentity = (entries: Iterable<[string, string]>) => new Map([...entries].filter(([key, messageId]) =>
        isKeptId(messageId) || isKeptId(key)));
    return {
        ...state,
        sidechains,
        messages: new Map([...state.messages.entries()].filter(([id]) => keep.has(id))),
        messageIds: byIdentity(state.messageIds),
        localIds: byIdentity(state.localIds),
        messageLocalIds: byValue(state.messageLocalIds),
        streamMessages: byValue(state.streamMessages),
        compactionMessages: byValue(state.compactionMessages),
        toolIdToMessageId: byValue(state.toolIdToMessageId),
        sidechainToolIdToMessageId: byValue(state.sidechainToolIdToMessageId),
        tracerState: {
            ...state.tracerState,
            toolCallToMessageId: byValue(state.tracerState.toolCallToMessageId),
            orphanMessages: new Map([...state.tracerState.orphanMessages.entries()].filter(([id]) => isKeptId(id))),
            // Wire ids, like `messageIds` keys: filtering these by display id forgot every message
            // in the kept window and re-traced it on the next read.
            processedIds: new Set([...state.tracerState.processedIds].filter(isKeptId)),
        },
    };
}

/**
 * The identity of a window, without the window itself.
 *
 * Persisting a state that is too large used to mean persisting a *fresh* one, which forgot which
 * wire message each cached bubble came from; the next delivery of those messages then drew them
 * again (the duplicate bubbles seen after a cold load). The maps are what the reducer matches a
 * redelivery against, and they are tiny next to the messages they name, so the oversized state is
 * replaced by them rather than by nothing.
 */
export function identityOnlyReducerState(state: ReducerState): ReducerState {
    const empty = createReducer();
    empty.messageIds = new Map(state.messageIds);
    empty.localIds = new Map(state.localIds);
    empty.messageLocalIds = new Map(state.messageLocalIds);
    empty.streamMessages = new Map(state.streamMessages);
    empty.compactionMessages = new Map(state.compactionMessages);
    empty.toolIdToMessageId = new Map(state.toolIdToMessageId);
    empty.sidechainToolIdToMessageId = new Map(state.sidechainToolIdToMessageId);
    empty.tracerState = {
        ...empty.tracerState,
        taskTools: new Map(state.tracerState.taskTools),
        promptToTaskId: new Map(state.tracerState.promptToTaskId),
        uuidToSidechainId: new Map(state.tracerState.uuidToSidechainId),
        toolCallToMessageId: new Map(state.tracerState.toolCallToMessageId),
        processedIds: new Set(state.tracerState.processedIds),
    };
    return empty;
}

export function serializeReducerStateToJson(state: ReducerState): string {
    return JSON.stringify(serializeReducerState(state));
}

// ---------------------------------------------------------------------------
// Deserialization
// ---------------------------------------------------------------------------

export function deserializeTracerState(persisted: PersistedTracerState): TracerState {
    return {
        taskTools: new Map(persisted.taskTools),
        promptToTaskId: new Map(persisted.promptToTaskId),
        uuidToSidechainId: new Map(persisted.uuidToSidechainId),
        toolCallToMessageId: new Map(persisted.toolCallToMessageId),
        orphanMessages: new Map(persisted.orphanMessages),
        processedIds: new Set(persisted.processedIds),
    };
}

export function deserializeReducerState(persisted: PersistedReducerState): ReducerState {
    return {
        toolIdToMessageId: new Map(persisted.toolIdToMessageId),
        sidechainToolIdToMessageId: new Map(persisted.sidechainToolIdToMessageId),
        sidechainBufferedResults: new Map(), // transient — never persisted
        bufferedResults: new Map(), // transient — never persisted
        permissions: new Map(persisted.permissions),
        resolvedPermissionIds: new Set(persisted.resolvedPermissionIds ?? []),
        localIds: new Map(persisted.localIds),
        messageIds: new Map(persisted.messageIds),
        messageLocalIds: new Map(persisted.messageLocalIds ?? []),
        streamMessages: new Map(persisted.streamMessages ?? []),
        compactionMessages: new Map(persisted.compactionMessages ?? []),
        lastThinkingMessageId: persisted.lastThinkingMessageId,
        lastAgentTextMessageId: null, // always reset on restore — streaming state is transient
        messages: new Map(persisted.messages),
        sidechains: new Map(persisted.sidechains),
        tracerState: deserializeTracerState(persisted.tracerState),
        latestTodos: persisted.latestTodos,
        latestTasks: persisted.latestTasks,
        latestUsage: persisted.latestUsage,
    };
}

/**
 * Attempt to deserialize from JSON string. Returns null on any parse/schema error
 * so callers can fall back to a fresh reducer state.
 */
export function deserializeReducerStateFromJson(json: string): ReducerState | null {
    try {
        const raw = JSON.parse(json) as PersistedReducerState;
        if (raw.schemaVersion !== SERIALIZER_SCHEMA_VERSION) {
            return null;
        }
        return deserializeReducerState(raw);
    } catch {
        return null;
    }
}

/**
 * Convenience: deserialize or return a fresh reducer state (never throws).
 */
export function deserializeReducerStateOrCreate(json: string | null | undefined): ReducerState {
    if (!json) return createReducer();
    return deserializeReducerStateFromJson(json) ?? createReducer();
}
