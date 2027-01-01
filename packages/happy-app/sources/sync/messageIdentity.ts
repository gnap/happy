/**
 * One message, however many times the wire carried it.
 *
 * A session log is a record of the *wire*, not of the conversation: a message the CLI sends is
 * appended as `out` under its local id the moment it is queued, and the server's echo is appended
 * again as `in` under the server id when it comes back — the same ciphertext, the same `localId`,
 * two entries. That is correct for a log of traffic and wrong for a page of messages: a reader
 * that maps both entries produces two bubbles for one message, with two ids.
 *
 * `localId` is the identity every delivery of one message agrees on — the optimistic bubble, the
 * queued entry, and the server's echo. Collapsing on it is the projection from wire entries to
 * messages, which is why it belongs at the boundary and not at the point where two copies have
 * already been stored, cached and rendered.
 *
 * The copy kept is the one that carries the server id (`id !== localId`): that is the entry the
 * server has acknowledged, and the id a later read of the server channel will hand back for the
 * same message. Keeping the queued copy would mean the conversation permanently identified a
 * message by an id that exists nowhere but in this log.
 */

type Identified = {
    id: string;
    localId?: string | null;
    createdAt?: number;
    seq?: number;
    pending?: boolean;
};

/**
 * The identity the cache pages and coverage edges are keyed by.
 *
 * It is the producer's local id where there is one — the same value every channel carries —
 * and the display id only for records that predate it. A server row id or a display id is not
 * a stable order across a channel switch; this is ours.
 */
export function messageIdentityKey(message: { id: string; localId?: string | null }): string {
    return message.localId ?? message.id;
}

/**
 * Whether this bubble is only local, pending acknowledgement from the server.
 *
 * A sent message is drawn under its `localId` before delivery; the server echo later carries a
 * different id under the same `localId`. It says "the user just sent this", not "this is the
 * newest page the channel has" — so it must never make a cached history look stale and be thrown
 * away with it.
 */
export function isPendingMessage(message: { id: string; localId?: string | null; pending?: boolean }): boolean {
    return message.localId != null && (message.id === message.localId || message.pending === true);
}

/** Whether this copy of a message is the one the server assigned an id to. */
function carriesServerId(message: Identified, localId: string): boolean {
    return !isPendingMessage(message) && message.id !== localId;
}

/**
 * The copy to keep when the same `localId` appears more than once.
 *
 * A server id wins over the queued copy regardless of order. Between two copies of the same kind
 * — the same message re-logged after a reconnect, say — the later one wins, because it is the one
 * written after the delivery completed.
 */
function preferred(candidate: Identified, current: Identified, localId: string): boolean {
    const candidateServer = carriesServerId(candidate, localId);
    const currentServer = carriesServerId(current, localId);
    if (candidateServer !== currentServer) {
        return candidateServer;
    }
    return (candidate.createdAt ?? 0) >= (current.createdAt ?? 0);
}

/**
 * Collapses the copies of one message into one, preserving order.
 *
 * Messages without a `localId` are left alone: they have no identity that survives a redelivery,
 * and guessing one from content would merge messages that only look alike.
 */
export function collapseDuplicateMessages<T extends Identified>(messages: T[]): T[] {
    const result: T[] = [];
    const at = new Map<string, number>();
    for (const message of messages) {
        const localId = message.localId ?? null;
        if (!localId) {
            result.push(message);
            continue;
        }
        const index = at.get(localId);
        if (index === undefined) {
            at.set(localId, result.length);
            result.push(message);
        } else if (preferred(message, result[index], localId)) {
            // Replaced in place: the surviving copy takes the position of the first delivery, so
            // the page keeps the order the log had.
            result[index] = message;
        }
    }
    return result;
}

/**
 * Merges an incoming channel page into a held window, by message identity.
 *
 * The identity is `localId` where there is one — the field every delivery of one message agrees
 * on, whichever channel carried it — and the delivery id otherwise. The incoming copy replaces a
 * held one only by the server-id rule above; everything else the page carries is added around
 * what is held, never in place of it.
 *
 * Returns null when the page brings nothing the window does not already hold, so a caller can
 * leave its state untouched rather than rewrite it to say the same thing.
 */
