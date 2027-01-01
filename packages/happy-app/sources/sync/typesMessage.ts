import { AgentEvent, NormalizedFileBlock, UsageData } from "./typesRaw";
import { MessageMeta } from "./typesMessageMeta";

export type MessageFile = {
    name: string;
    size: number;
    mimeType: string;
    data: string;
    /** Encrypted attachment ref for a file whose bytes were not inlined in the message. */
    ref?: string;
    width?: number;
    height?: number;
};

export type ToolCall = {
    name: string;
    /** Provider-assigned tool call id (e.g. Claude block.id, envelope.ev.call). Used for lazy-content RPC. */
    callId?: string;
    /** True when the CLI sent truncated content for this tool call; full content must be fetched via RPC. */
    lazyContent?: boolean;
    state: 'running' | 'completed' | 'error';
    input: any;
    createdAt: number;
    startedAt: number | null;
    completedAt: number | null;
    /** Human-readable one-line display title derived from the tool's primary input key (e.g. file path, command). */
    title?: string | null;
    description: string | null;
    result?: any;
    permission?: {
        id: string;
        status: 'pending' | 'approved' | 'denied' | 'canceled';
        reason?: string;
        mode?: string;
        allowedTools?: string[];
        decision?: 'approved' | 'approved_for_session' | 'denied' | 'abort';
        date?: number;
    };
}

// Flattened message types - each message represents a single block
export type UserTextMessage = {
    kind: 'user-text';
    id: string;
    localId: string | null;
    createdAt: number;
    /** Server-assigned seq — unique per message. Used for cache dedup. */
    seq?: number;
    text: string;
    displayText?: string; // Optional text to display in UI instead of actual text
    files?: MessageFile[]; // Image/file attachments
    meta?: MessageMeta;
}

export type ModeSwitchMessage = {
    kind: 'agent-event';
    id: string;
    createdAt: number;
    /** Server-assigned seq — unique per message. Used for cache dedup. */
    seq?: number;
    event: AgentEvent;
    meta?: MessageMeta;
    /** Turn-end usage rollup, kept per boundary so the trace control can report turn totals. */
    usage?: UsageData;
}

export type AgentTextMessage = {
    kind: 'agent-text';
    id: string;
    localId: string | null;
    createdAt: number;
    /** Server-assigned seq — unique per message. Used for cache dedup. */
    seq?: number;
    text: string;
    isThinking?: boolean;
    meta?: MessageMeta;
}

export type ToolCallMessage = {
    kind: 'tool-call';
    id: string;
    localId: string | null;
    createdAt: number;
    /** Server-assigned seq — unique per message. Used for cache dedup. */
    seq?: number;
    tool: ToolCall;
    children: Message[];
    meta?: MessageMeta;
}

export type Message = (UserTextMessage | AgentTextMessage | ToolCallMessage | ModeSwitchMessage) & {
    /** Stable wire envelope id, when it differs from the local display id. */
    realId?: string;
    /**
     * A local optimistic user bubble, not yet settled by a server/daemon echo.
     *
     * Its `id` is the reducer's display id while `localId` is the wire identity, so shape alone
     * cannot tell it apart from a delivered message; this flag survives the reducer state and
     * cache round-trips.
     */
    pending?: boolean;
    /**
     * The producer's identity for this message — the same value every channel carries, which is
     * what lets the same message delivered by two of them collapse to one bubble.
     */
    localId?: string | null;
    /**
     * The writer's own `(site, n)` stamp, when the record carried one.
     *
     * Within one site the counters are contiguous; a missing one is the signal that a message was
     * lost rather than merely not yet read. Absent on records written before the CLI stamped them.
     */
    writer?: { site: string; n: number };
};