import { describe, expect, it, vi } from 'vitest';
import type { SpawnSessionResult } from '@/modules/common/registerCommonHandlers';
import { createSpawnRequestCache } from './spawnRequestCache';

const success = (sessionId: string): SpawnSessionResult => ({ type: 'success', sessionId });

describe('createSpawnRequestCache', () => {
    it('runs concurrent asks for one id once', async () => {
        let calls = 0;
        let settle!: (result: SpawnSessionResult) => void;
        const work = (): Promise<SpawnSessionResult> => {
            calls += 1;
            return new Promise((resolve) => { settle = resolve; });
        };
        const cache = createSpawnRequestCache();

        const first = cache.run('req-1', work);
        const second = cache.run('req-1', work);
        expect(calls).toBe(1);

        settle(success('session-1'));
        expect(await first).toEqual(success('session-1'));
        expect(await second).toEqual(success('session-1'));
    });

    it('answers a retry with the result it already produced', async () => {
        let calls = 0;
        const cache = createSpawnRequestCache(1000);
        const work = async (): Promise<SpawnSessionResult> => {
            calls += 1;
            return success(`session-${calls}`);
        };

        expect(await cache.run('req-1', work)).toEqual(success('session-1'));
        expect(await cache.run('req-1', work)).toEqual(success('session-1'));
        expect(calls).toBe(1);
    });

    it('does the work again once the window has passed', async () => {
        vi.useFakeTimers();
        try {
            let calls = 0;
            const cache = createSpawnRequestCache(1000);
            const work = async (): Promise<SpawnSessionResult> => {
                calls += 1;
                return success(`session-${calls}`);
            };

            expect(await cache.run('req-1', work)).toEqual(success('session-1'));
            await vi.advanceTimersByTimeAsync(1000);
            expect(await cache.run('req-1', work)).toEqual(success('session-2'));
        } finally {
            vi.useRealTimers();
        }
    });

    it('never caches a request that names no id', async () => {
        let calls = 0;
        const cache = createSpawnRequestCache();
        const work = async (): Promise<SpawnSessionResult> => {
            calls += 1;
            return success(`session-${calls}`);
        };

        await cache.run(undefined, work);
        await cache.run('   ', work);
        expect(calls).toBe(2);
    });

    it('lets the next attempt retry after a failure', async () => {
        let calls = 0;
        const cache = createSpawnRequestCache();
        const work = async (): Promise<SpawnSessionResult> => {
            calls += 1;
            if (calls === 1) throw new Error('boom');
            return success('session-2');
        };

        await expect(cache.run('req-1', work)).rejects.toThrow('boom');
        expect(await cache.run('req-1', work)).toEqual(success('session-2'));
    });
});
