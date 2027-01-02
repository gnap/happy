import { createHash, createHmac } from 'node:crypto';
import nacl from 'tweetnacl';
import { describe, expect, it, vi } from 'vitest';
import { encodeBase64 } from '@/encryption/base64';
import { providerProfileSignature, type ProviderUsageEntry, type ProviderUsageProfile } from './providerUsage';
import type { VaultCrypto } from './profileVault';
import {
    acquireUsageLease,
    activityNeedsRefresh,
    buildUsageActivityDocument,
    failedUsageActivityDocument,
    mergeProviderUsageDocuments,
    mergeUsageActivityDocuments,
    newUsageLeaseId,
    parseProviderUsageDocument,
    parseUsageActivityDocument,
    preferredActivityCandidates,
    providerEntriesFromDocument,
    providerUsageNeedsRefresh,
    queryProviderUsageByOwner,
    rebuildProviderUsageDocument,
    releaseUsageLease,
    usageMachineCandidates,
    usageRefreshLeaseAcquireMessage,
    usageRefreshLeaseId,
    type ProviderUsageDocument,
    type UsageActivityDocument,
} from './usageRefresh';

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

function profile(profileId: string, harness: ProviderUsageProfile['harness'] = 'codex'): ProviderUsageProfile {
    return {
        profileId,
        harness,
        environmentVariables: { PROFILE: profileId },
    };
}

function entry(
    profileId: string,
    harness: ProviderUsageProfile['harness'],
    refreshedAt: number,
): ProviderUsageEntry {
    return {
        providerId: `${harness}:${profileId}`,
        profileId,
        harness,
        windows: [],
        refreshedAt,
    };
}

