/**
 * The log is the CLI's only copy of what a session said, so these tests focus on the ways a
 * file-backed append log goes wrong: a torn tail, rotation, and an unwritable directory.
 * Real filesystem; only `@/configuration` is mocked (temp happy home).
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { appendFileSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const state = vi.hoisted(() => ({ happyHome: '/tmp/happy-test-home' }));

vi.mock('@/configuration', () => ({
    configuration: {
        get happyHomeDir() {
            return state.happyHome;
        },
    },
}));

vi.mock('@/ui/logger', () => ({
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
}));

import { appendSessionLog, collapseSessionLogEntries, hasSessionLog, listSessionSubagents, readSessionLog, readSessionLogLastEntryAt, readSessionLogPage, readSessionLogRange, sessionLogDir, sessionLogIdentity, pruneSessionLogs, type SessionLogEntry } from './sessionLog';

let home: string;
/** Distinct tag per test: the torn-tail check is memoised per path within a process. */
const tagFor = (name: string) => `tag-${name}`;
const SITE = 'machine-1';

const entry = (n: number, dir: 'in' | 'out' = 'out'): SessionLogEntry => ({
    id: `id-${n}`,
    localId: `local-${n}`,
    dir,
    at: 1_700_000_000_000 + n,
    c: `CIPHERTEXT-${n}+/==`,
});

beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'happy-log-'));
    state.happyHome = home;
});

afterEach(() => {
    delete process.env.HAPPY_SESSION_LOG_SEGMENT_BYTES;
    delete process.env.HAPPY_SESSION_LOG_KEEP_SEGMENTS;
    rmSync(home, { recursive: true, force: true });
});

