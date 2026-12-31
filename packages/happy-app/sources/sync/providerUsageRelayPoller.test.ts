import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    resetProviderUsageRelayPollerForTest,
    retainProviderUsageRelayPoller,
    triggerProviderUsageRelayRefresh,
} from './providerUsageRelay';

function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => { resolve = r; });
    return { promise, resolve };
}

afterEach(() => {
    resetProviderUsageRelayPollerForTest();
    vi.useRealTimers();
});

describe('provider usage relay poller', () => {
    it('runs one request and one timer for many readers, and stops with the last one', async () => {
        vi.useFakeTimers();
        const refresh = vi.fn(async () => undefined);
        const foregroundSubs: Array<() => void> = [];
        const onForeground = vi.fn((callback: () => void) => {
            foregroundSubs.push(callback);
            return () => { foregroundSubs.splice(foregroundSubs.indexOf(callback), 1); };
        });
        const releases = Array.from({ length: 5 }, () => retainProviderUsageRelayPoller({
            key: 'relay|vault', refresh, intervalMs: 30_000, onForeground,
        }));
        // Five readers mounting together: one initial request, one foreground listener.
        expect(refresh).toHaveBeenCalledTimes(1);
        expect(onForeground).toHaveBeenCalledTimes(1);
        await vi.advanceTimersByTimeAsync(30_000);
        expect(refresh).toHaveBeenCalledTimes(2);

        // Five readers seeing the hub connect at once: one request.
        await Promise.all(releases.map(() => triggerProviderUsageRelayRefresh()));
        expect(refresh).toHaveBeenCalledTimes(3);

        for (const release of releases.slice(0, 4)) release();
        await vi.advanceTimersByTimeAsync(30_000);
        expect(refresh).toHaveBeenCalledTimes(4);
        releases[4]!();
        expect(foregroundSubs).toHaveLength(0);
        await vi.advanceTimersByTimeAsync(90_000);
        expect(refresh).toHaveBeenCalledTimes(4);
    });

    it('shares an in-flight request, but a fresh trigger fetches again after it', async () => {
        const gates: Array<ReturnType<typeof deferred>> = [];
        const refresh = vi.fn(() => {
            const gate = deferred();
            gates.push(gate);
            return gate.promise;
        });
        const release = retainProviderUsageRelayPoller({ key: 'k', refresh, intervalMs: 60_000 });
        expect(refresh).toHaveBeenCalledTimes(1);
        const shared = triggerProviderUsageRelayRefresh();
        const fresh = triggerProviderUsageRelayRefresh({ fresh: true });
        expect(refresh).toHaveBeenCalledTimes(1);
        gates[0]!.resolve();
        await shared;
        await vi.waitFor(() => expect(refresh).toHaveBeenCalledTimes(2));
        gates[1]!.resolve();
        await fresh;
        release();
    });

    it('replaces the poller when the account or relay changes', async () => {
        vi.useFakeTimers();
        const first = vi.fn(async () => undefined);
        const second = vi.fn(async () => undefined);
        const releaseFirst = retainProviderUsageRelayPoller({ key: 'relay|a', refresh: first, intervalMs: 30_000 });
        const releaseSecond = retainProviderUsageRelayPoller({ key: 'relay|b', refresh: second, intervalMs: 30_000 });
        await vi.advanceTimersByTimeAsync(30_000);
        expect(first).toHaveBeenCalledTimes(1);
        expect(second).toHaveBeenCalledTimes(2);
        // The stale reader unmounting must not stop the new poller.
        releaseFirst();
        await vi.advanceTimersByTimeAsync(30_000);
        expect(second).toHaveBeenCalledTimes(3);
        releaseSecond();
    });
});