describe('provider usage document', () => {
    it('tracks per-profile freshness, signature changes, and failure retries', () => {
        const p1 = profile('p1');
        const p2 = profile('p2');
        const now = 1_000_000;
        const document: ProviderUsageDocument = {
            schema: 1,
            updatedAt: now - 1_000,
            profiles: {
                p1: {
                    signature: providerProfileSignature([p1]),
                    entry: entry('p1', 'codex', now - 1_000),
                    refreshedAt: now - 1_000,
                },
            },
        };
        expect(providerUsageNeedsRefresh(document, [p1], now)).toEqual([]);
        expect(providerUsageNeedsRefresh(document, [p1, p2], now).map((item) => item.profileId)).toEqual(['p2']);
        expect(providerUsageNeedsRefresh(document, [p1], now + 60_000).map((item) => item.profileId)).toEqual(['p1']);

        const failed: ProviderUsageDocument = {
            schema: 1,
            updatedAt: now,
            profiles: {
                p1: {
                    signature: providerProfileSignature([p1]),
                    entry: entry('p1', 'codex', now - 60_000),
                    refreshedAt: now - 60_000,
                    attemptedAt: now,
                },
            },
        };
        expect(providerUsageNeedsRefresh(failed, [p1], now + 1_000)).toEqual([]);
        expect(providerUsageNeedsRefresh(failed, [p1], now + 16_000).map((item) => item.profileId)).toEqual(['p1']);

        const changed: ProviderUsageProfile = { ...p1, environmentVariables: { PROFILE: 'changed' } };
        expect(providerUsageNeedsRefresh(failed, [changed], now + 1_000).map((item) => item.profileId)).toEqual(['p1']);
    });

    it('rebuilds with served readings, preserves fresh records, and prunes removed profiles', () => {
        const p1 = profile('p1');
        const p2 = profile('p2');
        const p3 = profile('p3');
        const previous: ProviderUsageDocument = {
            schema: 1,
            updatedAt: 100,
            profiles: {
                p1: {
                    signature: providerProfileSignature([p1]),
                    entry: entry('p1', 'codex', 100),
                    ownerMachineId: 'old-owner',
                    refreshedAt: 100,
                },
                p2: {
                    signature: providerProfileSignature([p2]),
                    entry: entry('p2', 'codex', 200),
                    ownerMachineId: 'fresh-owner',
                    refreshedAt: 200,
                },
                removed: { signature: 'x', refreshedAt: 100 },
            },
        };
        const next = rebuildProviderUsageDocument({
            previous,
            profiles: [p1, p2, p3],
            staleProfileIds: new Set(['p1', 'p3']),
            served: new Map([['p1', { entry: entry('p1', 'codex', 500), ownerMachineId: 'new-owner' }]]),
            attemptedAt: 500,
        });
        expect(Object.keys(next.profiles).sort()).toEqual(['p1', 'p2', 'p3']);
        expect(next.profiles.p1).toMatchObject({
            ownerMachineId: 'new-owner',
            refreshedAt: 500,
        });
        expect(next.profiles.p2).toMatchObject({
            ownerMachineId: 'fresh-owner',
            refreshedAt: 200,
        });
        expect(next.profiles.p2?.attemptedAt).toBeUndefined();
        expect(next.profiles.p3).toMatchObject({ attemptedAt: 500 });
        expect(next.profiles.p3?.entry).toBeUndefined();
    });

    it('keeps an older reading on a same-signature failure but drops it when credentials changed', () => {
        const p1 = profile('p1');
        const oldSignature = providerProfileSignature([p1]);
        const previous: ProviderUsageDocument = {
            schema: 1,
            updatedAt: 100,
            profiles: {
                p1: {
                    signature: oldSignature,
                    entry: entry('p1', 'codex', 100),
                    ownerMachineId: 'machine-a',
                    refreshedAt: 100,
                },
            },
        };
        const failedSame = rebuildProviderUsageDocument({
            previous,
            profiles: [p1],
            staleProfileIds: new Set(['p1']),
            served: new Map(),
            attemptedAt: 300,
        });
        expect(failedSame.profiles.p1).toMatchObject({
            signature: oldSignature,
            refreshedAt: 100,
            attemptedAt: 300,
            ownerMachineId: 'machine-a',
        });
        expect(failedSame.profiles.p1?.entry?.refreshedAt).toBe(100);

        const changed = profile('p1');
        changed.environmentVariables = { PROFILE: 'new-login' };
        const failedChanged = rebuildProviderUsageDocument({
            previous,
            profiles: [changed],
            staleProfileIds: new Set(['p1']),
            served: new Map(),
            attemptedAt: 300,
        });
        expect(failedChanged.profiles.p1?.signature).not.toBe(oldSignature);
        expect(failedChanged.profiles.p1?.entry).toBeUndefined();
        expect(failedChanged.profiles.p1?.ownerMachineId).toBe('machine-a');
        expect(failedChanged.profiles.p1?.attemptedAt).toBe(300);
    });

    it('parses, filters display entries, and merges documents without losing newer readings', () => {
        const p1 = profile('p1');
        const p2 = profile('p2', 'claude');
        const base: ProviderUsageDocument = {
            schema: 1,
            updatedAt: 100,
            profiles: {
                p1: {
                    signature: providerProfileSignature([p1]),
                    entry: entry('p1', 'codex', 100),
                    ownerMachineId: 'machine-a',
                    refreshedAt: 100,
                },
                p2: {
                    signature: providerProfileSignature([p2]),
                    entry: entry('p2', 'claude', 100),
                    refreshedAt: 100,
                },
            },
        };
        expect(parseProviderUsageDocument(base)).toEqual(base);
        expect(parseProviderUsageDocument({ schema: 2 })).toBeNull();
        expect(providerEntriesFromDocument(base, [p1]).map((item) => item.providerId)).toEqual(['codex:p1']);
        const changed = {
            ...p1,
            environmentVariables: { ...p1.environmentVariables, PROFILE: 'changed' },
        };
        expect(providerEntriesFromDocument(base, [changed])).toEqual([]);

        const newer: ProviderUsageDocument = {
            schema: 1,
            updatedAt: 200,
            profiles: {
                p1: {
                    signature: providerProfileSignature([p1]),
                    entry: entry('p1', 'codex', 200),
                    ownerMachineId: 'machine-b',
                    refreshedAt: 200,
                },
            },
        };
        const merged = mergeProviderUsageDocuments(base, newer);
        expect(merged?.profiles.p1?.ownerMachineId).toBe('machine-b');
        expect(merged?.profiles.p1?.entry?.refreshedAt).toBe(200);
        expect(merged?.profiles.p2?.entry?.refreshedAt).toBe(100);
        expect(merged?.updatedAt).toBe(200);
    });

    it('skips one unreadable entry instead of dropping the whole usage document', () => {
        const claude = profile('p-claude', 'claude');
        const doc = {
            schema: 1,
            updatedAt: 100,
            profiles: {
                'p-claude': {
                    signature: providerProfileSignature([claude]),
                    entry: entry('p-claude', 'claude', 100),
                },
                // A record from a build that knows a harness this one does not.
                'p-other': {
                    signature: 'sig-other',
                    entry: { providerId: 'other:x', harness: 'mystery', windows: [], refreshedAt: 100 },
                    checkedAt: 90,
                },
            },
        };
        const parsed = parseProviderUsageDocument(doc);
        expect(parsed).not.toBeNull();
        expect(parsed!.profiles['p-claude']?.entry?.harness).toBe('claude');
        // The unreadable entry is dropped, but its record's refresh state survives and the rest of
        // the document (every other account's usage) still parses.
        expect(parsed!.profiles['p-other']?.entry).toBeUndefined();
        expect(parsed!.profiles['p-other']?.checkedAt).toBe(90);
    });
});

