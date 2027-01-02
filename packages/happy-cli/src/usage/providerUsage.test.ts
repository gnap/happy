import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ProviderUsageProbeCache, __providerUsageTest, getProviderUsage, observeProviderUsage, type ProviderUsageEntry } from './providerUsage';

describe('providerUsage normalizers', () => {
    it('classifies Codex windows by duration and converts reset seconds to ms', () => {
        const windows = __providerUsageTest.codexWindows({
            rateLimitsByLimitId: {
                codex: {
                    planType: 'promax',
                    primary: { usedPercent: 40, resetsAt: 1_798_322_336, windowDurationMins: 10_080 },
                    secondary: { usedPercent: 12, resetsAt: 1_798_000_000, windowDurationMins: 300 },
                },
            },
        }, 1_700_000_000_000);
        expect(windows).toMatchObject([
            {
                id: 'primary',
                kind: 'week',
                usedPercent: 40,
                resetsAt: 1_798_322_336_000,
                windowDurationMins: 10_080,
                capturedAt: 1_700_000_000_000,
            },
            {
                id: 'secondary',
                kind: 'session',
                usedPercent: 12,
                resetsAt: 1_798_000_000_000,
                windowDurationMins: 300,
            },
        ]);
    });

    it('keeps Codex daily usage buckets valid and sorted', () => {
        expect(__providerUsageTest.codexDailyUsage({
            dailyUsageBuckets: [
                { startDate: '2026-12-02', tokens: 50 },
                { startDate: 'not-a-date', tokens: 999 },
                { startDate: '2026-12-01', tokens: 10 },
                { startDate: '2026-12-03', tokens: -1 },
            ],
        })).toEqual([
            { date: '2026-12-01', tokens: 10 },
            { date: '2026-12-02', tokens: 50 },
        ]);
    });

    it('reads Antigravity remaining fractions as used percent and ISO reset times', () => {
        const windows = __providerUsageTest.agyWindows({
            groups: [{
                name: 'Gemini Models',
                buckets: [{
                    id: 'gemini-weekly',
                    name: 'Weekly Limit Remaining',
                    window: 'weekly',
                    remaining_fraction: 0.8781511783599854,
                    reset_time: '2026-12-29T04:03:09Z',
                }],
            }],
        }, 1_700_000_000_000);
        expect(windows).toHaveLength(1);
        expect(windows[0]).toMatchObject({
            kind: 'week',
            scope: 'Gemini Models',
            capturedAt: 1_700_000_000_000,
            resetsAt: Date.parse('2026-12-29T04:03:09Z'),
        });
        expect(windows[0]!.usedPercent).toBeCloseTo(12.2, 1);
    });

    it('parses one JSON object or a final JSON line from agy output', () => {
        expect(__providerUsageTest.parseAgyUsageJson('log line\n{"status":"SUCCESS","command":{"data":{}}}\n')?.status).toBe('SUCCESS');
        expect(__providerUsageTest.parseAgyUsageJson('{"status":"SUCCESS"}')?.status).toBe('SUCCESS');
        expect(__providerUsageTest.parseAgyUsageJson('not json')).toBeNull();
    });

    it('extracts non-secret Antigravity account metadata', () => {
        expect(__providerUsageTest.agyTokenMetadata(JSON.stringify({
            token: { access_token: 'never-returned' },
            id_token_email: 'me@example.com',
            tier_display_name: 'Pro',
        }))).toEqual({ email: 'me@example.com', planName: 'Pro' });
    });

    it('clamps percentages', () => {
        expect(__providerUsageTest.clampPercent(-5)).toBe(0);
        expect(__providerUsageTest.clampPercent(140)).toBe(100);
        expect(__providerUsageTest.clampPercent(12.345)).toBe(12.3);
    });

    it('scopes probe cache keys to the current account identity', () => {
        const profile = { profileId: 'profile-a', harness: 'codex' as const, environmentVariables: { TOKEN: 'same' } };
        const first = __providerUsageTest.providerUsageCacheKey(profile, {
            happyHomeDir: '/tmp/happy-home',
            accountSigningPublicKey: new Uint8Array([1, 2, 3]),
        });
        const same = __providerUsageTest.providerUsageCacheKey(profile, {
            happyHomeDir: '/tmp/happy-home',
            accountSigningPublicKey: new Uint8Array([1, 2, 3]),
        });
        const otherAccount = __providerUsageTest.providerUsageCacheKey(profile, {
            happyHomeDir: '/tmp/happy-home',
            accountSigningPublicKey: new Uint8Array([4, 5, 6]),
        });
        expect(first).toBe(same);
        expect(first).not.toBe(otherAccount);
    });
});


