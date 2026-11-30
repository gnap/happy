import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/configuration', () => ({
    configuration: { serverUrl: 'https://server.test' },
    serverHttpsAgent: undefined,
}));

vi.mock('@/ui/logger', () => ({
    logger: { debug: vi.fn() },
}));

import { SessionStateSink, type MirroredSessionState, type SessionStateSocket } from './sessionStateSink';

type Sent = { event: string; payload: Record<string, unknown> };

class FakeSocket implements SessionStateSocket {
    connected = true;
    sent: Sent[] = [];
    answer: unknown = { result: 'success', version: 1 };
    closed = false;
    private handlers = new Map<string, (...args: unknown[]) => void>();

    on(event: 'connect' | 'disconnect' | 'connect_error', handler: (...args: unknown[]) => void): void {
        this.handlers.set(event, handler);
    }

    timeout(_ms: number) {
        return {
            emit: (event: string, payload: unknown, callback: (error: unknown, answer: unknown) => void) => {
                this.sent.push({ event, payload: payload as Record<string, unknown> });
                callback(null, this.answer);
            },
        };
    }

    close(): void {
        this.closed = true;
    }

    connect(): void {
        this.handlers.get('connect')?.();
    }
}

const flushMicrotasks = async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
};

const makeSink = (state: () => MirroredSessionState | undefined, socket: FakeSocket) => new SessionStateSink({
    token: 'token',
    sessionId: 'server-session',
    intervalMs: 60_000,
    getState: state,
    connect: () => socket,
});

describe('SessionStateSink', () => {
    afterEach(() => {
        vi.clearAllMocks();
    });

    it('sends the mirror ciphertext and advances on the server version', async () => {
        let state: MirroredSessionState | undefined = { metadata: { version: 1, value: 'meta-1' } };
        const socket = new FakeSocket();
        const sink = makeSink(() => state, socket);

        socket.answer = { result: 'success', version: 1 };
        sink.start();
        await flushMicrotasks();

        expect(socket.sent).toEqual([{
            event: 'update-metadata',
            payload: { sid: 'server-session', expectedVersion: 0, metadata: 'meta-1' },
        }]);

        // Same ciphertext is not resent on every poll.
        await sink.flush();
        await flushMicrotasks();
        expect(socket.sent).toHaveLength(1);

        state = { metadata: { version: 2, value: 'meta-2' } };
        await sink.flush();
        await flushMicrotasks();
        expect(socket.sent[1]).toEqual({
            event: 'update-metadata',
            payload: { sid: 'server-session', expectedVersion: 1, metadata: 'meta-2' },
        });

        sink.stop();
        expect(socket.closed).toBe(true);
    });

    it('adopts the server version on a mismatch and retries only on the next pass', async () => {
        const state: MirroredSessionState = { metadata: { version: 9, value: 'meta-latest' } };
        const socket = new FakeSocket();
        const sink = makeSink(() => state, socket);

        socket.answer = { result: 'version-mismatch', version: 4, metadata: 'server-copy' };
        sink.start();
        await flushMicrotasks();
        expect(socket.sent).toHaveLength(1);
        expect(socket.sent[0].payload.expectedVersion).toBe(0);

        // No inline retry: the sink waits for the next poll rather than spinning.
        await flushMicrotasks();
        expect(socket.sent).toHaveLength(1);

        socket.answer = { result: 'success', version: 5 };
        await sink.flush();
        await flushMicrotasks();
        expect(socket.sent[1].payload.expectedVersion).toBe(4);
        expect(socket.sent[1].payload.metadata).toBe('meta-latest');

        sink.stop();
    });

    it('mirrors agentState through its own version axis', async () => {
        const state: MirroredSessionState = { agentState: { version: 3, value: 'state-1' } };
        const socket = new FakeSocket();
        const sink = makeSink(() => state, socket);

        socket.answer = { result: 'success', version: 1 };
        sink.start();
        await flushMicrotasks();

        expect(socket.sent).toEqual([{
            event: 'update-state',
            payload: { sid: 'server-session', expectedVersion: 0, agentState: 'state-1' },
        }]);

        sink.stop();
    });

    it('stays silent when there is no mirror yet', async () => {
        const socket = new FakeSocket();
        const sink = makeSink(() => undefined, socket);

        sink.start();
        await flushMicrotasks();
        expect(socket.sent).toHaveLength(0);
        sink.stop();
    });
});