describe('sessionLog', () => {
    it('round-trips entries with the ciphertext byte-identical', () => {
        const tag = tagFor('roundtrip');
        appendSessionLog(tag, SITE, entry(1, 'in'));
        appendSessionLog(tag, SITE, entry(2));

        const read = readSessionLog(tag, SITE);
        expect(read).toEqual([entry(1, 'in'), entry(2)]);
        expect(read[0].c).toBe('CIPHERTEXT-1+/==');
    });

    it('keys the directory by writer as well as tag, so two machines never share a file', () => {
        expect(sessionLogDir('same-tag', 'machine-a')).not.toBe(sessionLogDir('same-tag', 'machine-b'));
    });

    it('reports the last entry time without reading the whole log', () => {
        const tag = tagFor('last-entry');
        appendSessionLog(tag, SITE, entry(1));
        appendSessionLog(tag, SITE, entry(2));
        expect(readSessionLogLastEntryAt(tag, SITE)).toBe(entry(2).at);
        // The helper caches by the last segment's size/mtime; an append must move it.
        appendSessionLog(tag, SITE, entry(3));
        expect(readSessionLogLastEntryAt(tag, SITE)).toBe(entry(3).at);
    });

    it('has no last entry for a session with no log', () => {
        expect(readSessionLogLastEntryAt(tagFor('absent'), SITE)).toBeUndefined();
    });

    it('stops at a torn line and recovers by truncating it on the next append', () => {
        const tag = tagFor('torn');
        appendSessionLog(tag, SITE, entry(1));
        appendSessionLog(tag, SITE, entry(2));

        // Simulate a crash mid-append: a partial line with no trailing newline.
        const dir = sessionLogDir(tag, SITE);
        const segment = join(dir, readdirSync(dir)[0]);
        appendFileSync(segment, '{"id":"id-3","localId":"local-3","dir":"out"');

        // The reader returns everything before the tear and stops cleanly.
        expect(readSessionLog(tag, SITE)).toEqual([entry(1), entry(2)]);

        // The writer drops the partial line rather than appending after it, so what was
        // unreachable becomes reachable again.
        appendSessionLog(tag, SITE, entry(4));
        expect(readSessionLog(tag, SITE)).toEqual([entry(1), entry(2), entry(4)]);
        expect(readFileSync(segment, 'utf8').endsWith('\n')).toBe(true);
    });

    it('rotates on size and prunes the oldest segments', () => {
        process.env.HAPPY_SESSION_LOG_SEGMENT_BYTES = '200';
        process.env.HAPPY_SESSION_LOG_KEEP_SEGMENTS = '2';
        const tag = tagFor('rotate');

        for (let i = 0; i < 12; i += 1) {
            appendSessionLog(tag, SITE, entry(i));
        }

        const segments = readdirSync(sessionLogDir(tag, SITE));
        expect(segments.length).toBeLessThanOrEqual(2);

        // Whatever survives is still readable end to end.
        const read = readSessionLog(tag, SITE);
        expect(read.length).toBeGreaterThan(0);
        expect(read[read.length - 1]).toEqual(entry(11));
    });

    it('never throws when the log directory cannot be created', () => {
        // A file where the log directory needs to be: every write to it will fail.
        const tag = tagFor('unwritable');
        mkdirSync(join(home, 'session-log'), { recursive: true });
        writeFileSync(sessionLogDir(tag, SITE), 'not a directory', 'utf8');

        expect(() => appendSessionLog(tag, SITE, entry(1))).not.toThrow();
        expect(readSessionLog(tag, SITE)).toEqual([]);
    });

    it('restricts permissions: 0700 on the directory, 0600 on segments', () => {
        const tag = tagFor('perms');
        appendSessionLog(tag, SITE, entry(1));

        const dir = sessionLogDir(tag, SITE);
        expect(statSync(dir).mode & 0o777).toBe(0o700);
        const segment = join(dir, readdirSync(dir)[0]);
        expect(statSync(segment).mode & 0o777).toBe(0o600);
    });

    it('prunes whole log directories older than the cutoff, sparing the caller', () => {
        const stale = tagFor('stale');
        const kept = tagFor('kept');
        appendSessionLog(stale, SITE, entry(1));
        appendSessionLog(kept, SITE, entry(2));

        pruneSessionLogs({ maxAgeMs: -1, keepDir: sessionLogDir(kept, SITE) });

        expect(readSessionLog(stale, SITE)).toEqual([]);
        expect(readSessionLog(kept, SITE)).toEqual([entry(2)]);
    });

    it('keeps a log whose directory looks old but whose segment was appended recently', () => {
        const tag = tagFor('fresh-segment');
        appendSessionLog(tag, SITE, entry(1));
        const dir = sessionLogDir(tag, SITE);
        const old = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
        // Appending to a file does not touch the directory's mtime; reproduce the live session
        // that has been appending to one segment for longer than the retention window.
        utimesSync(dir, old, old);

        pruneSessionLogs({ maxAgeMs: 7 * 24 * 60 * 60 * 1000 });

        expect(hasSessionLog(tag, SITE)).toBe(true);
        expect(readSessionLog(tag, SITE)).toEqual([entry(1)]);
    });

    it('distinguishes an absent log from an empty one', () => {
        const tag = tagFor('has-log');
        expect(hasSessionLog(tag, SITE)).toBe(false);
        appendSessionLog(tag, SITE, entry(1));
        expect(hasSessionLog(tag, SITE)).toBe(true);
    });

    describe('incremental reads', () => {
        // Without these the LAN client re-reads and re-decrypts the whole log on every poll, so
        // the cost of a tick grows with the session. The anchor is what makes polling affordable.
        const from = (tag: string, since?: string, maxBytes?: number) =>
            readSessionLogPage({ tag, site: SITE, since, maxBytes });

        it('returns only what was appended after the anchor', () => {
            const tag = tagFor('cursor');
            appendSessionLog(tag, SITE, entry(1));

            const first = from(tag, '0:0');
            expect(first.entries).toEqual([entry(1)]);
            expect(first.reset).toBe(false);

            appendSessionLog(tag, SITE, entry(2));
            const second = from(tag, first.cursor);
            expect(second.entries).toEqual([entry(2)]);
            expect(second.reset).toBe(false);
        });

        it('returns nothing when nothing was appended', () => {
            const tag = tagFor('idle');
            appendSessionLog(tag, SITE, entry(1));

            const idle = from(tag, from(tag, '0:0').cursor);
            expect(idle.entries).toEqual([]);
            expect(idle.reset).toBe(false);
        });

        it('falls back to the whole log when the anchor is unusable', () => {
            const tag = tagFor('garbage');
            appendSessionLog(tag, SITE, entry(1));

            const page = from(tag, 'not-an-anchor');
            expect(page.entries).toEqual([entry(1)]);
            expect(page.reset).toBe(true);
        });

        it('reports a reset when the anchor segment has been pruned away', () => {
            process.env.HAPPY_SESSION_LOG_SEGMENT_BYTES = '1';
            process.env.HAPPY_SESSION_LOG_KEEP_SEGMENTS = '1';
            const tag = tagFor('pruned');

            appendSessionLog(tag, SITE, entry(1));
            const first = from(tag, '0:0');

            // The next append rotates into a new segment and drops the one the anchor points at.
            appendSessionLog(tag, SITE, entry(2));

            const page = from(tag, first.cursor);
            expect(page.reset).toBe(true);
            expect(page.entries).toEqual([entry(2)]);
        });

        // A log longer than one response has to be paged: the entries leave as a single frame, and
        // the relay both refuses to carry one over its frame limit and drops the whole connection
        // when it sees one — which turns a long session into a reconnect loop rather than a read.
        it('pages at the byte budget and resumes exactly where it stopped', () => {
            const tag = tagFor('paging');
            for (let n = 1; n <= 5; n += 1) {
                appendSessionLog(tag, SITE, entry(n));
            }
            const oneEntry = JSON.stringify(entry(1)).length + 1;

            const first = from(tag, '0:0', oneEntry * 2);
            expect(first.entries).toEqual([entry(1), entry(2)]);
            expect(first.hasNewer).toBe(true);

            const second = from(tag, first.cursor, oneEntry * 2);
            expect(second.entries).toEqual([entry(3), entry(4)]);
            expect(second.hasNewer).toBe(true);

            const third = from(tag, second.cursor, oneEntry * 2);
            expect(third.entries).toEqual([entry(5)]);
            expect(third.hasNewer).toBe(false);
        });

        it('delivers an entry larger than the budget rather than stalling the reader on it', () => {
            const tag = tagFor('oversized');
            appendSessionLog(tag, SITE, entry(1));

            const page = from(tag, '0:0', 1);
            expect(page.entries).toEqual([entry(1)]);
            expect(page.hasNewer).toBe(false);
        });

        it('holds the anchor before a torn line so the repair is still delivered', () => {
            const tag = tagFor('torn-cursor');
            appendSessionLog(tag, SITE, entry(1));

            const dir = sessionLogDir(tag, SITE);
            appendFileSync(join(dir, readdirSync(dir)[0]), '{"id":"id-2"');

            const page = from(tag, '0:0');
            expect(page.entries).toEqual([entry(1)]);

            // The writer drops the partial line; whatever lands there next must not be skipped.
            appendSessionLog(tag, SITE, entry(3));
            expect(from(tag, page.cursor).entries).toEqual([entry(3)]);
        });
    });

    describe('newest page and paging back', () => {
        // A reader that has just opened a session wants the end of the log. Reading from its last
        // position instead means carrying every entry written while it was away before it can show
        // anything recent, and on a session like this one that is tens of megabytes and never
        // finishes. Older pages follow from the same anchors, in the other direction.
        const tail = (tag: string, maxBytes?: number) => readSessionLogPage({ tag, site: SITE, maxBytes });
        const before = (tag: string, anchor: string, maxBytes?: number) =>
            readSessionLogPage({ tag, site: SITE, before: anchor, maxBytes });

        it('reads the newest page when given no anchor at all', () => {
            const tag = tagFor('tail');
            for (let n = 1; n <= 3; n += 1) {
                appendSessionLog(tag, SITE, entry(n));
            }
            const oneEntry = JSON.stringify(entry(1)).length + 1;

            const page = tail(tag, oneEntry * 2);
            expect(page.entries).toEqual([entry(2), entry(3)]);
            expect(page.hasNewer).toBe(false);
            expect(page.hasOlder).toBe(true);
        });

        it('reads back towards the start, one page at a time, ending when it gets there', () => {
            const tag = tagFor('back');
            for (let n = 1; n <= 4; n += 1) {
                appendSessionLog(tag, SITE, entry(n));
            }
            const oneEntry = JSON.stringify(entry(1)).length + 1;

            const newest = tail(tag, oneEntry * 2);
            expect(newest.entries).toEqual([entry(3), entry(4)]);

            const older = before(tag, newest.older, oneEntry * 2);
            expect(older.entries).toEqual([entry(1), entry(2)]);
            expect(older.hasOlder).toBe(false);
            expect(older.hasNewer).toBe(true);

            // The anchors are the same positions read in both directions, so the page after the
            // older one is exactly the page we started from.
            expect(readSessionLogPage({ tag, site: SITE, since: older.cursor }).entries).toEqual([entry(3), entry(4)]);
        });

        it('reaches the whole log from a tail read when it is small enough to be one page', () => {
            const tag = tagFor('tail-small');
            appendSessionLog(tag, SITE, entry(1));
            appendSessionLog(tag, SITE, entry(2));

            const page = tail(tag);
            expect(page.entries).toEqual([entry(1), entry(2)]);
            expect(page.hasOlder).toBe(false);
            expect(page.hasNewer).toBe(false);
        });

        it('steps over a torn line going back, so older entries stay reachable', () => {
            const tag = tagFor('torn-back');
            appendSessionLog(tag, SITE, entry(1));
            const dir = sessionLogDir(tag, SITE);
            appendFileSync(join(dir, readdirSync(dir)[0]), '{"id":"torn"');
            appendSessionLog(tag, SITE, entry(3));

            const newest = tail(tag, 1);
            expect(newest.entries).toEqual([entry(3)]);

            const older = before(tag, newest.older, Number.MAX_SAFE_INTEGER);
            expect(older.entries).toEqual([entry(1)]);
            expect(older.hasOlder).toBe(false);
        });

        it('walks the whole log back across segments, newest page first', () => {
            process.env.HAPPY_SESSION_LOG_SEGMENT_BYTES = '1'; // one entry per segment
            const tag = tagFor('tail-segments');
            const written: SessionLogEntry[] = [];
            for (let n = 1; n <= 6; n += 1) {
                appendSessionLog(tag, SITE, entry(n));
                written.push(entry(n));
            }
            const oneEntry = JSON.stringify(entry(1)).length + 1;

            // Each page holds one entry, so the walk crosses a segment boundary on every step —
            // which is the case a real log is in whenever it is longer than one page.
            const collected: SessionLogEntry[] = [];
            let anchor = tail(tag, oneEntry);
            collected.unshift(...anchor.entries);
            expect(anchor.hasNewer).toBe(false);
            let guard = 0;
            while (anchor.hasOlder && guard++ < 20) {
                anchor = before(tag, anchor.older, oneEntry);
                collected.unshift(...anchor.entries);
            }

            expect(collected).toEqual(written);
            expect(before(tag, anchor.older, oneEntry).entries).toEqual([]);
        });
    });
});

