import { createHmac } from 'node:crypto';
import nacl from 'tweetnacl';
import { describe, expect, it, vi } from 'vitest';
import type { VaultCrypto } from '@/sync/profileVault';
import type { GitHubConnection } from './types';
import {
    acquireRefreshLease,
    REFRESH_LEASE_ACQUIRE_PREFIX,
    REFRESH_LEASE_RELEASE_PREFIX,
    refreshGitHubConnectionCoordinated,
    refreshIdForToken,
    refreshLeaseAcquireMessage,
    refreshLeaseReleaseMessage,
} from './refreshLease';

const testCrypto = {
    randomBytes: (length: number) => new Uint8Array(length).fill(7),
    hmacSha256: async (key: Uint8Array, data: Uint8Array) =>
        new Uint8Array(createHmac('sha256', key).update(data).digest()),
    signKeyPairFromSeed: (seed: Uint8Array) => nacl.sign.keyPair.fromSeed(seed),
    signDetached: (message: Uint8Array, secretKey: Uint8Array) => nacl.sign.detached(message, secretKey),
} as unknown as VaultCrypto;

const secret = new Uint8Array(32).fill(9);
const vaultId = 'a'.repeat(64);
const refreshId = 'refresh-1234567890';
const leaseId = 'lease-aaaaaaaaaaaa';

const connection: GitHubConnection = {
    provider: 'github',
    login: 'octocat',
    userId: 42,
    token: 'ghu_old',
    refreshToken: 'ghr_old',
    tokenExpiresAt: 1_000,
    scopes: ['read:user'],
    connectedAt: 1,
    lastVerifiedAt: 1,
};

function json(body: unknown, status = 200): Response {
    return new Response(JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
    });
}

