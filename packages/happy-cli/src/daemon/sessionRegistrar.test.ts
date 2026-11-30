import { describe, expect, it, vi } from 'vitest';
import { SessionRegistrar } from './sessionRegistrar';
import type { SessionCreateRecord } from '@/api/sessionCreateRecord';
import type { OutboxState } from '@/api/outboxPersistence';

const makeRecord = (over: Partial<SessionCreateRecord> = {}): SessionCreateRecord => ({
    v: 1,
    tag: 'tag-1',
    sessionUid: 'uid-1',
    metadata: 'cipher-metadata',
    metadataVersion: 0,
    agentState: null,
    agentStateVersion: 0,
    dataEncryptionKey: 'wrapped-key',
    localId: 'tag-1',
    createdAt: 1,
    ...over,
});

const outbox = (): OutboxState => ({
    entries: [
        { localId: 'local-1', content: 'cipher-1' },
        { localId: 'local-2', content: 'cipher-2' },
    ],
    nextN: 2,
});

describe('SessionRegistrar', () => {
    it('creates the session once, then replays each outbox entry once', async () => {
        const calls: Array<{ url: string; body: unknown }> = [];
        const post = vi.fn(async (url: string, body: unknown) => {
            calls.push({ url, body });
            if (url.endsWith('/v1/sessions')) {
                return { data: { session: { id: 'server-1', seq: 7 } } };
            }
            return { data: { messages: [] } };
        });
        let record = makeRecord();
        const onRegistered = vi.fn();
        const registrar = new SessionRegistrar({
            token: 'token',
            serverUrl: 'https://server.test',
            http: { post },
            listRecords: () => [record],
            loadOutbox: outbox,
            markRegistered: (_tag, serverId) => {
                record = { ...record, serverSessionId: serverId };
            },
            onRegistered,
        });

        await registrar.tick();

        expect(calls[0]).toEqual({
            url: 'https://server.test/v1/sessions',
            body: {
                tag: 'tag-1',
                metadata: 'cipher-metadata',
                agentState: null,
                dataEncryptionKey: 'wrapped-key',
            },
        });
        expect(calls[1]).toEqual({
            url: 'https://server.test/v3/sessions/server-1/messages',
            body: {
                messages: [
                    { localId: 'local-1', content: 'cipher-1' },
                    { localId: 'local-2', content: 'cipher-2' },
                ],
            },
        });
        expect(onRegistered).toHaveBeenCalledWith(expect.objectContaining({ tag: 'tag-1' }), 'server-1', 7);

        // A second pass must not POST the create again, and must not resend entries it already
        // replayed. The server would dedupe both, but the registrar's own cursor is what keeps a
        // down/up server from turning into an infinite replay loop.
        await registrar.tick();
        expect(post).toHaveBeenCalledTimes(2);
    });

    it('leaves the record and outbox untouched when the server is unreachable', async () => {
        const post = vi.fn(async () => {
            throw new Error('ECONNREFUSED');
        });
        let record = makeRecord();
        const onRegistered = vi.fn();
        const registrar = new SessionRegistrar({
            token: 'token',
            serverUrl: 'https://server.test',
            http: { post },
            listRecords: () => [record],
            loadOutbox: outbox,
            markRegistered: (_tag, serverId) => {
                record = { ...record, serverSessionId: serverId };
            },
            onRegistered,
        });

        await registrar.tick();

        expect(post).toHaveBeenCalledTimes(1);
        expect(record.serverSessionId).toBeUndefined();
        expect(onRegistered).not.toHaveBeenCalled();
    });

    it('replays messages for a record the CLI already registered', async () => {
        const calls: Array<{ url: string; body: unknown }> = [];
        const post = vi.fn(async (url: string, body: unknown) => {
            calls.push({ url, body });
            return { data: { messages: [] } };
        });
        const registrar = new SessionRegistrar({
            token: 'token',
            serverUrl: 'https://server.test',
            http: { post },
            listRecords: () => [makeRecord({ serverSessionId: 'server-existing' })],
            loadOutbox: outbox,
            markRegistered: vi.fn(),
        });

        await registrar.tick();

        expect(calls).toHaveLength(1);
        expect(calls[0].url).toBe('https://server.test/v3/sessions/server-existing/messages');
    });
});
