/**
 * Answers one named spawn request once.
 *
 * A spawn may reach the daemon twice: the App asks over the LAN first and falls back to the server
 * if that answer does not come back, and an answer can be lost after the machine already started
 * the process. The App mints one id per create action and repeats it on the fallback, so the second
 * ask returns the first answer instead of starting a second session. A request without an id is
 * not cached — a restart, for example, is deliberately a new process each time.
 *
 * Completed answers stay for a short window: long enough for a channel to time out and the caller
 * to try the other one, short enough that the map cannot grow with the daemon's uptime.
 */

import type { SpawnSessionResult } from '@/modules/common/registerCommonHandlers';

const DEFAULT_TTL_MS = 120_000;

export type SpawnRequestCache = {
    run(
        requestId: string | undefined,
        work: () => Promise<SpawnSessionResult>,
    ): Promise<SpawnSessionResult>;
};

export function createSpawnRequestCache(ttlMs: number = DEFAULT_TTL_MS): SpawnRequestCache {
    const requests = new Map<string, Promise<SpawnSessionResult>>();

    return {
        run(requestId, work) {
            const key = requestId?.trim();
            if (!key) return work();

            const existing = requests.get(key);
            if (existing) return existing;

            const request = work().then(
                (result) => {
                    // The answer is settled; keep it for a caller that is about to ask again.
                    const timer = setTimeout(() => requests.delete(key), ttlMs);
                    timer.unref?.();
                    return result;
                },
                (error: unknown) => {
                    // A failure is not an answer: let the next attempt do the work again.
                    requests.delete(key);
                    throw error;
                },
            );
            requests.set(key, request);
            return request;
        },
    };
}