describe('collapseSessionLogEntries', () => {
    const wire = (id: string, localId: string | null, dir: 'in' | 'out', n: number): SessionLogEntry => ({
        id, localId, dir, at: 1_700_000_000_000 + n, c: `CIPHERTEXT-${localId ?? id}`,
    });

    it('keeps the acknowledged copy and drops the queued one', () => {
        const queued = wire('local-1', 'local-1', 'out', 1);
        const echoed = wire('server-1', 'local-1', 'in', 2);
        expect(collapseSessionLogEntries([queued, echoed])).toEqual([echoed]);
    });

    it('keeps the acknowledged copy even when it comes first', () => {
        const queued = wire('local-1', 'local-1', 'out', 2);
        const echoed = wire('server-1', 'local-1', 'in', 1);
        expect(collapseSessionLogEntries([echoed, queued])).toEqual([echoed]);
    });

    it('keeps the first position, so the page stays in log order', () => {
        const a = wire('local-a', 'local-a', 'out', 1);
        const b = wire('local-b', 'local-b', 'out', 2);
        const echoedA = wire('server-a', 'local-a', 'in', 3);
        expect(collapseSessionLogEntries([a, b, echoedA])).toEqual([echoedA, b]);
    });

    it('passes through entries with no identity to collapse on', () => {
        const noId = wire('only-id', null, 'in', 1);
        expect(collapseSessionLogEntries([noId])).toEqual([noId]);
    });

    it('collapses repeated deliveries of the same direction', () => {
        const first = wire('server-1', 'local-1', 'in', 1);
        const again = wire('server-2', 'local-1', 'in', 2);
        expect(collapseSessionLogEntries([first, again])).toEqual([again]);
    });
});

