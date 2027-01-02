import { createServer } from 'node:http';
import { mkdtempSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AddressInfo } from 'node:net';
import http from 'node:http';
import { describe, expect, it } from 'vitest';
import { startBridgeServer, type BridgeServerHandle, type BridgeFederation } from './server';
import { BridgeStore } from './store';

type AdapterRequest = { token: string | undefined; body: Record<string, unknown> };

type Adapter = {
    url: string;
    requests: AdapterRequest[];
    close: () => Promise<void>;
};

type Env = {
    bridge: BridgeServerHandle;
    adapter: Adapter;
    store: BridgeStore;
    dir: string;
    close: () => Promise<void>;
};

async function startAdapter(): Promise<Adapter> {
    const requests: AdapterRequest[] = [];
    const server = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
            requests.push({
                token: req.headers['x-bridge-token'] as string | undefined,
                body: JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}') as Record<string, unknown>,
            });
            res.writeHead(200, { 'content-type': 'application/json' });
            res.end(JSON.stringify({ accepted: true, queued: true }));
        });
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()));
    const address = server.address() as AddressInfo;
    return {
        url: `http://127.0.0.1:${address.port}`,
        requests,
        close: () => new Promise<void>((resolve) => server.close(() => resolve())),
    };
}

async function startEnv(federation?: BridgeFederation): Promise<Env> {
    const dir = mkdtempSync(join(tmpdir(), 'happy-bridge-server-'));
    const store = new BridgeStore({ messages: join(dir, 'messages.jsonl') });
    store.load();
    const adapter = await startAdapter();
    let port = 0;
    const bridge = await startBridgeServer({
        store,
        version: 'test-version',
        describe: () => ({ port, startedAt: 1_700_000_000_000 }),
        ...(federation ? { federation } : {}),
    }, { socketPath: join(dir, 'bridge.sock') });
    port = bridge.port;

    return {
        bridge,
        adapter,
        store,
        dir,
        close: async () => {
            await bridge.close();
            await adapter.close();
        },
    };
}

async function register(
    env: Env,
    peer: { peerId: string; agent: 'claude' | 'codex' | 'cursor' | 'gemini' | 'agy' | 'happy-agent'; pid?: number; threadId?: string; directory?: string },
): Promise<{ status: number; token?: string }> {
    const response = await fetch(`http://127.0.0.1:${env.bridge.port}/peers/register`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
            peerId: peer.peerId,
            agent: peer.agent,
            pid: peer.pid ?? process.pid,
            ...(peer.threadId ? { threadId: peer.threadId } : {}),
            ...(peer.directory ? { directory: peer.directory } : {}),
            inboundUrl: env.adapter.url,
        }),
    });
    const body = await response.json() as { inboundToken?: string };
    return { status: response.status, token: body.inboundToken };
}

async function send(
    env: Env,
    fromPeerId: string,
    token: string,
    input: { text: string; toPeerId?: string; replyTo?: string },
): Promise<{ status: number; body: { msgId?: string; status?: string; error?: string; code?: string } }> {
    const response = await fetch(`http://127.0.0.1:${env.bridge.port}/send`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
            fromPeerId,
            token,
            text: input.text,
            ...(input.toPeerId ? { toPeerId: input.toPeerId } : {}),
            ...(input.replyTo ? { replyTo: input.replyTo } : {}),
        }),
    });
    return { status: response.status, body: await response.json() as { msgId?: string; status?: string; error?: string; code?: string } };
}

async function event(
    env: Env,
    peerId: string,
    token: string,
    body: Record<string, unknown>,
): Promise<number> {
    const response = await fetch(`http://127.0.0.1:${env.bridge.port}/peers/${peerId}/events`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', 'x-bridge-token': token },
        body: JSON.stringify(body),
    });
    return response.status;
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
function control<T = any>(
    bridge: BridgeServerHandle,
    method: 'GET' | 'POST',
    path: string,
    body?: unknown,
): Promise<{ status: number; data: T }> {
    return new Promise((resolve, reject) => {
        const payload = body === undefined ? null : JSON.stringify(body);
        const request = http.request({
            socketPath: bridge.socketPath,
            path,
            method,
            headers: payload
                ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }
                : {},
        }, (response) => {
            const chunks: Buffer[] = [];
            response.on('data', (chunk) => chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)));
            response.on('end', () => {
                const raw = Buffer.concat(chunks).toString('utf8');
                resolve({ status: response.statusCode ?? 0, data: (raw ? JSON.parse(raw) : null) as T });
            });
        });
        request.on('error', reject);
        if (payload) request.write(payload);
        request.end();
    });
}

