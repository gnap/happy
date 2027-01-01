import type { NormalizedMessage } from './typesRaw';

/**
 * A sub-agent's stream is a conversation of its own, not a sidechain of the page we show it on.
 *
 * Session envelopes carry `subagent`/`taskCall`, which `typesRaw` projects into `isSidechain` and
 * a content `parentUUID`. On the main transcript the reducer uses those to nest the stream under
 * the Task tool call — and buffers it as an orphan when that parent is not in the batch. A
 * sub-agent page reads only the sub-agent's entries, so the parent Task call is never present and
 * an unmodified page reduces to nothing. Clearing the parent link here keeps every envelope as a
 * root message while preserving its own uuid, tool call ids and content.
 */
export function asSubagentRootMessages(messages: readonly NormalizedMessage[]): NormalizedMessage[] {
    return messages.map((message) => {
        if (message.role !== 'agent') {
            return message.isSidechain ? { ...message, isSidechain: false } : message;
        }
        const content = message.content.map((block) => {
            if ('parentUUID' in block && block.parentUUID !== null) {
                return { ...block, parentUUID: null };
            }
            return block;
        });
        return { ...message, isSidechain: false, content };
    });
}

/**
 * The sub-agent an envelope names, read from the decrypted raw record.
 *
 * `normalizeRawMessage` projects the id into a parent link, which is enough for the main
 * transcript but ambiguous when a Task tool call and a sub-agent have different ids. The channel
 * fallback filters at this level, before normalization.
 */
export function subagentIdOfContent(content: unknown): string | undefined {
    if (!content || typeof content !== 'object') {
        return undefined;
    }
    const record = content as {
        role?: unknown;
        content?: { type?: unknown; data?: unknown; subagent?: unknown; taskCall?: unknown };
        subagent?: unknown;
    };
    // Three shapes reach this reader: the wrapped record the server stores, the canonical
    // `{ type: 'session', data }` wrapper that validation writes back into a cached record, and an
    // already-unwrapped envelope. Read the sub-agent id from whichever one this is.
    let envelope: unknown = record;
    if (record.role === 'session' && record.content && typeof record.content === 'object') {
        const inner = record.content;
        envelope = inner.type === 'session' && inner.data && typeof inner.data === 'object'
            ? inner.data
            : inner;
    } else if (record.content && typeof record.content === 'object' && 'type' in record.content && record.content.type === 'session') {
        envelope = record.content.data ?? record;
    }
    const subagent = (envelope as { subagent?: unknown } | null)?.subagent;
    return typeof subagent === 'string' && subagent.length > 0 ? subagent : undefined;
}

/**
 * Happy Agent sub-agents are their own conversations, loaded on demand from the daemon log.
 * Their envelopes stay out of the main reducer/cache entirely: wrapping them as sidechains
 * under the spawn call both bloats the main cache and leaks child rows into the transcript
 * when a cached window is materialized. Legacy Claude/Codex Task sidechains keep their inline
 * behavior.
 */
export function withoutSubagentSidechains(
    session: { metadata?: { flavor?: string | null } | null } | null | undefined,
    messages: readonly NormalizedMessage[],
): NormalizedMessage[] {
    const flavor = session?.metadata?.flavor;
    if (flavor !== 'happy-agent' && flavor !== 'happy') return [...messages];
    return messages.filter((message) => !message.isSidechain);
}

/** Whether a page carries any main-thread conversational message, not only sidechain/events. */
export function hasMainTranscriptContent(
    messages: readonly { role: string; isSidechain?: boolean }[],
): boolean {
    return messages.some((message) =>
        message.isSidechain !== true && (message.role === 'user' || message.role === 'agent')
    );
}

/**
 * Whether a daemon read that carries nothing the conversation can show should ask the server.
 *
 * Two shapes need this. A Happy Harness daemon log page can consist only of recent sub-agent
 * sidechain entries; the main transcript filters those out, so the page is real but carries
 * nothing the main conversation can show. And an empty page is not proof the conversation is
 * empty — when the daemon's cursor is already at its end while the App holds no window (a cleared
 * cache, or a process that woke with only the saved daemon cursor), treating the zero-message
 * answer as "served" leaves the list blank forever. In both cases a server that has history for
 * the session is the other copy to read; legacy sidechain flavors keep their inline Task rows.
 */
export function daemonReadNeedsServerFallback(input: {
    flavor: string | null | undefined;
    page: readonly { role: string; isSidechain?: boolean }[];
    held: readonly { kind: string; event?: { type?: string } | null }[];
    serverSeq: number;
}): boolean {
    if (input.serverSeq <= 0) return false;
    const heldHasContent = input.held.some((message) =>
        message.kind !== 'agent-event' || message.event?.type !== 'ready'
    );
    // Nothing on either side to show: the conversation is empty in the App, the daemon returned
    // no page, and the server says it has history at or before this seq. Ask the server.
    if (input.page.length === 0) return !heldHasContent;
    if (input.flavor !== 'happy-agent' && input.flavor !== 'happy') return false;
    if (hasMainTranscriptContent(input.page)) return false;
    return !heldHasContent;
}