describe('ProviderUsageProbeCache', () => {
    const entry = (refreshedAt: number): ProviderUsageEntry => ({
        providerId: 'codex:profile',
        profileId: 'profile',
        harness: 'codex',
        windows: [],
        refreshedAt,
    });

    it('coalesces concurrent probes and serves the cached reading inside the TTL', async () => {
        let now = 1_000;
        const cache = new ProviderUsageProbeCache({
            ttlMs: 50,
            failureRetryMs: 10,
            staleMaxAgeMs: 1_000,
            now: () => now,
        });
        let calls = 0;
        let release!: (entry: ProviderUsageEntry | null) => void;
        const load = () => {
            calls += 1;
            return new Promise<ProviderUsageEntry | null>((resolve) => {
                release = resolve;
            });
        };

        const first = cache.read('same-profile', load);
        const second = cache.read('same-profile', load);
        expect(calls).toBe(1);
        release(entry(1));
        await expect(first).resolves.toMatchObject({ refreshedAt: 1 });
        await expect(second).resolves.toMatchObject({ refreshedAt: 1 });

        now += 49;
        await expect(cache.read('same-profile', load)).resolves.toMatchObject({ refreshedAt: 1 });
        expect(calls).toBe(1);
    });

    it('seeds a shared reading with its own age: known, not fresh, kept through a failed probe', async () => {
        let now = 10_000;
        const cache = new ProviderUsageProbeCache({
            ttlMs: 50,
            failureRetryMs: 20,
            staleMaxAgeMs: 1_000,
            now: () => now,
        });
        // Checked 300ms ago elsewhere: past the TTL, inside the stale window.
        cache.seed('k', entry(9_700), 9_700);
        expect(cache.peekByProfileId('profile')).toMatchObject({ refreshedAt: 9_700 });
        let calls = 0;
        const failing = async () => {
            calls += 1;
            throw new Error('socket hang up');
        };
        // Not fresh: the read still probes, and the failure keeps the seeded reading.
        await expect(cache.read('k', failing)).resolves.toMatchObject({ refreshedAt: 9_700 });
        expect(calls).toBe(1);

        // A reading already past stale is ignored.
        cache.seed('old', { ...entry(1), profileId: 'other' }, 1);
        expect(cache.peekByProfileId('other')).toBeNull();

        // A just-checked seed is fresh and answers without probing.
        now = 20_000;
        cache.seed('k2', { ...entry(19_990), profileId: 'p2' }, 19_990);
        await expect(cache.read('k2', failing)).resolves.toMatchObject({ refreshedAt: 19_990 });
        expect(calls).toBe(1);
    });

    it('keeps the last good reading while backing off a failed refresh', async () => {
        let now = 1_000;
        const cache = new ProviderUsageProbeCache({
            ttlMs: 50,
            failureRetryMs: 20,
            staleMaxAgeMs: 1_000,
            now: () => now,
        });
        let calls = 0;
        const good = await cache.read('profile', async () => {
            calls += 1;
            return entry(1);
        });
        expect(good?.refreshedAt).toBe(1);

        now += 51;
        const stale = await cache.read('profile', async () => {
            calls += 1;
            return null;
        });
        expect(stale?.refreshedAt).toBe(1);
        expect(calls).toBe(2);

        now += 19;
        const stillStale = await cache.read('profile', async () => {
            calls += 1;
            return null;
        });
        expect(stillStale?.refreshedAt).toBe(1);
        expect(calls).toBe(2);

        now += 2;
        const refreshed = await cache.read('profile', async () => {
            calls += 1;
            return entry(2);
        });
        expect(refreshed?.refreshedAt).toBe(2);
        expect(calls).toBe(3);
    });

    it('caches an empty reading briefly instead of probing on every request', async () => {
        let now = 1_000;
        const cache = new ProviderUsageProbeCache({
            ttlMs: 50,
            failureRetryMs: 20,
            staleMaxAgeMs: 1_000,
            now: () => now,
        });
        let calls = 0;
        const load = async () => {
            calls += 1;
            return null;
        };
        await expect(cache.read('missing', load)).resolves.toBeNull();
        now += 19;
        await expect(cache.read('missing', load)).resolves.toBeNull();
        expect(calls).toBe(1);
        now += 2;
        await expect(cache.read('missing', load)).resolves.toBeNull();
        expect(calls).toBe(2);
    });

    it('honors a provider retryAt instead of retrying at the normal failure window', async () => {
        let now = 1_000;
        const cache = new ProviderUsageProbeCache({
            ttlMs: 50,
            failureRetryMs: 20,
            staleMaxAgeMs: 10_000,
            now: () => now,
        });
        let calls = 0;
        await cache.read('refused', async () => {
            calls += 1;
            return entry(1);
        });
        now += 51;
        const stale = await cache.read('refused', async () => {
            calls += 1;
            const error = new Error('usage throttled') as Error & { retryAt: number };
            error.retryAt = now + 500;
            throw error;
        });
        expect(stale?.refreshedAt).toBe(1);
        expect(calls).toBe(2);

        now += 400;
        await expect(cache.read('refused', async () => {
            calls += 1;
            return entry(2);
        })).resolves.toMatchObject({ refreshedAt: 1 });
        expect(calls).toBe(2);

        now += 101;
        await expect(cache.read('refused', async () => {
            calls += 1;
            return entry(2);
        })).resolves.toMatchObject({ refreshedAt: 2 });
        expect(calls).toBe(3);
    });

    it('merges a partial live reading over the cached plan and other windows', async () => {
        let now = 1_000;
        const cache = new ProviderUsageProbeCache({
            ttlMs: 50,
            failureRetryMs: 20,
            staleMaxAgeMs: 1_000,
            now: () => now,
        });
        cache.observe('live', {
            ...entry(1),
            planName: 'Max',
            credits: { hasCredits: true, unlimited: false, balance: '12.34' },
            windows: [
                { id: 'weekly', kind: 'week', usedPercent: 60, capturedAt: 1 },
                { id: 'five-hour', kind: 'session', usedPercent: 35, capturedAt: 1 },
            ],
        });
        cache.observe('live', {
            providerId: 'codex:profile',
            profileId: 'profile',
            harness: 'codex',
            windows: [{ id: 'five-hour', kind: 'session', usedPercent: 42, capturedAt: 2 }],
            refreshedAt: 2,
        });
        let calls = 0;
        const reading = await cache.read('live', async () => {
            calls += 1;
            return null;
        });
        expect(calls).toBe(0);
        expect(reading).toMatchObject({
            planName: 'Max',
            credits: { hasCredits: true, unlimited: false, balance: '12.34' },
            refreshedAt: 2,
        });
        expect(reading?.windows).toMatchObject([
            { id: 'weekly', usedPercent: 60, capturedAt: 1 },
            { id: 'five-hour', usedPercent: 42, capturedAt: 2 },
        ]);
    });
});

