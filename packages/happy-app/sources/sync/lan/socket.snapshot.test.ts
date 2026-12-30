import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('./client', () => ({
    lanProofFor: vi.fn(async () => 'proof'),
}));

import { openLanSocket } from './socket';

class FakeSocket {
    static instances: FakeSocket[] = [];
    readyState = 0;
    url: string;
    sent: string[] = [];
    onopen: ((event?: unknown) => void) | null = null;
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onclose: ((event?: { code?: number; reason?: string }) => void) | null = null;
    onerror: ((event?: unknown) => void) | null = null;

    constructor(url: string) {
        this.url = url;
        FakeSocket.instances.push(this);
    }

    open(): void {
        this.readyState = 1;
        this.onopen?.({});
    }

    send(data: string): void {
        this.sent.push(data);
    }

    close(): void {
        this.readyState = 3;
        this.onclose?.({ code: 1000 });
    }
}

const flush = async () => {
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    await new Promise((resolve) => setTimeout(resolve, 0));
};

describe('openLanSocket deferred snapshot handshake', () => {
    beforeEach(() => {
        FakeSocket.instances = [];
        vi.stubGlobal('WebSocket', FakeSocket as unknown as typeof WebSocket);
        vi.stubGlobal('fetch', vi.fn(async () => ({
            ok: true,
            json: async () => ({ nonce: 'nonce-1' }),
        })));
    });

    afterEach(() => {
        vi.unstubAllGlobals();
    });

    it('asks for a deferred snapshot and sends the versions it already holds after open', async () => {
        const known = { 'session-1': { metadataVersion: 4, agentStateVersion: 2 } };
        const pending = openLanSocket({
            baseUrl: 'http://10.0.0.2:55673',
            machineKey: new Uint8Array(32),
            onUpdate: () => {},
            snapshotKnown: () => known,
        });
        await flush();
        const socket = FakeSocket.instances[0];
        expect(socket.url).toContain('snapshot=deferred');
        expect(socket.sent).toEqual([]);
        socket.open();
        const handle = await pending;
        expect(handle).not.toBeNull();
        expect(socket.sent.map((raw) => JSON.parse(raw))).toEqual([
            { event: 'snapshot', payload: { known } },
        ]);
        handle?.close();
    });

    it('keeps the original immediate-snapshot flow when the caller has no version map', async () => {
        const pending = openLanSocket({
            baseUrl: 'http://10.0.0.2:55673',
            machineKey: new Uint8Array(32),
            onUpdate: () => {},
        });
        await flush();
        const socket = FakeSocket.instances[0];
        expect(socket.url).not.toContain('snapshot=deferred');
        socket.open();
        const handle = await pending;
        expect(handle).not.toBeNull();
        expect(socket.sent).toEqual([]);
        handle?.close();
    });
});
