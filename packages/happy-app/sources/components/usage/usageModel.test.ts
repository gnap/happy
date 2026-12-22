import { describe, expect, it } from 'vitest';
import type { AIBackendProfile } from '@/sync/settings';
import type { UsageDataPoint } from '@/sync/apiUsage';
import type { ProviderUsageEntry } from '@/sync/providerUsage';
import {
    buildActivityDays,
    buildUsageOverview,
    formatUsageCompact,
    usageAgeLabel,
} from './usageModel';

function profile(overrides: Partial<AIBackendProfile>): AIBackendProfile {
    return {
        id: 'p1',
        name: 'Work Codex',
        environmentVariables: [],
        compatibility: { claude: false, codex: true, cursor: false, gemini: false, agy: false },
        isBuiltIn: false,
        createdAt: 0,
        updatedAt: 0,
        version: '1.0.0',
        ...overrides,
    };
}

describe('usageModel', () => {
    it('counts the activity grid from input, output and cache writes, never cache reads', () => {
        const now = new Date(2026, 11, 22, 12, 0, 0).getTime();
        const today = Math.floor(now / 1000);
        const points: UsageDataPoint[] = [{
            timestamp: today,
            tokens: {
                total: 999,
                input: 100,
                output: 50,
                cache_creation: 25,
                cache_read: 10_000,
                plan_requests_used: 4,
            },
            cost: {},
            reportCount: 1,
        }];
        const days = buildActivityDays(points, now);
        expect(days).toHaveLength(365);
        expect(days.at(-1)).toEqual({ date: '2026-12-22', tokens: 175 });
        expect(days.filter((day) => day.tokens > 0)).toHaveLength(1);
    });

    it('formats token counts compactly like the native page', () => {
        expect(formatUsageCompact(980)).toBe('980');
        expect(formatUsageCompact(162_300)).toBe('162.3K');
        expect(formatUsageCompact(5_700_000)).toBe('5.7M');
        expect(formatUsageCompact(1_400_000_000)).toBe('1.4B');
    });

    it('builds accounts in service order with plan fallbacks and ordered windows', () => {
        const now = new Date(2026, 11, 22, 12, 0, 0).getTime();
        const profileCodex = profile({
            id: 'codex-work',
            name: 'Codex Work',
            codexConfig: {
                auth: { accountId: 'acct-1', savedAt: 1, planType: 'promax', email: 'work@example.com' },
            },
        });
        const profileAgy = profile({
            id: 'agy-home',
            name: 'Antigravity Home',
            compatibility: { claude: false, codex: false, cursor: false, gemini: false, agy: true },
            agyConfig: { auth: { tokenJson: '{}', savedAt: 1, email: 'home@example.com' } },
        });
        const entries: ProviderUsageEntry[] = [
            {
                providerId: 'codex:codex-work',
                profileId: 'codex-work',
                harness: 'codex',
                refreshedAt: now - 20_000,
                windows: [
                    { id: 'primary', kind: 'week', usedPercent: 40, resetsAt: now + 1_000, capturedAt: now },
                    { id: 'secondary', kind: 'session', usedPercent: 95, resetsAt: now + 2_000, capturedAt: now },
                ],
                dailyUsage: [
                    { date: '2026-12-22', tokens: 300 },
                    { date: '2026-12-21', tokens: 200 },
                ],
            },
            {
                providerId: 'agy:agy-home',
                profileId: 'agy-home',
                harness: 'agy',
                planName: 'Pro',
                refreshedAt: now - 4 * 60_000,
                windows: [{ id: 'weekly', kind: 'week', usedPercent: 12.2 }],
            },
        ];
        const overview = buildUsageOverview({
            providerEntries: entries,
            profiles: [profileCodex, profileAgy],
            usagePoints: [],
            nowMs: now,
        });
        expect(overview.activity).toBeUndefined();
        expect(overview.vendors.map((vendor) => vendor.name)).toEqual(['Codex', 'Antigravity']);
        const codex = overview.vendors[0]!.accounts[0]!;
        expect(codex.name).toBe('Codex Work');
        expect(codex.planName).toBe('Pro Max');
        expect(codex.windows.map((window) => window.kind)).toEqual(['week', 'session']);
        expect(codex.windows[0]!.left).toBe(60);
        expect(codex.windows[1]!.left).toBe(5);
        expect(codex.strip).toHaveLength(30);
        expect(codex.tokens).toBe(500);
        const agy = overview.vendors[1]!.accounts[0]!;
        expect(agy.planName).toBe('Pro');
        expect(agy.windows[0]!.left).toBe(88);
        expect(agy.strip).toBeUndefined();
    });

    it('formats ages for the freshness line', () => {
        const now = Date.now();
        expect(usageAgeLabel(now - 10_000, now)).toEqual({ kind: 'justNow' });
        expect(usageAgeLabel(now - 10 * 60_000, now)).toEqual({ kind: 'minutes', count: 10 });
        expect(usageAgeLabel(now - 2 * 60 * 60_000, now)).toEqual({ kind: 'hours', count: 2 });
        expect(usageAgeLabel(now - 2 * 24 * 60 * 60_000, now)).toEqual({ kind: 'days', count: 2 });
    });
});


describe('Claude usage accounts', () => {
    it('groups Claude separately and keeps its Fable window label', () => {
        const now = new Date(2026, 11, 22, 12, 0, 0).getTime();
        const overview = buildUsageOverview({
            providerEntries: [{
                providerId: 'claude:anthropic',
                profileId: 'anthropic',
                harness: 'claude',
                planName: 'Max',
                refreshedAt: now,
                windows: [
                    { id: 'five-hour', kind: 'session', usedPercent: 20, resetsAt: now + 60_000 },
                    { id: 'weekly', kind: 'week', usedPercent: 40, resetsAt: now + 120_000 },
                    { id: 'fable-weekly', kind: 'week', label: 'Fable', usedPercent: 10, resetsAt: now + 180_000 },
                ],
            }],
            profiles: [profile({
                id: 'anthropic',
                name: 'Anthropic (Default)',
                compatibility: { claude: true, codex: false, cursor: false, gemini: false },
            })],
            usagePoints: [],
            nowMs: now,
        });
        expect(overview.vendors.map((vendor) => vendor.name)).toEqual(['Claude']);
        const claude = overview.vendors[0]!.accounts[0]!;
        expect(claude.name).toBe('Anthropic (Default)');
        expect(claude.planName).toBe('Max');
        expect(claude.windows.map((window) => window.id)).toEqual(['weekly', 'fable-weekly', 'five-hour']);
    });
});
