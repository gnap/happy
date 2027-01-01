import { isPendingMessage, messageIdentityKey } from './messageIdentity';

/**
 * What a latest server page should do to the held window.
 *
 * A cold open can hydrate an old cached window while the session has moved far past it. The read
 * anchored at the latest page then starts beyond the cached window's end, with a range neither
 * side holds between them. Merging by time would draw one continuous conversation across that
 * hole, and the floor would come from the old cache row so scrollback would not even try to fill
 * it. The newer page replaces the window instead; the range behind it is reached by paging back.
 */
export type ServerPageDisposition = 'append' | 'replace';

export function planServerPageApplication(args: {
    heldMessages: readonly { id: string; localId?: string | null; seq?: number }[];
    pageMessages: readonly { id: string; localId?: string | null; seq?: number }[];
    /** The last raw position the cache window knew, including non-display slots. */
    previousLastSeq?: number;
}): ServerPageDisposition {
    const { heldMessages, pageMessages } = args;
    if (heldMessages.length === 0 || pageMessages.length === 0) {
        return 'append';
    }
    const pageMinSeq = pageMessages.reduce((min, message) => {
        if (typeof message.seq !== 'number' || message.seq <= 0) return min;
        return min === 0 || message.seq < min ? message.seq : min;
    }, 0);
    const committedHeld = heldMessages.filter((message) => !isPendingMessage(message));
    const heldKeys = new Set(committedHeld.map(messageIdentityKey));
    const identityOverlap = pageMessages.some((message) => heldKeys.has(messageIdentityKey(message)));
    const heldMaxSeq = committedHeld.reduce((max, message) =>
        typeof message.seq === 'number' && message.seq > max ? message.seq : max, 0);
    // A live push can leave a newer outlier attached to an older cached window. If the page
    // overlaps that outlier and starts past a gap in the older held range, appending would join
    // both ranges across the hole; replace with the page and let paging back fill the range.
    // A page purely newer than the whole held window is left to the floor check below, which can
    // use the cached raw last seq for a non-display slot at the seam.
    if (pageMinSeq > 1 && heldMaxSeq >= pageMinSeq) {
        const lowerHeldMax = committedHeld.reduce((max, message) => {
            if (typeof message.seq !== 'number' || message.seq <= 0 || message.seq >= pageMinSeq) {
                return max;
            }
            return message.seq > max ? message.seq : max;
        }, 0);
        if (lowerHeldMax > 0 && lowerHeldMax < pageMinSeq - 1) {
            return 'replace';
        }
    }
    if (identityOverlap) {
        return 'append';
    }
    if (heldMaxSeq <= 0 || pageMinSeq <= 0) {
        // Without comparable server coordinates a disjoint range cannot be proven; keep the
        // existing merge behavior.
        return 'append';
    }
    const heldFloor = Math.max(
        heldMaxSeq,
        typeof args.previousLastSeq === 'number' && args.previousLastSeq > 0 ? args.previousLastSeq : 0,
    );
    return pageMinSeq > heldFloor + 1 ? 'replace' : 'append';
}

export type WindowEdges = { oldestSeq: number; hasOlderMessages: boolean };

/**
 * The window edges a server message read establishes.
 *
 * The cache does not hold the whole conversation, and the read that follows hydration is anchored
 * at the session's latest page rather than at the cache's floor. A hot window of rows 141-200 plus
 * a latest page of rows 103-202 is one window covering 103-202: the page reached *below* the
 * cache, so the previous `oldestSeq` (141) and `hasOlderMessages` (false) describe a narrower
 * window than the one now held. Keeping them says "no older history" while rows 1-102 sit behind
 * the reader — the conversation stops paging and the rest reads as empty.
 *
 * The floor is therefore the oldest server seq actually held, and the cache's previous answer is
 * only a fallback for a window with no server coordinate at all. `hasOlderMessages` stays true if
 * either this window or the previous answer said so: the other channel may hold older rows that
 * carry no server seq.
 */
export function resolveWindowEdges(args: {
    /** Messages held after this read was merged, sorted or not. */
    heldMessages: readonly { seq?: number }[];
    /** The window's floor before this read. */
    previousOldestSeq: number;
    /** The window's history flag before this read. */
    previousHasOlderMessages: boolean;
    /** The smallest seq in the page just read, or 0 when it carried none. */
    pageMinSeq: number;
    /** Whether this read started a fresh window (no cache and no held messages). */
    coldStart: boolean;
}): WindowEdges {
    const heldOldestSeq = args.heldMessages.reduce((oldest, message) => {
        if (typeof message.seq !== 'number' || message.seq <= 0) {
            return oldest;
        }
        return oldest === 0 || message.seq < oldest ? message.seq : oldest;
    }, 0);

    if (args.coldStart) {
        const oldestSeq = heldOldestSeq > 0
            ? heldOldestSeq
            : args.pageMinSeq > 0
                ? args.pageMinSeq
                : 1;
        return {
            oldestSeq,
            hasOlderMessages: oldestSeq > 1 || args.previousHasOlderMessages,
        };
    }

    const oldestSeq = heldOldestSeq > 0
        ? heldOldestSeq
        : args.previousOldestSeq > 0
            ? args.previousOldestSeq
            : args.pageMinSeq;
    return {
        oldestSeq,
        hasOlderMessages: oldestSeq > 1 || args.previousHasOlderMessages,
    };
}
