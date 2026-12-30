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
    state.config = { endpoint: 'https://example.test', token: 't' };
}

describe('ApiSocket health checks', () => {
    afterEach(() => {
        vi.useRealTimers();
        vi.restoreAllMocks();
        const state = apiSocket as unknown as Record<string, unknown>;
        state.currentStatus = 'disconnected';
        state.socket = null;
        state.lastMessageReceivedAt = 0;
        state.notConnectedSince = null;
        state.lastFreshReconnectAt = null;
        state.lastReconnectErrorAt = null;
        state.freshReconnectCount = 0;
        state.reconnectionDisabled = false;
        state.serverDisabled = false;
        state.manualReconnectTimer = null;
        state.lastProbeAt = null;
        state.lastProbeOk = null;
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
        await vi.advanceTimersByTimeAsync(5_100);

        expect(socket.emit).toHaveBeenCalledWith('ping', expect.any(Function));
        expect(disconnect).toHaveBeenCalledTimes(1);
        expect(connect).toHaveBeenCalledTimes(1);
    });

    it('restarts a disconnected socket that socket.io is not retrying', () => {
        const socket = fakeSocket(true);
        socket.connected = false;
        socket.active = false;
        const state = apiSocket as unknown as Record<string, unknown>;
        state.currentStatus = 'disconnected';
        state.socket = socket;
        state.config = { endpoint: 'https://example.test', token: 't' };
        const connect = vi.spyOn(apiSocket as unknown as { connect: () => void }, 'connect').mockImplementation(() => {});

        apiSocket.maintainConnection();

        expect(socket.removeAllListeners).toHaveBeenCalled();
        expect(socket.disconnect).toHaveBeenCalled();
        expect(connect).toHaveBeenCalledTimes(1);
    });

    it('leaves an active socket.io reconnect loop alone while it is still trying', () => {
        const socket = fakeSocket(true);
        socket.connected = false;
        socket.active = true;
        const state = apiSocket as unknown as Record<string, unknown>;
        state.currentStatus = 'connecting';
        state.socket = socket;
        state.config = { endpoint: 'https://example.test', token: 't' };
        const connect = vi.spyOn(apiSocket as unknown as { connect: () => void }, 'connect').mockImplementation(() => {});

        apiSocket.maintainConnection();

        expect(socket.disconnect).not.toHaveBeenCalled();
        expect(connect).not.toHaveBeenCalled();
    });

    it('fresh-resets an errored foreground reconnect loop like a background wake', () => {
        const socket = fakeSocket(true);
        socket.connected = false;
        socket.active = true;
        const state = apiSocket as unknown as Record<string, unknown>;
        state.currentStatus = 'error';
        state.socket = socket;
        state.config = { endpoint: 'https://example.test', token: 't' };
        state.notConnectedSince = Date.now() - 30_000;
        state.lastReconnectErrorAt = Date.now() - 1_000;
        state.lastFreshReconnectAt = null;
        const connect = vi.spyOn(apiSocket as unknown as { connect: () => void }, 'connect').mockImplementation(() => {});

        const reset = apiSocket.maintainConnection();

        expect(reset).toBe(true);
        expect(socket.removeAllListeners).toHaveBeenCalled();
        expect(socket.disconnect).toHaveBeenCalled();
        expect(connect).toHaveBeenCalledTimes(1);
        expect(state.freshReconnectCount).toBe(1);
    });
});