describe('provider owner failover', () => {
    it('queries the recorded owner first and only fails over for missing profiles', async () => {
        const p1 = profile('p1');
        const p2 = profile('p2');
        const p3 = profile('p3');
        const calls: Array<{ machineId: string; profiles: string[] }> = [];
        const result = await queryProviderUsageByOwner({
            profiles: [p1, p2, p3],
            ownerByProfileId: { p1: 'm2', p2: 'm2', p3: 'm1' },
            candidates: [
                { id: 'm1', presence: 'lan' },
                { id: 'm2', presence: 'relay' },
                { id: 'm3', presence: 'server' },
            ],
            call: async (machineId, profiles) => {
                calls.push({ machineId, profiles: profiles.map((item) => item.profileId) });
                if (machineId === 'm2') {
                    return { kind: 'ok', providers: [entry('p2', 'codex', 500), entry('p1', 'codex', 500)] };
                }
                return { kind: 'ok', providers: [entry('p3', 'codex', 500)] };
            },
        });
        expect(calls[0]).toEqual({ machineId: 'm2', profiles: ['p1', 'p2', 'p3'] });
        expect(calls[1]).toEqual({ machineId: 'm1', profiles: ['p3'] });
        expect(result.served.get('p1')?.ownerMachineId).toBe('m2');
        expect(result.served.get('p2')?.ownerMachineId).toBe('m2');
        expect(result.served.get('p3')?.ownerMachineId).toBe('m1');
    });

    it('fails over on errors, cooldown, and mismatched or omitted profiles', async () => {
        const p1 = profile('p1');
        const calls: string[] = [];
        const result = await queryProviderUsageByOwner({
            profiles: [p1],
            ownerByProfileId: {},
            candidates: [
                { id: 'm1', presence: 'lan' },
                { id: 'm2', presence: 'relay' },
                { id: 'm3', presence: 'server' },
            ],
            isOnCooldown: (id) => id === 'm2',
            call: async (machineId) => {
                calls.push(machineId);
                if (machineId === 'm1') return { kind: 'error', message: 'failed' };
                return { kind: 'ok', providers: [entry('p1', 'claude', 500)] };
            },
        });
        expect(calls).toEqual(['m1', 'm3']);
        expect(result.failures).toEqual([{ machineId: 'm1', message: 'failed' }]);
        expect(result.served.size).toBe(0);
    });
});

