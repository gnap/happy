import { describe, expect, it } from 'vitest';
import { collapseDuplicateMessages, hydrateWindowRelation, mergePageIntoWindow } from './messageIdentity';

const queued = { id: 'local-1', localId: 'local-1', createdAt: 100 };
const echoed = { id: 'server-1', localId: 'local-1', createdAt: 100 };

describe('collapseDuplicateMessages', () => {
    it('collapses the queued copy and the server echo into the copy carrying the server id', () => {
        expect(collapseDuplicateMessages([queued, echoed])).toEqual([echoed]);
    });

    it('does not care which copy came first', () => {
        expect(collapseDuplicateMessages([echoed, queued])).toEqual([echoed]);
    });

    it('keeps one entry where the first delivery stood, so page order is unchanged', () => {
        const other = { id: 'other', localId: null, createdAt: 90 };
        const later = { id: 'other-2', localId: null, createdAt: 110 };
        expect(collapseDuplicateMessages([other, queued, later, echoed])).toEqual([other, echoed, later]);
    });

    it('keeps the later copy when neither carries a server id', () => {
        const first = { id: 'a', localId: 'same', createdAt: 100 };
        const second = { id: 'b', localId: 'same', createdAt: 200 };
        expect(collapseDuplicateMessages([first, second])).toEqual([second]);
    });

    it('leaves messages without a localId alone', () => {
        const a = { id: 'a', localId: null, createdAt: 1 };
        const b = { id: 'b', localId: null, createdAt: 2 };
        expect(collapseDuplicateMessages([a, b])).toEqual([a, b]);
    });

    it('collapses more than two deliveries of one message', () => {
        const third = { id: 'server-1', localId: 'local-1', createdAt: 300 };
        expect(collapseDuplicateMessages([queued, third, echoed])).toEqual([third]);
    });

    it('prefers the server echo over a stored pending bubble even when it is newer', () => {
        const storedPending = { id: 'display-random', localId: 'local-1', pending: true, createdAt: 300 };
        expect(collapseDuplicateMessages([storedPending, echoed])).toEqual([echoed]);
    });
});

describe('hydrateWindowRelation', () => {
    it('joins a cached window that shares a message with the held slice', () => {
        const held = [{ id: 'server-3', localId: 'local-3', createdAt: 300 }];
        const cached = [{ id: 'server-1', localId: 'local-1', createdAt: 100 }, held[0]];
        expect(hydrateWindowRelation(held, cached)).toBe('overlap');
    });

    it('refuses to join a cache that ends hours before the held slice', () => {
        const held = [{ id: 'live-now', localId: 'local-live-now', createdAt: 20_000 }];
        const cached = [
            { id: 'old-1', localId: 'old-1', createdAt: 1_000 },
            { id: 'old-2', localId: 'old-2', createdAt: 2_000 },
        ];
        expect(hydrateWindowRelation(held, cached)).toBe('held-newer');
    });

    it('uses a cache newer than a stale held slice', () => {
        const held = [{ id: 'stale', localId: 'stale', createdAt: 1_000 }];
        const cached = [{ id: 'newer', localId: 'newer', createdAt: 20_000 }];
        expect(hydrateWindowRelation(held, cached)).toBe('cached-newer');
    });

    it('joins a live slice that starts immediately after the cached sequence range', () => {
        // The live push arrived after the cache was written; its server seq is the next slot,
        // not a gap, so the cached history can be kept behind it.
        const cached = [
            { id: 'c-59', localId: 'l-59', createdAt: 1_000, seq: 59 },
            { id: 'c-60', localId: 'l-60', createdAt: 1_050, seq: 60 },
        ];
        const held = [{ id: 'h-61', localId: 'l-61', createdAt: 20_000, seq: 61 }];
        expect(hydrateWindowRelation(held, cached, { cachedLastSeq: 60 })).toBe('overlap');
        // The raw page may end with a non-displayed record, so the saved lastSeq can be one ahead
        // of the newest visible cached message.
        const sparseCached = [{ id: 'c-59', localId: 'l-59', createdAt: 1_000, seq: 59 }];
        expect(hydrateWindowRelation(held, sparseCached, { cachedLastSeq: 60 })).toBe('overlap');
    });

    it('keeps windows with a real sequence gap apart', () => {
        const cached = [{ id: 'c-10', localId: 'l-10', createdAt: 1_000, seq: 10 }];
        const held = [{ id: 'h-20', localId: 'l-20', createdAt: 20_000, seq: 20 }];
        expect(hydrateWindowRelation(held, cached, { cachedLastSeq: 10 })).toBe('held-newer');
    });

    it('joins adjacent reverse-order windows too', () => {
        const held = [{ id: 'h-10', localId: 'l-10', createdAt: 1_000, seq: 10 }];
        const cached = [{ id: 'c-11', localId: 'l-11', createdAt: 20_000, seq: 11 }];
        expect(hydrateWindowRelation(held, cached)).toBe('overlap');
    });

    it('lets the cached window win over a pending optimistic message', () => {
        // Sending a message while the cache is still loading must not make the cache look stale
        // and discard the conversation behind it.
        const pending = { id: 'local-now', localId: 'local-now', createdAt: 50_000 };
        const cached = [
            { id: 'c-59', localId: 'l-59', createdAt: 1_000, seq: 59 },
            { id: 'c-60', localId: 'l-60', createdAt: 1_050, seq: 60 },
        ];
        expect(hydrateWindowRelation([pending], cached, { cachedLastSeq: 60 })).toBe('cached-newer');
    });

    it('recognises a stored optimistic bubble whose display id was allocated by the reducer', () => {
        const storedPending = { id: 'display-random', localId: 'local-now', pending: true, createdAt: 50_000 };
        const cached = [
            { id: 'c-59', localId: 'l-59', createdAt: 1_000, seq: 59 },
            { id: 'c-60', localId: 'l-60', createdAt: 1_050, seq: 60 },
        ];
        expect(hydrateWindowRelation([storedPending], cached, { cachedLastSeq: 60 })).toBe('cached-newer');
    });
});