describe('sub-agent streams', () => {
    const sub = (n: number, subagent: string, taskCall = 'call-a'): SessionLogEntry => ({
        ...entry(n),
        subagent,
        taskCall,
    });

    it('reads one sub-agent stream without the main thread or its siblings', () => {
        const tag = tagFor('subagent-forward');
        appendSessionLog(tag, SITE, sub(1, 'a'));
        appendSessionLog(tag, SITE, entry(2)); // main thread
        appendSessionLog(tag, SITE, sub(3, 'a'));
        appendSessionLog(tag, SITE, sub(4, 'b', 'call-b'));
        appendSessionLog(tag, SITE, sub(5, 'a'));

        const page = readSessionLogPage({ tag, site: SITE, since: '0:0', subagent: 'a' });
        expect(page.entries.map((e) => e.id)).toEqual(['id-1', 'id-3', 'id-5']);
        expect(page.entries.every((e) => e.subagent === 'a')).toBe(true);
    });

    it('filters the main thread without counting sub-agent entries', () => {
        const tag = tagFor('main-thread');
        appendSessionLog(tag, SITE, entry(1));
        appendSessionLog(tag, SITE, sub(2, 'a'));
        appendSessionLog(tag, SITE, sub(3, 'a'));
        appendSessionLog(tag, SITE, entry(4));
        appendSessionLog(tag, SITE, sub(5, 'b', 'call-b'));

        const all = readSessionLogPage({ tag, site: SITE, mainThread: true });
        expect(all.entries.map((e) => e.id)).toEqual(['id-1', 'id-4']);

        const newest = readSessionLogPage({ tag, site: SITE, maxEntries: 1, mainThread: true });
        expect(newest.entries.map((e) => e.id)).toEqual(['id-4']);
        expect(newest.hasOlder).toBe(true);
        const older = readSessionLogPage({
            tag, site: SITE, before: newest.older, maxEntries: 1, mainThread: true,
        });
        expect(older.entries.map((e) => e.id)).toEqual(['id-1']);
    });

    it('pages a sub-agent stream backwards', () => {
        const tag = tagFor('subagent-backward');
        for (let n = 1; n <= 5; n += 1) {
            appendSessionLog(tag, SITE, sub(n, 'a'));
        }

        const newest = readSessionLogPage({ tag, site: SITE, maxEntries: 2, subagent: 'a' });
        expect(newest.entries.map((e) => e.id)).toEqual(['id-4', 'id-5']);
        expect(newest.hasOlder).toBe(true);

        const older = readSessionLogPage({ tag, site: SITE, before: newest.older, maxEntries: 2, subagent: 'a' });
        expect(older.entries.map((e) => e.id)).toEqual(['id-2', 'id-3']);
    });

    it('moves the cursor past entries a filtered forward read skipped', () => {
        const tag = tagFor('subagent-empty-forward');
        appendSessionLog(tag, SITE, entry(1));
        appendSessionLog(tag, SITE, entry(2));

        const empty = readSessionLogPage({ tag, site: SITE, since: '0:0', subagent: 'a' });
        expect(empty.entries).toEqual([]);
        expect(empty.cursor).not.toBe('0:0');
        // The same range is not asked for again.
        expect(readSessionLogPage({ tag, site: SITE, since: empty.cursor, subagent: 'a' }).entries).toEqual([]);

        appendSessionLog(tag, SITE, sub(3, 'a'));
        const next = readSessionLogPage({ tag, site: SITE, since: empty.cursor, subagent: 'a' });
        expect(next.entries.map((e) => e.id)).toEqual(['id-3']);
    });

    it('lists every sub-agent with its entries and task call', () => {
        const tag = tagFor('subagent-list');
        appendSessionLog(tag, SITE, sub(1, 'a', 'call-a'));
        appendSessionLog(tag, SITE, entry(2));
        appendSessionLog(tag, SITE, sub(3, 'a', 'call-a'));
        appendSessionLog(tag, SITE, sub(4, 'b', 'call-b'));

        expect(listSessionSubagents({ tag, site: SITE })).toEqual([
            { subagent: 'a', taskCall: 'call-a', entries: 2, firstAt: entry(1).at, lastAt: sub(3, 'a').at },
            { subagent: 'b', taskCall: 'call-b', entries: 1, firstAt: entry(4).at, lastAt: entry(4).at },
        ]);
    });

    it('carries the latest plaintext display metadata mirrored by the writer', () => {
        const tag = tagFor('subagent-metadata');
        appendSessionLog(tag, SITE, {
            ...entry(1),
            subagent: 'a',
            taskCall: 'call-a',
            description: 'Review the auth module',
            agentType: 'general-purpose',
            status: 'running',
            startModel: 'claude-opus-5-5',
        });
        appendSessionLog(tag, SITE, {
            ...entry(2),
            subagent: 'a',
            taskCall: 'call-a',
            status: 'completed',
            model: 'claude-sonnet-4-5',
        });

        expect(listSessionSubagents({ tag, site: SITE })).toEqual([{
            subagent: 'a',
            taskCall: 'call-a',
            entries: 2,
            firstAt: entry(1).at,
            lastAt: entry(2).at,
            description: 'Review the auth module',
            agentType: 'general-purpose',
            status: 'completed',
            startModel: 'claude-opus-5-5',
            model: 'claude-sonnet-4-5',
        }]);
    });
});

