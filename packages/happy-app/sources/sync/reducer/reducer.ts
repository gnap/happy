/**
 * Message Reducer for Real-time Sync System
 * 
 * This reducer is the core message processing engine that transforms raw messages from
 * the sync system into a structured, deduplicated message history. It handles complex
 * scenarios including tool permissions, sidechains, and message deduplication.
 * 
 * ## Core Responsibilities:
 * 
 * 1. **Message Deduplication**: Prevents duplicate messages using multiple tracking mechanisms:
 *    - localId tracking for user messages
 *    - messageId tracking for all messages
 *    - Permission ID tracking for tool permissions
 * 
 * 2. **Tool Permission Management**: Integrates with AgentState to handle tool permissions:
 *    - Creates placeholder messages for pending permission requests
 *    - Updates permission status (pending → approved/denied/canceled)
 *    - Matches incoming tool calls to approved permissions
 *    - Prioritizes tool calls over permissions when both exist
 * 
 * 3. **Tool Call Lifecycle**: Manages the complete lifecycle of tool calls:
 *    - Creation from permission requests or direct tool calls
 *    - Matching tool calls to existing permission messages
 *    - Processing tool results and updating states
 *    - Handling errors and completion states
 * 
 * 4. **Sidechain Processing**: Handles nested conversation branches (sidechains):
 *    - Identifies sidechain messages using the tracer
 *    - Stores sidechain messages separately
 *    - Links sidechains to their parent tool calls
 * 
 * ## Processing Phases:
 * 
 * The reducer processes messages in a specific order to ensure correct behavior:
 * 
 * **Phase 0: AgentState Permissions**
 *   - Processes pending and completed permission requests
 *   - Creates tool messages for permissions
 *   - Skips completed permissions if matching tool call (same name AND arguments) exists in incoming messages
 *   - Phase 2 will handle matching tool calls to existing permission messages
 * 
 * **Phase 0.5: Message-to-Event Conversion**
 *   - Parses messages to check if they should be converted to events
 *   - Converts matching messages to events immediately
 *   - Converted messages skip all subsequent processing phases
 *   - Supports user commands, tool results, and metadata-driven conversions
 * 
 * **Phase 1: User and Text Messages**
 *   - Processes user messages with deduplication
 *   - Processes agent text messages
 *   - Skips tool calls for later phases
 * 
 * **Phase 2: Tool Calls**
 *   - Processes incoming tool calls from agents
 *   - Matches to existing permission messages when possible
 *   - Creates new tool messages when no match exists
 *   - Prioritizes newest permission when multiple matches
 * 
 * **Phase 3: Tool Results**
 *   - Updates tool messages with results
 *   - Sets completion or error states
 *   - Updates completion timestamps
 * 
 * **Phase 4: Sidechains**
 *   - Processes sidechain messages separately
 *   - Stores in sidechain map linked to parent tool
 *   - Handles nested tool calls within sidechains
 * 
 * **Phase 5: Mode Switch Events**
 *   - Processes agent event messages
 *   - Handles mode changes and other events
 * 
 * ## Key Behaviors:
 * 
 * - **Idempotency**: Calling the reducer multiple times with the same data produces no duplicates
 * - **Priority Rules**: When both tool calls and permissions exist, tool calls take priority
 * - **Argument Matching**: Tool calls match to permissions based on both name AND arguments
 * - **Timestamp Preservation**: Original timestamps are preserved when matching tools to permissions
 * - **State Persistence**: The ReducerState maintains all mappings across calls
 * - **Message Immutability**: NEVER modify message timestamps or core properties after creation
 *   Messages can only have their tool state/result updated, never their creation metadata
 * - **Timestamp Preservation**: NEVER change a message's createdAt timestamp. The timestamp
 *   represents when the message was originally created and must be preserved throughout all
 *   processing phases. This is critical for maintaining correct message ordering.
 * 
 * ## Permission Matching Algorithm:
 * 
 * When a tool call arrives, the matching algorithm:
 * 1. Checks if the tool has already been processed (via toolIdToMessageId)
 * 2. Searches for approved permission messages with:
 *    - Same tool name
 *    - Matching arguments (deep equality)
 *    - Not already linked to another tool
 * 3. Prioritizes the newest matching permission
 * 4. Updates the permission message with tool execution details
 * 5. Falls back to creating a new tool message if no match
 * 
 * ## Data Flow:
 * 
 * Raw Messages → Normalizer → Reducer → Structured Messages
 *                              ↑
 *                         AgentState
 * 
 * The reducer receives:
 * - Normalized messages from the sync system
 * - Current AgentState with permission information
 * 
 * And produces:
 * - Structured Message objects for UI rendering
 * - Updated internal state for future processing
 */

import { Message, ToolCall } from "../typesMessage";
import { AgentEvent, NormalizedMessage, UsageData } from "../typesRaw";
import { createTracer, traceMessages, TracerState } from "./reducerTracer";
import { AgentState } from "../storageTypes";
import { MessageMeta } from "../typesMessageMeta";
import { parseMessageAsEvent } from "./messageToEvent";

type ReducerMessage = {
    id: string;
    realID: string | null;
    localId?: string | null;
    createdAt: number;
    role: 'user' | 'agent';
    /** Server-assigned seq — unique per message. Used for cache dedup. */
    seq?: number;
    text: string | null;
    isThinking?: boolean;
    /** Optimistic local user bubble not yet confirmed by a server/daemon echo. */
    pending?: boolean;
    event: AgentEvent | null;
    tool: ToolCall | null;
    /** The writer's `(site, n)` stamp, when the record carried one. Survives a cache round-trip. */
    writer?: { site: string; n: number };
    meta?: MessageMeta;
    files?: { name: string; size: number; mimeType: string; data: string; width?: number; height?: number }[];
    /** Turn-end usage rollup on a ready event, kept in reducer state/cache for trace totals. */
    usage?: UsageData;
}

type StoredPermission = {
    tool: string;
    arguments: any;
    createdAt: number;
    completedAt?: number;
    status: 'pending' | 'approved' | 'denied' | 'canceled';
    reason?: string;
    mode?: string;
    allowedTools?: string[];
    decision?: 'approved' | 'approved_for_session' | 'denied' | 'abort';
    updatedInput?: unknown;
};

export type ReducerState = {
    toolIdToMessageId: Map<string, string>; // toolId/permissionId -> messageId (since they're the same now)
    sidechainToolIdToMessageId: Map<string, string>; // toolId -> sidechain messageId (for dual tracking)
    sidechainBufferedResults: Map<string, { is_error: boolean; content: unknown; createdAt: number; permissions?: unknown }>; // tool_use_id -> buffered result (tool-result arrived before tool-call-start)
    bufferedResults: Map<string, { is_error: boolean; content: unknown; createdAt: number; permissions?: unknown }>; // same for main-chain
    permissions: Map<string, StoredPermission>; // Store permission details by ID for quick lookup
    /**
     * Tool-call ids whose permission the stream has already closed.
     *
     * `agentState.requests` is the server's list, and it only loses an id after the server
     * acknowledges the state update — so while the server socket is down it keeps listing
     * requests that were answered long ago, and every reader of it draws the session as still
     * waiting on the user. The `permission-result` envelope arrives on every channel as soon as
     * the CLI handles the answer; this holds those ids so that list can be read minus them. Only
     * ids the current agentState still lists are kept (pruned at the top of `reducer`).
     */
    resolvedPermissionIds: Set<string>;
    localIds: Map<string, string>;
    messageIds: Map<string, string>; // originalId -> internalId
    /**
     * localId -> internal message id for every message already drawn, whatever its role.
     *
     * The same message arrives over two channels with different wire ids but the same localId.
     * `localIds` is the optimistic user map; agent bubbles have no optimistic copy, so they need
     * their own memory to keep a LAN-then-server delivery from drawing the answer twice. Values
     * are internal ids, which is what lets the cache trim this map with the window.
     */
    messageLocalIds: Map<string, string>;
    /** Streamed block id -> internal message id, for chunks that update one assistant row. */
    streamMessages: Map<string, string>;
    /** Compaction id -> internal message id, so status updates replace one activity row. */
    compactionMessages: Map<string, string>;
    /** Last message id that was a thinking message; used to merge streaming thinking chunks into one bubble */
    lastThinkingMessageId: string | null;
    /** Last message id that was a regular agent text message; used to merge consecutive text chunks into one bubble */
    lastAgentTextMessageId: string | null;
    messages: Map<string, ReducerMessage>;
    sidechains: Map<string, ReducerMessage[]>;
    tracerState: TracerState; // Tracer state for sidechain processing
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
            blocks?: string[];
            blockedBy?: string[];
        }>;
        timestamp: number;
    };
    latestUsage?: {
        inputTokens: number;
        outputTokens: number;
        cacheCreation: number;
        cacheRead: number;
        /** Cache creation breakdown by TTL tier from Claude API. */
        cacheCreationBreakdown?: {
            ephemeral5m: number;
            ephemeral1h: number;
        };
        contextSize: number;
        contextWindowTokens?: number;
        /** Real provider-reported model from the assistant message (e.g. "claude-sonnet-5"). */
        model?: string;
        /**
         * Canonical `modelUsage` key from the result (e.g. "glm-5.3-mb"). Unlike `model`,
         * this is the configured/provider code the SDK init also named, so it is what a
         * session's init-vs-result comparison should use.
         */
        modelKey?: string;
        /** /contextUsage snapshot — accurate display value (from turn-end, not estimated). */
        contextPct?: number;
        contextModel?: string;
        contextBreakdown?: {
            systemPrompt: number;
            systemTools: number;
            customAgents: number;
            skills: number;
            messages: number;
            freeSpace: number;
        };
        contextFetchedAt?: number;
        timestamp: number;
    };
};

export function createReducer(): ReducerState {
    return {
        toolIdToMessageId: new Map(),
        sidechainToolIdToMessageId: new Map(),
        sidechainBufferedResults: new Map(),
        bufferedResults: new Map(),
        permissions: new Map(),
        resolvedPermissionIds: new Set(),
        messages: new Map(),
        localIds: new Map(),
        messageIds: new Map(),
        messageLocalIds: new Map(),
        streamMessages: new Map(),
        compactionMessages: new Map(),
        lastThinkingMessageId: null,
        lastAgentTextMessageId: null,
        sidechains: new Map(),
        tracerState: createTracer()
    }
};

const ENABLE_LOGGING = false;

function resetContextUsageAfterCompaction(state: ReducerState, timestamp: number) {
    state.latestUsage = {
        inputTokens: 0,
        outputTokens: 0,
        cacheCreation: 0,
        cacheRead: 0,
        contextSize: 0,
        contextWindowTokens: state.latestUsage?.contextWindowTokens,
        // Compaction replaces the context, not the provider model that produced it.
        model: state.latestUsage?.model,
        modelKey: state.latestUsage?.modelKey,
        timestamp,
    };
}

