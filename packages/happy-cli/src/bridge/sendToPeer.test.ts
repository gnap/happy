import { mkdtempSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import { describe, expect, it } from 'vitest';
import { listBridgePeers, sendToPeer } from './sendToPeer';
import { startBridgeServer, type BridgeServerHandle } from './server';
import { BridgeStore } from './store';
import type { BridgeState } from './types';

async function setup(): Promise<{ server: BridgeServerHandle; state: BridgeState; port: number }> {
    const dir = mkdtempSync(join(tmpdir(), 'happy-bridge-send-'));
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
    return { server, state, port };
}

async function register(port: number, body: Record<string, unknown>): Promise<string> {
    const response = await fetch(`http://127.0.0.1:${port}/peers/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
    });
    const parsed = await response.json() as { inboundToken?: string };
    if (!parsed.inboundToken) throw new Error(`registration failed: HTTP ${response.status}`);
    return parsed.inboundToken;
}

describe('sendToPeer', () => {
    it('reports an unregistered session without looking for a bridge', async () => {
        const result = await sendToPeer({ peerId: 'claude-1', token: null, text: 'hello', toPeerId: 'codex-1' });
        expect(result).toMatchObject({ ok: false, code: 'not_registered' });
    });

    it('reports a bridge that is not running', async () => {
        const result = await sendToPeer({
            peerId: 'claude-1',
            token: 'some-token',
            text: 'hello',
            toPeerId: 'codex-1',
            readState: () => null,
        });
        expect(result).toMatchObject({ ok: false, code: 'bridge_offline' });
    });

    it('asks for a target when neither to nor reply_to is given', async () => {
        const env = await setup();
        try {
            const token = await register(env.port, {
                peerId: 'claude-1',
                agent: 'claude',
                pid: process.pid,
                inboundUrl: 'http://127.0.0.1:1',
            });

            const result = await sendToPeer({
                peerId: 'claude-1',
                token,
                text: 'hello',
                readState: () => env.state,
            });
            expect(result).toMatchObject({ ok: false, code: 'no_target' });
        } finally {
            await env.server.close();
        }
    });

    it('reports a target that is not on the bus', async () => {
        const env = await setup();
        try {
            const token = await register(env.port, {
                peerId: 'claude-1',
                agent: 'claude',
                pid: process.pid,
                inboundUrl: 'http://127.0.0.1:1',
            });

            const result = await sendToPeer({
                peerId: 'claude-1',
                token,
                text: 'hello',
                toPeerId: 'codex-nobody',
                readState: () => env.state,
            });
            expect(result).toMatchObject({ ok: false, code: 'unknown_target' });
        } finally {
            await env.server.close();
        }
    });

    it('delivers to the peer named by to', async () => {
        const env = await setup();
        const deliveries: string[] = [];
        const adapter = createServer((req, res) => {
            const chunks: Buffer[] = [];
            req.on('data', (chunk: Buffer) => chunks.push(chunk));
            req.on('end', () => {
                deliveries.push(Buffer.concat(chunks).toString('utf8'));
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ accepted: true, queued: true }));
            });
        });
        await new Promise<void>((resolve) => adapter.listen(0, '127.0.0.1', () => resolve()));
        const adapterPort = (adapter.address() as AddressInfo).port;

        try {
            const claudeToken = await register(env.port, {
                peerId: 'claude-1',
                agent: 'claude',
                pid: process.pid,
                directory: '/work/claude',
                inboundUrl: 'http://127.0.0.1:1',
            });
            await register(env.port, {
                peerId: 'codex-1',
                agent: 'codex',
                pid: process.pid,
                threadId: 'thread-1',
                inboundUrl: `http://127.0.0.1:${adapterPort}`,
            });

            const result = await sendToPeer({
                peerId: 'claude-1',
                token: claudeToken,
                text: 'hello codex',
                toPeerId: 'codex-1',
                readState: () => env.state,
            });

            expect(result).toMatchObject({ ok: true, status: 'injected' });
            expect(deliveries).toHaveLength(1);
            expect(JSON.parse(deliveries[0])).toMatchObject({
                from: { peerId: 'claude-1', agent: 'claude', directory: '/work/claude' },
                text: 'hello codex',
            });
        } finally {
            await new Promise<void>((resolve) => adapter.close(() => resolve()));
            await env.server.close();
        }
    });
});

describe('listBridgePeers', () => {
    it('lists the other sessions and leaves the caller out', async () => {
        const env = await setup();
        try {
            const claudeToken = await register(env.port, {
                peerId: 'claude-1',
                agent: 'claude',
                pid: process.pid,
                directory: '/work/claude',
                inboundUrl: 'http://127.0.0.1:1',
            });
            await register(env.port, {
                peerId: 'codex-1',
                agent: 'codex',
                pid: process.pid,
                threadId: 'thread-1',
                directory: '/work/codex',
                inboundUrl: 'http://127.0.0.1:1',
            });

            const result = await listBridgePeers({ token: claudeToken, readState: () => env.state });
            expect(result.ok).toBe(true);
            if (result.ok) {
                expect(result.peers).toEqual([
                    { peerId: 'codex-1', agent: 'codex', directory: '/work/codex' },
                ]);
            }
        } finally {
            await env.server.close();
        }
    });

    it('rejects a session that is not attached', async () => {
        const env = await setup();
        try {
            const result = await listBridgePeers({ token: 'nope', readState: () => env.state });
            expect(result.ok).toBe(false);
            if (!result.ok) {
                expect(result.error).toContain('unknown peer or bad token');
            }
        } finally {
            await env.server.close();
        }
    });
});