describe('sessionLogIdentity', () => {
    it('reads the id from a session protocol payload', () => {
        expect(sessionLogIdentity({ role: 'session', content: { id: 'e', subagent: 'a', taskCall: 'call-a' } }))
            .toEqual({ subagent: 'a', taskCall: 'call-a' });
    });

    it('reads the id from a lifecycle payload, one level deeper', () => {
        expect(sessionLogIdentity({ role: 'session', content: { type: 'session', data: { subagent: 'a' } } }))
            .toEqual({ subagent: 'a' });
    });

    it('says nothing for a main-thread or non-object payload', () => {
        expect(sessionLogIdentity({ role: 'session', content: { id: 'e' } })).toEqual({});
        expect(sessionLogIdentity('ciphertext')).toEqual({});
    });

    it('mirrors the writer stamp from a session envelope', () => {
        expect(sessionLogIdentity({
            role: 'session',
            content: { id: 'e', sid: 'tag-1', site: 'machine-1', n: 7 },
        })).toEqual({ site: 'machine-1', n: 7 });
    });

    it('mirrors the writer stamp from an agent record, even when it carries a data object', () => {
        // The legacy agent shapes keep `(sid, site, n)` on `content` beside `data`; reading only
        // `data` would miss the stamp on every cursor event.
        expect(sessionLogIdentity({
            role: 'agent',
            content: { id: 'e', type: 'event', data: { text: 'x' }, site: 'machine-1', n: 9 },
        })).toEqual({ site: 'machine-1', n: 9 });
    });

    it('ignores a counter that is not a non-negative integer', () => {
        expect(sessionLogIdentity({ role: 'session', content: { site: 'm', n: -1 } })).toEqual({ site: 'm' });
        expect(sessionLogIdentity({ role: 'session', content: { site: 'm', n: 1.5 } })).toEqual({ site: 'm' });
    });
});

