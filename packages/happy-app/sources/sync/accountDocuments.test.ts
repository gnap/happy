import { createHash, createHmac } from 'node:crypto';
import nacl from 'tweetnacl';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { encodeBase64 } from '@/encryption/base64';
import type { VaultCrypto } from './profileVault';
import { sealRelayKvDocument, type RelayKvSnapshot } from './relayKv';

const { store } = vi.hoisted(() => ({ store: new Map<string, string>() }));

vi.mock('react-native-mmkv', () => ({
    MMKV: class {
        getString(key: string) {
            return store.get(key);
        }
        set(key: string, value: string) {
            store.set(key, value);
        }
        delete(key: string) {
            store.delete(key);
        }
        clearAll() {
            store.clear();
        }
    },
}));

import {
    deriveAccountDocumentContext,
    flushAccountDocument,
    getAccountDocumentEntry,
    mutateAccountDocument,
    refreshAccountDocument,
    resetAccountDocumentsForTests,
} from './accountDocuments';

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

function fakeRelay() {
    const records = new Map<string, RelayKvSnapshot>();
    let offline = false;
    const pathFor = (ctx: { vaultId: string; key: string }) => `${ctx.vaultId}/${ctx.key}`;
    const current = (ctx: { vaultId: string; key: string }) => records.get(pathFor(ctx)) ?? null;
    const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
        if (offline) throw new TypeError('Network request failed');
        const id = new URL(String(url)).pathname.replace(/^\/kv\//, '');
        const existing = records.get(id) ?? null;
        const method = init?.method ?? 'GET';
        if (method === 'GET') {
            if (!existing) return new Response(null, { status: 404 });
            return new Response(JSON.stringify(existing), { status: 200 });
        }
        const body = JSON.parse(String(init?.body)) as {
            expectedVersion: number;
            envelope: RelayKvSnapshot['envelope'];
            proof: string;
        };
        const expected = existing?.version ?? 0;
        if (body.expectedVersion !== expected) {
            return new Response(JSON.stringify({
                error: 'version-mismatch',
                version: expected,
                envelope: existing?.envelope ?? null,
                ...(existing ? { proof: existing.proof } : {}),
            }), { status: 409 });
        }
        const next = { version: body.envelope.version, envelope: body.envelope, proof: body.proof };
        records.set(id, next);
        return new Response(JSON.stringify({ version: next.version }), { status: 200 });
    });
    return {
        fetch: fetch as unknown as typeof fetch,
        current,
        setCurrent(snapshot: RelayKvSnapshot | null, ctx: { vaultId: string; key: string }) {
            const id = pathFor(ctx);
            if (snapshot) records.set(id, snapshot);
            else records.delete(id);
        },
        setOffline(value: boolean) { offline = value; },
    };
}

async function context(crypto: VaultCrypto, secret = nacl.randomBytes(32), logicalKey = 'git-provider.github') {
    return await deriveAccountDocumentContext({
        accountSecret: encodeBase64(secret, 'base64url'),
        logicalKey,
        crypto,
    });
}

