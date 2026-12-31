import { describe, expect, it } from 'vitest';
import { isSmartProfileUsageBlocked, selectSmartProfileMember } from './selection';

const group = {
    id: 'g1',
    memberProfileIds: ['a', 'b', 'c'],
    strategy: 'priority' as const,
};

describe('isSmartProfileUsageBlocked', () => {
    it('blocks only hard limits with a future reset or exhausted credits', () => {
        expect(isSmartProfileUsageBlocked(null, 1_000)).toBe(false);
        expect(isSmartProfileUsageBlocked({ windows: [{ usedPercent: 99, resetsAt: 2_000 }] }, 1_000)).toBe(false);
        expect(isSmartProfileUsageBlocked({ windows: [{ usedPercent: 100, resetsAt: 2_000 }] }, 1_000)).toBe(true);
        expect(isSmartProfileUsageBlocked({ windows: [{ usedPercent: 100, resetsAt: 500 }] }, 1_000)).toBe(false);
        expect(isSmartProfileUsageBlocked({ windows: [{ usedPercent: 100 }] }, 1_000)).toBe(false);
        expect(isSmartProfileUsageBlocked({ credits: { hasCredits: false, unlimited: false } }, 1_000)).toBe(true);
        expect(isSmartProfileUsageBlocked({ credits: { hasCredits: false, unlimited: true } }, 1_000)).toBe(false);
        expect(isSmartProfileUsageBlocked({ exhausted: true }, 1_000)).toBe(true);
    });
});

describe('selectSmartProfileMember', () => {
    it('scans priority order on human turns and skips hard-blocked or unsupported members', () => {
        const selected = selectSmartProfileMember({
            group,
            mode: 'human',
            now: 1_000,
            candidates: [
                { profileId: 'a', available: true, usage: { windows: [{ usedPercent: 100, resetsAt: 2_000 }] } },
                { profileId: 'b', available: true, usage: { windows: [{ usedPercent: 100, resetsAt: 500 }] } },
                { profileId: 'c', available: true, supportsTier: false },
            ],
        });
        expect(selected?.profileId).toBe('b');
        expect(selected?.blocked).toEqual([
            { profileId: 'a', reason: 'usage_limit', detail: undefined },
        ]);
    });

    it('returns to a higher-priority member once its reset has passed', () => {
        const selected = selectSmartProfileMember({
            group,
            mode: 'human',
            currentProfileId: 'b',
            now: 1_000,
            candidates: [
                { profileId: 'a', available: true, usage: { windows: [{ usedPercent: 100, resetsAt: 500 }] } },
                { profileId: 'b', available: true },
                { profileId: 'c', available: true },
            ],
        });
        expect(selected?.profileId).toBe('a');
        expect(selected?.reason).toBe('priority');
    });

    it('keeps the current member on automatic turns while it remains usable', () => {
        const selected = selectSmartProfileMember({
            group,
            mode: 'auto',
            currentProfileId: 'b',
            now: 1_000,
            candidates: [
                { profileId: 'a', available: true },
                { profileId: 'b', available: true },
                { profileId: 'c', available: true },
            ],
        });
        expect(selected?.profileId).toBe('b');
        expect(selected?.reason).toBe('current');
    });

    it('falls back to priority order on automatic turns when the current member is blocked', () => {
        const selected = selectSmartProfileMember({
            group,
            mode: 'auto',
            currentProfileId: 'a',
            now: 1_000,
            candidates: [
                { profileId: 'a', available: true, usage: { exhausted: true } },
                { profileId: 'b', available: true },
                { profileId: 'c', available: true },
            ],
        });
        expect(selected?.profileId).toBe('b');
        expect(selected?.reason).toBe('priority');
    });

    it('returns null when no member is usable and reports why', () => {
        const selected = selectSmartProfileMember({
            group,
            now: 1_000,
            candidates: [
                { profileId: 'a', available: false, unavailableReason: 'missing credentials' },
                { profileId: 'b', available: true, supportsTier: false },
            ],
        });
        expect(selected).toBeNull();
    });
});
