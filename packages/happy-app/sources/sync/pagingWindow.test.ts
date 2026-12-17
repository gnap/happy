import { describe, expect, it } from 'vitest';
import { resolveWindowEdges } from './pagingWindow';

const seq = (values: number[]) => values.map((value) => ({ seq: value }));

describe('resolveWindowEdges', () => {
    it('moves the floor down when the read reaches below the hydrated hot window', () => {
        // Cache held 141-200 and said there was nothing older; the latest page carried 103-202.
        // The union is one window from 103, so the cache's answer is now false.
        const edges = resolveWindowEdges({
            heldMessages: seq([200, 199, 103]),
            previousOldestSeq: 141,
            previousHasOlderMessages: false,
            pageMinSeq: 103,
            coldStart: false,
        });

        expect(edges).toEqual({ oldestSeq: 103, hasOlderMessages: true });
    });

    it('keeps the cache floor when the read only appended newer rows', () => {
        const edges = resolveWindowEdges({
            heldMessages: seq([202, 201, 200, 141]),
            previousOldestSeq: 141,
            previousHasOlderMessages: true,
            pageMinSeq: 201,
            coldStart: false,
        });

        expect(edges).toEqual({ oldestSeq: 141, hasOlderMessages: true });
    });

    it('keeps the previous history answer when the window carries no server seq', () => {
        // A daemon window has no seq; the cache's answer is the only history signal.
        const edges = resolveWindowEdges({
            heldMessages: [{}, {}],
            previousOldestSeq: 0,
            previousHasOlderMessages: true,
            pageMinSeq: 0,
            coldStart: false,
        });

        expect(edges).toEqual({ oldestSeq: 0, hasOlderMessages: true });
    });

    it('establishes a floor from the page when the held window has no seq', () => {
        const edges = resolveWindowEdges({
            heldMessages: seq([200, 103]),
            previousOldestSeq: 0,
            previousHasOlderMessages: false,
            pageMinSeq: 103,
            coldStart: false,
        });

        expect(edges).toEqual({ oldestSeq: 103, hasOlderMessages: true });
    });

    it('ends paging at the first server row on a cold read', () => {
        const edges = resolveWindowEdges({
            heldMessages: seq([100, 1]),
            previousOldestSeq: 0,
            previousHasOlderMessages: false,
            pageMinSeq: 1,
            coldStart: true,
        });

        expect(edges).toEqual({ oldestSeq: 1, hasOlderMessages: false });
    });

    it('treats an empty cold page as a complete conversation', () => {
        const edges = resolveWindowEdges({
            heldMessages: [],
            previousOldestSeq: 0,
            previousHasOlderMessages: false,
            pageMinSeq: 0,
            coldStart: true,
        });

        expect(edges).toEqual({ oldestSeq: 1, hasOlderMessages: false });
    });
});
