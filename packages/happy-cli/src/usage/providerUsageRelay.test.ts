import { createHash } from 'node:crypto';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ probeCount: 0, capturedAgoMs: 0 }));

vi.mock('./providerUsage', async (importOriginal) => {
    const actual = await importOriginal<typeof import('./providerUsage')>();
    return {
        ...actual,
        getProviderUsage: vi.fn(async ({ profiles }: { profiles: Array<{ profileId: string; harness: 'claude' | 'codex' | 'agy' }> }) => ({
            providers: profiles.map((profile) => ({
                providerId: `${profile.harness}:${profile.profileId}`,
                profileId: profile.profileId,
                harness: profile.harness,
                windows: [{ id: 'five-hour', kind: 'session' as const, usedPercent: 10 }],
                refreshedAt: Date.now(),
            })),
        })).mockImplementation(async () => {
            mocks.probeCount += 1;
            const profile = lastProbeProfile;
            return {
                providers: [{
                    providerId: `${profile.harness}:${profile.profileId}`,
                    profileId: profile.profileId,
                    harness: profile.harness,
                    windows: [{ id: 'five-hour', kind: 'session' as const, usedPercent: 10 }],
                    refreshedAt: Date.now() - mocks.capturedAgoMs,
                }],
            };
        }),
    };
});

let lastProbeProfile: { profileId: string; harness: 'claude' | 'codex' | 'agy' } = {
    profileId: '',
    harness: 'claude',
};

import { loadOrCreateVaultKeyPair } from '@/daemon/profileVault';
import { deriveRelayIdentity } from '@/daemon/relay/identity';
import { buildUsageRelayContext, createProviderUsageRelayManager, fetchUsageRelayDocument, isProviderUsageRelayPayload, usageLeaseIdFor, type UsageRelayContext } from './providerUsageRelay';
import { getProviderUsage, peekCachedProviderUsage, providerProfileSignature, resetProviderUsageCacheForTest } from './providerUsage';

const roots: string[] = [];
afterEach(() => {
    mocks.probeCount = 0;
});

function tempHome(): string {
    const dir = mkdtempSync(join(tmpdir(), 'happy-usage-relay-'));
    roots.push(dir);
    return dir;
}

function tagOf(pub: Uint8Array): string {
    return createHash('sha256').update(pub).digest('hex').slice(0, 32);
}

type StoredDoc = { version: number; envelope: any; proof: any };

function fakeRelay() {
    const docs = new Map<string, StoredDoc>();
    const leases = new Map<string, string>();
    const fetchImpl = vi.fn(async (input: any, init: any = {}) => {
        const url = new URL(String(input));
        const headers = init.headers ?? {};
        const method = (init.method ?? 'GET').toUpperCase();
        const docMatch = url.pathname.match(/^\/account-auth\/usage\/([^/]+)\/([^/]+)$/);
        if (docMatch) {
            const key = `${docMatch[1]}:${docMatch[2]}`;
            if (method === 'GET') {
                const stored = docs.get(key);
                if (!stored) return new Response(JSON.stringify({ error: 'no-doc' }), { status: 404 });
                const pubB64 = headers['x-happy-daemon-pub'];
                if (typeof pubB64 !== 'string') return new Response('{}', { status: 401 });
                const tag = tagOf(new Uint8Array(Buffer.from(pubB64, 'base64')));
                const recipient = stored.envelope.wraps.some((wrap: any) => wrap.kind === 'daemon' && wrap.recipient === tag);
                if (!recipient) return new Response(JSON.stringify({ error: 'not-a-recipient' }), { status: 403 });
                return new Response(JSON.stringify(stored), { status: 200 });
            }
            if (method === 'PUT') {
                const body = JSON.parse(init.body);
                const current = docs.get(key);
                if ((current?.version ?? 0) !== body.expectedVersion) {
                    return new Response(JSON.stringify({
                        error: 'version-mismatch',
                        version: current?.version ?? 0,
                        ...(current ? { envelope: current.envelope, proof: current.proof } : {}),
                    }), { status: 409 });
                }
                docs.set(key, { version: body.envelope.version, envelope: body.envelope, proof: body.proof });
                return new Response(JSON.stringify({ version: body.envelope.version }), { status: 200 });
            }
        }
        if (url.pathname === '/oauth/refresh/lease' || url.pathname === '/oauth/refresh/release') {
            const body = JSON.parse(init.body);
            const key = `${body.vaultId}:${body.refreshId}`;
            if (url.pathname.endsWith('/release')) {
                if (leases.get(key) === body.leaseId) leases.delete(key);
                return new Response(JSON.stringify({ released: true }), { status: 200 });
            }
            const held = leases.get(key);
            if (held && held !== body.leaseId) {
                return new Response(JSON.stringify({ error: 'lease-held' }), { status: 409 });
            }
            leases.set(key, body.leaseId);
            return new Response(JSON.stringify({ leaseId: body.leaseId, expiresAt: Date.now() + 60_000 }), { status: 200 });
        }
        return new Response(JSON.stringify({ error: 'not-found' }), { status: 404 });
    });
    return { docs, leases, fetchImpl };
}