function streamKeyOf(msg: NormalizedMessage, isThinking: boolean): string | null {
    if (!msg.stream) return null;
    const scope = msg.isSidechain ? `s:${msg.subagent ?? ''}` : 'm';
    return `${scope}:${isThinking ? 't' : 'o'}:${msg.stream}`;
}

/** Append or replace one streamed text/thinking chunk in its single display message. */
function applyStreamChunk(
    existing: ReducerMessage,
    text: string,
    isThinking: boolean,
    reset: boolean,
): void {
    if (isThinking) {
        if (reset) {
            existing.text = text.length > 0 ? `*${text}*` : '**';
            return;
        }
        const previous = existing.text?.endsWith('*')
            ? existing.text.slice(0, -1)
            : (existing.text ?? '*');
        existing.text = `${previous}${text}*`;
        return;
    }
    existing.text = reset ? text : `${existing.text ?? ''}${text}`;
}

function newStreamText(isThinking: boolean, text: string): string {
    if (!isThinking) return text;
    return text.length > 0 ? `*${text}*` : '**';
}

export type ReducerResult = {
    messages: Message[];
    changed: Set<string>;
    todos?: Array<{
        content: string;
        status: 'pending' | 'in_progress' | 'completed';
        priority: 'high' | 'medium' | 'low';
        id: string;
    }>;
    tasks?: Array<{
        id: string;
        content: string;
        status: 'pending' | 'in_progress' | 'completed';
    }>;
    usage?: {
        inputTokens: number;
        outputTokens: number;
        cacheCreation: number;
        cacheRead: number;
        contextSize: number;
        contextWindowTokens?: number;
    };
    hasReadyEvent?: boolean;
};

/**
 * The tool input a completed permission describes.
 *
 * A completed AskUserQuestion no longer repeats its form in `arguments`: the permission response
 * — the answer — already carries `{ questions, answers }` in `updatedInput`, and both copies used
 * to travel in every agentState push. Readers that still need the form get it from there.
 */
function completedPermissionInput(completed: { arguments?: unknown; updatedInput?: unknown }): unknown {
    if (completed.arguments !== undefined && completed.arguments !== null) {
        return completed.arguments;
    }
    const updated = completed.updatedInput;
    if (updated && typeof updated === 'object' && Array.isArray((updated as Record<string, unknown>).questions)) {
        return { questions: (updated as Record<string, unknown>).questions };
    }
    return undefined;
}

