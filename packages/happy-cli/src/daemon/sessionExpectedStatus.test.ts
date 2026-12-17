import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/configuration', () => ({
    configuration: { serverUrl: 'https://server.test', happyHomeDir: '/tmp/happy-test' },
    serverHttpsAgent: undefined,
}));

vi.mock('@/ui/logger', () => ({
    logger: { debug: vi.fn(), warn: vi.fn() },
}));

import { decodeBase64, decrypt, encodeBase64, encrypt, getRandomBytes } from '@/api/encryption';
import type { Metadata } from '@/api/types';
import type { Credentials } from '@/persistence';
import {
    SessionExpectedStatusReconciler,
    markArchivedMetadata,
    markExpectedOfflineMetadata,
    type ExpectedStatusSocket,
    type SessionMetadataMirror,
} from './sessionExpectedStatus';

const key = getRandomBytes(32);
const credentials: Credentials = {
    token: 'token',
    encryption: { type: 'legacy', secret: key },
};

const metadata = (over: Partial<Metadata> = {}): Metadata => ({
    path: '/tmp/project',
    host: 'host',
    homeDir: '/home/user',
    happyHomeDir: '/home/user/.happy',
    happyLibDir: '/lib',
    happyToolsDir: '/tools',
    expectedStatus: 'online',
    expectedStatusSince: 100,
    lifecycleState: 'running',
    ...over,
}) as Metadata;

const encrypted = (value: Metadata): string => encodeBase64(encrypt(key, 'legacy', value));
const decoded = (value: string): Metadata => decrypt(key, 'legacy', decodeBase64(value)) as Metadata;

class FakeSocket implements ExpectedStatusSocket {
    connected = true;
    sent: Array<{ event: string; payload: Record<string, unknown> }> = [];
    closed = false;
    answers: unknown[] = [];

    on(): void {}

    timeout() {
        return {
            emit: (event: string, payload: unknown, callback: (error: unknown, answer: unknown) => void) => {
                this.sent.push({ event, payload: payload as Record<string, unknown> });
                callback(null, this.answers.shift());
            },
        };
    }

    close(): void {
        this.closed = true;
    }
}

const flush = async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
};

const makeReconciler = (
    socket: FakeSocket,
    over: Partial<ConstructorParameters<typeof SessionExpectedStatusReconciler>[0]> = {},
) => new SessionExpectedStatusReconciler({
    credentials,
    connect: () => socket,
    delays: [10, 20],
    ...over,
});

describe('markExpectedOfflineMetadata', () => {
    it('turns the dead process online expectation into an offline one stamped at the exit', () => {
        const next = markExpectedOfflineMetadata(metadata(), 200);
        expect(next).toMatchObject({ expectedStatus: 'offline', expectedStatusSince: 200, lifecycleState: 'running' });
    });

    it('leaves sessions that never opted in, or are already offline, alone', () => {
        expect(markExpectedOfflineMetadata(metadata({ expectedStatus: undefined }), 200)).toBeNull();
        expect(markExpectedOfflineMetadata(metadata({ expectedStatus: 'offline' }), 200)).toBeNull();
    });

    it('never overwrites a newer process that already said online', () => {
        expect(markExpectedOfflineMetadata(metadata({ expectedStatusSince: 300 }), 200)).toBeNull();
    });
});

describe('markArchivedMetadata', () => {
    it('sets the archived lifecycle and offline expectation', () => {
        expect(markArchivedMetadata(metadata(), 200)).toMatchObject({
            expectedStatus: 'offline',
            expectedStatusSince: 200,
            lifecycleState: 'archived',
            lifecycleStateSince: 200,
            archivedBy: 'cli',
            archiveReason: 'User terminated',
        });
    });

    it('is a no-op once the metadata already says archived and offline', () => {
        expect(markArchivedMetadata(metadata({
            expectedStatus: 'offline',
            lifecycleState: 'archived',
        }), 200)).toBeNull();
    });
});

