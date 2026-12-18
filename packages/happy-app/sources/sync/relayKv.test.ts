import { createHash, createHmac } from 'node:crypto';
import nacl from 'tweetnacl';
import { describe, expect, it, vi } from 'vitest';
import { encodeBase64 } from '@/encryption/base64';
import {
    accountSecretBytes,
    accountSigningKey,
    fetchRelayKvSnapshot,
    opaqueRelayKvKey,
    openRelayKvDocument,
    publishRelayKvSnapshot,
    relayKvReadHeaders,
    relayKvReadMessage,
    relayKvSigningMessage,
    sealRelayKvDocument,
    verifyRelayKvSnapshot,
} from './relayKv';
import { vaultIdForPublicKey, type VaultCrypto } from './profileVault';

function testCrypto(): VaultCrypto {
    return {
        randomBytes: (length) => nacl.randomBytes(length),
        sha256: async (data) => new Uint8Array(createHash('sha256').update(data).digest()),
        hmacSha256: async (key, data) => new Uint8Array(createHmac('sha256', key).update(data).digest()),
        signKeyPairFromSeed: (seed) => {
            const pair = nacl.sign.keyPair.fromSeed(seed);
            return { publicKey: pair.publicKey, secretKey: pair.secretKey };
        },
        signDetached: (message, secretKey) => nacl.sign.detached(message, secretKey),
        signVerify: (message, signature, publicKey) => nacl.sign.detached.verify(message, signature, publicKey),
        boxEncrypt: () => new Uint8Array(),
        boxDecrypt: () => null,
        secretboxEncrypt: (data, key, nonce) => nacl.secretbox(data, nonce, key),
        secretboxDecrypt: (data, nonce, key) => {
            const opened = nacl.secretbox.open(data, nonce, key);
            return opened ? new Uint8Array(opened) : null;
        },
    };
}