describe('collapseSessionLogEntries tags', () => {
    it('keeps the stream identity from the copy it drops', () => {
        // The outbound copy is the only one whose plaintext carried the id and the writer stamp;
        // the echo is preferred because it has the server id, and it must not erase what it could
        // not know.
        const outbound = { ...entry(1), subagent: 'a', taskCall: 'call-a', site: 'machine-1', n: 3 };
        const echo = { ...entry(2, 'in'), localId: outbound.localId, id: 'server-1' };
        expect(collapseSessionLogEntries([outbound, echo])).toEqual([
            { ...echo, subagent: 'a', taskCall: 'call-a', site: 'machine-1', n: 3 },
        ]);
    });
});

describe('writer stamp mirror', () => {
    it('keeps site and n beside the ciphertext through a write and a read', () => {
        const tag = tagFor('stamp-mirror');
        appendSessionLog(tag, SITE, { ...entry(1), site: 'machine-1', n: 4 });

        expect(readSessionLog(tag, SITE)).toEqual([{ ...entry(1), site: 'machine-1', n: 4 }]);
    });
});

describe('readSessionLogRange', () => {
    it('reads one writer\'s counters and nothing else', () => {
        const tag = tagFor('range');
        appendSessionLog(tag, SITE, { ...entry(1), site: 'machine-1', n: 0 });
        appendSessionLog(tag, SITE, entry(2)); // a main-thread record with no mirrored stamp
        appendSessionLog(tag, SITE, { ...entry(3), site: 'machine-1', n: 3 });
        appendSessionLog(tag, SITE, { ...entry(4), site: 'machine-1', n: 2 });

        expect(readSessionLogRange({ tag, site: 'machine-1', fromN: 1, toN: 2 }).map((e) => e.id))
            .toEqual(['id-4']);
        // Log order, not counter order: the range is a repair, and the reader applies by id.
        expect(readSessionLogRange({ tag, site: 'machine-1', fromN: 0, toN: 3 }).map((e) => e.id))
            .toEqual(['id-1', 'id-3', 'id-4']);
        expect(readSessionLogRange({ tag, site: 'another-machine', fromN: 0, toN: 3 })).toEqual([]);
    });

    it('bounds the repair, so a claim of thousands cannot become the whole log', () => {
        const tag = tagFor('range-cap');
        for (let n = 0; n < 10; n += 1) {
            appendSessionLog(tag, SITE, { ...entry(n + 1), site: 'machine-1', n });
        }

        expect(readSessionLogRange({ tag, site: 'machine-1', fromN: 0, toN: 9, maxEntries: 3 }))
            .toHaveLength(3);
    });
});