export function reducer(state: ReducerState, messages: NormalizedMessage[], agentState?: AgentState | null): ReducerResult {
    if (ENABLE_LOGGING) {
        console.log(`[REDUCER] Called with ${messages.length} messages, agentState: ${agentState ? 'YES' : 'NO'}`);
        if (agentState?.requests) {
            console.log(`[REDUCER] AgentState has ${Object.keys(agentState.requests).length} pending requests`);
        }
        if (agentState?.completedRequests) {
            console.log(`[REDUCER] AgentState has ${Object.keys(agentState.completedRequests).length} completed requests`);
        }
    }

    // A state object can predate this map: the cache restores it as empty, but Fast Refresh keeps
    // the object the previous module built, which never had the field. One reducer call must not
    // throw and leave the conversation unapplied because of that.
    if (!state.messageLocalIds) {
        state.messageLocalIds = new Map();
    }

    // `resolvedPermissionIds` only exists to hide requests the server still lists after the
    // stream closed them. Once the server's own list drops an id, there is nothing left to hide;
    // deleting costs no re-render because it cannot change what a reader computes from the list.
    if (agentState?.requests) {
        for (const id of state.resolvedPermissionIds) {
            if (!agentState.requests[id]) {
                state.resolvedPermissionIds.delete(id);
            }
        }
    }

    let newMessages: Message[] = [];
    let changed: Set<string> = new Set();
    let hasReadyEvent = false;

    /** Settles an optimistic user bubble when the server/daemon echo for its localId arrives. */
    const settleUserEcho = (msg: NormalizedMessage): void => {
        if (!msg.localId) return;
        const existingId = state.localIds.get(msg.localId);
        if (existingId === undefined) return;
        state.messageIds.set(msg.id, existingId);
        const existing = state.messages.get(existingId);
        if (!existing) return;
        let settled = false;
        if (existing.pending) {
            existing.pending = false;
            settled = true;
        }
        if (msg.seq !== undefined && existing.seq === undefined) {
            existing.seq = msg.seq;
            settled = true;
        }
        if (msg.writer && !existing.writer) {
            existing.writer = msg.writer;
            settled = true;
        }
        if (settled) {
            changed.add(existingId);
        }
    };

    /**
     * The `(site, n)` stamp of every record in this batch, by its original id.
     *
     * The reducer keeps its own ids for messages it builds from several blocks, but `realID`
     * remembers the record each came from. Carrying the stamp onto the converted message is what
     * makes a missing counter visible to a reader that only sees the reduced list.
     */
    const writers = new Map<string, { site: string; n: number }>();
    for (const message of messages) {
        if (message.writer) {
            writers.set(message.id, message.writer);
        }
    }

    // First, trace all messages to identify sidechains
    const tracedMessages = traceMessages(state.tracerState, messages);

    // Separate sidechain and non-sidechain messages
    let nonSidechainMessages = tracedMessages.filter(msg => !msg.sidechainId);
    let sidechainMessages = tracedMessages.filter(msg => msg.sidechainId);

    // The same message can arrive over two channels: the daemon's log and the server's copy have
    // different wire ids but the same localId (the envelope the writer queued). Dedup by localId
    // for every role, not only user messages — an agent bubble has no optimistic copy to claim it,
    // so a LAN-then-server or server-then-LAN delivery used to draw the answer twice.
    //
    // Existing rows are the memory of what was already drawn; the set also covers duplicates
    // inside one batch, which the per-message id checks below cannot see until the first is
    // stored.
    const heldLocalIds = new Set<string>([...state.localIds.keys(), ...state.messageLocalIds.keys()]);
    for (const message of state.messages.values()) {
        if (!message.localId) continue;
        heldLocalIds.add(message.localId);
        if (!state.messageLocalIds.has(message.localId)) {
            state.messageLocalIds.set(message.localId, message.id);
        }
    }
    const dedupeByLocalId = (list: NormalizedMessage[]): NormalizedMessage[] => list.filter((msg) => {
        if (!msg.localId) return true;
        if (heldLocalIds.has(msg.localId)) {
            // The second copy still names a real wire id; record it so a later fetch that carries
            // only that id is ignored too.
            state.messageIds.set(msg.id, state.messageLocalIds.get(msg.localId) ?? state.localIds.get(msg.localId) ?? msg.id);
            if (msg.role === 'user') {
                settleUserEcho(msg);
            }
            return false;
        }
        heldLocalIds.add(msg.localId);
        return true;
    });
    nonSidechainMessages = dedupeByLocalId(nonSidechainMessages);
    sidechainMessages = dedupeByLocalId(sidechainMessages);

    //
    // Phase 0.5: Message-to-Event Conversion
    // Convert certain messages to events before normal processing
    //

    if (ENABLE_LOGGING) {
        console.log(`[REDUCER] Phase 0.5: Message-to-Event Conversion`);
    }

    const messagesToProcess: NormalizedMessage[] = [];
    const convertedEvents: { message: NormalizedMessage, event: AgentEvent }[] = [];

    for (const msg of nonSidechainMessages) {
        // Check if we've already processed this message
        if (msg.role === 'user' && msg.localId && state.localIds.has(msg.localId)) {
            // Register this server-assigned id so future fetches (e.g. GET API without localId)
            // are also deduplicated via messageIds, and settle the optimistic bubble.
            settleUserEcho(msg);
            continue;
        }
        if (state.messageIds.has(msg.id)) {
            continue;
        }

        // Turn-end keeps its place in the stream: the chat draws nothing for it,
        // but turn grouping needs the durable boundary (a user prompt after it
        // opens a new turn; one before it steers the open turn). It is stored
        // directly, so it never runs through the tool/text phases.
        if (msg.role === 'event' && (msg.content.type === 'ready' || msg.content.type === 'turn-start')) {
            const mid = allocateId();
            state.messages.set(mid, {
                id: mid,
                realID: msg.id,
                ...(msg.writer ? { writer: msg.writer } : {}),
                ...(msg.seq !== undefined ? { seq: msg.seq } : {}),
                role: 'agent',
                createdAt: msg.createdAt,
                event: msg.content,
                tool: null,
                text: null,
                meta: msg.meta,
                ...(msg.usage ? { usage: msg.usage } : {}),
            });
            state.messageIds.set(msg.id, mid);
            changed.add(mid);
            // A turn boundary ends any streaming text/thinking run. Without this a long streamed
            // reply reopened a new bubble after the merge window, and thinking after a tool call
            // appended to the bubble before it.
            state.lastThinkingMessageId = null;
            state.lastAgentTextMessageId = null;
            // A turn-start is a boundary for grouping, not a settled turn: only the turn-end
            // (`ready`) says the agent is done.
            if (msg.content.type === 'ready') {
                hasReadyEvent = true;
            }
            if (msg.usage) {
                processUsageData(state, msg.usage, msg.createdAt);
            }
            if (msg.contextUsage) {
                processContextUsageData(state, msg.contextUsage, msg.createdAt);
            }
            continue;
        }

        // Session protocol turn-start markers are lifecycle-only and should stay invisible.
        if (msg.role === 'event' && msg.content.type === 'message' && msg.content.message === 'Turn started') {
            state.messageIds.set(msg.id, msg.id);
            continue;
        }

        // Handle context reset events - reset state and let the message be shown
        if (msg.role === 'event' && msg.content.type === 'message' && msg.content.message === 'Context was reset') {
            // Reset todos/tasks to empty array and reset usage to zero
            state.latestTodos = {
                todos: [],
                timestamp: msg.createdAt
            };
            state.latestTasks = {
                tasks: [],
                timestamp: msg.createdAt
            };
            state.latestUsage = {
                inputTokens: 0,
                outputTokens: 0,
                cacheCreation: 0,
                cacheRead: 0,
                contextSize: 0,
                contextWindowTokens: state.latestUsage?.contextWindowTokens,
                // The reset clears the context numbers, not which model the provider was using.
                // Dropping it here made the header fall back to the session's configured model
                // until the next inference reported itself — a visible flicker mid-session.
                model: state.latestUsage?.model,
                modelKey: state.latestUsage?.modelKey,
                timestamp: msg.createdAt  // Use message timestamp to avoid blocking older usage data
            };
            // Don't continue - let the event be processed normally to create a message
        }

        // Handle compaction completed events - reset context but keep todos
        if (msg.role === 'event' && msg.content.type === 'message' && msg.content.message === 'Compaction completed') {
            // Reset usage/context to zero but keep todos unchanged
            resetContextUsageAfterCompaction(state, msg.createdAt);
            // Don't continue - let the event be processed normally to create a message
        }

        // Structured compaction lifecycle: each compactionId owns one activity row, and later
        // statuses update it in place. Completion clears context usage but keeps the provider model.
        if (msg.role === 'event' && msg.content.type === 'compaction') {
            const compaction = msg.content;
            const existingId = state.compactionMessages.get(compaction.compactionId);
            let mid: string;
            if (existingId !== undefined && state.messages.has(existingId)) {
                mid = existingId;
                const existing = state.messages.get(mid)!;
                existing.event = compaction;
                changed.add(mid);
            } else {
                if (existingId !== undefined) {
                    state.compactionMessages.delete(compaction.compactionId);
                }
                mid = allocateId();
                state.messages.set(mid, {
                    id: mid,
                    realID: msg.id,
                    ...(msg.writer ? { writer: msg.writer } : {}),
                    ...(msg.seq !== undefined ? { seq: msg.seq } : {}),
                    role: 'agent',
                    createdAt: msg.createdAt,
                    event: compaction,
                    tool: null,
                    text: null,
                    meta: msg.meta,
                });
                state.compactionMessages.set(compaction.compactionId, mid);
                changed.add(mid);
            }
            state.messageIds.set(msg.id, mid);
            if (compaction.status === 'completed') {
                resetContextUsageAfterCompaction(state, msg.createdAt);
            }
            continue;
        }

        // Process permission-request events — a tool call is now blocked waiting on the user.
        // Attaches pending state directly from the replayable message stream, so it is visible
        // on every channel that replicates the log, not only where agentState has arrived.
        if (msg.role === 'event' && msg.content.type === 'permission-request') {
            state.messageIds.set(msg.id, msg.id);
            const reqEv = msg.content;
            const messageId = state.toolIdToMessageId.get(reqEv.call);
            if (messageId) {
                const message = state.messages.get(messageId);
                if (message?.tool && !message.tool.permission) {
                    message.tool.permission = { id: reqEv.call, status: 'pending' };
                    changed.add(messageId);
                }
            } else {
                // Tool message not yet arrived — store the request for Phase 2.
                state.permissions.set(reqEv.call, {
                    tool: reqEv.tool,
                    arguments: reqEv.input ?? null,
                    createdAt: msg.createdAt,
                    status: 'pending',
                } satisfies StoredPermission);
            }
            continue;
        }

        // Process permission-result events — update tool message permission fields
        // directly from the replayable message stream, no visible message created.
        if (msg.role === 'event' && msg.content.type === 'permission-result') {
            state.messageIds.set(msg.id, msg.id);
            const permEv = msg.content;
            // Copy-on-write: the set is a selector's answer, and readers hear about the closure
            // through its identity changing.
            if (!state.resolvedPermissionIds.has(permEv.call)) {
                state.resolvedPermissionIds = new Set(state.resolvedPermissionIds).add(permEv.call);
            }
            const messageId = state.toolIdToMessageId.get(permEv.call);
            if (messageId) {
                const message = state.messages.get(messageId);
                if (message?.tool) {
                    if (!message.tool.permission) {
                        message.tool.permission = { id: permEv.call, status: 'pending' };
                    }
                    message.tool.permission.status = permEv.status;
                    if (permEv.decision) message.tool.permission.decision = permEv.decision;
                    if (permEv.mode) message.tool.permission.mode = permEv.mode;
                    if (permEv.allowedTools) message.tool.permission.allowedTools = permEv.allowedTools;
                    if (permEv.reason) message.tool.permission.reason = permEv.reason;
                    // Store the answer (updatedInput) as the tool result for replayability.
                    // For AskUserQuestion, this carries the user's selected options.
                    if (permEv.updatedInput) {
                        message.tool.result = permEv.updatedInput;
                    }
                    changed.add(messageId);
                }
            } else {
                // Tool message not yet arrived — store permission for Phase 2.
                state.permissions.set(permEv.call, {
                    tool: '',
                    arguments: null,
                    createdAt: msg.createdAt,
                    status: permEv.status,
                    decision: permEv.decision,
                    mode: permEv.mode,
                    allowedTools: permEv.allowedTools,
                    reason: permEv.reason,
                    updatedInput: permEv.updatedInput,
                } satisfies StoredPermission);
            }
            continue;
        }

        // Try to parse message as event
        const event = parseMessageAsEvent(msg);
        if (event) {
            if (ENABLE_LOGGING) {
                console.log(`[REDUCER] Converting message ${msg.id} to event:`, event);
            }
            convertedEvents.push({ message: msg, event });
            // Mark as processed to prevent duplication
            state.messageIds.set(msg.id, msg.id);
            if (msg.role === 'user' && msg.localId) {
                state.localIds.set(msg.localId, msg.id);
            }
        } else {
            messagesToProcess.push(msg);
        }
    }

    // Process converted events immediately
    for (const { message, event } of convertedEvents) {
        const mid = allocateId();
        state.messages.set(mid, {
            id: mid,
            realID: message.id,
            ...(message.writer ? { writer: message.writer } : {}),
            ...(message.seq !== undefined ? { seq: message.seq } : {}),
            role: 'agent',
            createdAt: message.createdAt,
            event: event,
            tool: null,
            text: null,
            meta: message.meta,
        });
        changed.add(mid);
    }

    // Update nonSidechainMessages to only include messages that weren't converted
    nonSidechainMessages = messagesToProcess;

    // Build a set of incoming tool IDs for quick lookup
    const incomingToolIds = new Set<string>();
    for (let msg of nonSidechainMessages) {
        if (msg.role === 'agent') {
            for (let c of msg.content) {
                if (c.type === 'tool-call') {
                    incomingToolIds.add(c.id);
                }
            }
        }
    }

    //
    // Phase 0: Process AgentState permissions
    //

    if (ENABLE_LOGGING) {
        console.log(`[REDUCER] Phase 0: Processing AgentState`);
    }
    if (agentState) {
        // Process pending permission requests
        if (agentState.requests) {
            for (const [permId, request] of Object.entries(agentState.requests)) {
                // Skip if this permission is also in completedRequests (completed takes precedence)
                if (agentState.completedRequests && agentState.completedRequests[permId]) {
                    continue;
                }

                // Check if we already have a message for this permission ID
                const existingMessageId = state.toolIdToMessageId.get(permId);
                if (existingMessageId) {
                    // Update existing tool message with permission info
                    const message = state.messages.get(existingMessageId);
                    if (message?.tool && !message.tool.permission) {
                        if (ENABLE_LOGGING) {
                            console.log(`[REDUCER] Updating existing tool ${permId} with permission`);
                        }
                        message.tool.permission = {
                            id: permId,
                            status: 'pending'
                        };
                        changed.add(existingMessageId);
                    }
                } else {
                    if (ENABLE_LOGGING) {
                        console.log(`[REDUCER] Creating new message for permission ${permId}`);
                    }

                    // Create a new tool message for the permission request
                    let mid = allocateId();
                    let toolCall: ToolCall = {
                        name: request.tool,
                        state: 'running' as const,
                        input: request.arguments,
                        createdAt: request.createdAt || Date.now(),
                        startedAt: null,
                        completedAt: null,
                        description: null,
                        result: undefined,
                        permission: {
                            id: permId,
                            status: 'pending'
                        }
                    };

                    state.messages.set(mid, {
                        id: mid,
                        realID: null,
                        role: 'agent',
                        createdAt: request.createdAt || Date.now(),
                        text: null,
                        tool: toolCall,
                        event: null,
                    });

                    // Store by permission ID (which will match tool ID)
                    state.toolIdToMessageId.set(permId, mid);

                    changed.add(mid);
                }

                // Store permission details for quick lookup
                state.permissions.set(permId, {
                    tool: request.tool,
                    arguments: request.arguments,
                    createdAt: request.createdAt || Date.now(),
                    status: 'pending'
                });
            }
        }

        // Process completed permission requests
        if (agentState.completedRequests) {
            for (const [permId, completed] of Object.entries(agentState.completedRequests)) {
                // Check if we have a message for this permission ID
                const messageId = state.toolIdToMessageId.get(permId);
                if (messageId) {
                    const message = state.messages.get(messageId);
                    if (message?.tool) {
                        // Apply updatedInput from completedRequests even when other
                        // skip conditions would otherwise drop it. For AskUserQuestion
                        // this is the structured answer ({ questions, answers }).
                        if (completed.updatedInput) {
                            message.tool.result = completed.updatedInput;
                            changed.add(messageId);
                        }

                        // Skip if tool has already started actual execution with approval
                        if (message.tool.startedAt && message.tool.permission?.status === 'approved') {
                            continue;
                        }

                        // Skip if permission already has date (came from tool result - preferred over agentState)
                        if (message.tool.permission?.date) {
                            continue;
                        }

                        // Check if we need to update ANY field
                        const needsUpdate = 
                            message.tool.permission?.status !== completed.status ||
                            message.tool.permission?.reason !== completed.reason ||
                            message.tool.permission?.mode !== completed.mode ||
                            message.tool.permission?.allowedTools !== completed.allowedTools ||
                            message.tool.permission?.decision !== completed.decision;

                        if (!needsUpdate) {
                            continue;
                        }

                        let hasChanged = false;

                        // Update permission status
                        if (!message.tool.permission) {
                            message.tool.permission = {
                                id: permId,
                                status: completed.status,
                                mode: completed.mode || undefined,
                                allowedTools: completed.allowedTools || undefined,
                                decision: completed.decision || undefined,
                                reason: completed.reason || undefined
                            };
                            hasChanged = true;
                        } else {
                            // Update all fields
                            message.tool.permission.status = completed.status;
                            message.tool.permission.mode = completed.mode || undefined;
                            message.tool.permission.allowedTools = completed.allowedTools || undefined;
                            message.tool.permission.decision = completed.decision || undefined;
                            if (completed.reason) {
                                message.tool.permission.reason = completed.reason;
                            }
                            hasChanged = true;
                        }

                        // Update tool state based on permission status.
                        // Approval means the tool is done from the App's
                        // perspective — the CLI received permission to proceed.
                        // For tools like AskUserQuestion the permission IS the
                        // answer; for Bash/Edit the tool-call-end will update
                        // the state again anyway.
                        if (completed.status === 'approved') {
                            // AskUserQuestion is done once the user answers — mark completed immediately.
                            // Other tools (shell, file edits, etc.) still need to execute after approval
                            // so they stay in 'running' until the SDK sends their result.
                            if (completed.tool === 'AskUserQuestion') {
                                if (message.tool.state !== 'completed' && message.tool.state !== 'error') {
                                    message.tool.state = 'completed';
                                    message.tool.completedAt = completed.completedAt || Date.now();
                                    if (completed.updatedInput) {
                                        message.tool.result = completed.updatedInput;
                                    }
                                    hasChanged = true;
                                }
                            } else if (message.tool.state !== 'completed' && message.tool.state !== 'error' && message.tool.state !== 'running') {
                                message.tool.state = 'running';
                                hasChanged = true;
                            }
                        } else {
                            // denied or canceled
                            if (message.tool.state !== 'error' && message.tool.state !== 'completed') {
                                message.tool.state = 'error';
                                message.tool.completedAt = completed.completedAt || Date.now();
                                if (!message.tool.result && completed.reason) {
                                    message.tool.result = { error: completed.reason };
                                }
                                hasChanged = true;
                            }
                        }

                        // Update stored permission
                        state.permissions.set(permId, {
                            tool: completed.tool,
                            arguments: completedPermissionInput(completed),
                            createdAt: completed.createdAt || Date.now(),
                            completedAt: completed.completedAt || undefined,
                            status: completed.status,
                            reason: completed.reason || undefined,
                            mode: completed.mode || undefined,
                            allowedTools: completed.allowedTools || undefined,
                            decision: completed.decision || undefined
                        });

                        if (hasChanged) {
                            changed.add(messageId);
                        }
                    }
                } else {
                    // No existing message - check if tool ID is in incoming messages
                    if (incomingToolIds.has(permId)) {
                        if (ENABLE_LOGGING) {
                            console.log(`[REDUCER] Storing permission ${permId} for incoming tool`);
                        }
                        // Store permission for when tool arrives in Phase 2
                        state.permissions.set(permId, {
                            tool: completed.tool,
                            arguments: completedPermissionInput(completed),
                            createdAt: completed.createdAt || Date.now(),
                            completedAt: completed.completedAt || undefined,
                            status: completed.status,
                            reason: completed.reason || undefined,
                            updatedInput: completed.updatedInput,
                        });
                        continue;
                    }

                    // Skip if already processed as pending
                    if (agentState.requests && agentState.requests[permId]) {
                        continue;
                    }

                    // Create a new message for completed permission without tool
                    let mid = allocateId();
                    let toolCall: ToolCall = {
                        name: completed.tool,
                        state: completed.status === 'approved' ? 'completed' : 'error',
                        input: completedPermissionInput(completed),
                        createdAt: completed.createdAt || Date.now(),
                        startedAt: null,
                        completedAt: completed.completedAt || Date.now(),
                        description: null,
                        result: completed.updatedInput
                            ? completed.updatedInput
                            : completed.status === 'approved'
                                ? 'Approved'
                                : (completed.reason ? { error: completed.reason } : undefined),
                        permission: {
                            id: permId,
                            status: completed.status,
                            reason: completed.reason || undefined,
                            mode: completed.mode || undefined,
                            allowedTools: completed.allowedTools || undefined,
                            decision: completed.decision || undefined
                        }
                    };

                    state.messages.set(mid, {
                        id: mid,
                        realID: null,
                        role: 'agent',
                        createdAt: completed.createdAt || Date.now(),
                        text: null,
                        tool: toolCall,
                        event: null,
                    });

                    state.toolIdToMessageId.set(permId, mid);

                    // Store permission details
                    state.permissions.set(permId, {
                        tool: completed.tool,
                        arguments: completedPermissionInput(completed),
                        createdAt: completed.createdAt || Date.now(),
                        completedAt: completed.completedAt || undefined,
                        status: completed.status,
                        reason: completed.reason || undefined,
                        mode: completed.mode || undefined,
                        allowedTools: completed.allowedTools || undefined,
                        decision: completed.decision || undefined,
                        updatedInput: completed.updatedInput,
                    });

                    changed.add(mid);
                }
            }
        }
    }

    //
    // Phase 1: Process non-sidechain user messages and text messages
    // 

    for (let msg of nonSidechainMessages) {
        if (msg.role === 'user') {
            // Check if we've seen this localId before
            if (msg.localId && state.localIds.has(msg.localId)) {
                settleUserEcho(msg);
                continue;
            }
            // Check if we've seen this message ID before
            if (state.messageIds.has(msg.id)) {
                continue;
            }
            // If this localId already maps to an existing message (optimistic insert),
            // skip creating a duplicate. The existing message preserves file attachments
            // that the echo may not include.
            if (msg.localId && state.localIds.has(msg.localId)) {
                continue;
            }

            // Create a new message
            let mid = allocateId();
            const userText = msg.content.type === 'content'
                ? (msg.content.blocks.find((b): b is { type: 'text'; text: string } => b.type === 'text')?.text ?? '')
                : msg.content.text;
            const userFiles = msg.content.type === 'content'
                ? (msg.content.blocks.filter((b): b is { type: 'file'; name: string; size: number; mimeType: string; data: string; width?: number; height?: number } => b.type === 'file').map(f => ({
                    name: f.name,
                    size: f.size,
                    mimeType: f.mimeType,
                    data: f.data,
                    width: f.width as number | undefined,
                    height: f.height as number | undefined,
                })))
                : undefined;
            state.messages.set(mid, {
                id: mid,
                realID: msg.id,
                ...(msg.writer ? { writer: msg.writer } : {}),
                ...(msg.seq !== undefined ? { seq: msg.seq } : {}),
                localId: msg.localId ?? null,
                role: 'user',
                createdAt: msg.createdAt,
                text: userText,
                tool: null,
                event: null,
                meta: msg.meta,
                files: userFiles,
                ...(msg.localId && msg.id === msg.localId ? { pending: true } : {}),
            });

            // Track both localId and messageId
            if (msg.localId) {
                state.localIds.set(msg.localId, mid);
            }
            state.messageIds.set(msg.id, mid);
            state.lastThinkingMessageId = null; // user message ends any streaming thinking
            state.lastAgentTextMessageId = null; // user message ends any streaming text

            changed.add(mid);
        } else if (msg.role === 'agent') {
            // Check if we've seen this agent message before
            if (state.messageIds.has(msg.id)) {
                continue;
            }

            // Process usage data if present (turn-end carries both usage + contextUsage)
            if (msg.usage) {
                processUsageData(state, msg.usage, msg.createdAt);
            }
            if (msg.contextUsage) {
                processContextUsageData(state, msg.contextUsage, msg.createdAt);
            }

            // Process text and thinking content (tool calls handled in Phase 2). Consecutive
            // chunks of the same stream merge into one bubble; the pointers reset at every
            // boundary that ends a run (user prompt, tool call, thinking/text switch, turn
            // start/end), so a long-running stream is never split by an arbitrary time window.
            for (let c of msg.content) {
                if (c.type === 'tool-call') {
                    // A tool call interrupts text streaming — next text should be a new bubble
                    state.lastAgentTextMessageId = null;
                    state.lastThinkingMessageId = null;
                    continue;
                }
                if (c.type === 'text' || c.type === 'thinking') {
                    const isThinking = c.type === 'thinking';
                    const streamText = isThinking ? c.thinking : c.text;
                    const streamKey = streamKeyOf(msg, isThinking);
                    if (streamKey !== null) {
                        const existingStreamId = state.streamMessages.get(streamKey);
                        if (existingStreamId !== undefined) {
                            const existing = state.messages.get(existingStreamId);
                            if (existing) {
                                applyStreamChunk(existing, streamText, isThinking, msg.reset === true);
                                state.messageIds.set(msg.id, existingStreamId);
                                changed.add(existingStreamId);
                                if (isThinking) {
                                    state.lastThinkingMessageId = existingStreamId;
                                    state.lastAgentTextMessageId = null;
                                } else {
                                    state.lastThinkingMessageId = null;
                                    state.lastAgentTextMessageId = existingStreamId;
                                }
                                continue;
                            }
                            state.streamMessages.delete(streamKey);
                        }
                        if (msg.reset === true && streamText.length === 0) {
                            continue;
                        }
                        let streamMid = allocateId();
                        state.messages.set(streamMid, {
                            id: streamMid,
                            realID: msg.id,
                            ...(msg.writer ? { writer: msg.writer } : {}),
                            ...(msg.seq !== undefined ? { seq: msg.seq } : {}),
                            role: 'agent',
                            createdAt: msg.createdAt,
                            text: newStreamText(isThinking, streamText),
                            isThinking,
                            tool: null,
                            event: null,
                            meta: msg.meta,
                        });
                        state.streamMessages.set(streamKey, streamMid);
                        if (isThinking) {
                            state.lastThinkingMessageId = streamMid;
                            state.lastAgentTextMessageId = null;
                        } else {
                            state.lastThinkingMessageId = null;
                            state.lastAgentTextMessageId = streamMid;
                        }
                        state.messageIds.set(msg.id, streamMid);
                        changed.add(streamMid);
                        continue;
                    }
                    if (isThinking && state.lastThinkingMessageId !== null) {
                        // Merge streaming thinking into the same message (avoid one bubble per token)
                        const existing = state.messages.get(state.lastThinkingMessageId);
                        if (existing?.isThinking && existing.text !== null && msg.id !== existing.realID) {
                            const prev = existing.text.endsWith('*') ? existing.text.slice(0, -1) : existing.text;
                            existing.text = prev + c.thinking + '*';
                            state.messageIds.set(msg.id, state.lastThinkingMessageId);
                            changed.add(state.lastThinkingMessageId);
                            continue;
                        }
                        // Outside window or no existing -> fall through to create new
                    }
                    if (!isThinking) {
                        state.lastThinkingMessageId = null;
                        // Merge consecutive regular text chunks into the same bubble
                        if (state.lastAgentTextMessageId !== null) {
                            const existing = state.messages.get(state.lastAgentTextMessageId);
                            if (existing && !existing.isThinking && existing.text !== null && msg.id !== existing.realID) {
                                // Direct concatenation: the CLI preserves trailing newlines in each
                                // flush chunk, so the original line-break structure is maintained
                                // without adding spurious newlines between chunks.
                                existing.text = existing.text + c.text;
                                state.messageIds.set(msg.id, state.lastAgentTextMessageId);
                                changed.add(state.lastAgentTextMessageId);
                                continue;
                            }
                        }
                        state.lastAgentTextMessageId = null;
                    } else {
                        // Thinking chunk resets regular text merge
                        state.lastAgentTextMessageId = null;
                    }
                    let mid = allocateId();
                    state.messages.set(mid, {
                        id: mid,
                        realID: msg.id,
                        ...(msg.writer ? { writer: msg.writer } : {}),
                        ...(msg.seq !== undefined ? { seq: msg.seq } : {}),
                        role: 'agent',
                        createdAt: msg.createdAt,
                        text: isThinking ? `*${c.thinking}*` : c.text,
                        isThinking,
                        tool: null,
                        event: null,
                        meta: msg.meta,
                    });
                    if (isThinking) {
                        state.lastThinkingMessageId = mid;
                    } else {
                        state.lastAgentTextMessageId = mid;
                    }
                    state.messageIds.set(msg.id, mid);
                    changed.add(mid);
                }
            }
        }
    }

    //
    // Phase 2: Process non-sidechain tool calls
    //

    if (ENABLE_LOGGING) {
        console.log(`[REDUCER] Phase 2: Processing tool calls`);
    }
    for (let msg of nonSidechainMessages) {
        if (msg.role === 'agent') {
            for (let c of msg.content) {
                if (c.type === 'tool-call') {
                    // Direct lookup by tool ID (since permission ID = tool ID now)
                    const existingMessageId = state.toolIdToMessageId.get(c.id);

                    if (existingMessageId) {
                        if (ENABLE_LOGGING) {
                            console.log(`[REDUCER] Found existing message for tool ${c.id}`);
                        }
                        // Update existing message with tool execution details
                        const message = state.messages.get(existingMessageId);
                        if (message?.tool) {
                            message.realID = msg.id;
                            if (c.description !== null) {
                                message.tool.description = c.description;
                            }
                            if (c.title) {
                                message.tool.title = c.title;
                            }
                            message.tool.startedAt = msg.createdAt;
                            // If permission was approved and shown as completed (no tool), now it's running
                            if (message.tool.permission?.status === 'approved' && message.tool.state === 'completed') {
                                message.tool.state = 'running';
                                message.tool.completedAt = null;
                                message.tool.result = undefined;
                            }
                            changed.add(existingMessageId);

                            // Track TodoWrite tool inputs when updating existing messages
                            if (message.tool.name === 'TodoWrite' && message.tool.state === 'running' && message.tool.input?.todos) {
                                if (!state.latestTodos || message.tool.createdAt > state.latestTodos.timestamp) {
                                    state.latestTodos = {
                                        todos: message.tool.input.todos,
                                        timestamp: message.tool.createdAt
                                    };
                                }
                            }

                            // Track TaskCreate/TaskUpdate for task list
                            if ((message.tool.name === 'TaskCreate' || message.tool.name === 'TaskUpdate' || message.tool.name === 'TaskGet')) {
                                trackTaskFromToolInput(state, message.tool.name, message.tool.input, message.tool.createdAt);
                            }
                        }
                    } else {
                        if (ENABLE_LOGGING) {
                            console.log(`[REDUCER] Creating new message for tool ${c.id}`);
                        }
                        // Check if there's a stored permission for this tool
                        const permission = state.permissions.get(c.id);

                        let toolCall: ToolCall = {
                            name: c.name,
                            callId: c.id,
                            lazyContent: c.lazyContent,
                            state: 'running' as const,
                            input: permission ? permission.arguments : c.input,  // Use permission args if available
                            createdAt: permission ? permission.createdAt : msg.createdAt,  // Use permission timestamp if available
                            startedAt: msg.createdAt,
                            completedAt: null,
                            title: c.title ?? null,
                            description: c.description,
                            result: undefined,
                        };

                        // Add permission info if found
                        if (permission) {
                            if (ENABLE_LOGGING) {
                                console.log(`[REDUCER] Found stored permission for tool ${c.id}`);
                            }
                            toolCall.permission = {
                                id: c.id,
                                status: permission.status,
                                reason: permission.reason,
                                mode: permission.mode,
                                allowedTools: permission.allowedTools,
                                decision: permission.decision
                            };

                            // A pending approval leaves the call running; only a decided denial ends it.
                            if (permission.status !== 'approved' && permission.status !== 'pending') {
                                toolCall.state = 'error';
                                toolCall.completedAt = permission.completedAt || msg.createdAt;
                                if (permission.reason) {
                                    toolCall.result = { error: permission.reason };
                                }
                            }
                            // Apply permission's updatedInput as tool result (e.g. AskUserQuestion answers).
                            if (permission.updatedInput) {
                                toolCall.result = permission.updatedInput;
                            }
                        }

                        let mid = allocateId();
                        state.messages.set(mid, {
                            id: mid,
                            realID: msg.id,
                            ...(msg.writer ? { writer: msg.writer } : {}),
                            ...(msg.seq !== undefined ? { seq: msg.seq } : {}),
                            role: 'agent',
                            createdAt: msg.createdAt,
                            text: null,
                            tool: toolCall,
                            event: null,
                            meta: msg.meta,
                        });

                        state.toolIdToMessageId.set(c.id, mid);
                        changed.add(mid);

                        // Replay buffered tool-result that arrived before this tool-call-start
                        const bufferedResult = state.bufferedResults.get(c.id);
                        if (bufferedResult) {
                            state.bufferedResults.delete(c.id);
                            // Check isIntermediate before marking completed — Workflow/Agent/Monitor
                            // emit intermediate results (async_launched, task_started, task_progress)
                            // before the final task_notification.
                            let bufContent: unknown = bufferedResult.content;
                            if (typeof bufContent === 'string') {
                                try { bufContent = JSON.parse(bufContent); } catch {}
                            }
                            const bufIsIntermediate = bufContent && typeof bufContent === 'object'
                                && !Array.isArray(bufContent)
                                && ((bufContent as any).status === 'async_launched'
                                    || (bufContent as any).status === 'remote_launched'
                                    || (bufContent as any).task_started !== undefined
                                    || (bufContent as any).task_progress !== undefined);
                            if (!bufIsIntermediate) {
                                toolCall.state = bufferedResult.is_error ? 'error' : 'completed';
                                toolCall.completedAt = bufferedResult.createdAt;
                            }
                            toolCall.result = bufferedResult.content;
                        }

                        // Track TodoWrite tool inputs
                        if (toolCall.name === 'TodoWrite' && toolCall.state === 'running' && toolCall.input?.todos) {
                            if (!state.latestTodos || toolCall.createdAt > state.latestTodos.timestamp) {
                                state.latestTodos = {
                                    todos: toolCall.input.todos,
                                    timestamp: toolCall.createdAt
                                };
                            }
                        }

                        // Track TaskCreate/TaskUpdate for task list
                        if (toolCall.name === 'TaskCreate' || toolCall.name === 'TaskUpdate' || toolCall.name === 'TaskGet') {
                            trackTaskFromToolInput(state, toolCall.name, toolCall.input, toolCall.createdAt);
                        }
                    }
                }
            }
        }
    }

    //
    // Phase 3: Process non-sidechain tool results
    //

    for (let msg of nonSidechainMessages) {
        if (msg.role === 'agent') {
            for (let c of msg.content) {
                if (c.type === 'tool-result') {
                    // Find the message containing this tool
                    let messageId = state.toolIdToMessageId.get(c.tool_use_id);
                    if (!messageId) {
                        // Tool-call-start hasn't arrived yet — buffer and replay when it does
                        state.bufferedResults.set(c.tool_use_id, {
                            is_error: c.is_error,
                            content: c.content,
                            createdAt: msg.createdAt,
                        });
                        continue;
                    }

                    let message = state.messages.get(messageId);
                    if (!message || !message.tool) {
                        continue;
                    }

                    if (message.tool.state !== 'running') {
                        continue;
                    }

                    // Workflow, Agent, Monitor emit multiple tool-call-end events:
                    // (1) async_launched — task was queued
                    // (2) task_started/task_progress — intermediate progress
                    // (3) task_notification — final result.
                    // Keep state = 'running' after (1) and (2) so the final result isn't skipped.
                    //
                    // The first tool-call-end may carry a JSON-stringified result
                    // (e.g. '{"status":"async_launched","task_id":"1"}'), not a parsed
                    // object. Extract the effective content before checking isIntermediate.
                    let effectiveContent: unknown = c.content;
                    if (typeof effectiveContent === 'string') {
                        try { effectiveContent = JSON.parse(effectiveContent); } catch {}
                    }
                    const isIntermediate = effectiveContent && typeof effectiveContent === 'object'
                        && !Array.isArray(effectiveContent)
                        && ((effectiveContent as any).status === 'async_launched'
                            || (effectiveContent as any).status === 'remote_launched'
                            || (effectiveContent as any).task_started !== undefined
                            || (effectiveContent as any).task_progress !== undefined);

                    if (!isIntermediate) {
                        message.tool.state = c.is_error ? 'error' : 'completed';
                        message.tool.completedAt = msg.createdAt;
                    }

                    // For AskUserQuestion, the SDK's tool_result is a text summary string
                    // ("Your questions have been answered..."), not structured answers.
                    // Keep the structured result from permission-result / completedRequests
                    // if already set (it contains { questions, answers }).
                    if (message.tool.name !== 'AskUserQuestion' || !message.tool.result) {
                        message.tool.result = c.content;
                    }

                    // TodoWrite result carries the authoritative list (including completed); session list counts from this
                    if (message.tool.name === 'TodoWrite' && !c.is_error && c.content?.newTodos && Array.isArray(c.content.newTodos)) {
                        if (!state.latestTodos || msg.createdAt >= state.latestTodos.timestamp) {
                            state.latestTodos = {
                                todos: c.content.newTodos,
                                timestamp: msg.createdAt
                            };
                        }
                    }

                    // TaskCreate result: parse task ID and subject from result
                    if (message.tool.name === 'TaskCreate' && !c.is_error && typeof c.content === 'string') {
                        let taskId: string | undefined;
                        let subject: string | undefined;
                        // Try SDK JSON format first: {"task":{"id":"1","subject":"..."}}
                        try {
                            const parsed = JSON.parse(c.content);
                            if (parsed?.task?.id && typeof parsed.task.id === 'string') {
                                taskId = parsed.task.id;
                                subject = parsed.task.subject || '';
                            }
                        } catch {}
                        // Fallback: interactive mode text "Task #N created successfully: ..."
                        if (!taskId) {
                            const m = c.content.match(/^Task #(\d+) created successfully:\s*(.+)/);
                            if (m) {
                                taskId = m[1];
                                subject = m[2];
                            }
                        }
                        if (taskId) {
                            if (!state.latestTasks || msg.createdAt > state.latestTasks.timestamp) {
                                const existing = state.latestTasks?.tasks ?? [];
                                const idx = existing.findIndex(t => t.id === taskId);
                                if (idx >= 0) {
                                    const updated = [...existing];
                                    updated[idx] = { ...updated[idx], content: subject || '' };
                                    state.latestTasks = { tasks: updated, timestamp: msg.createdAt };
                                } else {
                                    state.latestTasks = {
                                        tasks: [...existing, { id: taskId, content: subject || '', status: 'pending' }],
                                        timestamp: msg.createdAt,
                                    };
                                }
                            }
                        }
                    }

                    // TaskGet result: parse status and dependency info.
                    // Result shape: {"task":{"id":"1","status":"completed","blocks":["2"],"blockedBy":[]}}
                    if (message.tool.name === 'TaskGet' && !c.is_error && typeof c.content === 'string') {
                        try {
                            const parsed = JSON.parse(c.content);
                            if (parsed?.task?.id && typeof parsed.task.id === 'string') {
                                const gtid = parsed.task.id;
                                const gstatus = parsed.task.status as string | undefined;
                                const gblocks = Array.isArray(parsed.task.blocks) ? (parsed.task.blocks as string[]) : undefined;
                                const gblockedBy = Array.isArray(parsed.task.blockedBy) ? (parsed.task.blockedBy as string[]) : undefined;
                                if (state.latestTasks && msg.createdAt >= state.latestTasks.timestamp) {
                                    const existing = state.latestTasks.tasks;
                                    const idx = existing.findIndex(t => t.id === gtid);
                                    const patch: Record<string, unknown> = {};
                                    if (gstatus && ['pending', 'in_progress', 'completed'].includes(gstatus)) patch.status = gstatus;
                                    if (gblocks) patch.blocks = gblocks;
                                    if (gblockedBy) patch.blockedBy = gblockedBy;
                                    if (Object.keys(patch).length > 0) {
                                        if (idx >= 0) {
                                            const updated = [...existing];
                                            updated[idx] = { ...updated[idx], ...patch };
                                            state.latestTasks = { tasks: updated, timestamp: msg.createdAt };
                                        } else {
                                            state.latestTasks = { tasks: [...existing, { id: gtid, content: gtid, status: (patch.status as any) ?? 'pending', ...patch }], timestamp: msg.createdAt };
                                        }
                                    }
                                }
                            }
                        } catch {}
                    }

                    // TaskList result: full-sync task list from the SDK.
                    // Result shape: {"tasks":[{"id":"1","subject":"Fix","status":"in_progress","blockedBy":[]}, ...]}
                    if (message.tool.name === 'TaskList' && !c.is_error && typeof c.content === 'string') {
                        try {
                            const parsed = JSON.parse(c.content);
                            if (Array.isArray(parsed?.tasks) && state.latestTasks && msg.createdAt >= state.latestTasks.timestamp) {
                                const incoming: Array<{ id: string; content: string; status: 'pending' | 'in_progress' | 'completed'; blocks?: string[]; blockedBy?: string[] }> = [];
                                for (const t of parsed.tasks) {
                                    if (t?.id && typeof t.id === 'string') {
                                        incoming.push({
                                            id: t.id,
                                            content: t.subject || t.id,
                                            status: ['pending', 'in_progress', 'completed'].includes(t.status) ? t.status : 'pending',
                                            blocks: Array.isArray(t.blocks) ? t.blocks : undefined,
                                            blockedBy: Array.isArray(t.blockedBy) ? t.blockedBy : undefined,
                                        });
                                    }
                                }
                                if (incoming.length > 0) {
                                    state.latestTasks = { tasks: incoming, timestamp: msg.createdAt };
                                }
                            }
                        } catch {}
                    }

                    // Update permission data if provided by backend
                    if (c.permissions) {
                        // Merge with existing permission to preserve decision field from agentState
                        if (message.tool.permission) {
                            // Preserve existing decision if not provided in tool result
                            const existingDecision = message.tool.permission.decision;
                            message.tool.permission = {
                                ...message.tool.permission,
                                id: c.tool_use_id,
                                status: c.permissions.result === 'approved' ? 'approved' : 'denied',
                                date: c.permissions.date,
                                mode: c.permissions.mode,
                                allowedTools: c.permissions.allowedTools,
                                decision: c.permissions.decision || existingDecision
                            };
                        } else {
                            message.tool.permission = {
                                id: c.tool_use_id,
                                status: c.permissions.result === 'approved' ? 'approved' : 'denied',
                                date: c.permissions.date,
                                mode: c.permissions.mode,
                                allowedTools: c.permissions.allowedTools,
                                decision: c.permissions.decision
                            };
                        }
                    }

                    changed.add(messageId);
                }
            }
        }
    }

    //
    // Phase 4: Process sidechains and store them in state
    //

    // For each sidechain message, store it in the state and mark the Task as changed
    for (const msg of sidechainMessages) {
        if (!msg.sidechainId) continue;

        // Skip if we already processed this message
        if (state.messageIds.has(msg.id)) continue;

        // Mark as processed
        state.messageIds.set(msg.id, msg.id);

        // Get or create the sidechain array for this Task
        const existingSidechain = state.sidechains.get(msg.sidechainId) || [];

        // Process and add new sidechain messages
        if (msg.role === 'agent' && msg.content[0]?.type === 'sidechain') {
            // This is the sidechain root - create a user message for the Agent's children only
            let mid = allocateId();
            let userMsg: ReducerMessage = {
                id: mid,
                realID: msg.id,
                ...(msg.writer ? { writer: msg.writer } : {}),
                ...(msg.seq !== undefined ? { seq: msg.seq } : {}),
                role: 'user',
                createdAt: msg.createdAt,
                text: msg.content[0].prompt,
                tool: null,
                event: null,
                meta: msg.meta,
            };
            state.messages.set(mid, userMsg);
            existingSidechain.push(userMsg);
        } else if (msg.role === 'agent') {
            // Process agent content in sidechain
            for (let c of msg.content) {
                if (c.type === 'text' || c.type === 'thinking') {
                    const isThinking = c.type === 'thinking';
                    const streamText = isThinking ? c.thinking : c.text;
                    const streamKey = streamKeyOf(msg, isThinking);
                    if (streamKey !== null) {
                        const existingStreamId = state.streamMessages.get(streamKey);
                        if (existingStreamId !== undefined) {
                            const existingMsg = existingSidechain.find((m) => m.id === existingStreamId)
                                ?? state.messages.get(existingStreamId);
                            if (existingMsg) {
                                applyStreamChunk(existingMsg, streamText, isThinking, msg.reset === true);
                                const mapped = state.messages.get(existingStreamId);
                                if (mapped && mapped !== existingMsg) {
                                    mapped.text = existingMsg.text;
                                }
                                state.messageIds.set(msg.id, existingStreamId);
                                changed.add(existingStreamId);
                                continue;
                            }
                            state.streamMessages.delete(streamKey);
                        }
                        if (msg.reset === true && streamText.length === 0) {
                            continue;
                        }
                    }
                    let mid = allocateId();
                    let textMsg: ReducerMessage = {
                        id: mid,
                        realID: msg.id,
                        ...(msg.writer ? { writer: msg.writer } : {}),
                        ...(msg.seq !== undefined ? { seq: msg.seq } : {}),
                        role: 'agent',
                        createdAt: msg.createdAt,
                        text: newStreamText(isThinking, streamText),
                        isThinking,
                        tool: null,
                        event: null,
                        meta: msg.meta,
                    };
                    state.messages.set(mid, textMsg);
                    existingSidechain.push(textMsg);
                    if (streamKey !== null) {
                        state.streamMessages.set(streamKey, mid);
                    }
                } else if (c.type === 'tool-call') {
                    // Check if there's already a permission message for this tool
                    const existingPermissionMessageId = state.toolIdToMessageId.get(c.id);

                    let mid = allocateId();
                    let toolCall: ToolCall = {
                        name: c.name,
                        state: 'running' as const,
                        input: c.input,
                        createdAt: msg.createdAt,
                        startedAt: null,
                        completedAt: null,
                        description: c.description,
                        result: undefined
                    };

                    // If there's a permission message, copy its permission info
                    if (existingPermissionMessageId) {
                        const permissionMessage = state.messages.get(existingPermissionMessageId);
                        if (permissionMessage?.tool?.permission) {
                            toolCall.permission = { ...permissionMessage.tool.permission };
                            // Update the permission message to show it's running
                            if (permissionMessage.tool.state !== 'completed' && permissionMessage.tool.state !== 'error') {
                                permissionMessage.tool.state = 'running';
                                permissionMessage.tool.startedAt = msg.createdAt;
                                permissionMessage.tool.description = c.description;
                                changed.add(existingPermissionMessageId);
                            }
                        }
                    }

                    let toolMsg: ReducerMessage = {
                        id: mid,
                        realID: msg.id,
                        ...(msg.writer ? { writer: msg.writer } : {}),
                        ...(msg.seq !== undefined ? { seq: msg.seq } : {}),
                        role: 'agent',
                        createdAt: msg.createdAt,
                        text: null,
                        tool: toolCall,
                        event: null,
                        meta: msg.meta,
                    };
                    state.messages.set(mid, toolMsg);
                    existingSidechain.push(toolMsg);

                    // Map sidechain tool separately to avoid overwriting permission mapping
                    state.sidechainToolIdToMessageId.set(c.id, mid);

                    // Replay buffered tool-result that arrived before this tool-call-start
                    const bufferedResult = state.sidechainBufferedResults.get(c.id);
                    if (bufferedResult) {
                        state.sidechainBufferedResults.delete(c.id);
                        let bufContent: unknown = bufferedResult.content;
                        if (typeof bufContent === 'string') {
                            try { bufContent = JSON.parse(bufContent); } catch {}
                        }
                        const bufIsIntermediate = bufContent && typeof bufContent === 'object'
                            && !Array.isArray(bufContent)
                            && ((bufContent as any).status === 'async_launched'
                                || (bufContent as any).status === 'remote_launched'
                                || (bufContent as any).task_started !== undefined
                                || (bufContent as any).task_progress !== undefined);
                        if (!bufIsIntermediate) {
                            toolCall.state = bufferedResult.is_error ? 'error' : 'completed';
                            toolCall.completedAt = bufferedResult.createdAt;
                        }
                        toolCall.result = bufferedResult.content;
                        if (bufferedResult.permissions) {
                            const perms = bufferedResult.permissions as any;
                            toolCall.permission = {
                                id: c.id,
                                status: perms.result === 'approved' ? 'approved' : 'denied',
                                date: perms.date,
                                mode: perms.mode,
                                allowedTools: perms.allowedTools,
                                decision: perms.decision,
                            };
                        }
                    }
                } else if (c.type === 'tool-result') {
                    // Process tool result in sidechain - update BOTH messages

                    // Update the sidechain tool message
                    let sidechainMessageId = state.sidechainToolIdToMessageId.get(c.tool_use_id);
                    if (!sidechainMessageId) {
                        // Tool-call-start hasn't arrived yet (out-of-order delivery).
                        // Buffer the result and replay it when the tool-call-start is processed.
                        state.sidechainBufferedResults.set(c.tool_use_id, {
                            is_error: c.is_error,
                            content: c.content,
                            createdAt: msg.createdAt,
                            permissions: c.permissions,
                        });
                        continue;
                    }
                    {
                        let sidechainMessage = state.messages.get(sidechainMessageId);
                        if (sidechainMessage && sidechainMessage.tool && sidechainMessage.tool.state === 'running') {
                            sidechainMessage.tool.state = c.is_error ? 'error' : 'completed';
                            sidechainMessage.tool.result = c.content;
                            sidechainMessage.tool.completedAt = msg.createdAt;
                            
                            // Update permission data if provided by backend
                            if (c.permissions) {
                                // Merge with existing permission to preserve decision field from agentState
                                if (sidechainMessage.tool.permission) {
                                    const existingDecision = sidechainMessage.tool.permission.decision;
                                    sidechainMessage.tool.permission = {
                                        ...sidechainMessage.tool.permission,
                                        id: c.tool_use_id,
                                        status: c.permissions.result === 'approved' ? 'approved' : 'denied',
                                        date: c.permissions.date,
                                        mode: c.permissions.mode,
                                        allowedTools: c.permissions.allowedTools,
                                        decision: c.permissions.decision || existingDecision
                                    };
                                } else {
                                    sidechainMessage.tool.permission = {
                                        id: c.tool_use_id,
                                        status: c.permissions.result === 'approved' ? 'approved' : 'denied',
                                        date: c.permissions.date,
                                        mode: c.permissions.mode,
                                        allowedTools: c.permissions.allowedTools,
                                        decision: c.permissions.decision
                                    };
                                }
                            }
                        }
                    }

                    // Also update the main permission message if it exists
                    let permissionMessageId = state.toolIdToMessageId.get(c.tool_use_id);
                    if (permissionMessageId) {
                        let permissionMessage = state.messages.get(permissionMessageId);
                        if (permissionMessage && permissionMessage.tool && permissionMessage.tool.state === 'running') {
                            permissionMessage.tool.state = c.is_error ? 'error' : 'completed';
                            permissionMessage.tool.result = c.content;
                            permissionMessage.tool.completedAt = msg.createdAt;
                            
                            // Update permission data if provided by backend
                            if (c.permissions) {
                                // Merge with existing permission to preserve decision field from agentState
                                if (permissionMessage.tool.permission) {
                                    const existingDecision = permissionMessage.tool.permission.decision;
                                    permissionMessage.tool.permission = {
                                        ...permissionMessage.tool.permission,
                                        id: c.tool_use_id,
                                        status: c.permissions.result === 'approved' ? 'approved' : 'denied',
                                        date: c.permissions.date,
                                        mode: c.permissions.mode,
                                        allowedTools: c.permissions.allowedTools,
                                        decision: c.permissions.decision || existingDecision
                                    };
                                } else {
                                    permissionMessage.tool.permission = {
                                        id: c.tool_use_id,
                                        status: c.permissions.result === 'approved' ? 'approved' : 'denied',
                                        date: c.permissions.date,
                                        mode: c.permissions.mode,
                                        allowedTools: c.permissions.allowedTools,
                                        decision: c.permissions.decision
                                    };
                                }
                            }
                            
                            changed.add(permissionMessageId);
                        }
                    }
                }
            }
        }

        // Update the sidechain in state
        state.sidechains.set(msg.sidechainId, existingSidechain);

        // Find the Task tool message that owns this sidechain and mark it as changed.
        // Also update its createdAt so the card moves to the bottom of the message list.
        // msg.sidechainId is the realID of the Task message
        for (const [internalId, message] of state.messages) {
            if (message.realID === msg.sidechainId && message.tool) {
                message.createdAt = Math.max(message.createdAt, msg.createdAt);
                changed.add(internalId);
                break;
            }
        }
    }

    //
    // Phase 5: Process mode-switch messages
    //

    for (let msg of nonSidechainMessages) {
        if (msg.role === 'event') {
            let mid = allocateId();
            state.messages.set(mid, {
                id: mid,
                realID: msg.id,
                ...(msg.writer ? { writer: msg.writer } : {}),
                ...(msg.seq !== undefined ? { seq: msg.seq } : {}),
                role: 'agent',
                createdAt: msg.createdAt,
                event: msg.content,
                tool: null,
                text: null,
                meta: msg.meta,
                ...(msg.usage ? { usage: msg.usage } : {}),
            });
            changed.add(mid);
        }
    }

    //
    // Remember which localId each accepted message was drawn under. The id checks above run per
    // wire id; this map is the cross-channel memory, and the cache trim keeps it by these values.
    //

    for (const msg of tracedMessages) {
        if (!msg.localId) continue;
        const mid = state.messageIds.get(msg.id);
        if (mid !== undefined) {
            state.messageLocalIds.set(msg.localId, mid);
        }
    }

    //
    // Collect changed messages (only root-level messages)
    //

    for (let id of changed) {
        let existing = state.messages.get(id);
        if (!existing) continue;

        let message = convertReducerMessageToMessage(existing, state, writers);
        if (message) {
            newMessages.push(message);
        }
    }

    //
    // Debug changes
    //

    if (ENABLE_LOGGING) {
        console.log(JSON.stringify(messages, null, 2));
        console.log(`[REDUCER] Changed messages: ${changed.size}`);
    }

    return {
        messages: newMessages,
        changed,
        todos: state.latestTodos?.todos,
        tasks: state.latestTasks?.tasks,
        usage: state.latestUsage ? {
            inputTokens: state.latestUsage.inputTokens,
            outputTokens: state.latestUsage.outputTokens,
            cacheCreation: state.latestUsage.cacheCreation,
            cacheRead: state.latestUsage.cacheRead,
            contextSize: state.latestUsage.contextSize,
            contextWindowTokens: state.latestUsage.contextWindowTokens,
        } : undefined,
        hasReadyEvent: hasReadyEvent || undefined
    };
}

//
// Helpers
//

function allocateId() {
    return Math.random().toString(36).substring(2, 15);
}

function trackTaskFromToolInput(
    state: ReducerState,
    toolName: string,
    input: Record<string, unknown>,
    createdAt: number,
) {
    if (!input || typeof input !== "object") return;
    const raw = input.taskId ?? input.id;
    const taskId = typeof raw === 'string' ? raw
        : typeof raw === 'number' ? String(raw)
        : '';
    if (!taskId) return;

    // TaskGet is read-only — don't infer a status change.
    if (toolName === 'TaskGet') {
        // Still register the task if unseen, keeping its current status.
        if (!state.latestTasks || createdAt > state.latestTasks.timestamp) {
            const existing = state.latestTasks?.tasks ?? [];
            const idx = existing.findIndex(t => t.id === taskId);
            if (idx < 0) {
                state.latestTasks = { tasks: [...existing, { id: taskId, content: taskId, status: 'pending' }], timestamp: createdAt };
            }
        }
        return;
    }

    const status = typeof input.status === 'string'
        && ['pending', 'in_progress', 'completed'].includes(input.status as string)
        ? input.status as 'pending' | 'in_progress' | 'completed'
        : toolName === 'TaskCreate' ? 'pending' : 'in_progress';

    if (!state.latestTasks || createdAt > state.latestTasks.timestamp) {
        const existing = state.latestTasks?.tasks ?? [];
        const idx = existing.findIndex(t => t.id === taskId);
        if (idx >= 0) {
            const updated = [...existing];
            updated[idx] = { ...updated[idx], status };
            state.latestTasks = { tasks: updated, timestamp: createdAt };
        } else {
            // New task — add to the list
            state.latestTasks = { tasks: [...existing, { id: taskId, content: taskId, status }], timestamp: createdAt };
        }
    }
}

/** A model name without its `[...]` opt-in suffix. */
function modelBaseName(name: string): string {
    return name.replace(/\[[^\]]*\]$/, '');
}

