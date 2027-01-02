import { describe, expect, it } from 'vitest';
import { mergeSessionRoster, type PersistedSessionEntry } from './sessionRoster';
import type { LanSessionSummary } from './lanServer';

const liveSession = (over: Partial<LanSessionSummary> = {}): LanSessionSummary => ({
    happySessionId: 'live-1',
    tag: 'tag-live-1',
    directory: '/w/live',
    agent: 'cursor',
    startedBy: 'daemon',
    isAlive: true,
    ...over,
});

const stored = (over: Partial<PersistedSessionEntry> = {}): PersistedSessionEntry => ({
    sessionId: 'stored-1',
    directory: '/w/stored',
    sessionTag: 'tag-stored-1',
    agent: 'cursor',
    ...over,
});

describe('mergeSessionRoster', () => {
    it('keeps a session the daemon has only on disk, and says it is not alive', () => {
        const roster = mergeSessionRoster([], { 'stored-1': stored() }, {});
        expect(roster).toEqual([{
            happySessionId: 'stored-1',
            tag: 'tag-stored-1',
            directory: '/w/stored',
            agent: 'cursor',
            startedBy: 'daemon',
            isAlive: false,
        }]);
    });

    it('keeps a stored desktop requirement and stamps the sidecar availability', () => {
        const roster = mergeSessionRoster(
            [],
            { 'stored-1': stored({ requiresDesktop: true }) },
            {},
            { desktopAvailable: true },
        );
        expect(roster[0].desktop).toEqual({ required: true, available: true });
    });

    it('reports a stored desktop requirement as unavailable when no sidecar is present', () => {
        const roster = mergeSessionRoster([], { 'stored-1': stored({ requiresDesktop: true }) }, {});
        expect(roster[0].desktop).toEqual({ required: true, available: false });
    });

    it('reports a stored session as not alive even when the store still says running', () => {
        // The reboot case: the process was killed, so nothing ever rewrote the status.
        const roster = mergeSessionRoster([], { 'stored-1': stored({ lastHeartbeat: 42 }) }, {});
        expect(roster[0].isAlive).toBe(false);
        expect(roster[0].lastHeartbeat).toBe(42);
    });

    it('lets the live entry win, so a running session is not also listed as stopped', () => {
        const roster = mergeSessionRoster(
            [liveSession()],
            { 'live-1': stored({ sessionId: 'live-1', sessionTag: 'tag-live-1' }) },
            {},
        );
        expect(roster).toHaveLength(1);
        expect(roster[0].isAlive).toBe(true);
    });

    it('matches on the tag too, for a session the server has not named yet', () => {
        // Live under its tag with no id; stored under the id the server later issued.
        const roster = mergeSessionRoster(
            [liveSession({ happySessionId: undefined, tag: 'tag-x' })],
            { 'id-x': stored({ sessionId: 'id-x', sessionTag: 'tag-x' }) },
            {},
        );
        expect(roster).toHaveLength(1);
        expect(roster[0].tag).toBe('tag-x');
    });

    it('lists a local-first row by its uid before the server has named it', () => {
        const roster = mergeSessionRoster(
            [],
            {
                'uid-local-1': stored({
                    sessionId: 'uid-local-1',
                    sessionUid: 'uid-local-1',
                    localFirst: true,
                    sessionTag: 'tag-local-1',
                    directory: '/w/local',
                }),
            },
            {},
        );
        expect(roster).toEqual([{
            sessionUid: 'uid-local-1',
            localFirst: true,
            tag: 'tag-local-1',
            directory: '/w/local',
            agent: 'cursor',
            startedBy: 'daemon',
            isAlive: false,
        }]);
    });

    it('keeps the uid as the wire address after a local-first row is adopted', () => {
        const roster = mergeSessionRoster(
            [],
            {
                'uid-local-2': stored({
                    sessionId: 'uid-local-2',
                    sessionUid: 'uid-local-2',
                    serverSessionId: 'server-2',
                    localFirst: true,
                    sessionTag: 'tag-local-2',
                }),
            },
            {},
        );
        expect(roster).toHaveLength(1);
        expect(roster[0].happySessionId).toBe('server-2');
        expect(roster[0].sessionUid).toBe('uid-local-2');
        expect(roster[0].localFirst).toBe(true);
        expect(roster[0].serverSessionId).toBe('server-2');
    });

    it('does not list a local-first row twice when a live row and the store share its uid', () => {
        const roster = mergeSessionRoster(
            [liveSession({ happySessionId: undefined, sessionUid: 'uid-local-3', tag: 'tag-local-3' })],
            { 'uid-local-3': stored({ sessionId: 'uid-local-3', sessionUid: 'uid-local-3', localFirst: true, sessionTag: 'tag-local-3' }) },
            {},
        );
        expect(roster).toHaveLength(1);
        expect(roster[0].isAlive).toBe(true);
    });

    it('drops archived sessions from both sides — the one removal that means gone', () => {
        const roster = mergeSessionRoster(
            [liveSession({ happySessionId: 'archived-live' })],
            { 'archived-stored': stored({ sessionId: 'archived-stored' }) },
            { 'archived-live': 1, 'archived-stored': 1 },
        );
        expect(roster).toEqual([]);
    });

    it('skips the dir: placeholders the legacy migration writes', () => {
        const roster = mergeSessionRoster([], { 'dir:/w/x': stored({ sessionId: 'dir:/w/x' }) }, {});
        expect(roster).toEqual([]);
    });

    it('fills a stored session missing its directory or agent rather than dropping it', () => {
        const roster = mergeSessionRoster(
            [],
            { 'bare-1': { sessionId: 'bare-1', sessionTag: 'tag-bare-1' } },
            {},
        );
        expect(roster).toEqual([{
            happySessionId: 'bare-1',
            tag: 'tag-bare-1',
            directory: '',
            agent: '',
            startedBy: 'daemon',
            isAlive: false,
        }]);
    });

    it('lists an imported row, which is the server\'s record rather than this machine\'s process', () => {
        // The catalog is the machine's whole list now: a session it never ran is imported with the
        // server's ciphertext so its channels can answer for it. The server's list does not carry
        // the tag, so a tag cannot be what makes an imported row listable.
        const roster = mergeSessionRoster(
            [],
            {
                'elsewhere-1': {
                    sessionId: 'elsewhere-1',
                    sessionTag: '',
                    origin: 'server',
                    serverMetadata: { version: 2, value: 'cipher' },
                    dataEncryptionKey: 'key',
                },
            },
            {},
        );
        expect(roster).toEqual([{
            happySessionId: 'elsewhere-1',
            origin: 'server',
            directory: '',
            agent: '',
            startedBy: 'daemon',
            isAlive: false,
            metadataVersion: 2,
            metadata: 'cipher',
            dataEncryptionKey: 'key',
        }]);
    });

    it('still hides a legacy seed with nothing behind it', () => {
        // A row written by the older bootstrap: an id from the server's changed list, with no tag,
        // no directory, no origin and no record. Listing it would make the machine claim a session
        // that lives elsewhere, and a read against it would 404.
        const roster = mergeSessionRoster([], { 'elsewhere-1': { sessionId: 'elsewhere-1', sessionTag: '' } }, {});
        expect(roster).toEqual([]);
    });

    it('keeps both when the stored session is a different one', () => {
        const roster = mergeSessionRoster([liveSession()], { 'stored-1': stored() }, {});
        expect(roster.map((s) => s.happySessionId)).toEqual(['live-1', 'stored-1']);
        expect(roster.map((s) => s.isAlive)).toEqual([true, false]);
    });
});
