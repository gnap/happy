import { afterEach, describe, expect, it } from 'bun:test';
import nacl from 'tweetnacl';
import { REGISTER_CONTEXT, startRelay, tagOfPublicKey, type RelayHandle } from './relay';
import {
    accountAuthDocIdOf,
    accountAuthReadMessage,
    accountAuthSigningMessage,
    type AccountAuthEnvelope,
    type AccountAuthNamespace,
} from './accountAuth';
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

function envelope(
    namespace: AccountAuthNamespace,
    vaultId: string,
    version: number,
    daemonTag?: string,
    ciphertext = `${namespace}-cipher-${version}`,
): AccountAuthEnvelope {
    return {
        schema: 1,
        vaultId,
        docId: accountAuthDocIdOf(namespace, accountId),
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

function readHeaders(
    namespace: AccountAuthNamespace,
    pair: nacl.SignKeyPair,
    vaultId: string,
    docId: string,
    at = Date.now(),
): Record<string, string> {
    const sig = nacl.sign.detached(
        new TextEncoder().encode(accountAuthReadMessage(namespace, vaultId, docId, at)),
        pair.secretKey,
    );
    return {
        'x-happy-account-pub': Buffer.from(pair.publicKey).toString('base64'),
        'x-happy-account-at': String(at),
        'x-happy-account-sig': Buffer.from(sig).toString('base64'),
    };
}

function daemonReadHeaders(
    namespace: AccountAuthNamespace,
    pair: nacl.SignKeyPair,
    vaultId: string,
    docId: string,
    at = Date.now(),
): Record<string, string> {
    const sig = nacl.sign.detached(
        new TextEncoder().encode(accountAuthReadMessage(namespace, vaultId, docId, at)),
        pair.secretKey,
    );
    return {
        'x-happy-daemon-pub': Buffer.from(pair.publicKey).toString('base64'),
        'x-happy-daemon-at': String(at),
        'x-happy-daemon-sig': Buffer.from(sig).toString('base64'),
    };
}

function accountBody(
    namespace: AccountAuthNamespace,
    account: nacl.SignKeyPair,
    env: AccountAuthEnvelope,
    expectedVersion: number,
) {
    const sig = nacl.sign.detached(
        new TextEncoder().encode(accountAuthSigningMessage(namespace, env)),
        account.secretKey,
    );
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

function daemonBody(
    namespace: AccountAuthNamespace,
    pair: nacl.SignKeyPair,
    env: AccountAuthEnvelope,
    expectedVersion: number,
) {
    const sig = nacl.sign.detached(
        new TextEncoder().encode(accountAuthSigningMessage(namespace, env)),
        pair.secretKey,
    );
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

describe('relay account auth documents', () => {
    for (const namespace of ['codex', 'agy', 'grok', 'usage'] as const) {
        it(`publishes, versions via CAS, and reads ${namespace} documents with account or wrapped daemon proof`, async () => {
            const server = relay();
            const port = server.port;
            const account = nacl.sign.keyPair();
            const daemon = nacl.sign.keyPair();
            const otherDaemon = nacl.sign.keyPair();
            const vaultId = vaultIdOf(account.publicKey);
            const docId = accountAuthDocIdOf(namespace, accountId);
            const daemonTag = tagOfPublicKey(daemon.publicKey);
            const base = `http://127.0.0.1:${port}/account-auth/${namespace}/${vaultId}/${docId}`;
            const ws = await registerDaemon(port, daemon);
            const otherWs = await registerDaemon(port, otherDaemon);

            try {
                const first = envelope(namespace, vaultId, 1, daemonTag);
                const put = await fetch(base, {
                    method: 'PUT',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify(accountBody(namespace, account, first, 0)),
                });
                expect(put.status).toBe(200);
                expect(await put.json()).toEqual({ version: 1 });

                const stale = await fetch(base, {
                    method: 'PUT',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify(accountBody(namespace, account, envelope(namespace, vaultId, 1, daemonTag, 'stale'), 0)),
                });
                expect(stale.status).toBe(409);
                expect(await stale.json()).toMatchObject({ error: 'version-mismatch', version: 1 });

                const get = await fetch(base, { headers: readHeaders(namespace, account, vaultId, docId) });
                expect(get.status).toBe(200);
                expect(await get.json()).toMatchObject({ version: 1, envelope: first });

                const daemonGet = await fetch(base, { headers: daemonReadHeaders(namespace, daemon, vaultId, docId) });
                expect(daemonGet.status).toBe(200);

                const otherGet = await fetch(base, { headers: daemonReadHeaders(namespace, otherDaemon, vaultId, docId) });
                expect(otherGet.status).toBe(403);

                const unauthenticated = await fetch(base);
                expect(unauthenticated.status).toBe(401);
            } finally {
                ws.close();
                otherWs.close();
            }
        });

        it(`lets a wrapped registered daemon update ${namespace} and rejects an unwrapped one`, async () => {
            const server = relay();
            const port = server.port;
            const account = nacl.sign.keyPair();
            const daemon = nacl.sign.keyPair();
            const otherDaemon = nacl.sign.keyPair();
            const vaultId = vaultIdOf(account.publicKey);
            const docId = accountAuthDocIdOf(namespace, accountId);
            const daemonTag = tagOfPublicKey(daemon.publicKey);
            const base = `http://127.0.0.1:${port}/account-auth/${namespace}/${vaultId}/${docId}`;
            const ws = await registerDaemon(port, daemon);
            const otherWs = await registerDaemon(port, otherDaemon);
            try {
                const first = envelope(namespace, vaultId, 1, daemonTag);
                expect((await fetch(base, {
                    method: 'PUT',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify(accountBody(namespace, account, first, 0)),
                })).status).toBe(200);

                const next = envelope(namespace, vaultId, 2, daemonTag, 'rotated');
                expect((await fetch(base, {
                    method: 'PUT',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify(daemonBody(namespace, daemon, next, 1)),
                })).status).toBe(200);

                const foreign = envelope(namespace, vaultId, 3, daemonTag, 'foreign');
                expect((await fetch(base, {
                    method: 'PUT',
                    headers: { 'content-type': 'application/json' },
                    body: JSON.stringify(daemonBody(namespace, otherDaemon, foreign, 2)),
                })).status).toBe(403);
            } finally {
                ws.close();
                otherWs.close();
            }
        });
    }

    it('keeps the legacy /codex-auth path mapped to the codex namespace', async () => {
        const server = relay();
        const port = server.port;
        const account = nacl.sign.keyPair();
        const vaultId = vaultIdOf(account.publicKey);
        const docId = accountAuthDocIdOf('codex', accountId);
        const legacyBase = `http://127.0.0.1:${port}/codex-auth/${vaultId}/${docId}`;
        const genericBase = `http://127.0.0.1:${port}/account-auth/codex/${vaultId}/${docId}`;
        const first = envelope('codex', vaultId, 1);
        expect((await fetch(legacyBase, {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(accountBody('codex', account, first, 0)),
        })).status).toBe(200);
        const read = await fetch(genericBase, { headers: readHeaders('codex', account, vaultId, docId) });
        expect(read.status).toBe(200);
        expect(await read.json()).toMatchObject({ version: 1, envelope: first });
        expect((await fetch(`http://127.0.0.1:${port}/account-auth/unknown/${vaultId}/${docId}`)).status).toBe(404);
    });
});

describe('provider refresh lease from a daemon', () => {
    for (const provider of ['usage', 'grok'] as const) {
        it(`accepts a registered daemon signature for the ${provider} provider`, async () => {
            const server = relay();
            const daemon = nacl.sign.keyPair();
            const ws = await registerDaemon(server.port, daemon);
            const account = nacl.sign.keyPair();
            const vaultId = vaultIdOf(account.publicKey);
            const refreshId = 'a'.repeat(64);
            const leaseId = 'b'.repeat(32);
            const at = Date.now();
            const message = ['happy-refresh-lease-v1.acquire', vaultId, provider, refreshId, leaseId, String(at)].join('\n');
            const sig = nacl.sign.detached(new TextEncoder().encode(message), daemon.secretKey);
            const response = await fetch(`http://127.0.0.1:${server.port}/oauth/refresh/lease`, {
                method: 'POST',
                headers: {
                    'content-type': 'application/json',
                    'x-happy-daemon-pub': Buffer.from(daemon.publicKey).toString('base64'),
                    'x-happy-daemon-at': String(at),
                    'x-happy-daemon-sig': Buffer.from(sig).toString('base64'),
                },
                body: JSON.stringify({ vaultId, provider, refreshId, leaseId }),
            });
            expect(response.status).toBe(200);
            ws.close();
        });
    }
});