/**
 * Which spelling of the provider model the header should keep.
 *
 * The live assistant message reports the bare name (`claude-opus-5-5`), while the turn-end
 * rollup names the configured spelling (`claude-opus-5-5[1m]`) its tokens were accounted under.
 * Those are the same model; letting the turn-end overwrite the live spelling flipped the header
 * at every turn boundary. A genuinely different model — a safeguard fallback, or a switch the
 * user made — keeps its new name.
 */
function stableModelName(previous: string | undefined, reported: string | undefined): string | undefined {
    if (reported === undefined || reported.length === 0) return previous;
    if (previous && modelBaseName(previous) === modelBaseName(reported)) return previous;
    return reported;
}

function processUsageData(state: ReducerState, usage: UsageData, timestamp: number) {
    // Only update if this is newer than the current latest usage
    if (!state.latestUsage || timestamp > state.latestUsage.timestamp) {
        state.latestUsage = {
            inputTokens: usage.input_tokens,
            // Live per-inference envelopes omit it (the stream reports zero output per block);
            // carry the last known turn total until turn-end replaces it.
            outputTokens: usage.output_tokens ?? state.latestUsage?.outputTokens ?? 0,
            cacheCreation: usage.cache_creation_input_tokens || 0,
            cacheRead: usage.cache_read_input_tokens || 0,
            cacheCreationBreakdown: usage.cache_creation ? {
                ephemeral5m: usage.cache_creation.ephemeral_5m_input_tokens,
                ephemeral1h: usage.cache_creation.ephemeral_1h_input_tokens,
            } : state.latestUsage?.cacheCreationBreakdown,
            contextSize: usage.contextSize ?? ((usage.cache_creation_input_tokens || 0) + (usage.cache_read_input_tokens || 0) + usage.input_tokens),
            contextWindowTokens: usage.context_window_tokens ?? state.latestUsage?.contextWindowTokens,
            // Carry forward the real provider-reported model from prior turns so it persists
            // until the provider actually names a different model. Same model under another
            // spelling (the `[1m]` opt-in suffix) is not a change.
            model: stableModelName(state.latestUsage?.model, usage.model),
            modelKey: usage.model_key ?? usage.modelKey ?? state.latestUsage?.modelKey,
            timestamp: timestamp
        };
    }
}