/** A Claude and a Codex session, attached and visible to each other. */
async function attachedPair(env: Env): Promise<{ claudeToken: string; codexToken: string }> {
    const claude = await register(env, { peerId: 'claude-1', agent: 'claude', directory: '/work/claude' });
    const codex = await register(env, { peerId: 'codex-1', agent: 'codex', threadId: 'thread-1', directory: '/work/codex' });
    expect(claude.status).toBe(200);
    expect(codex.status).toBe(200);
    return { claudeToken: claude.token!, codexToken: codex.token! };
}

describe('the bus', () => {
    it('registers peers and shows them on the control interface', async () => {
        const env = await startEnv();
        try {
            const { claudeToken } = await attachedPair(env);
            expect(typeof claudeToken).toBe('string');

            const status = await control(env.bridge, 'GET', '/status');
            expect(status.status).toBe(200);
            expect(status.data.peers).toHaveLength(2);
            expect(status.data.peers).toEqual(expect.arrayContaining([
                expect.objectContaining({ peerId: 'claude-1', agent: 'claude', directory: '/work/claude', alive: true }),
                expect.objectContaining({ peerId: 'codex-1', agent: 'codex', threadId: 'thread-1', alive: true }),
            ]));

            const peers = await control(env.bridge, 'GET', '/peers');
            expect(peers.data.peers).toHaveLength(2);
        } finally {
            await env.close();
        }
    });

    it('attaches other agents without a thread', async () => {
        const env = await startEnv();
        try {
            const cursor = await register(env, { peerId: 'cursor-1', agent: 'cursor', directory: '/work/cursor' });
            const gemini = await register(env, { peerId: 'gemini-1', agent: 'gemini', directory: '/work/gemini' });
            const agy = await register(env, { peerId: 'agy-1', agent: 'agy', directory: '/work/agy' });
            const happy = await register(env, { peerId: 'happy-1', agent: 'happy-agent', directory: '/work/happy' });

            expect(cursor.status).toBe(200);
            expect(gemini.status).toBe(200);
            expect(agy.status).toBe(200);
            expect(happy.status).toBe(200);
            const peers = await control(env.bridge, 'GET', '/peers');
            expect(peers.data.peers.map((peer: { peerId: string }) => peer.peerId)).toEqual(['cursor-1', 'gemini-1', 'agy-1', 'happy-1']);
        } finally {
            await env.close();
        }
    });

    it('rejects a codex registration without a thread', async () => {
        const env = await startEnv();
        try {
            const codex = await register(env, { peerId: 'codex-1', agent: 'codex' });
            expect(codex.status).toBe(400);
        } finally {
            await env.close();
        }
    });

    it('keeps the control socket private', async () => {
        const env = await startEnv();
        try {
            const mode = statSync(join(env.dir, 'bridge.sock')).mode & 0o777;
            expect(mode).toBe(0o600);
        } finally {
            await env.close();
        }
    });

    it('lets a session see the others through the loopback peer list, and only with a token', async () => {
        const env = await startEnv();
        try {
            const { claudeToken } = await attachedPair(env);

            const anonymous = await fetch(`http://127.0.0.1:${env.bridge.port}/peers`);
            expect(anonymous.status).toBe(401);

            const listed = await fetch(`http://127.0.0.1:${env.bridge.port}/peers`, {
                headers: { 'x-bridge-token': claudeToken },
            });
            expect(listed.status).toBe(200);
            const body = await listed.json() as { peers: Array<{ peerId: string }> };
            expect(body.peers.map((peer) => peer.peerId)).toEqual(['codex-1']);
        } finally {
            await env.close();
        }
    });
});

