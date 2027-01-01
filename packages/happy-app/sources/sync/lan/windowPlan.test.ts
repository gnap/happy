import { describe, expect, it } from 'vitest';
import { carryOlderThanPage, daemonWindowEdges, judgeDaemonPage, judgeStaleAnchor, pageHasNewerMessages, pageMovedTheLog, planDaemonRead } from './windowPlan';

describe('pageHasNewerMessages', () => {
    it('is false when a short replacement page is older than the newest held message', () => {
        // Store order is newest-first; the guard must compare against the newest message, not the
        // last array element (the oldest one).
        const held = [{ createdAt: 1000 }, { createdAt: 700 }, { createdAt: 100 }];
        expect(pageHasNewerMessages(held, [{ createdAt: 300 }, { createdAt: 600 }])).toBe(false);
    });

    it('is true when the page carries a message newer than the held window', () => {
        const held = [{ createdAt: 1000 }, { createdAt: 100 }];
        expect(pageHasNewerMessages(held, [{ createdAt: 900 }, { createdAt: 1200 }])).toBe(true);
    });

    it('is false for an empty page', () => {
        expect(pageHasNewerMessages([{ createdAt: 100 }], [])).toBe(false);
    });
});

describe('planDaemonRead', () => {
    it('continues from the window it already holds', () => {
        expect(planDaemonRead({ cursor: '2:40' })).toEqual({
            page: { kind: 'follow', cursor: '2:40' },
            replace: false,
        });
    });

    it('reads the newest page when it holds nothing, and replaces what the store has', () => {
        // Nothing held means nothing to extend: the messages a store may still carry came from a
        // window this App cannot place, so the page replaces them rather than joining them.
        expect(planDaemonRead(null)).toEqual({ page: { kind: 'tail' }, replace: true });
    });
});

describe('pageMovedTheLog', () => {
    it('is false for a page that reached the end of the log', () => {
        expect(pageMovedTheLog({ hasNewer: false, reset: false })).toBe(false);
    });

    it('is true when the page was cut short, so the log is further than one page', () => {
        expect(pageMovedTheLog({ hasNewer: true, reset: false })).toBe(true);
    });

    it('is true when the anchor was pruned, so what is held describes a different log', () => {
        expect(pageMovedTheLog({ hasNewer: false, reset: true })).toBe(true);
    });
});

describe('judgeStaleAnchor', () => {
    it('extends a held window instead of replacing it with a log that may be shorter', () => {
        // A stale persisted cursor means the tail is the only page this log can answer with. It is
        // not the whole conversation, so it may not stand in for the window the App already has.
        expect(judgeStaleAnchor({ hasWindow: true })).toEqual({ kind: 'extend' });
    });

    it('replaces when there is no window to keep', () => {
        expect(judgeStaleAnchor({ hasWindow: false })).toEqual({ kind: 'replace' });
    });
});

describe('daemonWindowEdges', () => {
    it('keeps the link floor across a normal follow read', () => {
        expect(daemonWindowEdges({
            replace: false,
            staleReRead: false,
            anchor: { older: '0:400', hasOlder: true },
            read: { older: '0:900', hasOlder: false },
        })).toEqual({ older: '0:400', hasOlder: true });
    });

    it('adopts the tail edges after a stale persisted anchor was re-read', () => {
        // The persisted floor claimed the log started at 0 with nothing older. The stale cursor
        // was re-read from the tail, whose page knows the real older edge; keeping the dead
        // anchor made Load older skip the daemon's own history.
        expect(daemonWindowEdges({
            replace: false,
            staleReRead: true,
            anchor: { older: '0:0', hasOlder: false },
            read: { older: '0:1279335', hasOlder: true },
        })).toEqual({ older: '0:1279335', hasOlder: true });
    });

    it('takes the page edges for a replacement', () => {
        expect(daemonWindowEdges({
            replace: true,
            staleReRead: false,
            anchor: { older: '0:400', hasOlder: true },
            read: { older: '0:900', hasOlder: true },
        })).toEqual({ older: '0:900', hasOlder: true });
    });
});

describe('carryOlderThanPage', () => {
    const message = (id: string, createdAt: number, localId?: string) => ({ id, createdAt, localId });

    it('keeps history older than the newest page instead of erasing it', () => {
        const held = [message('new-1', 500), message('old-1', 100), message('old-2', 200)];
        const page = [message('new-1', 500), message('new-2', 600)];
        expect(carryOlderThanPage(held, page)).toEqual([message('old-1', 100), message('old-2', 200)]);
    });

    it('does not carry a message the page repeats under its local id', () => {
        const held = [message('cli-id', 100, 'local-1'), message('old', 50)];
        const page = [message('server-id', 100, 'local-1')];
        expect(carryOlderThanPage(held, page)).toEqual([message('old', 50)]);
    });

    it('carries nothing when the page is empty', () => {
        expect(carryOlderThanPage([message('old', 100)], [])).toEqual([]);
    });
});

describe('judgeDaemonPage', () => {
    const page = (over: { hasNewer?: boolean; reset?: boolean } = {}) => ({ hasNewer: false, reset: false, ...over });

    it('extends what is held when the page reached the end of the log', () => {
        expect(judgeDaemonPage({ planned: { replace: false }, hasWindow: true, read: page() }))
            .toEqual({ kind: 'extend' });
    });

    it('replaces only when there is nothing to throw away', () => {
        // The invariant that costs a conversation: a replacement *is* the window, so a reader with
        // one keeps it — unless one of the two cases below says the page cannot join to it.
        expect(judgeDaemonPage({ planned: { replace: true }, hasWindow: false, read: page() }))
            .toEqual({ kind: 'replace' });
        expect(judgeDaemonPage({ planned: { replace: true }, hasWindow: true, read: page() }))
            .toEqual({ kind: 'extend' });
    });

    it('reads the newest page when the reader is further behind than one page', () => {
        // The page was cut short at its budget, which says the log is more than a page further on
        // than the anchor. Walking it is falling behind at a fixed rate, on a reader that is not
        // reading — so the window goes to the newest page instead, and the rest is paged back.
        expect(judgeDaemonPage({ planned: { replace: false }, hasWindow: true, read: page({ hasNewer: true }) }))
            .toEqual({ kind: 'replace-from-tail' });
    });

    it('goes to the newest page when the anchor was pruned', () => {
        // A reset page starts at the *beginning* of the log the daemon serves, which is the
        // opposite end of the conversation from the held window. Joining them would skip every
        // message in between and call the span cached; the reader belongs at the present.
        expect(judgeDaemonPage({ planned: { replace: false }, hasWindow: true, read: page({ reset: true }) }))
            .toEqual({ kind: 'replace-from-tail' });
    });

    it('replaces a reset page when there is no window to keep', () => {
        expect(judgeDaemonPage({ planned: { replace: true }, hasWindow: false, read: page({ reset: true }) }))
            .toEqual({ kind: 'replace' });
    });

    it('keeps the window when the read did not serve this session at all', () => {
        expect(judgeDaemonPage({ planned: { replace: true }, hasWindow: true, read: null }))
            .toEqual({ kind: 'keep' });
        expect(judgeDaemonPage({ planned: { replace: false }, hasWindow: false, read: null }))
            .toEqual({ kind: 'keep' });
    });
});