/** Process the /contextUsage snapshot from turn-end into latestUsage.
 *  This is the authoritative source for context display (accurate /context output). */
function processContextUsageData(state: ReducerState, cu: {
    currentTokens: number;
    maxTokens: number;
    pct: number;
    model?: string;
    breakdown?: {
        systemPrompt: number;
        systemTools: number;
        customAgents: number;
        skills: number;
        messages: number;
        freeSpace: number;
    };
    fetchedAt?: number;
}, timestamp: number) {
    const ctxTimestamp = cu.fetchedAt ?? timestamp;
    if (!state.latestUsage || ctxTimestamp > (state.latestUsage.contextFetchedAt ?? 0)) {
        state.latestUsage = {
            ...(state.latestUsage ?? { inputTokens: 0, outputTokens: 0, cacheCreation: 0, cacheRead: 0, timestamp }),
            contextSize: cu.currentTokens,
            contextWindowTokens: cu.maxTokens,
            contextPct: cu.pct,
            contextModel: cu.model,
            contextBreakdown: cu.breakdown,
            contextFetchedAt: ctxTimestamp,
        };
    }
}


/**
 * Carries the reducer entries for messages kept from a live window into a state installed from
 * another source (cache hydration or a replacement page).
 *
 * The visible `messagesMap` can preserve a pending user bubble or a streaming agent bubble, but
 * the reducer state installed beside it may predate that bubble. Without its `messages` entry,
 * `localIds`/`streamMessages` mappings, the next echo allocates a second bubble instead of
 * settling the first, and the next stream chunk starts a new partial reply.
 */
