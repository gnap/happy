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
export type WindowEdges = { oldestSeq: number; hasOlderMessages: boolean };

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
        return { oldestSeq, hasOlderMessages: oldestSeq > 1 };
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
