import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const hoisted = vi.hoisted(() => {
    const listeners: Array<(event: any) => void> = [];
    const native = {
        configure: vi.fn(() => ({ enabled: true, applied: true, requiresRestart: false })),
        getState: vi.fn(() => ({
            configured: true,
            enabled: true,
            sockets: 0,
            path: { satisfied: true, interface: 'wifi', expensive: false, constrained: false, moves: 0 },
        })),
        getPathState: vi.fn(),
        connectWebSocket: vi.fn(async (_id: string, _url: string, _headers: Record<string, string>, _protocols: string[]) => true),
        sendWebSocketText: vi.fn((_id: string, _text: string) => true),
        sendWebSocketBinary: vi.fn((_id: string, _base64: string) => true),
        closeWebSocket: vi.fn((_id: string, _code: number, _reason: string) => true),
        pingWebSocket: vi.fn((_id: string) => true),
        addListener: vi.fn((_event: string, listener: (event: any) => void) => {
            listeners.push(listener);
            return { remove: vi.fn() };
        }),
    };
    return { listeners, native };
});

vi.mock('react-native', () => ({
    Platform: { OS: 'ios' },
}));

vi.mock('./iosNativeModule', () => ({
    getHappyIosNetworkNativeModule: () => hoisted.native,
}));

import {
    IosBackedWebSocket,
    installIosWebSocketGlobal,
    isDevServerWebSocketUrl,
} from './iosWebSocketPolyfill';
import {
    configureIosNativeNetworkAtStartup,
    isIosNativeNetworkingApplied,
    getIosNativeNetworkTimeoutMultiplier,
} from './iosNativeNetwork';
import { setIosNativeNetworkAppliedForProcess } from './iosNativeNetworkState';

function sendNativeEvent(event: any) {
    for (const listener of hoisted.listeners) {
        listener(event);
    }
}