export function carryReducerState(
    base: ReducerState,
    extra: ReducerState | undefined,
    keepIds: ReadonlySet<string>,
): void {
    if (!extra || keepIds.size === 0) return;
    const copied = new Set<string>();
    for (const [id, message] of extra.messages) {
        if (!keepIds.has(id) || base.messages.has(id)) continue;
        base.messages.set(id, message);
        copied.add(id);
    }
    if (copied.size === 0) return;
    const copyByValue = (from: Map<string, string>, to: Map<string, string>): void => {
        for (const [key, value] of from) {
            if (!copied.has(value) || to.has(key)) continue;
            to.set(key, value);
        }
    };
    copyByValue(extra.messageIds, base.messageIds);
    copyByValue(extra.localIds, base.localIds);
    copyByValue(extra.messageLocalIds, base.messageLocalIds);
    copyByValue(extra.streamMessages, base.streamMessages);
    copyByValue(extra.compactionMessages, base.compactionMessages);
    copyByValue(extra.toolIdToMessageId, base.toolIdToMessageId);
    copyByValue(extra.sidechainToolIdToMessageId, base.sidechainToolIdToMessageId);
    for (const id of copied) {
        const message = base.messages.get(id);
        if (!message?.realID) continue;
        const chain = extra.sidechains.get(message.realID);
        if (chain && !base.sidechains.has(message.realID)) {
            base.sidechains.set(message.realID, chain);
        }
    }
    if (extra.lastThinkingMessageId && copied.has(extra.lastThinkingMessageId)
        && base.lastThinkingMessageId !== extra.lastThinkingMessageId) {
        base.lastThinkingMessageId = extra.lastThinkingMessageId;
    }
    if (extra.lastAgentTextMessageId && copied.has(extra.lastAgentTextMessageId)
        && base.lastAgentTextMessageId !== extra.lastAgentTextMessageId) {
        base.lastAgentTextMessageId = extra.lastAgentTextMessageId;
    }
}