describe('sending on the bus', () => {
    it('delivers to the peer named by to and records the injection', async () => {
        const env = await startEnv();
        try {
            const { claudeToken, codexToken } = await attachedPair(env);

            const sent = await send(env, 'claude-1', claudeToken, { text: 'hello codex', toPeerId: 'codex-1' });
            expect(sent.status).toBe(200);
            expect(sent.body.status).toBe('injected');

            expect(env.adapter.requests).toHaveLength(1);
            expect(env.adapter.requests[0].token).toBe(codexToken);
            expect(env.adapter.requests[0].body).toMatchObject({
                msgId: sent.body.msgId,
                from: { peerId: 'claude-1', agent: 'claude', directory: '/work/claude' },
                text: 'hello codex',
            });

            const messages = await control(env.bridge, 'GET', '/messages');
            expect(messages.data.messages[0]).toMatchObject({
                msgId: sent.body.msgId,
                status: 'injected',
                fromPeerId: 'claude-1',
                toPeerId: 'codex-1',
            });
        } finally {
            await env.close();
        }
    });

    it('rejects a send with a bad token', async () => {
        const env = await startEnv();
        try {
            await attachedPair(env);
            const sent = await send(env, 'claude-1', 'not-the-token', { text: 'hello', toPeerId: 'codex-1' });
            expect(sent.status).toBe(401);
        } finally {
            await env.close();
        }
    });

    it('needs a target unless the message is a reply', async () => {
        const env = await startEnv();
        try {
            const { claudeToken } = await attachedPair(env);
            const sent = await send(env, 'claude-1', claudeToken, { text: 'hello' });
            expect(sent.status).toBe(400);
            expect(sent.body.code).toBe('no_target');
        } finally {
            await env.close();
        }
    });

    it('separates a peer that was never on the bus from one whose process is gone', async () => {
        const env = await startEnv();
        try {
            const { claudeToken } = await attachedPair(env);

            const unknown = await send(env, 'claude-1', claudeToken, { text: 'hi', toPeerId: 'nobody' });
            expect(unknown.status).toBe(404);
            expect(unknown.body.code).toBe('unknown_target');

            const dead = await register(env, { peerId: 'codex-dead', agent: 'codex', threadId: 't', pid: 999_999 });
            expect(dead.status).toBe(200);
            const offline = await send(env, 'claude-1', claudeToken, { text: 'hi', toPeerId: 'codex-dead' });
            expect(offline.status).toBe(409);
            expect(offline.body.code).toBe('peer_offline');
        } finally {
            await env.close();
        }
    });

    it('refuses to send to itself', async () => {
        const env = await startEnv();
        try {
            const { claudeToken } = await attachedPair(env);
            const sent = await send(env, 'claude-1', claudeToken, { text: 'hi', toPeerId: 'claude-1' });
            expect(sent.status).toBe(400);
            expect(sent.body.code).toBe('self_target');
        } finally {
            await env.close();
        }
    });

    it('marks the original message replied when the target answers with reply_to', async () => {
        const env = await startEnv();
        try {
            const { claudeToken, codexToken } = await attachedPair(env);

            const first = await send(env, 'claude-1', claudeToken, { text: 'question', toPeerId: 'codex-1' });
            const answer = await send(env, 'codex-1', codexToken, { text: 'answer', replyTo: first.body.msgId! });

            expect(answer.status).toBe(200);
            expect(answer.body.status).toBe('injected');
            expect(env.store.getMessage(first.body.msgId!)?.status).toBe('replied');
            // The reply went back to the sender without a `to`: the original message named it.
            expect(env.adapter.requests).toHaveLength(2);
            expect(env.adapter.requests[1].body).toMatchObject({
                from: { peerId: 'codex-1', agent: 'codex' },
                replyTo: first.body.msgId,
                text: 'answer',
            });
        } finally {
            await env.close();
        }
    });

    it('refuses a reply from a session the message was not addressed to', async () => {
        const env = await startEnv();
        try {
            const { claudeToken, codexToken } = await attachedPair(env);
            const bystander = await register(env, { peerId: 'claude-2', agent: 'claude' });

            const first = await send(env, 'claude-1', claudeToken, { text: 'question', toPeerId: 'codex-1' });
            const answer = await send(env, 'claude-2', bystander.token!, { text: 'me too', replyTo: first.body.msgId! });

            expect(answer.status).toBe(403);
            expect(answer.body.code).toBe('not_your_message');

            const conflict = await send(env, 'codex-1', codexToken, {
                text: 'answer',
                replyTo: first.body.msgId!,
                toPeerId: 'claude-2',
            });
            expect(conflict.status).toBe(400);
            expect(conflict.body.code).toBe('conflicting_target');
        } finally {
            await env.close();
        }
    });
});

