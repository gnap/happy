import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    HAPPY_HARNESS_LEGACY_READ_CACHED_TIMEOUT_MS,
    HAPPY_HARNESS_LEGACY_READ_UNREADY_TIMEOUT_MS,
    HappyHarnessLegacyReadDeferrals,
    happyHarnessLegacyReadGate,
} from './legacyReadGate';

const base = {
    flavor: 'happy-agent',
    hasAgentApiTarget: true,
    hasAgentApiSnapshot: false,
    agentApiAvailability: 'unknown',
    hasLegacyMessages: false,
    hasLegacyInteraction: false,
};

describe('happyHarnessLegacyReadGate', () => {
    it('defers a cold Happy Harness legacy read while the Agent API snapshot is unknown', () => {
        expect(happyHarnessLegacyReadGate(base)).toEqual({
            kind: 'defer',
            reason: 'no-legacy-cache',
            timeoutMs: HAPPY_HARNESS_LEGACY_READ_UNREADY_TIMEOUT_MS,
        });
        expect(happyHarnessLegacyReadGate({ ...base, hasLegacyMessages: true })).toEqual({
            kind: 'defer',
            reason: 'legacy-cached',
            timeoutMs: HAPPY_HARNESS_LEGACY_READ_CACHED_TIMEOUT_MS,
        });
    });

    it('reads immediately once the snapshot exists or the Agent API cannot serve the session', () => {
        expect(happyHarnessLegacyReadGate({ ...base, hasAgentApiSnapshot: true })).toEqual({ kind: 'read' });
        expect(happyHarnessLegacyReadGate({ ...base, agentApiAvailability: 'unsupported' })).toEqual({ kind: 'read' });
        expect(happyHarnessLegacyReadGate({ ...base, agentApiAvailability: 'unavailable' })).toEqual({ kind: 'read' });
    });

    it('never defers legacy harnesses, targets without Agent API, or sessions with legacy interaction', () => {
        expect(happyHarnessLegacyReadGate({ ...base, flavor: 'claude' })).toEqual({ kind: 'read' });
        expect(happyHarnessLegacyReadGate({ ...base, hasAgentApiTarget: false })).toEqual({ kind: 'read' });
        expect(happyHarnessLegacyReadGate({ ...base, hasLegacyInteraction: true })).toEqual({ kind: 'read' });
    });
});


describe('HappyHarnessLegacyReadDeferrals', () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    it('coalesces repeated invalidations into one timer and releases on Agent API settle', () => {
        vi.useFakeTimers();
        const reads: string[] = [];
        const queue = new HappyHarnessLegacyReadDeferrals((id) => reads.push(id));
        const decision = { reason: 'legacy-cached' as const, timeoutMs: 15_000 };

        expect(queue.shouldDefer('s1', decision)).toBe(true);
        expect(queue.shouldDefer('s1', decision)).toBe(true);
        vi.advanceTimersByTime(14_999);
        expect(reads).toEqual([]);

        queue.release('s1', 'agent-api-available');
        expect(reads).toEqual(['s1']);
        queue.release('s1', 'agent-api-available');
        expect(reads).toEqual(['s1']);
    });

    it('reads once after the timeout and does not restart the same deferral', () => {
        vi.useFakeTimers();
        const reads: string[] = [];
        const queue = new HappyHarnessLegacyReadDeferrals((id) => reads.push(id));
        const decision = { reason: 'no-legacy-cache' as const, timeoutMs: 2_000 };

        expect(queue.shouldDefer('s1', decision)).toBe(true);
        vi.advanceTimersByTime(2_000);
        expect(reads).toEqual(['s1']);
        expect(queue.shouldDefer('s1', decision)).toBe(false);
        vi.advanceTimersByTime(10_000);
        expect(reads).toEqual(['s1']);
    });

    it('cancels a pending deferral without reading', () => {
        vi.useFakeTimers();
        const reads: string[] = [];
        const queue = new HappyHarnessLegacyReadDeferrals((id) => reads.push(id));

        expect(queue.shouldDefer('s1', { reason: 'legacy-cached', timeoutMs: 15_000 })).toBe(true);
        queue.cancel('s1');
        vi.advanceTimersByTime(20_000);
        expect(reads).toEqual([]);
    });
});