function messageToReducerMessage(message: Message, realID: string | null, sidechains: Map<string, ReducerMessage[]>): ReducerMessage {
    const base = {
        id: message.id,
        realID,
        ...(message.localId !== undefined ? { localId: message.localId } : {}),
        createdAt: message.createdAt,
        ...(message.seq !== undefined ? { seq: message.seq } : {}),
        ...(message.writer ? { writer: message.writer } : {}),
        ...(message.meta ? { meta: message.meta } : {}),
        ...(message.pending ? { pending: true } : {}),
    };
    if (message.kind === 'user-text') {
        return {
            ...base,
            role: 'user',
            text: message.text,
            event: null,
            tool: null,
            ...(message.files && message.files.length > 0 ? { files: message.files } : {}),
        };
    }
    if (message.kind === 'agent-text') {
        return {
            ...base,
            role: 'agent',
            text: message.text,
            event: null,
            tool: null,
            ...(message.isThinking ? { isThinking: true } : {}),
        };
    }
    if (message.kind === 'tool-call') {
        const key = realID ?? message.id;
        if (message.children.length > 0) {
            sidechains.set(key, message.children.map((child) => messageToReducerMessage(child, null, sidechains)));
        }
        return {
            ...base,
            role: 'agent',
            text: null,
            event: null,
            tool: message.tool,
        };
    }
    return {
        ...base,
        role: 'agent',
        text: null,
        event: message.event,
        tool: null,
        ...(message.usage ? { usage: message.usage } : {}),
    };
}