describe('mergePageIntoWindow', () => {
    const held = [
        { id: 'server-1', localId: 'local-1', createdAt: 100 },
        { id: 'server-2', localId: 'local-2', createdAt: 200 },
        { id: 'server-3', localId: 'local-3', createdAt: 300 },
    ];

    it('returns null for a page the window already holds', () => {
        expect(mergePageIntoWindow(held, [...held])).toBeNull();
    });

    it('returns null for a shorter page of the same messages — the shrinking replacement', () => {
        expect(mergePageIntoWindow(held, held.slice(1))).toBeNull();
    });

    it('adds messages the window does not hold, around what it does', () => {
        const fresh = { id: 'server-4', localId: 'local-4', createdAt: 400 };
        const result = mergePageIntoWindow(held, [held[2], fresh]);
        expect(result).not.toBeNull();
        expect(result!.fresh).toBe(1);
        expect(result!.messages).toEqual([...held, fresh]);
    });

    it('merges a non-adjacent page by time rather than replacing the window', () => {
        // The fresh-daemon shape: the page starts after a gap and is shorter than what is held.
        const page = [
            { id: 'daemon-9', localId: 'local-9', createdAt: 250 },
        ];
        const result = mergePageIntoWindow(held, page);
        expect(result!.messages).toHaveLength(4);
        expect(result!.messages.map((m) => m.createdAt)).toEqual([100, 200, 250, 300]);
    });

    it('upgrades a held queued copy to the page copy carrying the server id', () => {
        const window = [
            { id: 'local-2', localId: 'local-2', createdAt: 200 },
        ];
        const page = [
            { id: 'server-2', localId: 'local-2', createdAt: 200 },
        ];
        const result = mergePageIntoWindow(window, page);
        expect(result?.messages.map((message) => message.id)).toEqual(['server-2']);
        expect(result?.added).toHaveLength(0);
        expect(result?.replaced.map((message) => message.id)).toEqual(['server-2']);
    });

    it('keeps the cached acknowledged copy instead of an echoed pending bubble', () => {
        const cached = [
            { id: 'server-1', localId: 'local-1', createdAt: 100 },
        ];
        const pending = [
            { id: 'local-1', localId: 'local-1', createdAt: 100 },
        ];
        expect(mergePageIntoWindow(cached, pending)).toBeNull();
    });

    it('keeps the cached server copy instead of a stored pending bubble', () => {
        const cached = [
            { id: 'server-1', localId: 'local-1', createdAt: 100 },
        ];
        const pending = [
            { id: 'display-random', localId: 'local-1', pending: true, createdAt: 100 },
        ];
        expect(mergePageIntoWindow(cached, pending)).toBeNull();
    });

    it('re-attaches a pending optimistic message after the cached window', () => {
        const cached = [
            { id: 'server-1', localId: 'local-1', createdAt: 100 },
            { id: 'server-2', localId: 'local-2', createdAt: 200 },
        ];
        const pending = [
            { id: 'local-now', localId: 'local-now', createdAt: 300 },
        ];
        const result = mergePageIntoWindow(cached, pending);
        expect(result!.messages.map((message) => message.id)).toEqual(['server-1', 'server-2', 'local-now']);
    });

    it('sorts the merged set by createdAt', () => {
        const page = [
            { id: 'daemon-0', localId: 'local-0', createdAt: 50 },
            { id: 'daemon-9', localId: 'local-9', createdAt: 350 },
        ];
        const result = mergePageIntoWindow(held, page);
        expect(result!.messages.map((m) => m.createdAt)).toEqual([50, 100, 200, 300, 350]);
    });
});
