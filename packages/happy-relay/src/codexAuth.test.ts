import { afterEach, describe, expect, it } from 'bun:test';
import nacl from 'tweetnacl';
import { REGISTER_CONTEXT, startRelay, tagOfPublicKey, type RelayHandle } from './relay';
import {
    codexAuthDocIdOf,
    codexAuthReadMessage,
    codexAuthSigningMessage,
    type CodexAuthEnvelope,
} from './codexAuth';
import { refreshLeaseAcquireMessage } from './refreshLease';
import { vaultIdOf } from './vault';

const handles: RelayHandle[] = [];
afterEach(() => {
    for (const handle of handles.splice(0)) handle.stop();
});

function relay(): RelayHandle {
    const handle = startRelay({ port: 0 });
    handles.push(handle);
    return handle;
}

const accountId = 'd9131035-5b91-4baa-9bb8-de0b72e6b630';
const docId = codexAuthDocIdOf(accountId);

function envelope(
    vaultId: string,
    version: number,
    daemonTag?: string,
    ciphertext = `codex-cipher-${version}`,
): CodexAuthEnvelope {
    return {
        schema: 1,
        vaultId,
        docId,
        version,
        keyEpoch: `epoch-${version}`,
        nonce: `nonce-${version}`,
        ciphertext,
        wraps: [
            { recipient: 'account', kind: 'account', box: `account-box-${version}` },
            ...(daemonTag ? [{ recipient: daemonTag, kind: 'daemon' as const, box: `daemon-box-${version}` }] : []),
        ],
        updatedAt: 1_700_000_000_000 + version,
    };
}

function readHeaders(pair: nacl.SignKeyPair, vaultId: string, at = Date.now()): Record<string, string> {
    const sig = nacl.sign.detached(
        new TextEncoder().encode(codexAuthReadMessage(vaultId, docId, at)),
        pair.secretKey,
    );
    return {
        'x-happy-account-pub': Buffer.from(pair.publicKey).toString('base64'),
        'x-happy-account-at': String(at),
        'x-happy-account-sig': Buffer.from(sig).toString('base64'),
    };
}

function daemonReadHeaders(pair: nacl.SignKeyPair, vaultId: string, at = Date.now()): Record<string, string> {
    const sig = nacl.sign.detached(
        new TextEncoder().encode(codexAuthReadMessage(vaultId, docId, at)),
        pair.secretKey,
    );
    return {
        'x-happy-daemon-pub': Buffer.from(pair.publicKey).toString('base64'),
        'x-happy-daemon-at': String(at),
        'x-happy-daemon-sig': Buffer.from(sig).toString('base64'),
    };
}

function accountBody(account: nacl.SignKeyPair, vaultId: string, env: CodexAuthEnvelope, expectedVersion: number) {
    const sig = nacl.sign.detached(new TextEncoder().encode(codexAuthSigningMessage(env)), account.secretKey);
    return {
        expectedVersion,
        envelope: env,
        proof: {
            kind: 'account',
            publicKey: Buffer.from(account.publicKey).toString('base64'),
            signature: Buffer.from(sig).toString('base64'),
        },
    };
}

function daemonBody(pair: nacl.SignKeyPair, vaultId: string, env: CodexAuthEnvelope, expectedVersion: number) {
    const sig = nacl.sign.detached(new TextEncoder().encode(codexAuthSigningMessage(env)), pair.secretKey);
    return {
        expectedVersion,
        envelope: env,
        proof: {
            kind: 'daemon',
            tag: tagOfPublicKey(pair.publicKey),
            publicKey: Buffer.from(pair.publicKey).toString('base64'),
            signature: Buffer.from(sig).toString('base64'),
        },
    };
}

