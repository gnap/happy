import { describe, expect, it } from 'vitest';
import { FederationRateLimiter } from './rateLimit';

describe('FederationRateLimiter', () => {
    it('counts a window per peer and kind and resets when the window passes', () => {
        let now = 0;
        const limiter = new FederationRateLimiter({ deliver: { limit: 2, windowMs: 1_000 } }, () => now);

        expect(limiter.allow('peer-a', 'deliver')).toBe(true);
        expect(limiter.allow('peer-a', 'deliver')).toBe(true);
        expect(limiter.allow('peer-a', 'deliver')).toBe(false);
        expect(limiter.allow('peer-b', 'deliver')).toBe(true);
        expect(limiter.allow('peer-a', 'event')).toBe(true);

        now = 1_000;
        expect(limiter.allow('peer-a', 'deliver')).toBe(true);
    });

    it('clears windows when a peer is unlinked and only for that peer', () => {
        const limiter = new FederationRateLimiter({ roster: { limit: 1, windowMs: 60_000 } });
        expect(limiter.allow('peer-a', 'roster')).toBe(true);
        expect(limiter.allow('peer-a', 'roster')).toBe(false);
        expect(limiter.allow('peer-b', 'roster')).toBe(true);

        limiter.clear('peer-a');
        expect(limiter.bucketCount()).toBe(1);
        expect(limiter.allow('peer-a', 'roster')).toBe(true);
    });

    it('prunes expired windows and bounds the number of tracked buckets', () => {
        let now = 0;
        const limiter = new FederationRateLimiter({ roster: { limit: 5, windowMs: 100 } }, () => now, 2);
        limiter.allow('a', 'roster');
        limiter.allow('b', 'roster');
        expect(limiter.bucketCount()).toBe(2);

        // Full map with no expired entries: the oldest window is evicted before adding a third.
        limiter.allow('c', 'roster');
        expect(limiter.bucketCount()).toBe(2);

        now = 200;
        limiter.allow('d', 'roster');
        expect(limiter.bucketCount()).toBe(1);
    });
});
