import { createHash, createHmac } from 'node:crypto';
import nacl from 'tweetnacl';
import { describe, expect, it } from 'vitest';
import { encodeBase64 } from '@/encryption/base64';
import type { VaultCrypto } from './profileVault';
import { vaultIdForPublicKey } from './profileVault';
import {
    accountAuthSigningMessage,
    type AccountAuthDocument,
    type AccountAuthEnvelope,
} from './accountAuthDocument';
import {
    getProviderUsageRelaySnapshot,
    providerUsageRelayDocId,
    refreshProviderUsageRelay,
    resetProviderUsageRelayForTest,
} from './providerUsageRelay';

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
            const bundle = new Uint8Array(32 + 24 + ciphertext.length);
            bundle.set(ephemeral.publicKey, 0);
            bundle.set(nonce, 32);
            bundle.set(ciphertext, 56);
            return bundle;
        },
        boxDecrypt: (bundle, recipientSecretKey) => {
            if (bundle.length <= 56) return null;
            const ephemeralPublicKey = bundle.slice(0, 32);
            const nonce = bundle.slice(32, 56);
            const ciphertext = bundle.slice(56);
            const opened = nacl.box.open(ciphertext, nonce, ephemeralPublicKey, recipientSecretKey);
            return opened ? new Uint8Array(opened) : null;
        },
        secretboxEncrypt: (data, secret, nonce) => nacl.secretbox(data, nonce, secret),
        secretboxDecrypt: (ciphertext, nonce, secret) => {
            const opened = nacl.secretbox.open(ciphertext, nonce, secret);
            return opened ? new Uint8Array(opened) : null;
        },
    };
}

function makeDoc(
    crypto: VaultCrypto,
    accountSecret: Uint8Array,
    accountBoxPublicKey: Uint8Array,
    vaultId: string,
    docId: string,
    version: number,
    payload: unknown,
): AccountAuthDocument {
    const sign = crypto.signKeyPairFromSeed(accountSecret);
    const dek = nacl.randomBytes(32);
    const nonce = nacl.randomBytes(nacl.secretbox.nonceLength);
    const ciphertext = crypto.secretboxEncrypt(new TextEncoder().encode(JSON.stringify(payload)), dek, nonce);
    const envelope: AccountAuthEnvelope = {
        schema: 1,
        vaultId,
        docId,
        version,
        keyEpoch: 'epoch',
        nonce: encodeBase64(nonce),
        ciphertext: encodeBase64(ciphertext),
        wraps: [{ recipient: 'account', kind: 'account', box: encodeBase64(crypto.boxEncrypt(dek, accountBoxPublicKey)) }],
        updatedAt: 1_700_000_000_000 + version,
    };
    const signature = crypto.signDetached(
        new TextEncoder().encode(accountAuthSigningMessage('usage', envelope)),
        sign.secretKey,
    );
    return {
        version,
        envelope,
        proof: { kind: 'account', publicKey: encodeBase64(sign.publicKey), signature: encodeBase64(signature) },
    };
}

describe('App provider usage relay document', () => {
    it('reads the full document and never moves backwards in version', async () => {
        resetProviderUsageRelayForTest();
        const crypto = testCrypto();
        const accountSecret = nacl.randomBytes(32);
        const sign = crypto.signKeyPairFromSeed(accountSecret);
        const accountBox = nacl.box.keyPair();
        const vaultId = await vaultIdForPublicKey(sign.publicKey, crypto);
        const docId = await providerUsageRelayDocId(crypto);

        const payload = (tag: string, usedPercent: number) => ({
            accountId: 'provider-usage',
            schema: 1,
            updatedAt: 1,
            profiles: {
                p1: {
                    signature: 'sig',
                    refreshedAt: 1,
                    lastUsedTag: tag,
                    lastUsedAt: 5,
                    entry: {
                        providerId: 'claude:p1',
                        profileId: 'p1',
                        harness: 'claude',
                        windows: [{ id: 'five-hour', kind: 'session', usedPercent }],
                        refreshedAt: 1,
                    },
                },
            },
        });
        let current = makeDoc(crypto, accountSecret, accountBox.publicKey, vaultId, docId, 1, payload('tag-a', 20));
        const urls: string[] = [];
        const fakeFetch = (async (input: RequestInfo | URL) => {
            urls.push(String(input));
            return new Response(JSON.stringify(current), { status: 200, headers: { 'content-type': 'application/json' } });
        }) as typeof fetch;

        const refresh = () => refreshProviderUsageRelay({
            relayUrl: 'https://relay.example.test',
            vaultId,
            accountSigningSecret: accountSecret,
            openAccountBox: (bundle) => crypto.boxDecrypt(bundle, accountBox.secretKey),
            fetch: fakeFetch,
            crypto,
        });

        const first = await refresh();
        expect(first?.version).toBe(1);
        expect(first?.document.profiles.p1?.lastUsedTag).toBe('tag-a');
        expect(first?.document.profiles.p1?.entry?.windows[0]?.usedPercent).toBe(20);
        expect(urls.every((url) => url.endsWith(`/account-auth/usage/${vaultId}/${docId}`))).toBe(true);

        // A newer version replaces the snapshot.
        current = makeDoc(crypto, accountSecret, accountBox.publicKey, vaultId, docId, 2, payload('tag-b', 70));
        const second = await refresh();
        expect(second?.version).toBe(2);
        expect(second?.document.profiles.p1?.lastUsedTag).toBe('tag-b');

        // A stale response from another device cannot overwrite it.
        current = makeDoc(crypto, accountSecret, accountBox.publicKey, vaultId, docId, 1, payload('tag-c', 99));
        const third = await refresh();
        expect(getProviderUsageRelaySnapshot()?.version).toBe(2);
        expect(third?.document.profiles.p1?.lastUsedTag).toBe('tag-b');
        resetProviderUsageRelayForTest();
    });
});