function managers(
    profile: { profileId: string; harness: 'claude'; environmentVariables: Record<string, string> } | Array<{ profileId: string; harness: 'claude'; environmentVariables: Record<string, string> }>,
    relay: ReturnType<typeof fakeRelay>,
    clocks: { a?: () => number } = {},
) {
    const profileList = Array.isArray(profile) ? profile : [profile];
    const homeA = tempHome();
    const homeB = tempHome();
    const keyA = loadOrCreateVaultKeyPair(homeA);
    const keyB = loadOrCreateVaultKeyPair(homeB);
    const machineKeyA = new Uint8Array(32).fill(1);
    const machineKeyB = new Uint8Array(32).fill(2);
    const sign = new Uint8Array(32).fill(3);
    const content = new Uint8Array(32).fill(4);
    const machineKeys = {
        [tagOf(deriveRelayIdentity(machineKeyA).publicKey)]: Buffer.from(keyA.publicKey).toString('base64'),
        [tagOf(deriveRelayIdentity(machineKeyB).publicKey)]: Buffer.from(keyB.publicKey).toString('base64'),
    };
    const build = (home: string, machineKey: Uint8Array, machineId: string, now?: () => number) => createProviderUsageRelayManager({
        ...(now ? { now } : {}),
        context: {
            happyHomeDir: home,
            relayUrl: 'https://relay.example.test',
            machineKey,
            accountSigningPublicKey: sign,
            accountContentPublicKey: content,
            machineId,
        },
        getProfiles: () => profileList,
        getMachineKeys: () => machineKeys,
        fetcher: relay.fetchImpl as unknown as typeof fetch,
    });
    const fetchA = () => buildUsageRelayContext({
        providerContext: {
            happyHomeDir: homeA,
            relayUrl: 'https://relay.example.test',
            machineKey: machineKeyA,
            accountSigningPublicKey: sign,
            accountContentPublicKey: content,
            machineId: 'machine-a',
        },
        getMachineKeys: () => machineKeys,
        fetcher: relay.fetchImpl as unknown as typeof fetch,
    });
    return {
        a: build(homeA, machineKeyA, 'machine-a', clocks.a),
        b: build(homeB, machineKeyB, 'machine-b'),
        fetchA,
        tags: {
            a: deriveRelayIdentity(machineKeyA).tag,
            b: deriveRelayIdentity(machineKeyB).tag,
        },
        sign,
        content,
    };
}

