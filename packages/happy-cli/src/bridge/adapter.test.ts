import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { BridgeSessionAdapter } from './adapter';
import { startBridgeServer, type BridgeServerHandle } from './server';
import { BridgeStore } from './store';
import type { BridgeState } from './types';

type Env = {
    store: BridgeStore;
    server: BridgeServerHandle;
    state: BridgeState;
};

async function setup(): Promise<Env> {
    const dir = mkdtempSync(join(tmpdir(), 'happy-bridge-adapter-'));
    const store = new BridgeStore({ messages: join(dir, 'messages.jsonl') });
    store.load();
    let port = 0;
    const server = await startBridgeServer({
        store,
        version: 'test',
        describe: () => ({ port, startedAt: 1 }),
    }, { socketPath: join(dir, 'bridge.sock') });
    port = server.port;
    const state: BridgeState = {
        pid: process.pid,
        port,
        socketPath: join(dir, 'bridge.sock'),
        startedAt: 1,
        version: 'test',
    };
    return { store, server, state };
}

async function waitFor(check: () => boolean, timeoutMs = 2_000): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (check()) return;
        await new Promise((resolve) => setTimeout(resolve, 20));
    }
    throw new Error('condition was not met in time');
}

describe('BridgeSessionAdapter', () => {
    it('registers with the bridge and re-registers when the thread becomes known', async () => {
        const env = await setup();
        const adapter = new BridgeSessionAdapter({
            peerId: 'codex-1',
            agent: 'codex',
            inboundUrl: 'http://127.0.0.1:1',
            readState: () => env.state,
        });
        try {
            adapter.start();
            // A Codex session has nothing to register until its thread exists: the thread is where
            // its turns are injected, so the bridge asks for it before accepting the peer.
            await new Promise((resolve) => setTimeout(resolve, 50));
            expect(env.server.registry.get('codex-1')).toBeNull();

            adapter.setThread('thread-1');
            await waitFor(() => env.server.registry.get('codex-1')?.threadId === 'thread-1');
            const firstToken = adapter.token;
            expect(firstToken).not.toBeNull();
            expect(firstToken).toBe(env.server.registry.get('codex-1')?.token);

            adapter.setThread('thread-2');
            await waitFor(() => env.server.registry.get('codex-1')?.threadId === 'thread-2');
            expect(adapter.token).toBe(env.server.registry.get('codex-1')?.token);
            expect(adapter.token).not.toBe(firstToken);
        } finally {
            await adapter.stop();
        }

        expect(env.server.registry.get('codex-1')).toBeNull();
        await env.server.close();
    });

    it('does not tight-loop retry when the bridge refuses registration', async () => {
        let requests = 0;
        const server = createServer((_request, response) => {
            requests += 1;
            response.writeHead(400, { 'content-type': 'application/json' });
            response.end('{"error":"refused"}');
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
        const address = server.address();
        const port = typeof address === 'object' && address ? address.port : 0;
        const adapter = new BridgeSessionAdapter({
            peerId: 'happy-1',
            agent: 'happy-agent',
            inboundUrl: 'http://127.0.0.1:1',
            readState: () => ({
                pid: 123,
                port,
                socketPath: '/tmp/bridge.sock',
                startedAt: 1,
                version: 'test',
            }),
        });
        try {
            adapter.start();
            await new Promise((resolve) => setTimeout(resolve, 250));
            expect(requests).toBeLessThanOrEqual(2);
        } finally {
            await adapter.stop();
            await new Promise<void>((resolve) => server.close(() => resolve()));
        }
    });

    it('reports turn lifecycle for the messages addressed to this session', async () => {
        const env = await setup();
        const adapter = new BridgeSessionAdapter({
            peerId: 'codex-1',
            agent: 'codex',
            inboundUrl: 'http://127.0.0.1:1',
            threadId: 'thread-1',
            readState: () => env.state,
        });
        try {
            const message = (msgId: string) => env.store.createMessage({
                msgId,
                fromPeerId: 'claude-1',
                fromAgent: 'claude',
                toPeerId: 'codex-1',
                toAgent: 'codex',
                text: 'hello',
                threadId: 'thread-1',
            });
            message('m-1');
            message('m-2');

            adapter.start();
            await waitFor(() => adapter.token !== null);

            adapter.turnStarted('m-1', 'thread-1');
            await waitFor(() => env.store.getMessage('m-1')?.status === 'running');
            expect(env.store.getMessage('m-1')?.turnId).toBeUndefined();

            adapter.turnCompleted('m-1', 'thread-1');
            await waitFor(() => typeof env.store.getMessage('m-1')?.turnCompletedAt === 'number');

            adapter.turnFailed('m-2', 'boom', 'thread-1');
            await waitFor(() => env.store.getMessage('m-2')?.status === 'failed');
            expect(env.store.getMessage('m-2')?.error).toBe('boom');
        } finally {
            await adapter.stop();
            await env.server.close();
        }
    });
});