export type HydratedWindowRelation = 'overlap' | 'cached-newer' | 'held-newer';

/**
 * Whether a cached window can be joined to the few messages a live socket already delivered.
 *
 * A cache read races the channel, so the store can hold a handful of just-pushed messages while
 * the disk still has the previous window. Those two are joinable only when they name the same
 * message — an identity shared at the seam. Two disjoint windows are not: the cache may end hours
 * before the live slice, and unioning them hides the range between them, which is exactly the
 * conversation whose earlier turns suddenly appear at a time from the morning.
 *
 * When they are disjoint the newer window wins: a stale cache must not replace what the channel
 * just delivered, and a stale live slice must not replace a newer cache. `overlap` means the
 * caller may merge by identity; the other two mean it must not.
 */
function seqBounds(messages: readonly Identified[]): { min: number; max: number } | null {
    let min = Infinity;
    let max = 0;
    for (const message of messages) {
        if (typeof message.seq !== 'number' || message.seq <= 0) continue;
        if (message.seq < min) min = message.seq;
        if (message.seq > max) max = message.seq;
    }
    return max > 0 ? { min, max } : null;
}

export function hydrateWindowRelation(
    held: readonly Identified[],
    cached: readonly Identified[],
    options: { cachedLastSeq?: number } = {},
): HydratedWindowRelation {
    // Pending optimistic bubbles are local UI, not a delivered page. They are re-attached after
    // the cached window is chosen; letting one decide the relation made a just-sent message look
    // newer than the whole cache and discarded the history behind it.
    const committedHeld = held.filter((message) => !isPendingMessage(message));
    if (committedHeld.length === 0) {
        return cached.length > 0 ? 'cached-newer' : 'held-newer';
    }
    const heldKeys = new Set(committedHeld.map(messageIdentityKey));
    if (cached.some((message) => heldKeys.has(messageIdentityKey(message)))) {
        return 'overlap';
    }
    // Disjoint by identity is not necessarily disjoint in the log: a live push that arrived
    // just after the cached window is adjacent at the server sequence seam and can be rejoined
    // without hiding a range. A real gap keeps the windows apart.
    const heldBounds = seqBounds(committedHeld);
    const cachedBounds = seqBounds(cached);
    const cachedMaxSeq = Math.max(
        cachedBounds?.max ?? 0,
        typeof options.cachedLastSeq === 'number' && options.cachedLastSeq > 0 ? options.cachedLastSeq : 0,
    );
    if (heldBounds && cachedMaxSeq > 0
        && heldBounds.min > cachedMaxSeq
        && heldBounds.min <= cachedMaxSeq + 1) {
        return 'overlap';
    }
    if (heldBounds && cachedBounds
        && cachedBounds.min > heldBounds.max
        && cachedBounds.min <= heldBounds.max + 1) {
        return 'overlap';
    }
    const newestHeld = committedHeld.reduce((max, message) => Math.max(max, message.createdAt ?? 0), 0);
    const newestCached = cached.reduce((max, message) => Math.max(max, message.createdAt ?? 0), 0);
    return newestCached > newestHeld ? 'cached-newer' : 'held-newer';
}

export function mergePageIntoWindow<T extends Identified>(
    held: T[],
    page: T[],
): { messages: T[]; added: T[]; replaced: T[]; fresh: number } | null {
    const byIdentity = new Map<string, T>();
    const keyOf = (message: T): string => message.localId ?? message.id;
    const queuedCopy = (message: T): boolean => isPendingMessage(message);
    for (const message of held) {
        byIdentity.set(keyOf(message), message);
    }
    const added: T[] = [];
    const replaced: T[] = [];
    for (const message of page) {
        const key = keyOf(message);
        const current = byIdentity.get(key);
        if (!current) {
            added.push(message);
            byIdentity.set(key, message);
        } else if (!queuedCopy(message) && queuedCopy(current)) {
            byIdentity.set(key, message);
            replaced.push(message);
        }
    }
    if (added.length === 0 && replaced.length === 0) {
        return null;
    }
    const messages = [...byIdentity.values()];
    messages.sort((a, b) => (a.createdAt ?? 0) - (b.createdAt ?? 0));
    return { messages, added, replaced, fresh: added.length };
}