describe('refresh lease client', () => {
    it('pins the acquire and release messages', () => {
        expect(refreshLeaseAcquireMessage({
            vaultId, provider: 'github', refreshId, leaseId, at: 123,
        })).toBe(`${REFRESH_LEASE_ACQUIRE_PREFIX}\n${vaultId}\ngithub\n${refreshId}\n${leaseId}\n123`);
        expect(refreshLeaseReleaseMessage({
            vaultId, provider: 'github', refreshId, leaseId, at: 123,
        })).toBe(`${REFRESH_LEASE_RELEASE_PREFIX}\n${vaultId}\ngithub\n${refreshId}\n${leaseId}\n123`);
    });

    it('derives an opaque refresh id that changes with the token', async () => {
        const first = await refreshIdForToken('ghr_one', secret, testCrypto);
        expect(first).toMatch(/^[0-9a-f]{64}$/);
        expect(await refreshIdForToken('ghr_one', secret, testCrypto)).toBe(first);
        expect(await refreshIdForToken('ghr_two', secret, testCrypto)).not.toBe(first);
    });

    it('maps relay lease responses', async () => {
        const base = {
            relayUrl: 'https://relay.test',
            vaultId,
            accountSigningSecret: secret,
            provider: 'github' as const,
            refreshId,
            leaseId,
            now: 100,
            crypto: testCrypto,
        };
        const granted = await acquireRefreshLease({
            ...base,
            fetch: vi.fn().mockResolvedValue(json({ leaseId, expiresAt: 1000 })),
        });
        expect(granted).toEqual({ kind: 'granted', expiresAt: 1000 });

        const held = await acquireRefreshLease({
            ...base,
            fetch: vi.fn().mockResolvedValue(json({ error: 'lease-held', expiresAt: 900 }, 409)),
        });
        expect(held).toEqual({ kind: 'held', expiresAt: 900 });

        expect(await acquireRefreshLease({
            ...base,
            fetch: vi.fn().mockResolvedValue(json({ error: 'not found' }, 404)),
        })).toEqual({ kind: 'unsupported' });

        expect(await acquireRefreshLease({
            ...base,
            fetch: vi.fn().mockResolvedValue(json({ error: 'unauthorized' }, 401)),
        })).toEqual({ kind: 'unauthorized' });
    });

    it('refreshes under a lease, saves rotated tokens, and releases the lease', async () => {
        const calls: string[] = [];
        const fetch = vi.fn(async (input: RequestInfo | URL) => {
            const url = String(input);
            calls.push(url);
            if (url.includes('/oauth/refresh/lease')) return json({ leaseId, expiresAt: Date.now() + 30_000 });
            if (url.includes('/oauth/refresh/release')) return json({ released: true });
            if (url.includes('/login/oauth/access_token')) {
                return json({
                    access_token: 'ghu_new',
                    refresh_token: 'ghr_new',
                    expires_in: 28_800,
                    refresh_token_expires_in: 15_897_600,
                    scope: 'read:user',
                });
            }
            throw new Error(`unexpected ${url}`);
        });
        const saved: GitHubConnection[] = [];
        let refreshDocumentCalls = 0;
        const refreshed = await refreshGitHubConnectionCoordinated({
            connection,
            clientId: 'cid',
            vaultId,
            accountSigningSecret: secret,
            relayUrl: 'https://relay.test',
            refreshId,
            leaseId,
            fetch: fetch as typeof fetch,
            crypto: testCrypto,
            now: () => 100_000,
            wait: async () => {},
            refreshDocument: async () => { refreshDocumentCalls += 1; },
            getLatestConnection: () => connection,
            save: async (next) => { saved.push(next); },
        });
        expect(refreshDocumentCalls).toBe(1);
        expect(saved).toHaveLength(1);
        expect(saved[0]).toMatchObject({ token: 'ghu_new', refreshToken: 'ghr_new' });
        expect(refreshed?.token).toBe('ghu_new');
        expect(calls.filter((url) => url.includes('/oauth/refresh/lease'))).toHaveLength(1);
        expect(calls.filter((url) => url.includes('/oauth/refresh/release'))).toHaveLength(1);
    });

    it('waits for the lease holder and adopts the refreshed KV connection', async () => {
        const newer: GitHubConnection = { ...connection, token: 'ghu_other', refreshToken: 'ghr_other' };
        let latest = connection;
        const fetch = vi.fn(async (input: RequestInfo | URL) => {
            const url = String(input);
            if (url.includes('/oauth/refresh/lease')) return json({ error: 'lease-held', expiresAt: 999 }, 409);
            throw new Error(`unexpected ${url}`);
        });
        const saved: GitHubConnection[] = [];
        const result = await refreshGitHubConnectionCoordinated({
            connection,
            clientId: 'cid',
            vaultId,
            accountSigningSecret: secret,
            relayUrl: 'https://relay.test',
            refreshId,
            leaseId,
            fetch: fetch as typeof fetch,
            crypto: testCrypto,
            now: () => 100_000,
            wait: async () => {},
            refreshDocument: async () => { latest = newer; },
            getLatestConnection: () => latest,
            save: async (next) => { saved.push(next); },
        });
        expect(result).toEqual(newer);
        expect(saved).toHaveLength(0);
        expect(fetch).toHaveBeenCalledTimes(1);
    });

    it('falls back to a direct refresh when the relay has no lease route', async () => {
        const fetch = vi.fn(async (input: RequestInfo | URL) => {
            const url = String(input);
            if (url.includes('/oauth/refresh/lease')) return json({ error: 'not found' }, 404);
            if (url.includes('/login/oauth/access_token')) {
                return json({
                    access_token: 'ghu_new',
                    refresh_token: 'ghr_new',
                    expires_in: 28_800,
                    scope: 'read:user',
                });
            }
            throw new Error(`unexpected ${url}`);
        });
        const saved: GitHubConnection[] = [];
        const result = await refreshGitHubConnectionCoordinated({
            connection,
            clientId: 'cid',
            vaultId,
            accountSigningSecret: secret,
            relayUrl: 'https://relay.test',
            refreshId,
            leaseId,
            fetch: fetch as typeof fetch,
            crypto: testCrypto,
            now: () => 100_000,
            wait: async () => {},
            refreshDocument: async () => {},
            getLatestConnection: () => connection,
            save: async (next) => { saved.push(next); },
        });
        expect(result?.token).toBe('ghu_new');
        expect(saved).toHaveLength(1);
    });
});