describe('iOS native WebSocket bridge', () => {
    beforeEach(() => {
        // Keep the native listener registered by the first startup test; the
        // module installs it once per process.
        vi.clearAllMocks();
    });

    afterEach(() => {
        vi.restoreAllMocks();
    });

    afterAll(() => {
        setIosNativeNetworkAppliedForProcess(false);
    });

    it('configures the native transport at startup and doubles weak-network timeouts', () => {
        expect(configureIosNativeNetworkAtStartup(true)).toBe(true);
        expect(hoisted.native.configure).toHaveBeenCalledWith(true);
        expect(isIosNativeNetworkingApplied()).toBe(true);
        expect(getIosNativeNetworkTimeoutMultiplier()).toBe(2);
    });

    it('recognizes Metro dev-server WebSocket endpoints', () => {
        expect(isDevServerWebSocketUrl('ws://192.168.7.225:8081/hot')).toBe(true);
        expect(isDevServerWebSocketUrl('ws://192.168.7.225:8081/hot?bundleEntry=index')).toBe(true);
        expect(isDevServerWebSocketUrl('wss://localhost:8081/hot/')).toBe(true);
        expect(isDevServerWebSocketUrl('ws://192.168.7.225:8081/message')).toBe(true);
        expect(isDevServerWebSocketUrl('wss://api.example.test/v1/updates')).toBe(false);
        expect(isDevServerWebSocketUrl('ws://192.168.7.164:55673/lan/socket')).toBe(false);
        expect(isDevServerWebSocketUrl('ws://localhost:8081/message/events')).toBe(false);
    });

    it('keeps HMR/message on the original WebSocket and uses native for app sockets', async () => {
        const OriginalWebSocket = vi.fn(function (this: any, url: string, protocols?: string | string[]) {
            this.url = url;
            this.protocols = protocols;
        });
        vi.stubGlobal('WebSocket', OriginalWebSocket);
        vi.stubGlobal('MozWebSocket', OriginalWebSocket);
        expect(installIosWebSocketGlobal()).toBe(true);

        const Constructor = globalThis.WebSocket as any;
        const hmr = new Constructor('ws://192.168.7.225:8081/hot');
        expect(OriginalWebSocket).toHaveBeenCalledWith('ws://192.168.7.225:8081/hot', undefined);
        expect(hmr.url).toBe('ws://192.168.7.225:8081/hot');
        expect(hoisted.native.connectWebSocket).not.toHaveBeenCalled();

        const appSocket = new Constructor('wss://api.example.test/v1/updates');
        expect(appSocket).toBeInstanceOf(IosBackedWebSocket);
        await Promise.resolve();
        await Promise.resolve();
        expect(hoisted.native.connectWebSocket).toHaveBeenCalledTimes(1);
        expect(hoisted.native.connectWebSocket.mock.calls[0][1]).toBe('wss://api.example.test/v1/updates');
    });

    it('finishes a close locally when the native socket is already gone', async () => {
        const ws = new IosBackedWebSocket('wss://example.test/v1/updates');
        await Promise.resolve();
        await Promise.resolve();
        const id = hoisted.native.connectWebSocket.mock.calls[0][0];
        sendNativeEvent({ id, type: 'open' });
        const onclose = vi.fn();
        ws.onclose = onclose;
        hoisted.native.closeWebSocket.mockReturnValueOnce(false as any);
        ws.close(1006, 'lost');
        expect(ws.readyState).toBe(ws.CLOSED);
        expect(onclose).toHaveBeenCalledWith(expect.objectContaining({ code: 1006, reason: 'lost' }));
    });

    it('closes locally when a send finds the native socket already gone', async () => {
        const ws = new IosBackedWebSocket('wss://example.test/v1/updates');
        await Promise.resolve();
        await Promise.resolve();
        const id = hoisted.native.connectWebSocket.mock.calls[0][0];
        sendNativeEvent({ id, type: 'open' });
        const onclose = vi.fn();
        ws.onclose = onclose;
        hoisted.native.sendWebSocketText.mockReturnValueOnce(false as any);

        ws.send('hello');

        expect(ws.readyState).toBe(ws.CLOSED);
        expect(onclose).toHaveBeenCalledWith(expect.objectContaining({ code: 1006 }));
    });

    it('adapts the browser WebSocket surface to native open/message/send/close events', async () => {
        const ws = new IosBackedWebSocket('wss://example.test/v1/updates', undefined, {
            headers: { Authorization: 'Bearer test' },
        });
        await Promise.resolve();
        await Promise.resolve();

        const connectCall = hoisted.native.connectWebSocket.mock.calls[0];
        expect(connectCall[0]).toMatch(/^happy-ios-ws-/);
        expect(connectCall[1]).toBe('wss://example.test/v1/updates');
        expect(connectCall[2]).toEqual({ Authorization: 'Bearer test' });

        const onopen = vi.fn();
        const onmessage = vi.fn();
        const onclose = vi.fn();
        ws.onopen = onopen;
        ws.onmessage = onmessage;
        ws.onclose = onclose;

        sendNativeEvent({ id: connectCall[0], type: 'open' });
        expect(ws.readyState).toBe(ws.OPEN);
        expect(onopen).toHaveBeenCalledTimes(1);

        ws.send('hello');
        expect(hoisted.native.sendWebSocketText).toHaveBeenCalledWith(connectCall[0], 'hello');

        sendNativeEvent({ id: connectCall[0], type: 'message', text: 'world' });
        expect(onmessage).toHaveBeenCalledWith(expect.objectContaining({ data: 'world' }));

        ws.close(1000, 'bye');
        expect(hoisted.native.closeWebSocket).toHaveBeenCalledWith(connectCall[0], 1000, 'bye');

        sendNativeEvent({ id: connectCall[0], type: 'close', code: 1000, reason: 'bye', wasClean: true });
        expect(ws.readyState).toBe(ws.CLOSED);
        expect(onclose).toHaveBeenCalledWith(expect.objectContaining({ code: 1000, reason: 'bye', wasClean: true }));
    });
});
