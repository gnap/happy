import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/auth/tokenStorage', () => ({ TokenStorage: { getCredentials: vi.fn(async () => null) } }));
vi.mock('@/utils/platform', () => ({ isRunningInTauri: () => false }));
vi.mock('./encryption/encryption', () => ({ Encryption: class {} }));

import { apiSocket } from './apiSocket';

function fakeSocket(answerPing: boolean) {
    return {
        connected: true,
        readyState: 1,
        active: true,
        io: { engine: {}, on: vi.fn() },
        emit: vi.fn((event: string, callback?: () => void) => {
            if (event === 'ping' && answerPing) callback?.();
        }),
        disconnect: vi.fn(),
        removeAllListeners: vi.fn(),
        on: vi.fn(),
        onAny: vi.fn(),
    };
}

function prepareSilentConnection(socket: ReturnType<typeof fakeSocket>, silentMs = 60_000): void {
    const state = apiSocket as unknown as Record<string, unknown>;
    state.currentStatus = 'connected';
    state.socket = socket;
    state.lastMessageReceivedAt = Date.now() - silentMs;
}

describe('ApiSocket health checks', () => {
    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
        const state = apiSocket as unknown as Record<string, unknown>;
        state.currentStatus = 'disconnected';
        state.socket = null;
        state.lastMessageReceivedAt = 0;
    });

    it('probes a quiet channel instead of reconnecting a healthy socket', async () => {
        const socket = fakeSocket(true);
        prepareSilentConnection(socket);
        const disconnect = vi.spyOn(apiSocket as unknown as { disconnect: () => void }, 'disconnect');

        apiSocket.checkHealthAndReconnect();
        await new Promise((resolve) => setTimeout(resolve, 10));

        expect(socket.emit).toHaveBeenCalledWith('ping', expect.any(Function));
        expect(disconnect).not.toHaveBeenCalled();
        expect(Date.now() - (apiSocket as unknown as { lastMessageReceivedAt: number }).lastMessageReceivedAt).toBeLessThan(1000);
    });

    it('reconnects when the quiet channel does not answer the probe', async () => {
        vi.useFakeTimers();
        const socket = fakeSocket(false);
        prepareSilentConnection(socket);
        const disconnect = vi.spyOn(apiSocket as unknown as { disconnect: () => void }, 'disconnect').mockImplementation(() => {});
        const connect = vi.spyOn(apiSocket as unknown as { connect: () => void }, 'connect').mockImplementation(() => {});

        apiSocket.checkHealthAndReconnect();
        await vi.advanceTimersByTimeAsync(1_600);

        expect(socket.emit).toHaveBeenCalledWith('ping', expect.any(Function));
        expect(disconnect).toHaveBeenCalledTimes(1);
        expect(connect).toHaveBeenCalledTimes(1);
    });
});
