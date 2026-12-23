import { createHash, createHmac } from 'node:crypto';
import nacl from 'tweetnacl';
import { describe, expect, it } from 'vitest';
import type { VaultCrypto } from './profileVault';
import {
    agyAuthClaimsFromJson,
    agyAuthDocIdOf,
    agyAuthReadMessage,
    agyAuthSigningMessage,
    buildAgyAuthDocumentForLogin,
    decryptAgyAuthPayload,
    type AgyAuthEnvelope,
} from './agyAuthDocument';
import { isAgyAuthReferencePlaceholder } from './settings';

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
        boxEncrypt: (data, recipientPublicKey) => {
            const ephemeral = nacl.box.keyPair();
            const nonce = nacl.randomBytes(nacl.box.nonceLength);
            const ciphertext = nacl.box(data, nonce, recipientPublicKey, ephemeral.secretKey);
            const out = new Uint8Array(32 + 24 + ciphertext.length);
            out.set(ephemeral.publicKey, 0);
            out.set(nonce, 32);
            out.set(ciphertext, 56);
            return out;
        },
        boxDecrypt: (bundle, secretKey) => {
            const opened = nacl.box.open(bundle.slice(56), bundle.slice(32, 56), bundle.slice(0, 32), secretKey);
            return opened ? new Uint8Array(opened) : null;
        },
        secretboxEncrypt: (data, key, nonce) => nacl.secretbox(data, nonce, key),
        secretboxDecrypt: (data, nonce, key) => {
            const opened = nacl.secretbox.open(data, nonce, key);
            return opened ? new Uint8Array(opened) : null;
        },
    };
}

const tokenJson = JSON.stringify({
    token: { access_token: 'access-1', token_type: 'Bearer', refresh_token: 'refresh-1', expiry: '2026-12-22T14:00:00Z' },
    auth_method: 'consumer',
    unified: true,
    id_token_email: 'Me@Example.com',
    tier_display_name: 'Pro',
});

describe('agyAuthClaimsFromJson', () => {
    it('reads the normalized account id, email and tier from the unified token', () => {
        const claims = agyAuthClaimsFromJson(tokenJson);
        expect(claims.parsed?.auth_method).toBe('consumer');
        expect(claims.accountId).toBe('me@example.com');
        expect(claims.email).toBe('Me@Example.com');
        expect(claims.tier).toBe('Pro');
    });

    it('rejects malformed or unusable token JSON', () => {
        expect(agyAuthClaimsFromJson('not json')).toEqual({ parsed: null });
        expect(agyAuthClaimsFromJson('{"token":{}}')).toEqual({ parsed: null });
    });
});

describe('Agy auth documents', () => {
    it('builds a wrapped account document and a non-secret profile reference', async () => {
        const crypto = testCrypto();
        const secret = nacl.randomBytes(32);
        const accountSign = nacl.sign.keyPair.fromSeed(secret);
        const vaultId = createHash('sha256').update(Buffer.from(accountSign.publicKey)).digest('hex');
        const accountBox = nacl.box.keyPair();
        const daemonBox = nacl.box.keyPair();
        const machineKey = nacl.randomBytes(32);
        const daemonTag = 'daemon-tag';
        const proof = Buffer.from(await crypto.hmacSha256(
            machineKey,
            new TextEncoder().encode(`happy-vault-key-v1\n${Buffer.from(daemonBox.publicKey).toString('base64')}`),
        )).toString('base64');

        const built = await buildAgyAuthDocumentForLogin({
            tokenJson,
            savedAt: 1234,
            vaultId,
            expectedVersion: 0,
            accountSigningSecret: secret,
            accountBoxPublicKey: accountBox.publicKey,
            machines: [{
                tag: daemonTag,
                machineKey,
                vaultPublicKey: Buffer.from(daemonBox.publicKey).toString('base64'),
                proof,
            }],
            crypto,
            now: 5000,
        });

        expect(built.document.envelope.docId).toBe(await agyAuthDocIdOf('me@example.com', crypto));
        expect(built.document.envelope.version).toBe(1);
        expect(built.document.envelope.wraps.map((wrap) => `${wrap.kind}:${wrap.recipient}`).sort())
            .toEqual([`account:account`, `daemon:${daemonTag}`].sort());
        expect(built.reference).toMatchObject({
            accountId: 'me@example.com',
            savedAt: 1234,
            email: 'Me@Example.com',
            tier: 'Pro',
        });
        expect(isAgyAuthReferencePlaceholder(built.reference.tokenJson)).toBe(true);
        expect(built.reference.tokenJson).not.toContain('access-1');

        const opened = await decryptAgyAuthPayload({
            document: built.document,
            openAccountBox: (bundle) => crypto.boxDecrypt(bundle, accountBox.secretKey),
            crypto,
        });
        expect(opened).toMatchObject({
            schema: 1,
            accountId: 'me@example.com',
            tokenJson,
            savedAt: 1234,
            tier: 'Pro',
        });
    });

    it('signs envelopes independently of wrap order and uses the agy read prefix', () => {
        const envelope: AgyAuthEnvelope = {
            schema: 1,
            vaultId: 'a'.repeat(64),
            docId: 'b'.repeat(64),
            version: 2,
            keyEpoch: 'epoch',
            nonce: 'nonce',
            ciphertext: 'cipher',
            wraps: [
                { recipient: 'b-tag', kind: 'daemon', box: 'b-box' },
                { recipient: 'account', kind: 'account', box: 'account-box' },
            ],
            updatedAt: 1000,
        };
        const reordered = { ...envelope, wraps: [...envelope.wraps].reverse() };
        expect(agyAuthSigningMessage(reordered)).toBe(agyAuthSigningMessage(envelope));
        expect(agyAuthReadMessage(envelope.vaultId, envelope.docId, 7))
            .toBe(`happy-agy-auth-v1.get\n${envelope.vaultId}\n${envelope.docId}\n7`);
    });
});