describe('buildProviderChildEnv', () => {
    it('turns a profile named route into the loopback proxy and removes the route directive', () => {
        const home = mkdtempSync(join(tmpdir(), 'happy-usage-env-'));
        try {
            writeFileSync(join(home, 'proxy-routes.json'), JSON.stringify({ work: 57316 }));
            const env = __providerUsageTest.buildProviderChildEnv(
                {
                    HAPPY_PROXY_ROUTE: 'work',
                    HAPPY_PROXY_ONLY: 'api.openai.com',
                    HTTPS_PROXY: 'socks5://should-not-leak:1080',
                    ALL_PROXY: 'socks5://should-not-leak:1080',
                },
                { PATH: '/usr/bin', NO_PROXY: 'example.com' },
                home,
            );
            expect(env.HTTP_PROXY).toBe('http://127.0.0.1:57316');
            expect(env.HTTPS_PROXY).toBe('http://127.0.0.1:57316');
            expect(env.ALL_PROXY).toBe('http://127.0.0.1:57316');
            expect(env.HAPPY_PROXY_ROUTE).toBeUndefined();
            expect(env.HAPPY_PROXY_ONLY).toBeUndefined();
            expect(env.NO_PROXY).toContain('example.com');
            expect(env.NO_PROXY).toContain('127.0.0.1');
        } finally {
            rmSync(home, { recursive: true, force: true });
        }
    });

    it('fails closed for direct and unknown routes', () => {
        const env = __providerUsageTest.buildProviderChildEnv(
            { HAPPY_PROXY_ROUTE: 'direct', HTTPS_PROXY: 'http://proxy:8080', ALL_PROXY: 'socks5://hop:1080' },
            { PATH: '/usr/bin' },
            '/nonexistent',
        );
        expect(env.HTTPS_PROXY).toBeUndefined();
        expect(env.ALL_PROXY).toBeUndefined();

        const unknown = __providerUsageTest.buildProviderChildEnv(
            { HAPPY_PROXY_ROUTE: 'missing', HTTPS_PROXY: 'http://proxy:8080' },
            { PATH: '/usr/bin' },
            '/nonexistent',
        );
        expect(unknown.HTTPS_PROXY).toBeUndefined();
        expect(unknown.HAPPY_PROXY_ROUTE).toBeUndefined();
    });
});