describe('relay KV document client', () => {
    it('derives a stable opaque key and seals/opens a document', async () => {
        const crypto = testCrypto();
        const secret = nacl.randomBytes(32);
        const pair = accountSigningKey(secret, crypto);
        const vaultId = await vaultIdForPublicKey(pair.publicKey, crypto);
        const key = await opaqueRelayKvKey(secret, 'git-provider.github', crypto);
        expect(key).toMatch(/^[0-9a-f]{64}$/);
        expect(await opaqueRelayKvKey(secret, 'git-provider.github', crypto)).toBe(key);
        expect(await opaqueRelayKvKey(nacl.randomBytes(32), 'git-provider.github', crypto)).not.toBe(key);

        const payload = { schemaVersion: 1, connection: { provider: 'github', token: 'secret-token' } };
        const snapshot = await sealRelayKvDocument({
            vaultId,
            key,
            version: 1,
            payload,
            accountSigningSecret: secret,
            now: 100,
            crypto,
        });
        expect(snapshot.envelope).toMatchObject({ vaultId, key, version: 1, updatedAt: 100 });
        expect(snapshot.envelope.ciphertext).not.toContain('secret-token');
        expect(verifyRelayKvSnapshot({ snapshot, vaultId, key, accountPublicKey: pair.publicKey, crypto })).toBe(true);
        expect(await openRelayKvDocument({ snapshot, accountSigningSecret: secret, crypto })).toEqual(payload);

        const tampered = {
            ...snapshot,
            envelope: { ...snapshot.envelope, ciphertext: encodeBase64(nacl.randomBytes(32)) },
        };
        expect(verifyRelayKvSnapshot({ snapshot: tampered, vaultId, key, accountPublicKey: pair.publicKey, crypto })).toBe(false);
    });

    it('seals a tombstone with an empty ciphertext and opens as null', async () => {
        const crypto = testCrypto();
        const secret = nacl.randomBytes(32);
        const pair = accountSigningKey(secret, crypto);
        const vaultId = await vaultIdForPublicKey(pair.publicKey, crypto);
        const key = await opaqueRelayKvKey(secret, 'git-provider.bitbucket', crypto);
        const snapshot = await sealRelayKvDocument({
            vaultId,
            key,
            version: 2,
            payload: null,
            accountSigningSecret: secret,
            deleted: true,
            crypto,
        });
        expect(snapshot.envelope).toMatchObject({ deleted: true, ciphertext: '' });
        expect(verifyRelayKvSnapshot({ snapshot, vaultId, key, accountPublicKey: pair.publicKey, crypto })).toBe(true);
        expect(await openRelayKvDocument({ snapshot, accountSigningSecret: secret, crypto })).toBeNull();
    });

    it('binds read headers to vaultId and key and builds publish bodies', async () => {
        const crypto = testCrypto();
        const secret = nacl.randomBytes(32);
        const pair = accountSigningKey(secret, crypto);
        const vaultId = await vaultIdForPublicKey(pair.publicKey, crypto);
        const key = await opaqueRelayKvKey(secret, 'git-provider.github', crypto);
        const headers = await relayKvReadHeaders({ vaultId, key, accountSigningSecret: secret, at: 123, crypto });
        expect(headers['x-happy-account-at']).toBe('123');
        const signature = nacl.sign.detached(
            new TextEncoder().encode(relayKvReadMessage(vaultId, key, 123)),
            nacl.sign.keyPair.fromSeed(secret).secretKey,
        );
        expect(headers['x-happy-account-sig']).toBe(encodeBase64(signature));
        expect(headers['x-happy-account-pub']).toBe(encodeBase64(pair.publicKey));
        expect(relayKvSigningMessage({
            vaultId, key, version: 1, nonce: 'n', ciphertext: 'c', updatedAt: 1,
        })).toBe(JSON.stringify(['happy-kv-v1.put', vaultId, key, 1, 'n', 'c', 0, 1]));
    });

    it('fetches and publishes snapshots with CAS conflict handling', async () => {
        const crypto = testCrypto();
        const secret = nacl.randomBytes(32);
        const pair = accountSigningKey(secret, crypto);
        const vaultId = await vaultIdForPublicKey(pair.publicKey, crypto);
        const key = await opaqueRelayKvKey(secret, 'git-provider.github', crypto);
        const snapshot = await sealRelayKvDocument({
            vaultId, key, version: 1, payload: {}, accountSigningSecret: secret, crypto,
        });
        const fetch = vi.fn()
            .mockResolvedValueOnce(new Response(JSON.stringify(snapshot), { status: 200 }))
            .mockResolvedValueOnce(new Response(JSON.stringify({ version: 1 }), { status: 200 }))
            .mockResolvedValueOnce(new Response(JSON.stringify({
                error: 'version-mismatch', version: 2, envelope: snapshot.envelope, proof: snapshot.proof,
            }), { status: 409 }));
        expect(await fetchRelayKvSnapshot({ relayUrl: 'https://relay.test', vaultId, key, accountSigningSecret: secret, at: 5, crypto, fetch })).toEqual(snapshot);
        expect(await publishRelayKvSnapshot({
            relayUrl: 'https://relay.test', vaultId, key,
            accountPublicKey: pair.publicKey, expectedVersion: 0, snapshot, fetch,
        })).toEqual({ kind: 'published', version: 1 });
        const conflict = await publishRelayKvSnapshot({
            relayUrl: 'https://relay.test', vaultId, key,
            accountPublicKey: pair.publicKey, expectedVersion: 1, snapshot, fetch,
        });
        expect(conflict.kind).toBe('conflict');
        if (conflict.kind === 'conflict') {
            expect(conflict.version).toBe(2);
            expect(conflict.snapshot?.envelope.version).toBe(1);
        }
    });

    it('decodes account secret from credentials', () => {
        const bytes = nacl.randomBytes(32);
        expect(accountSecretBytes(encodeBase64(bytes, 'base64url'))).toEqual(bytes);
    });
});
