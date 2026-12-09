import { createServer, type Server } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { AddressInfo } from 'node:net';
import { deriveFederationIdentity, publicIdentityOf } from './identity';
import { createFederationService, type FederationService } from './service';
import { FederationTrustStore } from './trustStore';

/**
 * Two daemons with no server, no relay process and no sessions: a one-hop HTTP server stands in
 * for the relay and forwards the exact path the real relay forwards. Everything below the relay
 * is the production code path — signing, sealing, hello, roster and delivery.
 */

const root = mkdtempSync(join(tmpdir(), 'happy-federation-'));
let relay: Server;
let relayUrl = '';

const identityA = deriveFederationIdentity('machine-a', new Uint8Array(32).fill(1));
const identityB = deriveFederationIdentity('machine-b', new Uint8Array(32).fill(2));
let serviceA: FederationService;
let serviceB: FederationService;

const deliveredToA: unknown[] = [];
const deliveredToB: unknown[] = [];
const eventsToA: unknown[] = [];
const eventsToB: unknown[] = [];

function linkBody(peer: ReturnType<typeof publicIdentityOf>, name: string) {
    return {
        linkId: 'link-1',
        relayUrl,
        name,
        peer,
    };
}

beforeAll(async () => {
    serviceA = createFederationService({
        identity: identityA,
        relayUrl,
        trust: new FederationTrustStore(join(root, 'a.json')),
        localPeers: async () => [{ peerId: 'session-a', agent: 'claude', directory: '/work/a' }],
        deliverToBridge: async (body) => {
            deliveredToA.push(body);
            return { status: 200, body: { ok: true, status: 'injected' } };
        },
        eventToBridge: async (body) => {
            eventsToA.push(body);
            return { status: 200, body: { ok: true } };
        },
    });
    serviceB = createFederationService({
        identity: identityB,
        relayUrl,
        trust: new FederationTrustStore(join(root, 'b.json')),
        localPeers: async () => [{ peerId: 'session-b', agent: 'codex', directory: '/work/b' }],
        deliverToBridge: async (body) => {
            deliveredToB.push(body);
            return { status: 200, body: { ok: true, status: 'injected' } };
        },
        eventToBridge: async (body) => {
            eventsToB.push(body);
            return { status: 200, body: { ok: true } };
        },
    });

    relay = createServer((req, res) => {
        const match = /^\/r\/([^/]+)\/lan\/federation\/peer$/.exec(req.url ?? '');
        if (!match) {
            res.writeHead(404).end();
            return;
        }
        const target = match[1] === identityA.tag ? serviceA : match[1] === identityB.tag ? serviceB : null;
        if (!target) {
            res.writeHead(404).end();
            return;
        }
        const chunks: Buffer[] = [];
        req.on('data', (chunk: Buffer) => chunks.push(chunk));
        req.on('end', () => {
            void target.peer(JSON.parse(Buffer.concat(chunks).toString('utf8'))).then((answer) => {
                const payload = JSON.stringify(answer.body);
                res.writeHead(answer.status, { 'content-type': 'application/json' });
                res.end(payload);
            });
        });
    });
    await new Promise<void>((resolve) => relay.listen(0, '127.0.0.1', () => resolve()));
    relayUrl = `http://127.0.0.1:${(relay.address() as AddressInfo).port}`;

    // linkUrl was captured before the port existed; rewrite the two stores' records with the real
    // relay address by installing them now.
    await serviceA.link(linkBody(publicIdentityOf(identityB), 'machine-b'));
    await serviceB.link(linkBody(publicIdentityOf(identityA), 'machine-a'));
});

afterAll(async () => {
    await new Promise<void>((resolve) => relay.close(() => resolve()));
    rmSync(root, { recursive: true, force: true });
});

async function waitFor<T>(read: () => T | null, timeoutMs = 5_000): Promise<T> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const value = read();
        if (value) return value;
        await new Promise((resolve) => setTimeout(resolve, 25));
    }
    throw new Error('timed out');
}

describe('federation service', () => {
    it('activates both sides and exchanges rosters', async () => {
        const links = await waitFor(() => {
            const a = serviceA.listRemotePeers();
            const b = serviceB.listRemotePeers();
            return a.length > 0 && b.length > 0 ? { a, b } : null;
        });
        expect(links.a.map((peer) => peer.peerId)).toContain(`${identityB.tag}:session-b`);
        expect(links.b.map((peer) => peer.peerId)).toContain(`${identityA.tag}:session-a`);
        const statusA = await serviceA.status();
        const statusB = await serviceB.status();
        expect(statusA.links[0]?.state).toBe('active');
        expect(statusB.links[0]?.state).toBe('active');
    });

    it('delivers a message and returns the target bridge verdict', async () => {
        const result = await serviceA.handleOutbound({
            kind: 'message',
            toDaemonTag: identityB.tag,
            fromPeerId: 'session-a',
            fromAgent: 'claude',
            toPeerId: 'session-b',
            msgId: 'msg-1',
            text: 'hello from A',
            directory: '/work/a',
        });
        expect(result.status).toBe(200);
        expect(result.body).toEqual({ ok: true, status: 'injected' });
        expect(deliveredToB).toContainEqual(expect.objectContaining({
            msgId: 'msg-1',
            toPeerId: 'session-b',
            from: expect.objectContaining({
                daemonTag: identityA.tag,
                peerId: 'session-a',
                machine: 'machine-a',
            }),
        }));
    });

    it('routes a reply back through the relay with reply correlation intact', async () => {
        const result = await serviceB.handleOutbound({
            kind: 'message',
            toDaemonTag: identityA.tag,
            fromPeerId: 'session-b',
            fromAgent: 'codex',
            toPeerId: 'session-a',
            msgId: 'msg-2',
            replyTo: 'msg-1',
            text: 'reply from B',
        });
        expect(result.status).toBe(200);
        expect(deliveredToA).toContainEqual(expect.objectContaining({
            msgId: 'msg-2',
            replyTo: 'msg-1',
            from: expect.objectContaining({ daemonTag: identityB.tag, peerId: 'session-b' }),
        }));
    });

    it('carries turn events to the origin daemon', async () => {
        const result = await serviceB.handleOutbound({
            kind: 'event',
            toDaemonTag: identityA.tag,
            peerId: 'session-b',
            msgId: 'msg-1',
            type: 'turn_completed',
            turnId: 'turn-1',
        });
        expect(result.status).toBe(200);
        expect(eventsToA).toContainEqual(expect.objectContaining({
            msgId: 'msg-1',
            type: 'turn_completed',
            turnId: 'turn-1',
        }));
    });

    it('refuses a message to an unlinked daemon', async () => {
        const result = await serviceA.handleOutbound({
            kind: 'message',
            toDaemonTag: 'not-a-linked-tag',
            fromPeerId: 'session-a',
            fromAgent: 'claude',
            toPeerId: 'session-x',
            msgId: 'msg-x',
            text: 'nope',
        });
        expect(result.body).toMatchObject({ ok: false, code: 'unknown_peer' });
    });
});