describe('turn events', () => {
    it('moves a message to running and records the turn', async () => {
        const env = await startEnv();
        try {
            const { claudeToken, codexToken } = await attachedPair(env);
            const sent = await send(env, 'claude-1', claudeToken, { text: 'do it', toPeerId: 'codex-1' });

            expect(await event(env, 'codex-1', codexToken, { msgId: sent.body.msgId, type: 'turn_started', turnId: 'turn-9' })).toBe(200);
            expect(env.store.getMessage(sent.body.msgId!)?.status).toBe('running');

            expect(await event(env, 'codex-1', codexToken, { msgId: sent.body.msgId, type: 'turn_completed', turnId: 'turn-9' })).toBe(200);
            expect(env.store.getMessage(sent.body.msgId!)?.turnCompletedAt).toBeTypeOf('number');
            expect(env.store.getMessage(sent.body.msgId!)?.turnId).toBe('turn-9');
        } finally {
            await env.close();
        }
    });

    it('rejects events without the session token', async () => {
        const env = await startEnv();
        try {
            const { claudeToken } = await attachedPair(env);
            const sent = await send(env, 'claude-1', claudeToken, { text: 'do it', toPeerId: 'codex-1' });

            expect(await event(env, 'codex-1', 'wrong', { msgId: sent.body.msgId, type: 'turn_started' })).toBe(401);
        } finally {
            await env.close();
        }
    });

    it('rejects an event for a message addressed to another peer', async () => {
        const env = await startEnv();
        try {
            const { claudeToken } = await attachedPair(env);
            const sent = await send(env, 'claude-1', claudeToken, { text: 'do it', toPeerId: 'codex-1' });
            const bystander = await register(env, { peerId: 'claude-2', agent: 'claude' });

            expect(await event(env, 'claude-2', bystander.token!, { msgId: sent.body.msgId, type: 'turn_started' })).toBe(403);
        } finally {
            await env.close();
        }
    });
});

describe('cross-daemon routing', () => {
    it('lists remote peers, sends to them, and dedupes an inbound turn', async () => {
        const sent: Array<{ msgId: string; toPeerId: string; toDaemonTag: string; text: string }> = [];
        const env = await startEnv({
            listRemotePeers: async () => [{
                peerId: 'a-tag:remote-1',
                agent: 'claude',
                pid: 0,
                registeredAt: 0,
                alive: true,
                remote: true,
                machine: 'machine-a',
            }],
            sendMessage: async (input) => {
                sent.push(input);
                return { ok: true, status: 'injected' };
            },
            sendEvent: async () => undefined,
        });
        try {
            const local = await register(env, { peerId: 'local-1', agent: 'claude', directory: '/work/local' });
            expect(local.status).toBe(200);

            const listed = await fetch(`http://127.0.0.1:${env.bridge.port}/peers`, {
                headers: { 'x-bridge-token': local.token! },
            });
            const peers = (await listed.json() as { peers: Array<{ peerId: string; machine?: string; remote?: boolean }> }).peers;
            expect(peers).toContainEqual(expect.objectContaining({ peerId: 'a-tag:remote-1', machine: 'machine-a', remote: true }));

            const answer = await send(env, 'local-1', local.token!, {
                toPeerId: 'a-tag:remote-1',
                text: 'cross the relay',
            });
            expect(answer.status).toBe(200);
            expect(answer.body.status).toBe('injected');
            expect(sent).toHaveLength(1);
            expect(sent[0]).toMatchObject({
                toDaemonTag: 'a-tag',
                toPeerId: 'remote-1',
                text: 'cross the relay',
            });

            const inbound = {
                msgId: 'in-1',
                from: { daemonTag: 'a-tag', peerId: 'remote-1', agent: 'claude', directory: '/work/remote', machine: 'machine-a' },
                toPeerId: 'local-1',
                text: 'from across the relay',
            };
            const first = await control(env.bridge, 'POST', '/federation/deliver', inbound);
            expect(first.status).toBe(200);
            expect(first.data).toMatchObject({ ok: true, status: 'injected' });
            expect(env.adapter.requests).toHaveLength(1);
            expect(env.adapter.requests[0]?.body).toMatchObject({
                msgId: 'in-1',
                from: { daemonTag: 'a-tag', peerId: 'a-tag:remote-1', machine: 'machine-a' },
            });

            const duplicate = await control(env.bridge, 'POST', '/federation/deliver', inbound);
            expect(duplicate.status).toBe(200);
            expect(duplicate.data).toMatchObject({ duplicate: true, status: 'injected' });
            expect(env.adapter.requests).toHaveLength(1);

            // A reply from the remote peer closes the outbound record on this side even though the
            // original's toPeerId is the qualified remote address, not this local session.
            const reply = await control(env.bridge, 'POST', '/federation/deliver', {
                msgId: 'in-2',
                from: { daemonTag: 'a-tag', peerId: 'remote-1', agent: 'claude', machine: 'machine-a' },
                toPeerId: 'local-1',
                replyTo: answer.body.msgId,
                text: 'the answer',
            });
            expect(reply.status).toBe(200);
            expect(env.store.getMessage(answer.body.msgId!)?.status).toBe('replied');
        } finally {
            await env.close();
        }
    });
});
