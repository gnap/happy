/**
 * Account usage activity, fetched by the daemon for the App over the machine RPC channel.
 *
 * The cache is scoped to the daemon's current account credential: a machine relinked to another
 * account must not be served the previous account's last answer, even inside the short TTL.
 *
 * The server remains the owner of the usage database, but the App does not have to reach the
 * server directly: it asks a reachable daemon over LAN/relay (or the server-carried machine RPC
 * as the last channel), and the daemon performs one cached, coalesced query with its own
 * credentials. When the server cannot be reached, the last successful answer is served briefly
 * so a flaky server link does not blank the Activity grid.
 */
import { createHash } from 'node:crypto';

export type UsageActivity = {
    timestamp: number;
    tokens: Record<string, number>;
    cost: Record<string, number>;
    reportCount: number;
};

export type UsageActivityRequest = {
    sessionId?: string;
    startTime?: number;
    endTime?: number;
    groupBy?: 'hour' | 'day';
};

export type UsageActivityResponse = {
    usage: UsageActivity[];
};

export type UsageActivityContext = {
    token: string;
    serverUrl: string;
};

const TTL_MS = 55_000;
const FAILURE_RETRY_MS = 15_000;
const STALE_MS = 10 * 60_000;
const MAX_ENTRIES = 32;
const REQUEST_TIMEOUT_MS = 15_000;

type CacheRecord = {
    response: UsageActivityResponse;
    freshUntil: number;
    retryAfter: number;
    staleUntil: number;
};

const cache = new Map<string, CacheRecord>();
const inFlight = new Map<string, Promise<UsageActivityResponse>>();

function normalizeRequest(request: UsageActivityRequest | null | undefined): UsageActivityRequest {
    const result: UsageActivityRequest = {};
    if (typeof request?.sessionId === 'string' && request.sessionId.length > 0 && request.sessionId.length <= 256) {
        result.sessionId = request.sessionId;
    }
    if (typeof request?.startTime === 'number' && Number.isFinite(request.startTime) && request.startTime > 0) {
        result.startTime = Math.floor(request.startTime);
    }
    if (typeof request?.endTime === 'number' && Number.isFinite(request.endTime) && request.endTime > 0) {
        result.endTime = Math.floor(request.endTime);
    }
    result.groupBy = request?.groupBy === 'hour' ? 'hour' : 'day';
    return result;
}

function cacheKey(request: UsageActivityRequest, context: UsageActivityContext): string {
    const account = createHash('sha256').update(context.token).digest('hex').slice(0, 32);
    return [
        context.serverUrl,
        account,
        request.sessionId ?? '',
        request.startTime ?? '',
        request.endTime ?? '',
        request.groupBy ?? 'day',
    ].join('\0');
}

async function fetchUsageActivity(request: UsageActivityRequest, context: UsageActivityContext): Promise<UsageActivityResponse> {
    const response = await fetch(`${context.serverUrl.replace(/\/+$/, '')}/v1/usage/query`, {
        method: 'POST',
        headers: {
            Authorization: `Bearer ${context.token}`,
            'Content-Type': 'application/json',
        },
        body: JSON.stringify(request),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    });
    if (!response.ok) {
        throw new Error(`Usage activity request failed (${response.status})`);
    }
    const parsed = await response.json() as { usage?: unknown };
    if (!parsed || !Array.isArray(parsed.usage)) {
        throw new Error('Usage activity response is malformed');
    }
    return { usage: parsed.usage as UsageActivity[] };
}

export async function getUsageActivity(
    rawRequest: UsageActivityRequest | undefined,
    context: UsageActivityContext,
): Promise<UsageActivityResponse> {
    const request = normalizeRequest(rawRequest);
    const key = cacheKey(request, context);
    const now = Date.now();
    const held = cache.get(key);
    if (held) {
        if (now < held.freshUntil) return held.response;
        if (now < held.retryAfter) return held.response;
    }
    const running = inFlight.get(key);
    if (running) return running;

    const task = (async () => {
        try {
            const response = await fetchUsageActivity(request, context);
            const at = Date.now();
            cache.delete(key);
            cache.set(key, {
                response,
                freshUntil: at + TTL_MS,
                retryAfter: 0,
                staleUntil: at + STALE_MS,
            });
            if (cache.size > MAX_ENTRIES) {
                for (const oldKey of cache.keys()) {
                    if (cache.size <= MAX_ENTRIES) break;
                    cache.delete(oldKey);
                }
            }
            return response;
        } catch (error) {
            const at = Date.now();
            if (held && at < held.staleUntil) {
                cache.delete(key);
                cache.set(key, { ...held, retryAfter: at + FAILURE_RETRY_MS });
                return held.response;
            }
            throw error;
        } finally {
            inFlight.delete(key);
        }
    })();
    inFlight.set(key, task);
    return task;
}

export const __usageActivityTest = {
    normalizeRequest,
    cacheKey,
    clearCache: () => {
        cache.clear();
        inFlight.clear();
    },
};