async function registerDaemon(port: number, pair: nacl.SignKeyPair): Promise<WebSocket> {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/daemon`);
    await new Promise<void>((resolve, reject) => {
        ws.onopen = () => resolve();
        ws.onerror = () => reject(new Error('daemon socket failed'));
        ws.onmessage = (event) => {
            const msg = JSON.parse(String(event.data));
            if (msg.t === 'challenge') {
                const sig = nacl.sign.detached(Buffer.from(REGISTER_CONTEXT + msg.nonce), pair.secretKey);
                ws.send(JSON.stringify({
                    t: 'register',
                    pub: Buffer.from(pair.publicKey).toString('base64'),
                    sig: Buffer.from(sig).toString('base64'),
                }));
            }
        };
    });
    // Wait until the relay answered the registration, so the tag is live for HTTP requests.
    await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('daemon registration timed out')), 2_000);
        ws.addEventListener('message', (event) => {
            const msg = JSON.parse(String(event.data));
            if (msg.t === 'ok') {
                clearTimeout(timer);
                resolve();
            }
        });
    });
    return ws;
}

describe('relay codex auth documents', () => {
    it('publishes with account proof, versions via CAS, and reads with account or wrapped daemon proof', async () => {
        const server = relay();
        const port = server.port;
        const account = nacl.sign.keyPair();
        const daemon = nacl.sign.keyPair();
        const otherDaemon = nacl.sign.keyPair();
        const vaultId = vaultIdOf(account.publicKey);
        const daemonTag = tagOfPublicKey(daemon.publicKey);
        const base = `http://127.0.0.1:${port}/codex-auth/${vaultId}/${docId}`;
        const ws = await registerDaemon(port, daemon);
        const otherWs = await registerDaemon(port, otherDaemon);

        try {
            const first = envelope(vaultId, 1, daemonTag);
            const put = await fetch(base, {
                method: 'PUT',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(accountBody(account, vaultId, first, 0)),
            });
            expect(put.status).toBe(200);
            expect(await put.json()).toEqual({ version: 1 });

            const stale = await fetch(base, {
                method: 'PUT',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(accountBody(account, vaultId, envelope(vaultId, 1, daemonTag, 'stale'), 0)),
            });
            expect(stale.status).toBe(409);
            expect(await stale.json()).toMatchObject({ error: 'version-mismatch', version: 1 });

            const get = await fetch(base, { headers: readHeaders(account, vaultId) });
            expect(get.status).toBe(200);
            expect(await get.json()).toMatchObject({ version: 1, envelope: first });

            const daemonGet = await fetch(base, { headers: daemonReadHeaders(daemon, vaultId) });
            expect(daemonGet.status).toBe(200);

            const otherGet = await fetch(base, { headers: daemonReadHeaders(otherDaemon, vaultId) });
            expect(otherGet.status).toBe(403);

            const unauthenticated = await fetch(base);
            expect(unauthenticated.status).toBe(401);
        } finally {
            ws.close();
            otherWs.close();
        }
    });

    it('lets a wrapped registered daemon update the document and rejects an unwrapped one', async () => {
        const server = relay();
        const port = server.port;
        const account = nacl.sign.keyPair();
        const daemon = nacl.sign.keyPair();
        const otherDaemon = nacl.sign.keyPair();
        const vaultId = vaultIdOf(account.publicKey);
        const daemonTag = tagOfPublicKey(daemon.publicKey);
        const base = `http://127.0.0.1:${port}/codex-auth/${vaultId}/${docId}`;
        const ws = await registerDaemon(port, daemon);
        const otherWs = await registerDaemon(port, otherDaemon);
        try {
            const first = envelope(vaultId, 1, daemonTag);
            expect((await fetch(base, {
                method: 'PUT',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(accountBody(account, vaultId, first, 0)),
            })).status).toBe(200);

            const next = envelope(vaultId, 2, daemonTag, 'rotated');
            const daemonPut = await fetch(base, {
                method: 'PUT',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(daemonBody(daemon, vaultId, next, 1)),
            });
            expect(daemonPut.status).toBe(200);

            const foreign = envelope(vaultId, 3, daemonTag, 'foreign');
            const foreignPut = await fetch(base, {
                method: 'PUT',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(daemonBody(otherDaemon, vaultId, foreign, 2)),
            });
            expect(foreignPut.status).toBe(403);
        } finally {
            ws.close();
            otherWs.close();
        }
    });

    it('authorizes codex refresh leases with daemon proof', async () => {
        const server = relay(25);
        const port = server.port;
        const account = nacl.sign.keyPair();
        const daemon = nacl.sign.keyPair();
        const vaultId = vaultIdOf(account.publicKey);
        const ws = await registerDaemon(port, daemon);
        const refreshId = 'codex-refresh-id-1234567890';
        const leaseId = 'codex-lease-id-1234567890';
        try {
            const at = Date.now();
            const sig = nacl.sign.detached(
                new TextEncoder().encode(refreshLeaseAcquireMessage({
                    vaultId, provider: 'codex', refreshId, leaseId, at,
                })),
                daemon.secretKey,
            );
            const granted = await fetch(`http://127.0.0.1:${port}/oauth/refresh/lease`, {
                method: 'POST',
                headers: {
                    'content-type': 'application/json',
                    'x-happy-daemon-pub': Buffer.from(daemon.publicKey).toString('base64'),
                    'x-happy-daemon-at': String(at),
                    'x-happy-daemon-sig': Buffer.from(sig).toString('base64'),
                },
                body: JSON.stringify({ vaultId, provider: 'codex', refreshId, leaseId }),
            });
            expect(granted.status).toBe(200);
        } finally {
            ws.close();
        }
    });
});
