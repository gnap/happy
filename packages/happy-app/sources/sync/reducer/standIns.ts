/**
 * Which permission stand-ins belong in the visible window.
 *
 * The reducer creates a tool message for every permission `agentState` lists whose tool call the
 * batch it was handed does not contain — that is how a question stays answerable while the
 * message log is unreachable, and how a decision recorded in `agentState.completedRequests`
 * survives a cold start with no cached window. The consequence is that a session whose cache was
 * cleared gets one stand-in per completed request: they carry the permission's own `createdAt`,
 * which is older than every message in the freshly loaded window, so they sort above the loaded
 * history as a detached block of cards.
 *
 * A finished stand-in like that describes a tool call that is further back than anything loaded.
 * Its real message is in the log, not lost; keeping the stand-in on screen only adds a card whose
 * context has not been paged in. It stays in the reducer state (so the real tool call can adopt it
 * when that history arrives) and is left out of the visible projection until then. A pending
 * stand-in is the question itself and is never dropped.
 */

import { Message } from '@/sync/typesMessage';

/** A stand-in created from `agentState`, not from the message log. */
export function isPermissionStandIn(message: Message): boolean {
    if (message.kind !== 'tool-call') {
        return false;
    }
    // A real tool call is adopted by its message and gets `startedAt`; a stand-in never does
    // until that message is replayed. Pending stand-ins are `running` and must stay visible.
    return message.tool.startedAt === null && message.tool.state !== 'running';
}

/** Removes finished stand-ins that describe a tool call older than everything loaded. */
export function dropStandInsOutsideWindow(messages: Message[]): Message[] {
    let oldestReal: number | null = null;
    for (const message of messages) {
        if (!isPermissionStandIn(message) && (oldestReal === null || message.createdAt < oldestReal)) {
            oldestReal = message.createdAt;
        }
    }
    if (oldestReal === null) {
        // Nothing real is loaded yet. A finished stand-in is a trace of a conversation that was
        // not loaded, not content: showing it alone is the empty session whose only bubble is an
        // already-answered AskUserQuestion. Pending stand-ins are the question itself and stay.
        return messages.filter(message => !isPermissionStandIn(message));
    }
    return messages.filter(message => !isPermissionStandIn(message) || message.createdAt >= oldestReal);
}

/**
 * What makes two display messages the same message rather than two messages.
 *
 * A redelivery is turned into a display message by the reducer, and the display id is allocated
 * per reduction. When the persisted reducer state had lost its wire→display maps, reducing the
 * same wire message after a cold load allocated a second id; the two bubbles differed only in
 * `id`. Comparing everything else, at the same millisecond, is what recognises those copies —
 * `localId` is included so two different user messages are never merged on shared text.
 */
function duplicateKey(message: Message): string {
    const { id: _id, seq: _seq, ...content } = message;
    return JSON.stringify(content);
}

/** Drops copies of one redelivered message, after the reducer and the cache have already merged. */
function collapseDisplayDuplicates(messages: Message[]): Message[] {
    const perTimestamp = new Map<number, number>();
    for (const message of messages) {
        perTimestamp.set(message.createdAt, (perTimestamp.get(message.createdAt) ?? 0) + 1);
    }
    const keys = new Map<number, Set<string>>();
    const kept: Message[] = [];
    for (const message of messages) {
        // Two messages with different times are different messages; only a shared millisecond can
        // hold copies, so the (potentially expensive) content stringify runs only for those.
        if ((perTimestamp.get(message.createdAt) ?? 0) > 1) {
            const key = duplicateKey(message);
            let seen = keys.get(message.createdAt);
            if (!seen) {
                keys.set(message.createdAt, seen = new Set());
            }
            if (seen.has(key)) {
                continue;
            }
            seen.add(key);
        }
        kept.push(message);
    }
    return kept;
}

/**
 * One row for one tool call, even when the start and the end arrived as two copies.
 *
 * A cold cache can hold the `running` card written by a start and the completed card produced
 * when the end was reduced after the reducer's call-id map was lost. They share a `callId` but
 * not a message id, so identity dedupe leaves both. The running copy then keeps the turn's
 * `runningTool` true forever and the closing line never appears.
 */
function collapseToolCallCopies(messages: Message[]): Message[] {
    const terminal = (state: string): boolean =>
        state === 'completed' || state === 'failed' || state === 'canceled' || state === 'error';
    const score = (message: Extract<Message, { kind: 'tool-call' }>): number =>
        (terminal(message.tool.state) ? 4 : 0)
        + (message.tool.result !== undefined ? 2 : 0)
        + (message.children.length > 0 ? 1 : 0);
    const byCall = new Map<string, number>();
    const kept: Message[] = [];
    for (const message of messages) {
        if (message.kind !== 'tool-call') {
            kept.push(message);
            continue;
        }
        const callId = message.tool.callId;
        if (!callId) {
            kept.push(message);
            continue;
        }
        const at = byCall.get(callId);
        if (at === undefined) {
            byCall.set(callId, kept.length);
            kept.push(message);
            continue;
        }
        const current = kept[at];
        if (current.kind !== 'tool-call') continue;
        const candidateScore = score(message);
        const currentScore = score(current);
        if (candidateScore > currentScore
            || (candidateScore === currentScore && message.createdAt > current.createdAt)) {
            kept[at] = message;
        }
    }
    return kept;
}

/** The visible window and its map, both without out-of-window stand-ins. */
export function visibleWindow(messages: Message[]): { messages: Message[]; messagesMap: Record<string, Message> } {
    const visible = collapseToolCallCopies(collapseDisplayDuplicates(dropStandInsOutsideWindow(messages)));
    const messagesMap: Record<string, Message> = {};
    for (const message of visible) {
        messagesMap[message.id] = message;
    }
    return { messages: visible, messagesMap };
}
