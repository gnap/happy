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
        expect(isSmartProfileUsageBlocked({
            windows: [{ usedPercent: 16 }],
            credits: { hasCredits: false, unlimited: false },
        }, 1_000)).toBe(false);
        expect(isSmartProfileUsageBlocked({ credits: { hasCredits: false, unlimited: true } }, 1_000)).toBe(false);
        expect(isSmartProfileUsageBlocked({ exhausted: true }, 1_000)).toBe(true);
    });
});

describe('selectSmartProfileMember', () => {
    it('selects the eligible member with the most remaining quota on human turns', () => {
        const selected = selectSmartProfileMember({
            group,
            mode: 'human',
            now: 1_000,
            candidates: [
                { profileId: 'a', available: true, usage: { windows: [{ usedPercent: 100, resetsAt: 2_000 }] } },
                { profileId: 'b', available: true, usage: { windows: [{ usedPercent: 40, resetsAt: 2_000 }] } },
                { profileId: 'c', available: true, supportsTier: false },
            ],
        });
        expect(selected?.profileId).toBe('b');
        expect(selected?.reason).toBe('usage');
        expect(selected?.blocked).toEqual([
            { profileId: 'a', reason: 'usage_limit' },
            { profileId: 'c', reason: 'tier_unsupported' },
        ]);
    });

    it('skips hard limits and treats passed reset windows as fresh', () => {
        const selected = selectSmartProfileMember({
            group,
            mode: 'human',
            now: 1_000,
            candidates: [
                { profileId: 'a', available: true, usage: { windows: [{ usedPercent: 100, resetsAt: 2_000 }] } },
                { profileId: 'b', available: true, usage: { windows: [{ usedPercent: 100, resetsAt: 500 }] } },
                { profileId: 'c', available: true, usage: { windows: [{ usedPercent: 90 }] } },
            ],
        });
        expect(selected?.profileId).toBe('b');
        expect(selected?.blocked).toEqual([
            { profileId: 'a', reason: 'usage_limit' },
        ]);
    });

    it('prioritizes known usage over unknown usage', () => {
        const selected = selectSmartProfileMember({
            group,
            mode: 'human',
            candidates: [
                { profileId: 'a', available: true },
                { profileId: 'b', available: true, usage: { windows: [{ usedPercent: 80 }] } },
                { profileId: 'c', available: true },
            ],
        });
        expect(selected?.profileId).toBe('b');
        expect(selected?.reason).toBe('usage');
        expect(selected?.blocked).toEqual([
            { profileId: 'a', reason: 'usage_unknown' },
            { profileId: 'c', reason: 'usage_unknown' },
        ]);
    });

    it('returns null when every member has unknown usage', () => {
        expect(selectSmartProfileMember({
            group,
            mode: 'human',
            candidates: [
                { profileId: 'a', available: true },
                { profileId: 'b', available: true },
            ],
        })).toBeNull();
    });

    it('breaks ties in favor of the current member, otherwise configured order', () => {
        expect(selectSmartProfileMember({
            group,
            mode: 'human',
            currentProfileId: 'c',
            candidates: [
                { profileId: 'a', available: true, usage: { windows: [{ usedPercent: 50 }] } },
                { profileId: 'b', available: true, usage: { windows: [{ usedPercent: 50 }] } },
                { profileId: 'c', available: true, usage: { windows: [{ usedPercent: 50 }] } },
            ],
        })?.profileId).toBe('c');
        expect(selectSmartProfileMember({
            group,
            mode: 'human',
            candidates: [
                { profileId: 'a', available: true, usage: { windows: [{ usedPercent: 50 }] } },
                { profileId: 'b', available: true, usage: { windows: [{ usedPercent: 50 }] } },
                { profileId: 'c', available: true, usage: { windows: [{ usedPercent: 50 }] } },
            ],
        })?.profileId).toBe('a');
    });

    it('leaves an unknown-usage current member when another member has a known reading', () => {
        const selected = selectSmartProfileMember({
            group,
            mode: 'auto',
            currentProfileId: 'a',
            candidates: [
                { profileId: 'a', available: true },
                { profileId: 'b', available: true, usage: { windows: [{ usedPercent: 60 }] } },
            ],
        });
        expect(selected?.profileId).toBe('b');
        expect(selected?.reason).toBe('usage');
    });

    it('keeps the current member on automatic turns while it remains usable', () => {
        const selected = selectSmartProfileMember({
            group,
            mode: 'auto',
            currentProfileId: 'c',
            candidates: [
                { profileId: 'a', available: true, usage: { windows: [{ usedPercent: 0 }] } },
                { profileId: 'b', available: true, usage: { windows: [{ usedPercent: 0 }] } },
                { profileId: 'c', available: true, usage: { windows: [{ usedPercent: 99 }] } },
            ],
        });
        expect(selected?.profileId).toBe('c');
        expect(selected?.reason).toBe('current');
    });

    it('reranks by usage on automatic turns when the current member is blocked', () => {
        const selected = selectSmartProfileMember({
            group,
            mode: 'auto',
            currentProfileId: 'a',
            now: 1_000,
            candidates: [
                { profileId: 'a', available: true, usage: { exhausted: true } },
                { profileId: 'b', available: true, usage: { windows: [{ usedPercent: 60 }] } },
                { profileId: 'c', available: true, usage: { windows: [{ usedPercent: 20 }] } },
            ],
        });
        expect(selected?.profileId).toBe('c');
        expect(selected?.reason).toBe('usage');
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