describe('claudeWindows', () => {
    it('maps five-hour, weekly and Fable weekly windows to the normalized shape', () => {
        const windows = __providerUsageTest.claudeWindows({
            providerId: 'claude:p',
            vendor: 'claude',
            capturedAt: 1_700_000_000_000,
            planName: 'Max',
            exhausted: false,
            windows: {
                fiveHour: { usedPercent: 35, resetsAt: 1_700_001_000_000, startsAt: null, durationMs: 5 * 60 * 60 * 1000 },
                weekly: { usedPercent: 60, resetsAt: 1_700_002_000_000, startsAt: null, durationMs: 7 * 24 * 60 * 60 * 1000 },
                monthly: null,
                fableWeekly: { usedPercent: 10, resetsAt: 1_700_003_000_000, startsAt: null, durationMs: 7 * 24 * 60 * 60 * 1000 },
            },
            credits: null,
        }, 1_700_000_000_000);
        expect(windows).toMatchObject([
            { id: 'five-hour', kind: 'session', usedPercent: 35, windowDurationMins: 300 },
            { id: 'weekly', kind: 'week', usedPercent: 60, windowDurationMins: 10080 },
            { id: 'fable-weekly', kind: 'week', label: 'Fable', usedPercent: 10, windowDurationMins: 10080 },
        ]);
    });

    it('maps Grok weekly/monthly windows and credits into the App usage entry', () => {
        const windows = __providerUsageTest.grokWindows({
            providerId: 'grok',
            vendor: 'grok',
            capturedAt: 1_700_000_000_000,
            planName: 'SuperGrok',
            exhausted: false,
            windows: {
                fiveHour: null,
                weekly: { usedPercent: 42, resetsAt: 1_700_002_000_000, startsAt: null, durationMs: 7 * 24 * 60 * 60 * 1000 },
                monthly: null,
                fableWeekly: null,
            },
            credits: null,
        }, 1_700_000_000_000);
        expect(windows).toMatchObject([
            { id: 'weekly', kind: 'week', usedPercent: 42, windowDurationMins: 10080 },
        ]);

        const entry = __providerUsageTest.providerUsageEntryFromHappyUsage(
            { profileId: 'grok-profile', harness: 'grok' },
            {
                providerId: 'grok:grok-profile',
                vendor: 'grok',
                capturedAt: 1_700_000_000_000,
                planName: 'SuperGrok',
                exhausted: false,
                windows: {
                    fiveHour: null,
                    weekly: { usedPercent: 42, resetsAt: 1_700_002_000_000, startsAt: null, durationMs: 7 * 24 * 60 * 60 * 1000 },
                    monthly: null,
                    fableWeekly: null,
                },
                credits: { available: true, remainingCents: 500, unlimited: false, usedPercent: null },
            },
        );
        expect(entry).toMatchObject({
            providerId: 'grok:grok-profile',
            profileId: 'grok-profile',
            harness: 'grok',
            planName: 'SuperGrok',
            credits: { hasCredits: true, unlimited: false, balance: '5.00' },
        });
        expect(entry?.windows).toHaveLength(1);
    });

    it('maps Claude credits and exhaustion into the App usage entry', () => {
        const entry = __providerUsageTest.providerUsageEntryFromHappyUsage(
            { profileId: 'claude-profile', harness: 'claude' },
            {
                providerId: 'claude',
                vendor: 'claude',
                capturedAt: 1_700_000_000_000,
                planName: 'Max',
                exhausted: true,
                windows: {
                    fiveHour: { usedPercent: 100, resetsAt: null, startsAt: null, durationMs: 5 * 60 * 60 * 1000 },
                    weekly: { usedPercent: 60, resetsAt: 1_700_002_000_000, startsAt: null, durationMs: 7 * 24 * 60 * 60 * 1000 },
                    monthly: null,
                    fableWeekly: null,
                },
                credits: { available: true, remainingCents: 1234, unlimited: false, usedPercent: 50 },
            },
        );
        expect(entry).toMatchObject({
            providerId: 'claude:claude-profile',
            profileId: 'claude-profile',
            harness: 'claude',
            planName: 'Max',
            exhausted: true,
            credits: { hasCredits: true, unlimited: false, balance: '12.34' },
        });
        expect(entry?.windows).toHaveLength(2);
    });

    it('skips API-key and custom-endpoint Claude profiles but probes OAuth/native logins', () => {
        expect(__providerUsageTest.shouldProbeClaudeSubscription({})).toBe(true);
        expect(__providerUsageTest.shouldProbeClaudeSubscription({
            CLAUDE_CODE_OAUTH_TOKEN: 'token',
        })).toBe(true);
        expect(__providerUsageTest.shouldProbeClaudeSubscription({
            CLAUDE_CODE_OAUTH_TOKEN: 'token',
            ANTHROPIC_BASE_URL: 'https://gateway.example',
        })).toBe(false);
        expect(__providerUsageTest.shouldProbeClaudeSubscription({
            ANTHROPIC_API_KEY: 'key',
        })).toBe(false);
        expect(__providerUsageTest.shouldProbeClaudeSubscription({
            ANTHROPIC_AUTH_TOKEN: 'token',
        })).toBe(false);
        expect(__providerUsageTest.shouldProbeClaudeSubscription({
            ANTHROPIC_BASE_URL: 'https://gateway.example',
        })).toBe(false);
    });

    it('backs off the usage endpoint for retryAt and refused grants', () => {
        const key = 'test-refusal-key';
        __providerUsageTest.resetClaudeUsageEndpointRefusals();
        const now = 1_000_000;
        __providerUsageTest.rememberClaudeUsageEndpointRefusal(
            key,
            { status: 429, retryAt: now + 5_000 },
            now,
        );
        expect(__providerUsageTest.claudeUsageEndpointBlocked(key, now + 4_999)).toBe(true);
        expect(__providerUsageTest.claudeUsageEndpointBlocked(key, now + 5_000)).toBe(false);

        __providerUsageTest.rememberClaudeUsageEndpointRefusal(key, { status: 403 }, now);
        expect(__providerUsageTest.claudeUsageEndpointBlocked(key, now + 1)).toBe(true);
        expect(__providerUsageTest.claudeUsageEndpointBlocked(key, now + 10 * 60_000 - 1)).toBe(true);
        expect(__providerUsageTest.claudeUsageEndpointBlocked(key, now + 10 * 60_000)).toBe(false);
        __providerUsageTest.resetClaudeUsageEndpointRefusals();
    });
});