describe('provider usage relay document', () => {
    it('matches the App profile signature format', () => {
        const signature = providerProfileSignature({
            profileId: 'p1',
            harness: 'codex',
            environmentVariables: { B: '2', A: '1' },
        });
        expect(signature).toBe('p1:codex:c3pfj1utb6tt');
        expect(providerProfileSignature({
            profileId: 'p1',
            harness: 'codex',
            environmentVariables: { A: '1', B: '2' },
        })).toBe(signature);
    });

    it('validates payload shape', () => {
        expect(isProviderUsageRelayPayload({
            accountId: 'provider-usage',
            schema: 1,
            updatedAt: 1,
            profiles: {
                p1: {
                    signature: 'sig',
                    lastUsedTag: 'tag',
                    lastUsedAt: 5,
                    entry: {
                        providerId: 'claude:p1',
                        profileId: 'p1',
                        harness: 'claude',
                        windows: [{ id: 'five-hour', kind: 'session', usedPercent: 10 }],
                        refreshedAt: 1,
                    },
                },
            },
        })).toBe(true);
        expect(isProviderUsageRelayPayload({ schema: 1, profiles: {} })).toBe(false);
    });

    it('elects one prober across daemons and seeds every daemon from the relay', async () => {
        const relay = fakeRelay();
        const profile = {
            profileId: `claude-${Math.random().toString(36).slice(2)}`,
            harness: 'claude' as const,
            environmentVariables: { CLAUDE_CODE_OAUTH_TOKEN: 'token' },
        };
        lastProbeProfile = profile;
        const { a, b } = managers(profile, relay);

        await Promise.all([a.ensureFresh([profile]), b.ensureFresh([profile])]);
        expect(mocks.probeCount).toBe(1);
        const docs = [...relay.docs.values()];
        expect(docs).toHaveLength(1);
        const envelope = docs[0]!.envelope;
        expect(envelope.wraps.some((wrap: any) => wrap.kind === 'account')).toBe(true);
        expect(envelope.wraps.filter((wrap: any) => wrap.kind === 'daemon')).toHaveLength(2);
        expect(envelope.ciphertext.length).toBeGreaterThan(0);
        expect(peekCachedProviderUsage(profile.profileId)).not.toBeNull();

        // A fresh manager (another daemon after restart) reads the full document.
        const delayed = setTimeout(() => undefined, 0);
        clearTimeout(delayed);
        const { b: fresh } = managers(profile, relay);
        await fresh.syncFromRelay();
        expect(peekCachedProviderUsage(profile.profileId)?.windows[0]?.usedPercent).toBe(10);
    });

    it('records the recently used daemon on the shared document', async () => {
        const relay = fakeRelay();
        const profile = {
            profileId: `claude-${Math.random().toString(36).slice(2)}`,
            harness: 'claude' as const,
            environmentVariables: { CLAUDE_CODE_OAUTH_TOKEN: 'token' },
        };
        lastProbeProfile = profile;
        const { a, fetchA, tags } = managers(profile, relay);
        await a.ensureFresh([profile]);
        a.noteProfileUsed(profile.profileId);
        await new Promise((resolve) => setTimeout(resolve, 1_200));
        const ctx = fetchA();
        expect(ctx).not.toBeNull();
        const fetched = await fetchUsageRelayDocument(ctx as UsageRelayContext);
        expect(fetched).not.toBeNull();
        expect(fetched?.payload.profiles[profile.profileId]?.lastUsedTag).toBe(tags.a);
        expect(fetched?.payload.profiles[profile.profileId]?.lastUsedAt).toBeGreaterThan(0);
    });

    it('a cache-served reading with an old capture time does not re-elect on the next read', async () => {
        const relay = fakeRelay();
        const profile = {
            profileId: `claude-${Math.random().toString(36).slice(2)}`,
            harness: 'claude' as const,
            environmentVariables: { CLAUDE_CODE_OAUTH_TOKEN: 'token' },
        };
        lastProbeProfile = profile;
        // The winner's probe returns a reading captured 70s ago (a live observation it was holding).
        mocks.capturedAgoMs = 70_000;
        try {
            const { a, b } = managers(profile, relay);
            const before = mocks.probeCount;
            await a.ensureFresh([profile]);
            expect(mocks.probeCount).toBe(before + 1);
            // Read again by both daemons: the record was just checked, so nobody probes again.
            await Promise.all([a.ensureFresh([profile]), b.ensureFresh([profile])]);
            expect(mocks.probeCount).toBe(before + 1);
        } finally {
            mocks.capturedAgoMs = 0;
        }
    });

    it('a restarted daemon takes back the lease it died holding; another daemon still waits', async () => {
        const relay = fakeRelay();
        const profile = {
            profileId: `claude-${Math.random().toString(36).slice(2)}`,
            harness: 'claude' as const,
            environmentVariables: { CLAUDE_CODE_OAUTH_TOKEN: 'token' },
        };
        lastProbeProfile = profile;
        const { a, b, fetchA } = managers(profile, relay);
        const ctxA = fetchA() as UsageRelayContext;
        const refreshId = createHash('sha256')
            .update(`happy-usage-refresh-v1\n${ctxA.vaultId}\n${profile.profileId}\n${providerProfileSignature(profile)}`)
            .digest('hex');
        // The previous process of daemon A died mid-refresh: its lease is still held on the relay.
        relay.leases.set(`${ctxA.vaultId}:${refreshId}`, usageLeaseIdFor(ctxA, refreshId));

        // Daemon B cannot take it inside its wait.
        await b.ensureFresh([profile], { waitMs: 600 });
        expect(mocks.probeCount).toBe(0);

        // The restarted daemon A (a fresh manager, same machine key) gets it at once.
        const startedAt = Date.now();
        await a.ensureFresh([profile], { waitMs: 5_000 });
        expect(mocks.probeCount).toBe(1);
        expect(Date.now() - startedAt).toBeLessThan(2_000);
    });

    it('ensureUsable ranks on a recent reading at once and refreshes it in the background', async () => {
        const relay = fakeRelay();
        const profile = {
            profileId: `claude-${Math.random().toString(36).slice(2)}`,
            harness: 'claude' as const,
            environmentVariables: { CLAUDE_CODE_OAUTH_TOKEN: 'token' },
        };
        lastProbeProfile = profile;
        // Daemon A checked the profile 3 minutes ago: past fresh, inside the stale window.
        const threeMinutes = 3 * 60_000;
        mocks.capturedAgoMs = threeMinutes;
        let release: () => void = () => undefined;
        try {
            const { a, b } = managers(profile, relay, { a: () => Date.now() - threeMinutes });
            await a.ensureFresh([profile]);
            mocks.capturedAgoMs = 0;
            expect(mocks.probeCount).toBe(1);
            // Daemon B is another process: nothing cached locally.
            resetProviderUsageCacheForTest();

            const gate = new Promise<void>((resolve) => { release = resolve; });
            vi.mocked(getProviderUsage).mockImplementationOnce(async () => {
                mocks.probeCount += 1;
                await gate;
                return { providers: [{
                    providerId: `claude:${profile.profileId}`,
                    profileId: profile.profileId,
                    harness: 'claude',
                    windows: [{ id: 'five-hour', kind: 'session' as const, usedPercent: 20 }],
                    refreshedAt: Date.now(),
                }] };
            });
            const startedAt = Date.now();
            await b.ensureUsable([profile]);
            // Returned at once with the relay's reading, before the probe finished.
            expect(Date.now() - startedAt).toBeLessThan(1_000);
            expect(peekCachedProviderUsage(profile.profileId)?.windows[0]?.usedPercent).toBe(10);
            // The background refresh is running, not awaited, and lands afterwards.
            await vi.waitFor(() => expect(mocks.probeCount).toBe(2));
            release();
            await vi.waitFor(() => expect(peekCachedProviderUsage(profile.profileId)?.windows[0]?.usedPercent).toBe(20));
        } finally {
            release();
            mocks.capturedAgoMs = 0;
        }
    });

    it('ensureUsable waits for a member with no reading at all', async () => {
        const relay = fakeRelay();
        const profile = {
            profileId: `claude-${Math.random().toString(36).slice(2)}`,
            harness: 'claude' as const,
            environmentVariables: { CLAUDE_CODE_OAUTH_TOKEN: 'token' },
        };
        lastProbeProfile = profile;
        resetProviderUsageCacheForTest();
        const { a } = managers(profile, relay);
        await a.ensureUsable([profile]);
        expect(mocks.probeCount).toBe(1);
        expect(peekCachedProviderUsage(profile.profileId)).not.toBeNull();
    });

    it('ensureUsable does not wait again for a member recently tried without a reading', async () => {
        const relay = fakeRelay();
        const profile = {
            profileId: `claude-${Math.random().toString(36).slice(2)}`,
            harness: 'claude' as const,
            environmentVariables: { ANTHROPIC_AUTH_TOKEN: 'key', ANTHROPIC_BASE_URL: 'https://api.example.test' },
        };
        lastProbeProfile = profile;
        resetProviderUsageCacheForTest();
        // A tried it a minute ago: past the failure-retry window, inside the recent window.
        const { a, b } = managers(profile, relay, { a: () => Date.now() - 60_000 });
        // First attempt: no usage endpoint for this profile, so no reading.
        vi.mocked(getProviderUsage).mockImplementationOnce(async () => {
            mocks.probeCount += 1;
            return { providers: [] };
        });
        await a.ensureUsable([profile]);
        expect(mocks.probeCount).toBe(1);

        // Another daemon selecting a moment later does not block on it.
        let release: () => void = () => undefined;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        vi.mocked(getProviderUsage).mockImplementationOnce(async () => {
            mocks.probeCount += 1;
            await gate;
            return { providers: [] };
        });
        try {
            const startedAt = Date.now();
            await b.ensureUsable([profile]);
            expect(Date.now() - startedAt).toBeLessThan(1_000);
            // It is still retried, in the background.
            await vi.waitFor(() => expect(mocks.probeCount).toBe(2));
        } finally {
            release();
        }
    });

    it('ensureUsable returns at once when one member has a recent reading, even if another has none', async () => {
        const relay = fakeRelay();
        const known = {
            profileId: `claude-${Math.random().toString(36).slice(2)}`,
            harness: 'claude' as const,
            environmentVariables: { CLAUDE_CODE_OAUTH_TOKEN: 'token-a' },
        };
        const missing = {
            profileId: `claude-${Math.random().toString(36).slice(2)}`,
            harness: 'claude' as const,
            environmentVariables: { CLAUDE_CODE_OAUTH_TOKEN: 'token-b' },
        };
        lastProbeProfile = known;
        const { a, b } = managers([known, missing], relay);
        await a.ensureFresh([known]);
        expect(mocks.probeCount).toBe(1);
        resetProviderUsageCacheForTest();

        let release: () => void = () => undefined;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        vi.mocked(getProviderUsage).mockImplementationOnce(async (request) => {
            const profile = request?.profiles?.[0]!;
            mocks.probeCount += 1;
            await gate;
            return { providers: [{
                providerId: `claude:${profile.profileId}`,
                profileId: profile.profileId,
                harness: 'claude',
                windows: [{ id: 'five-hour', kind: 'session' as const, usedPercent: 30 }],
                refreshedAt: Date.now(),
            }] };
        });
        try {
            const startedAt = Date.now();
            await b.ensureUsable([known, missing]);
            expect(Date.now() - startedAt).toBeLessThan(1_000);
            // The missing member is still being probed in the background.
            await vi.waitFor(() => expect(mocks.probeCount).toBe(2));
        } finally {
            release();
        }
    });

    it('ensureUsable stops waiting at waitMs while the probe continues in the background', async () => {
        const relay = fakeRelay();
        const profile = {
            profileId: `claude-${Math.random().toString(36).slice(2)}`,
            harness: 'claude' as const,
            environmentVariables: { CLAUDE_CODE_OAUTH_TOKEN: 'token' },
        };
        lastProbeProfile = profile;
        resetProviderUsageCacheForTest();
        const { a } = managers(profile, relay);
        let release: () => void = () => undefined;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        vi.mocked(getProviderUsage).mockImplementationOnce(async () => {
            mocks.probeCount += 1;
            await gate;
            return { providers: [{
                providerId: `claude:${profile.profileId}`,
                profileId: profile.profileId,
                harness: 'claude',
                windows: [{ id: 'five-hour', kind: 'session' as const, usedPercent: 40 }],
                refreshedAt: Date.now(),
            }] };
        });
        try {
            const startedAt = Date.now();
            await a.ensureUsable([profile], { waitMs: 250 });
            const elapsed = Date.now() - startedAt;
            expect(elapsed).toBeGreaterThanOrEqual(200);
            expect(elapsed).toBeLessThan(1_000);
            expect(mocks.probeCount).toBe(1);
            expect(peekCachedProviderUsage(profile.profileId)).toBeNull();
            // The probe was not cancelled: releasing it fills the cache and the shared document.
            release();
            await vi.waitFor(() => expect(peekCachedProviderUsage(profile.profileId)?.windows[0]?.usedPercent).toBe(40));
        } finally {
            release();
        }
    });

    it('ensureFresh refreshes several profiles in parallel', async () => {
        const relay = fakeRelay();
        const profiles = Array.from({ length: 3 }, () => ({
            profileId: `claude-${Math.random().toString(36).slice(2)}`,
            harness: 'claude' as const,
            environmentVariables: { CLAUDE_CODE_OAUTH_TOKEN: 'token' },
        }));
        let inFlight = 0;
        let peak = 0;
        const gates: Array<() => void> = [];
        vi.mocked(getProviderUsage).mockImplementation(async (request) => {
            const batch = request?.profiles ?? [];
            inFlight += 1;
            peak = Math.max(peak, inFlight);
            mocks.probeCount += 1;
            await new Promise<void>((resolve) => gates.push(resolve));
            inFlight -= 1;
            return { providers: batch.map((profile) => ({
                providerId: `claude:${profile.profileId}`,
                profileId: profile.profileId,
                harness: profile.harness,
                windows: [{ id: 'five-hour', kind: 'session' as const, usedPercent: 10 }],
                refreshedAt: Date.now(),
            })) };
        });
        const { a } = managers(profiles, relay);
        const pending = a.ensureFresh(profiles);
        await vi.waitFor(() => expect(gates).toHaveLength(3));
        expect(peak).toBe(3);
        for (const release of gates) release();
        await pending;
    });

    it('a failed probe with only daily tokens does not erase known windows in the shared document', async () => {
        const relay = fakeRelay();
        const profile = {
            profileId: `claude-${Math.random().toString(36).slice(2)}`,
            harness: 'claude' as const,
            environmentVariables: { CLAUDE_CODE_OAUTH_TOKEN: 'token' },
        };
        lastProbeProfile = profile;
        resetProviderUsageCacheForTest();
        let shift = 0;
        const { a, fetchA } = managers(profile, relay, { a: () => Date.now() + shift });
        vi.mocked(getProviderUsage).mockImplementationOnce(async () => ({
            providers: [{
                providerId: `claude:${profile.profileId}`,
                profileId: profile.profileId,
                harness: 'claude',
                windows: [{ id: 'five-hour', kind: 'session' as const, usedPercent: 10 }],
                refreshedAt: Date.now(),
            }],
        }));
        await a.ensureFresh([profile]);
        const ctx = fetchA() as UsageRelayContext;
        expect((await fetchUsageRelayDocument(ctx))?.payload.profiles[profile.profileId]?.entry?.windows[0]?.usedPercent).toBe(10);

        // Now a later probe comes back with only daily tokens (rate limits failed).
        shift = 60_000;
        resetProviderUsageCacheForTest();
        vi.mocked(getProviderUsage).mockImplementationOnce(async () => ({
            providers: [{
                providerId: `claude:${profile.profileId}`,
                profileId: profile.profileId,
                harness: 'claude',
                windows: [],
                dailyUsage: [{ date: '2026-12-31', tokens: 1234 }],
                refreshedAt: Date.now(),
            }],
        }));
        await a.ensureFresh([profile]);
        const record = (await fetchUsageRelayDocument(ctx))?.payload.profiles[profile.profileId];
        expect(record?.entry?.windows[0]?.usedPercent).toBe(10);
        expect(record?.entry?.dailyUsage).toEqual([{ date: '2026-12-31', tokens: 1234 }]);
    });
});

