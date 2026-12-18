import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import nacl from 'tweetnacl';
import { REGISTER_CONTEXT, startRelay, type RelayHandle } from './relay';
import { vaultIdOf, vaultReadMessage, vaultSigningMessage, type VaultEnvelope } from './vault';

const handles: RelayHandle[] = [];
const dirs: string[] = [];

afterEach(() => {
    for (const handle of handles.splice(0)) handle.stop();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function relay(vaultDir?: string): RelayHandle {
    const handle = startRelay({ port: 0, vaultDir });
    handles.push(handle);
    return handle;
}

function envelope(vaultId: string, version: number, ciphertext = `cipher-${version}`): VaultEnvelope {
    return {
        vaultId,
        version,
        keyEpoch: `epoch-${version}`,
        nonce: `nonce-${version}`,
        ciphertext,
        wraps: [
            { recipient: 'machine-b', kind: 'daemon', box: `box-b-${version}` },
            { recipient: 'machine-a', kind: 'daemon', box: `box-a-${version}` },
        ],
        updatedAt: 1_700_000_000_000 + version,
    };
}

function readHeaders(account: nacl.SignKeyPair, vaultId: string, at = Date.now()): Record<string, string> {
    const sig = nacl.sign.detached(
        new TextEncoder().encode(vaultReadMessage(vaultId, at)),
        account.secretKey,
    );
    return {
        'x-happy-account-pub': Buffer.from(account.publicKey).toString('base64'),
        'x-happy-account-at': String(at),
        'x-happy-account-sig': Buffer.from(sig).toString('base64'),
    };
}

function daemonReadHeaders(pair: nacl.SignKeyPair, vaultId: string, at = Date.now()): Record<string, string> {
    const sig = nacl.sign.detached(
        new TextEncoder().encode(vaultReadMessage(vaultId, at)),
        pair.secretKey,
    );
    return {
        'x-happy-daemon-pub': Buffer.from(pair.publicKey).toString('base64'),
        'x-happy-daemon-at': String(at),
        'x-happy-daemon-sig': Buffer.from(sig).toString('base64'),
    };
}

function signedBody(
    account: nacl.SignKeyPair,
    vaultId: string,
    expectedVersion: number,
    env = envelope(vaultId, expectedVersion + 1),
) {
    const proof = nacl.sign.detached(
        new TextEncoder().encode(vaultSigningMessage(vaultId, env.version, env)),
        account.secretKey,
    );
    return {
        expectedVersion,
        accountPublicKey: Buffer.from(account.publicKey).toString('base64'),
        envelope: env,
        proof: Buffer.from(proof).toString('base64'),
    };
}

describe('relay profile vault', () => {
    it('publishes, versions, and serves ciphertext with weak etag revalidation', async () => {
        const port = relay().port;
        const account = nacl.sign.keyPair();
        const vaultId = vaultIdOf(account.publicKey);
        const first = envelope(vaultId, 1);

        const put = await fetch(`http://127.0.0.1:${port}/vault/${vaultId}`, {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(signedBody(account, vaultId, 0, first)),
        });
        expect(put.status).toBe(200);
        expect(await put.json()).toEqual({ version: 1 });

        const unauthorized = await fetch(`http://127.0.0.1:${port}/vault/${vaultId}`);
        expect(unauthorized.status).toBe(401);

        const get = await fetch(`http://127.0.0.1:${port}/vault/${vaultId}`, {
            headers: readHeaders(account, vaultId),
        });
        expect(get.status).toBe(200);
        expect(await get.json()).toEqual({ version: 1, envelope: first, proof: signedBody(account, vaultId, 0, first).proof });
        const etag = get.headers.get('etag');
        expect(etag).toBe('"v1"');

        const unchanged = await fetch(`http://127.0.0.1:${port}/vault/${vaultId}`, {
            headers: { ...readHeaders(account, vaultId), 'if-none-match': etag! },
        });
        expect(unchanged.status).toBe(304);
    });

    it('rejects stale writers with the current version and accepts after a rebase', async () => {
        const port = relay().port;
        const account = nacl.sign.keyPair();
        const vaultId = vaultIdOf(account.publicKey);
        const first = await fetch(`http://127.0.0.1:${port}/vault/${vaultId}`, {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(signedBody(account, vaultId, 0)),
        });
        expect(first.status).toBe(200);

        const stale = await fetch(`http://127.0.0.1:${port}/vault/${vaultId}`, {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(signedBody(account, vaultId, 0, envelope(vaultId, 1, 'stale'))),
        });
        expect(stale.status).toBe(409);
        expect(await stale.json()).toEqual({
            error: 'version-mismatch',
            version: 1,
            envelope: envelope(vaultId, 1),
            proof: signedBody(account, vaultId, 0).proof,
        });

        const next = await fetch(`http://127.0.0.1:${port}/vault/${vaultId}`, {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(signedBody(account, vaultId, 1)),
        });
        expect(next.status).toBe(200);
        expect(await next.json()).toEqual({ version: 2 });
    });

    it('rejects forged signatures and mismatched account ids', async () => {
        const port = relay().port;
        const account = nacl.sign.keyPair();
        const other = nacl.sign.keyPair();
        const vaultId = vaultIdOf(account.publicKey);

        const forged = await fetch(`http://127.0.0.1:${port}/vault/${vaultId}`, {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(signedBody(other, vaultId, 0)),
        });
        expect(forged.status).toBe(403);

        const wrongId = vaultIdOf(other.publicKey);
        const wrong = await fetch(`http://127.0.0.1:${port}/vault/${vaultId}`, {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(signedBody(account, wrongId, 0, envelope(wrongId, 1))),
        });
        expect(wrong.status).toBe(400);
    });

    it('publishes a registered daemon vault key in the relay directory', async () => {
        const port = relay().port;
        const account = nacl.sign.keyPair();
        const ws = new WebSocket(`ws://127.0.0.1:${port}/daemon`);
        try {
            const opened = new Promise<void>((resolve, reject) => {
                ws.onopen = () => resolve();
                ws.onerror = () => reject(new Error('daemon socket failed'));
            });
            ws.onmessage = (event) => {
                const msg = JSON.parse(String(event.data));
                if (msg.t === 'challenge') {
                    const sig = nacl.sign.detached(
                        Buffer.from(REGISTER_CONTEXT + msg.nonce),
                        account.secretKey,
                    );
                    ws.send(JSON.stringify({
                        t: 'register',
                        pub: Buffer.from(account.publicKey).toString('base64'),
                        sig: Buffer.from(sig).toString('base64'),
                        vaultKey: Buffer.from('vault-public-key').toString('base64'),
                        vaultKeyProof: 'machine-proof',
                    }));
                }
            };
            await opened;
            let machines: any[] = [];
            for (let index = 0; index < 100; index += 1) {
                const response = await fetch(`http://127.0.0.1:${port}/machines`);
                machines = (await response.json()).machines as any[];
                if (machines.some((machine) => machine.vaultKey)) break;
                await Bun.sleep(20);
            }
            const entry = machines.find((machine) => machine.vaultKey);
            expect(entry?.vaultKey).toEqual({
                publicKey: Buffer.from('vault-public-key').toString('base64'),
                proof: 'machine-proof',
            });
        } finally {
            ws.close();
        }
    });

    it('rejects read proofs from another account or stale timestamps', async () => {
        const port = relay().port;
        const account = nacl.sign.keyPair();
        const other = nacl.sign.keyPair();
        const vaultId = vaultIdOf(account.publicKey);
        const put = await fetch(`http://127.0.0.1:${port}/vault/${vaultId}`, {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(signedBody(account, vaultId, 0)),
        });
        expect(put.status).toBe(200);

        const wrong = await fetch(`http://127.0.0.1:${port}/vault/${vaultId}`, {
            headers: readHeaders(other, vaultId),
        });
        expect(wrong.status).toBe(401);
        const stale = await fetch(`http://127.0.0.1:${port}/vault/${vaultId}`, {
            headers: readHeaders(account, vaultId, Date.now() - 5 * 60_000),
        });
        expect(stale.status).toBe(401);
    });

    it('can allow unsigned reads only in an explicit rollout window', async () => {
        const handle = startRelay({ port: 0, allowUnsignedVaultReads: true });
        handles.push(handle);
        const port = handle.port;
        const account = nacl.sign.keyPair();
        const vaultId = vaultIdOf(account.publicKey);
        const put = await fetch(`http://127.0.0.1:${port}/vault/${vaultId}`, {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(signedBody(account, vaultId, 0)),
        });
        expect(put.status).toBe(200);
        const read = await fetch(`http://127.0.0.1:${port}/vault/${vaultId}`);
        expect(read.status).toBe(200);
    });

    it('notifies connected daemons and hub clients when a vault snapshot is published', async () => {
        const port = relay().port;
        const account = nacl.sign.keyPair();
        const vaultId = vaultIdOf(account.publicKey);
        const frames: any[] = [];
        const hubFrames: any[] = [];
        const daemon = nacl.sign.keyPair();
        const ws = new WebSocket(`ws://127.0.0.1:${port}/daemon`);
        const hub = new WebSocket(`ws://127.0.0.1:${port}/client?dir=http`);
        try {
            const registered = new Promise<void>((resolve, reject) => {
                ws.onopen = () => resolve();
                ws.onerror = () => reject(new Error('daemon socket failed'));
            });
            ws.onmessage = (event) => {
                const msg = JSON.parse(String(event.data));
                frames.push(msg);
                if (msg.t === 'challenge') {
                    const sig = nacl.sign.detached(
                        Buffer.from(REGISTER_CONTEXT + msg.nonce),
                        daemon.secretKey,
                    );
                    ws.send(JSON.stringify({
                        t: 'register',
                        pub: Buffer.from(daemon.publicKey).toString('base64'),
                        sig: Buffer.from(sig).toString('base64'),
                    }));
                }
            };
            await registered;
            await new Promise<void>((resolve, reject) => {
                if (hub.readyState === WebSocket.OPEN) { resolve(); return; }
                hub.onopen = () => resolve();
                hub.onerror = () => reject(new Error('hub socket failed'));
            });
            hub.onmessage = (event) => {
                hubFrames.push(JSON.parse(String(event.data)));
            };
            for (let index = 0; index < 100 && !frames.some((frame) => frame.t === 'ok'); index += 1) {
                await Bun.sleep(20);
            }
            const put = await fetch(`http://127.0.0.1:${port}/vault/${vaultId}`, {
                method: 'PUT',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify(signedBody(account, vaultId, 0)),
            });
            expect(put.status).toBe(200);
            const daemonRead = await fetch(`http://127.0.0.1:${port}/vault/${vaultId}`, {
                headers: daemonReadHeaders(daemon, vaultId),
            });
            expect(daemonRead.status).toBe(200);
            let pushed = false;
            let hubPushed = false;
            for (let index = 0; index < 100 && !(pushed && hubPushed); index += 1) {
                pushed = frames.some((frame) => frame.t === 'vault-updated');
                hubPushed = hubFrames.some((frame) => frame.t === 'vault-updated');
                if (!(pushed && hubPushed)) await Bun.sleep(20);
            }
            expect(pushed).toBe(true);
            expect(hubPushed).toBe(true);
        } finally {
            ws.close();
            hub.close();
        }
    });

    it('persists the version across relay restarts', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'happy-relay-vault-'));
        dirs.push(dir);
        const account = nacl.sign.keyPair();
        const vaultId = vaultIdOf(account.publicKey);

        const first = relay(dir);
        const put = await fetch(`http://127.0.0.1:${first.port}/vault/${vaultId}`, {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(signedBody(account, vaultId, 0)),
        });
        expect(put.status).toBe(200);
        first.stop();
        handles.splice(handles.indexOf(first), 1);

        const second = relay(dir);
        const read = await fetch(`http://127.0.0.1:${second.port}/vault/${vaultId}`, {
            headers: readHeaders(account, vaultId),
        });
        expect(read.status).toBe(200);
        expect(await read.json()).toEqual({ version: 1, envelope: envelope(vaultId, 1), proof: signedBody(account, vaultId, 0).proof });

        // The durable version still refuses a stale initial publish after restart.
        const stale = await fetch(`http://127.0.0.1:${second.port}/vault/${vaultId}`, {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(signedBody(account, vaultId, 0, envelope(vaultId, 1, 'old'))),
        });
        expect(stale.status).toBe(409);
        const next = await fetch(`http://127.0.0.1:${second.port}/vault/${vaultId}`, {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(signedBody(account, vaultId, 1)),
        });
        expect(next.status).toBe(200);
    });
});
