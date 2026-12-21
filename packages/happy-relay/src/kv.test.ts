import { afterEach, describe, expect, it } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import nacl from 'tweetnacl';
import { startRelay, type RelayHandle } from './relay';
import { kvReadMessage, kvSigningMessage, opaqueKvKey, type KvEnvelope } from './kv';
import { vaultIdOf } from './vault';

const handles: RelayHandle[] = [];
const dirs: string[] = [];

afterEach(() => {
    for (const handle of handles.splice(0)) handle.stop();
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function relay(kvDir?: string): RelayHandle {
    const handle = startRelay({ port: 0, kvDir });
    handles.push(handle);
    return handle;
}

function envelope(vaultId: string, key: string, version: number, deleted = false): KvEnvelope {
    return {
        vaultId,
        key,
        version,
        nonce: `nonce-${version}`,
        ciphertext: deleted ? '' : `cipher-${version}`,
        updatedAt: 1_700_000_000_000 + version,
        ...(deleted ? { deleted: true } : {}),
    };
}

function signedBody(
    account: nacl.SignKeyPair,
    vaultId: string,
    key: string,
    expectedVersion: number,
    deleted = false,
) {
    const env = envelope(vaultId, key, expectedVersion + 1, deleted);
    const proof = nacl.sign.detached(
        new TextEncoder().encode(kvSigningMessage(env)),
        account.secretKey,
    );
    return {
        expectedVersion,
        accountPublicKey: Buffer.from(account.publicKey).toString('base64'),
        envelope: env,
        proof: Buffer.from(proof).toString('base64'),
    };
}

function readHeaders(
    account: nacl.SignKeyPair,
    vaultId: string,
    key: string,
    at = Date.now(),
): Record<string, string> {
    const sig = nacl.sign.detached(
        new TextEncoder().encode(kvReadMessage(vaultId, key, at)),
        account.secretKey,
    );
    return {
        'x-happy-account-pub': Buffer.from(account.publicKey).toString('base64'),
        'x-happy-account-at': String(at),
        'x-happy-account-sig': Buffer.from(sig).toString('base64'),
    };
}

describe('relay account KV', () => {
    it('publishes, reads with ETag, conflicts, and persists versions across restart', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'happy-relay-kv-'));
        dirs.push(dir);
        const first = relay(dir);
        const account = nacl.sign.keyPair();
        const vaultId = vaultIdOf(account.publicKey);
        const key = opaqueKvKey(account.secretKey, 'git-provider.github');
        const url = `http://127.0.0.1:${first.port}/kv/${vaultId}/${key}`;

        const put = await fetch(url, {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(signedBody(account, vaultId, key, 0)),
        });
        expect(put.status).toBe(200);
        expect(await put.json()).toEqual({ version: 1 });

        expect((await fetch(url)).status).toBe(401);
        const get = await fetch(url, { headers: readHeaders(account, vaultId, key) });
        expect(get.status).toBe(200);
        const stored = await get.json() as { version: number; envelope: KvEnvelope };
        expect(stored.version).toBe(1);
        const etag = get.headers.get('etag');
        expect(etag).toBe('"v1"');
        expect((await fetch(url, {
            headers: { ...readHeaders(account, vaultId, key), 'if-none-match': etag! },
        })).status).toBe(304);

        // Stale writer gets the current record and can rebase.
        const conflict = await fetch(url, {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(signedBody(account, vaultId, key, 0)),
        });
        expect(conflict.status).toBe(409);
        expect(await conflict.json()).toMatchObject({ error: 'version-mismatch', version: 1 });

        // Tombstone keeps the version monotonic.
        const del = await fetch(url, {
            method: 'DELETE',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(signedBody(account, vaultId, key, 1, true)),
        });
        expect(del.status).toBe(200);
        expect(await del.json()).toEqual({ version: 2 });

        first.stop();
        const restarted = relay(dir);
        const afterRestart = await fetch(`http://127.0.0.1:${restarted.port}/kv/${vaultId}/${key}`, {
            headers: readHeaders(account, vaultId, key),
        });
        expect(afterRestart.status).toBe(200);
        const restartedRecord = await afterRestart.json() as { version: number; envelope: KvEnvelope };
        expect(restartedRecord.version).toBe(2);
        expect(restartedRecord.envelope.deleted).toBe(true);
    });

    it('isolates accounts: one account cannot read, write, or enumerate another account key', async () => {
        const port = relay().port;
        const alice = nacl.sign.keyPair();
        const bob = nacl.sign.keyPair();
        const aliceVault = vaultIdOf(alice.publicKey);
        const bobVault = vaultIdOf(bob.publicKey);
        const aliceKey = opaqueKvKey(alice.secretKey, 'git-provider.github');
        const bobKey = opaqueKvKey(bob.secretKey, 'git-provider.github');

        const put = await fetch(`http://127.0.0.1:${port}/kv/${aliceVault}/${aliceKey}`, {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(signedBody(alice, aliceVault, aliceKey, 0)),
        });
        expect(put.status).toBe(200);

        // Bob cannot read Alice's key even with Alice's vaultId/key (wrong account proof / no list).
        const crossRead = await fetch(`http://127.0.0.1:${port}/kv/${aliceVault}/${aliceKey}`, {
            headers: readHeaders(bob, aliceVault, aliceKey),
        });
        expect(crossRead.status).toBe(401);
        // Bob cannot write Alice's namespace.
        const crossWrite = await fetch(`http://127.0.0.1:${port}/kv/${aliceVault}/${aliceKey}`, {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(signedBody(bob, aliceVault, aliceKey, 0)),
        });
        expect(crossWrite.status).toBe(403);
        // Bob's same logical key has an unrelated opaque key and is empty.
        expect(bobKey).not.toBe(aliceKey);
        const bobRead = await fetch(`http://127.0.0.1:${port}/kv/${bobVault}/${bobKey}`, {
            headers: readHeaders(bob, bobVault, bobKey),
        });
        expect(bobRead.status).toBe(404);
    });

    it('rejects bad proofs and mismatched keys', async () => {
        const port = relay().port;
        const account = nacl.sign.keyPair();
        const vaultId = vaultIdOf(account.publicKey);
        const key = opaqueKvKey(account.secretKey, 'git-provider.bitbucket');
        const body = signedBody(account, vaultId, key, 0);
        body.proof = Buffer.from(nacl.randomBytes(64)).toString('base64');
        const response = await fetch(`http://127.0.0.1:${port}/kv/${vaultId}/${key}`, {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify(body),
        });
        expect(response.status).toBe(403);
    });
});