/**
 * Rebuilds the reducer message bodies an identity-only state deliberately omitted.
 *
 * The oversized-state fallback persists only the identity maps so the hot/SQLite window stays
 * bounded, while the display window is stored separately. Ingesting the next tool result or
 * stream chunk needs the `messages` entries (and the tool id map) to update the bubble already
 * on screen; without them the result is buffered forever or a second bubble is allocated.
 */
export function ensureReducerMessages(state: ReducerState, messages: readonly Message[]): void {
    if (messages.length === 0) return;
    // A fresh state for an unreadable/missing cache row is intentional: do not fabricate
    // reducer entries for display rows when no identity information was restored.
    const hasIdentity = state.messages.size > 0
        || state.messageIds.size > 0
        || state.localIds.size > 0
        || state.messageLocalIds.size > 0
        || state.streamMessages.size > 0
        || state.toolIdToMessageId.size > 0;
    if (!hasIdentity) return;
    const wiresForDisplay = new Map<string, string>();
    for (const [wireId, displayId] of state.messageIds) {
        if (!wiresForDisplay.has(displayId)) {
            wiresForDisplay.set(displayId, wireId);
        }
    }
    const addEntry = (message: Message, realID: string | null): void => {
        if (state.messages.has(message.id)) return;
        const existingByLocal = message.localId
            ? (state.localIds.get(message.localId) ?? state.messageLocalIds.get(message.localId))
            : undefined;
        if (existingByLocal && existingByLocal !== message.id && state.messages.has(existingByLocal)) {
            return;
        }
        const entry = messageToReducerMessage(message, realID, state.sidechains);
        state.messages.set(message.id, entry);
        if (message.localId) {
            if (!state.localIds.has(message.localId)) state.localIds.set(message.localId, message.id);
            if (!state.messageLocalIds.has(message.localId)) state.messageLocalIds.set(message.localId, message.id);
        }
        if (realID && !state.messageIds.has(realID)) {
            state.messageIds.set(realID, message.id);
        }
        if (message.kind === 'tool-call' && message.tool.callId) {
            if (!state.toolIdToMessageId.has(message.tool.callId)) {
                state.toolIdToMessageId.set(message.tool.callId, message.id);
            }
            const childEntries = state.sidechains.get(realID ?? message.id) ?? [];
            for (const child of childEntries) {
                if (!state.messages.has(child.id)) {
                    state.messages.set(child.id, child);
                }
                if (child.tool?.callId && !state.sidechainToolIdToMessageId.has(child.tool.callId)) {
                    state.sidechainToolIdToMessageId.set(child.tool.callId, child.id);
                }
            }
        }
    };
    for (const message of messages) {
        const realID = ('realId' in message && message.realId)
            ? message.realId
            : (wiresForDisplay.get(message.id) ?? null);
        addEntry(message, realID);
    }
}

/**
 * The display messages a reducer state stands for.
 *
 * The state is the copy the cache keeps: it is what the next ingest needs, and every message a
 * screen draws is already a projection of it. The window used to write that projection *as well*,
 * so each message was stored twice — 671KB for a 60-message Claude window, 312KB of it the second
 * copy. Materialising on load is that copy removed.
 *
 * Newest first, the order the window used to be written in. The store sorts by time on apply, so
 * this only has to be stable.
 */
export function materializeReducerMessages(state: ReducerState): Message[] {
    const messages: Message[] = [];
    // Sidechain entries live in `state.messages` as well as inside their parent's `sidechains`
    // array so the parent can convert them recursively; they are not root transcript rows.
    const sidechainIds = new Set<string>();
    for (const chain of state.sidechains.values()) {
        for (const message of chain) sidechainIds.add(message.id);
    }
    for (const reducerMessage of state.messages.values()) {
        if (sidechainIds.has(reducerMessage.id)) continue;
        const message = convertReducerMessageToMessage(reducerMessage, state);
        if (message) {
            messages.push(message);
        }
    }
    return messages.sort((a, b) => b.createdAt - a.createdAt);
}

function convertReducerMessageToMessage(
    reducerMsg: ReducerMessage,
    state: ReducerState,
    writers?: ReadonlyMap<string, { site: string; n: number }>,
): Message | null {
    // The stamp is stored on the reducer message when it is built, so it also survives a cache
    // round-trip; the batch map is a fallback for a message built before that field existed.
    const writer = reducerMsg.writer
        ?? writers?.get(reducerMsg.realID ?? reducerMsg.id)
        ?? writers?.get(reducerMsg.id);
    const withWriter = writer ? { writer } : {};
    const withSeq = reducerMsg.seq !== undefined ? { seq: reducerMsg.seq } : {};
    if (reducerMsg.role === 'user' && reducerMsg.text !== null) {
        return {
            id: reducerMsg.id,
            localId: reducerMsg.localId ?? null,
            createdAt: reducerMsg.createdAt,
            kind: 'user-text',
            text: reducerMsg.text || '',
            ...withWriter,
            ...withSeq,
            ...(reducerMsg.pending ? { pending: true } : {}),
            ...(reducerMsg.meta?.displayText && { displayText: reducerMsg.meta.displayText }),
            ...(reducerMsg.files && reducerMsg.files.length > 0 ? { files: reducerMsg.files } : {}),
            meta: reducerMsg.meta
        };
    } else if (reducerMsg.role === 'agent' && reducerMsg.text !== null) {
        return {
            id: reducerMsg.id,
            localId: null,
            createdAt: reducerMsg.createdAt,
            kind: 'agent-text',
            text: reducerMsg.text,
            ...withWriter,
            ...withSeq,
            ...(reducerMsg.isThinking && { isThinking: true }),
            meta: reducerMsg.meta
        };
    } else if (reducerMsg.role === 'agent' && reducerMsg.tool !== null) {
        // Convert children recursively
        let childMessages: Message[] = [];
        let children = reducerMsg.realID ? state.sidechains.get(reducerMsg.realID) || [] : [];
        for (let child of children) {
            let childMessage = convertReducerMessageToMessage(child, state, writers);
            if (childMessage) {
                childMessages.push(childMessage);
            }
        }

        return {
            id: reducerMsg.id,
            localId: null,
            createdAt: reducerMsg.createdAt,
            kind: 'tool-call',
            tool: { ...reducerMsg.tool },
            children: childMessages,
            ...withWriter,
            ...withSeq,
            meta: reducerMsg.meta
        };
    } else if (reducerMsg.role === 'agent' && reducerMsg.event !== null) {
        return {
            id: reducerMsg.id,
            ...(reducerMsg.realID ? { realId: reducerMsg.realID } : {}),
            createdAt: reducerMsg.createdAt,
            kind: 'agent-event',
            event: reducerMsg.event,
            ...withWriter,
            ...withSeq,
            meta: reducerMsg.meta,
            ...(reducerMsg.usage ? { usage: reducerMsg.usage } : {})
        };
    }

    return null;
}