describe('usage activity document', () => {
    const points = [{
        timestamp: 100,
        tokens: { input: 10 },
        cost: { input: 0.1 },
        reportCount: 1,
    }];

    it('tracks window changes, freshness, and retry cooldown', () => {
        const document = buildUsageActivityDocument({
            windowKey: 'w1',
            points,
            refreshedAt: 1_000,
            source: 'daemon',
            ownerMachineId: 'machine-a',
        });
        expect(parseUsageActivityDocument(document)).toEqual(document);
        expect(activityNeedsRefresh(document, 'w1', 1_001)).toBe(false);
        expect(activityNeedsRefresh(document, 'w1', 1_061_000)).toBe(true);
        expect(activityNeedsRefresh(document, 'w2', 1_001)).toBe(true);

        const failed = failedUsageActivityDocument({
            previous: document,
            windowKey: 'w1',
            attemptedAt: 1_061_000,
        });
        expect(failed.refreshedAt).toBe(1_000);
        expect(failed.attemptedAt).toBe(1_061_000);
        expect(failed.ownerMachineId).toBe('machine-a');
        expect(activityNeedsRefresh(failed, 'w1', 1_061_001)).toBe(false);
        expect(activityNeedsRefresh(failed, 'w1', 1_077_000)).toBe(true);
    });

    it('merges snapshots by freshness and orders candidates with the owner first', () => {
        const older = buildUsageActivityDocument({ windowKey: 'w1', points: [], refreshedAt: 100, source: 'daemon' });
        const newer = buildUsageActivityDocument({ windowKey: 'w1', points, refreshedAt: 200, source: 'server' });
        expect(mergeUsageActivityDocuments(older, newer)).toEqual(newer);
        expect(mergeUsageActivityDocuments(newer, older)).toEqual(newer);
        expect(parseUsageActivityDocument({ schema: 1, windowKey: 'w1', points: [], updatedAt: 1, extra: true }))
            .not.toBeNull();

        const candidates = [
            { id: 'lan', presence: 'lan' },
            { id: 'relay', presence: 'relay' },
            { id: 'server', presence: 'server' },
        ];
        expect(preferredActivityCandidates(candidates, 'server').map((item) => item.id))
            .toEqual(['server', 'lan', 'relay']);
        expect(preferredActivityCandidates(candidates, 'missing').map((item) => item.id))
            .toEqual(['lan', 'relay', 'server']);
        expect(usageMachineCandidates([
            { id: 'b' },
            { id: 'offline' },
            { id: 'a' },
        ], {
            b: 'relay',
            a: 'lan',
            offline: 'offline',
        }).map((item) => item.id)).toEqual(['a', 'b']);
    });
});