describe('live provider usage observations', () => {
    it('stores a live reading under the same profile key the daemon RPC reads', async () => {
        const profileId = `live-${process.pid}-${Date.now()}`;
        const env = { ANTHROPIC_API_KEY: 'test-key' };
        const context = {
            happyHomeDir: '/tmp/happy-usage-test',
            accountSigningPublicKey: new Uint8Array([7, 8, 9]),
        };
        const observed = observeProviderUsage({
            profileId,
            harness: 'claude',
            usage: {
                providerId: 'claude',
                vendor: 'claude',
                capturedAt: 1_700_000_000_000,
                planName: null,
                exhausted: false,
                windows: {
                    fiveHour: { usedPercent: 20, resetsAt: null, startsAt: null, durationMs: 5 * 60 * 60 * 1000 },
                    weekly: null,
                    monthly: null,
                    fableWeekly: null,
                },
                credits: null,
            },
        }, context, env);
        expect(observed).toMatchObject({ providerId: `claude:${profileId}`, harness: 'claude' });
        const response = await getProviderUsage({
            profiles: [{ profileId, harness: 'claude', environmentVariables: env }],
        }, context);
        expect(response.providers).toEqual([
            expect.objectContaining({
                providerId: `claude:${profileId}`,
                profileId,
                windows: [expect.objectContaining({ id: 'five-hour', usedPercent: 20 })],
            }),
        ]);
    });
});

describe('probe concurrency cap', () => {
    it('runs at most four probes at once and queues the rest', async () => {
        const { acquireProbeSlot, probeConcurrency } = __providerUsageTest;
        expect(probeConcurrency()).toEqual({ active: 0, waiting: 0 });
        const releases = await Promise.all([
            acquireProbeSlot(), acquireProbeSlot(), acquireProbeSlot(), acquireProbeSlot(),
        ]);
        expect(probeConcurrency()).toEqual({ active: 4, waiting: 0 });
        let granted = false;
        const fifth = acquireProbeSlot().then((release) => {
            granted = true;
            return release;
        });
        await Promise.resolve();
        expect(granted).toBe(false);
        expect(probeConcurrency()).toEqual({ active: 4, waiting: 1 });
        releases[0]!();
        const fifthRelease = await fifth;
        expect(granted).toBe(true);
        expect(probeConcurrency()).toEqual({ active: 4, waiting: 0 });
        fifthRelease();
        for (const release of releases.slice(1)) release();
        expect(probeConcurrency()).toEqual({ active: 0, waiting: 0 });
    });
});