describe('encrypted account documents', () => {
    const crypto = testCrypto();

    beforeEach(() => {
        store.clear();
        resetAccountDocumentsForTests();
    });

    it('keeps an offline mutation pending, flushes it with CAS, and restores local replica', async () => {
        const relay = fakeRelay();
        const ctx = await context(crypto, undefined, 'git-provider.github');
        relay.setOffline(true);
        const offline = await mutateAccountDocument(ctx, { schemaVersion: 1, connection: { login: 'alice' } }, {
            relayUrl: 'https://relay.test',
            fetch: relay.fetch,
            crypto,
        });
        expect(offline.pending?.version).toBe(1);
        expect(offline.payload).toEqual({ schemaVersion: 1, connection: { login: 'alice' } });
        expect(offline.saving).toBe(false);
        expect(offline.error).toBeNull();
        expect([...store.values()].join('\n')).not.toContain('alice');

        // Pending mutation must survive an App restart while still offline.
        resetAccountDocumentsForTests();
        relay.setOffline(false);
        const flushed = await flushAccountDocument(ctx, {
            relayUrl: 'https://relay.test',
            fetch: relay.fetch,
            crypto,
        });
        expect(flushed.snapshot?.version).toBe(1);
        expect(flushed.pending).toBeNull();
        expect(relay.current(ctx)?.version).toBe(1);
        expect(JSON.stringify(relay.current(ctx))).not.toContain('alice');

        // Simulate another App process starting: in-memory state is gone, local replica remains.
        resetAccountDocumentsForTests();
        const cached = getAccountDocumentEntry(ctx);
        expect(cached.loaded).toBe(false);
        const refreshed = await refreshAccountDocument(ctx, {
            relayUrl: 'https://relay.test',
            fetch: relay.fetch,
            crypto,
        });
        expect(refreshed.loaded).toBe(true);
        expect(refreshed.snapshot?.version).toBe(1);
        expect(refreshed.payload).toEqual({ schemaVersion: 1, connection: { login: 'alice' } });
    });

    it('rebases a pending edit on a 409 and merges remote state', async () => {
        const relay = fakeRelay();
        const ctx = await context(crypto, undefined, 'git-provider.bitbucket');
        // Another device (or an earlier session) already published version 1.
        const remotePayload = { schemaVersion: 1, connection: { provider: 'bitbucket', email: 'a@b', token: 'new' } };
        const remote = await sealRelayKvDocument({
            vaultId: ctx.vaultId,
            key: ctx.key,
            version: 1,
            payload: remotePayload,
            accountSigningSecret: ctx.accountSigningSecret,
            crypto,
        });
        relay.setCurrent(remote, ctx);

        const merged = await mutateAccountDocument(
            ctx,
            { schemaVersion: 1, connection: { provider: 'bitbucket', email: 'a@b', token: 'old' } },
            {
                relayUrl: 'https://relay.test',
                fetch: relay.fetch,
                crypto,
                merge: (local, remoteState) => ({
                    ...(remoteState as Record<string, unknown>),
                    localSeen: true,
                    ...(local as Record<string, unknown>),
                }),
            },
        );
        expect(relay.current(ctx)?.version).toBe(2);
        expect(merged.snapshot?.version).toBe(2);
        expect(merged.pending).toBeNull();
        const published = await (async () => {
            const { openRelayKvDocument } = await import('./relayKv');
            return await openRelayKvDocument({
                snapshot: relay.current(ctx)!,
                accountSigningSecret: ctx.accountSigningSecret,
                crypto,
            }) as Record<string, unknown>;
        })();
        expect(published).toMatchObject({ localSeen: true, schemaVersion: 1 });
    });

    it('syncs a tombstone and isolates replicas per account', async () => {
        const relay = fakeRelay();
        const alice = await context(crypto, nacl.randomBytes(32), 'git-provider.github');
        const bob = await context(crypto, nacl.randomBytes(32), 'git-provider.github');

        const created = await mutateAccountDocument(alice, { schemaVersion: 1, connection: null }, {
            relayUrl: 'https://relay.test',
            fetch: relay.fetch,
            crypto,
        });
        expect(created.snapshot?.version).toBe(1);
        const deleted = await mutateAccountDocument(alice, null, {
            relayUrl: 'https://relay.test',
            fetch: relay.fetch,
            crypto,
        });
        expect(deleted.snapshot?.version).toBe(2);
        expect(deleted.payload).toBeNull();
        expect(relay.current(alice)?.envelope.deleted).toBe(true);

        expect(getAccountDocumentEntry(alice).payload).toBeNull();
        expect(getAccountDocumentEntry(bob).loaded).toBe(false);
        resetAccountDocumentsForTests();
        const bobEntry = await refreshAccountDocument(bob, {
            relayUrl: 'https://relay.test',
            fetch: relay.fetch,
            crypto,
        });
        expect(bobEntry.snapshot).toBeNull();
        expect(bobEntry.payload).toBeNull();
        // Alice's local replica is keyed by her own vaultId/opaque key, so Bob never sees it.
        const persistedKeys = [...store.keys()].join('\n');
        expect(persistedKeys).toContain(alice.vaultId);
        expect(persistedKeys).not.toContain(bob.vaultId);
    });
});