describe('usage refresh lease client', () => {
    const crypto = testCrypto();
    const secret = nacl.randomBytes(32);
    const account = nacl.sign.keyPair.fromSeed(secret);

    it('derives a stable opaque refresh id and lease id', async () => {
        const first = await usageRefreshLeaseId({ accountSigningSecret: secret, descriptor: 'providers:abc', crypto });
        expect(first).toMatch(/^[0-9a-f]{64}$/);
        expect(await usageRefreshLeaseId({ accountSigningSecret: secret, descriptor: 'providers:abc', crypto })).toBe(first);
        expect(await usageRefreshLeaseId({ accountSigningSecret: secret, descriptor: 'providers:def', crypto })).not.toBe(first);
        expect(newUsageLeaseId(crypto)).toMatch(/^[0-9a-f]{32}$/);
    });

    it('signs the usage lease request and parses grant/held/unsupported statuses', async () => {
        const at = 5_000;
        const refreshId = 'a'.repeat(64);
        const leaseId = 'b'.repeat(32);
        const seen: RequestInit[] = [];
        const fetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
            seen.push(init ?? {});
            return new Response(JSON.stringify({ leaseId, expiresAt: at + 75_000 }), { status: 200 });
        });
        const granted = await acquireUsageLease({
            relayUrl: 'https://relay.test/',
            vaultId: 'v'.repeat(64),
            accountSigningSecret: secret,
            refreshId,
            leaseId,
            now: at,
            crypto,
            fetch: fetch as unknown as typeof fetch,
        });
        expect(granted).toEqual({ kind: 'granted', expiresAt: at + 75_000 });
        const url = String(fetch.mock.calls[0]?.[0]);
        expect(url).toBe('https://relay.test/oauth/refresh/lease');
        const body = JSON.parse(String(seen[0]?.body)) as Record<string, unknown>;
        expect(body).toMatchObject({ vaultId: 'v'.repeat(64), provider: 'usage', refreshId, leaseId });
        const headers = seen[0]?.headers as Record<string, string>;
        const message = usageRefreshLeaseAcquireMessage({ vaultId: 'v'.repeat(64), refreshId, leaseId, at });
        expect(nacl.sign.detached.verify(
            new TextEncoder().encode(message),
            Buffer.from(headers['x-happy-account-sig']!, 'base64'),
            account.publicKey,
        )).toBe(true);
        expect(headers['x-happy-account-pub']).toBe(encodeBase64(account.publicKey));

        const heldFetch = vi.fn(async () => new Response(JSON.stringify({ expiresAt: 999 }), { status: 409 }));
        expect(await acquireUsageLease({
            relayUrl: 'https://relay.test', vaultId: 'v'.repeat(64), accountSigningSecret: secret,
            refreshId, leaseId, now: at, crypto, fetch: heldFetch as unknown as typeof fetch,
        })).toEqual({ kind: 'held', expiresAt: 999 });

        const unsupportedFetch = vi.fn(async () => new Response(null, { status: 400 }));
        expect(await acquireUsageLease({
            relayUrl: 'https://relay.test', vaultId: 'v'.repeat(64), accountSigningSecret: secret,
            refreshId, leaseId, now: at, crypto, fetch: unsupportedFetch as unknown as typeof fetch,
        })).toEqual({ kind: 'unsupported' });

        const unauthorizedFetch = vi.fn(async () => new Response(null, { status: 401 }));
        expect(await acquireUsageLease({
            relayUrl: 'https://relay.test', vaultId: 'v'.repeat(64), accountSigningSecret: secret,
            refreshId, leaseId, now: at, crypto, fetch: unauthorizedFetch as unknown as typeof fetch,
        })).toEqual({ kind: 'unauthorized' });

        const failedFetch = vi.fn(async () => { throw new TypeError('offline'); });
        expect(await acquireUsageLease({
            relayUrl: 'https://relay.test', vaultId: 'v'.repeat(64), accountSigningSecret: secret,
            refreshId, leaseId, now: at, crypto, fetch: failedFetch as unknown as typeof fetch,
        })).toEqual({ kind: 'failed', error: 'offline' });
    });

    it('releases the lease with the same account-signed shape', async () => {
        const at = 7_000;
        const seen: Array<{ url: string; init?: RequestInit }> = [];
        const fetch = vi.fn(async (url: string | URL | Request, init?: RequestInit) => {
            seen.push({ url: String(url), init });
            return new Response(JSON.stringify({ released: true }), { status: 200 });
        });
        const released = await releaseUsageLease({
            relayUrl: 'https://relay.test',
            vaultId: 'v'.repeat(64),
            accountSigningSecret: secret,
            refreshId: 'c'.repeat(64),
            leaseId: 'd'.repeat(32),
            now: at,
            crypto,
            fetch: fetch as unknown as typeof fetch,
        });
        expect(released).toBe(true);
        expect(seen[0]?.url).toBe('https://relay.test/oauth/refresh/release');
        expect(JSON.parse(String(seen[0]?.init?.body))).toMatchObject({
            provider: 'usage',
            refreshId: 'c'.repeat(64),
            leaseId: 'd'.repeat(32),
        });
        const headers = seen[0]?.init?.headers as Record<string, string>;
        expect(headers['x-happy-account-pub']).toBeTruthy();
    });
});