describe('SessionExpectedStatusReconciler', () => {
    afterEach(() => {
        vi.useRealTimers();
        vi.clearAllMocks();
    });

    it('writes expected offline with the mirror version and closes the socket', async () => {
        const socket = new FakeSocket();
        const mirror: SessionMetadataMirror = { version: 5, value: encrypted(metadata()) };
        socket.answers.push({ result: 'success', version: 6 });
        const reconciler = makeReconciler(socket);

        reconciler.markOffline({ sessionId: 'session-1', tag: 'tag-1', exitAt: 200, mirror });
        await flush();

        expect(socket.sent).toHaveLength(1);
        expect(socket.sent[0].event).toBe('update-metadata');
        expect(socket.sent[0].payload.sid).toBe('session-1');
        expect(socket.sent[0].payload.expectedVersion).toBe(5);
        const written = decoded(socket.sent[0].payload.metadata as string);
        expect(written.expectedStatus).toBe('offline');
        expect(written.expectedStatusSince).toBe(200);
        expect(written.path).toBe('/tmp/project');
        expect(socket.closed).toBe(true);
    });

    it('writes the archived lifecycle alongside expected offline', async () => {
        const socket = new FakeSocket();
        const mirror: SessionMetadataMirror = { version: 5, value: encrypted(metadata()) };
        socket.answers.push({ result: 'success', version: 6 });
        const reconciler = makeReconciler(socket);

        reconciler.markArchived({ sessionId: 'session-1', tag: 'tag-1', exitAt: 200, mirror });
        await flush();

        const written = decoded(socket.sent[0].payload.metadata as string);
        expect(written).toMatchObject({
            expectedStatus: 'offline',
            expectedStatusSince: 200,
            lifecycleState: 'archived',
            lifecycleStateSince: 200,
        });
    });

    it('merges the server copy on a version mismatch instead of clobbering other fields', async () => {
        const socket = new FakeSocket();
        const mirror: SessionMetadataMirror = { version: 5, value: encrypted(metadata()) };
        const serverCopy = metadata({ expectedStatusSince: 100, summary: { text: 'from phone', updatedAt: 1 } });
        socket.answers.push(
            { result: 'version-mismatch', version: 7, metadata: encrypted(serverCopy) },
            { result: 'success', version: 8 },
        );
        const reconciler = makeReconciler(socket);

        reconciler.markOffline({ sessionId: 'session-1', tag: 'tag-1', exitAt: 200, mirror });
        await flush();

        expect(socket.sent).toHaveLength(2);
        expect(socket.sent[1].payload.expectedVersion).toBe(7);
        const written = decoded(socket.sent[1].payload.metadata as string);
        expect(written.expectedStatus).toBe('offline');
        expect(written.summary).toEqual({ text: 'from phone', updatedAt: 1 });
    });

    it('does nothing when the server already carries a newer online expectation', async () => {
        const socket = new FakeSocket();
        const mirror = { version: 5, value: encrypted(metadata({ expectedStatusSince: 300 })) };
        const reconciler = makeReconciler(socket);

        reconciler.markOffline({ sessionId: 'session-1', tag: 'tag-1', exitAt: 200, mirror });
        await flush();

        expect(socket.sent).toHaveLength(0);
        expect(socket.closed).toBe(true);
    });

    it('fetches the server metadata when the daemon has no mirror', async () => {
        const socket = new FakeSocket();
        socket.answers.push({ result: 'success', version: 6 });
        const fetchCurrent = vi.fn(async () => ({
            version: 5,
            value: encrypted(metadata()),
        }));
        const reconciler = makeReconciler(socket, { fetchCurrent });

        reconciler.markOffline({ sessionId: 'session-1', tag: 'tag-1', exitAt: 200 });
        await flush();

        expect(fetchCurrent).toHaveBeenCalledWith('session-1');
        expect(socket.sent).toHaveLength(1);
    });

    it('retries a failed write on the backoff ladder', async () => {
        vi.useFakeTimers();
        const socket = new FakeSocket();
        const mirror = { version: 5, value: encrypted(metadata()) };
        socket.answers.push({ result: 'error' }, { result: 'success', version: 6 });
        const reconciler = makeReconciler(socket);

        reconciler.markOffline({ sessionId: 'session-1', tag: 'tag-1', exitAt: 200, mirror });
        await vi.advanceTimersByTimeAsync(0);
        expect(socket.sent).toHaveLength(1);

        await vi.advanceTimersByTimeAsync(10);
        expect(socket.sent).toHaveLength(2);
        const written = decoded(socket.sent[1].payload.metadata as string);
        expect(written.expectedStatus).toBe('offline');
    });

    it('stops retrying after the session was deleted', async () => {
        vi.useFakeTimers();
        const socket = new FakeSocket();
        const mirror = { version: 5, value: encrypted(metadata()) };
        socket.answers.push({ result: 'error' });
        const reconciler = makeReconciler(socket);

        reconciler.markOffline({ sessionId: 'session-1', tag: 'tag-1', exitAt: 200, mirror });
        await vi.advanceTimersByTimeAsync(0);
        expect(socket.sent).toHaveLength(1);

        reconciler.cancel('session-1', 'tag-1');
        await vi.advanceTimersByTimeAsync(100);
        expect(socket.sent).toHaveLength(1);
    });
});
