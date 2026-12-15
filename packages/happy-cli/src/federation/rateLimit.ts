/**
 * Per-peer federation request limits.
 *
 * The daemon's federation endpoint is reachable through the relay, which is a blind pipe. A
 * linked peer is trusted for identity, not for unlimited volume: one runaway or compromised peer
 * must not be able to flood the daemon with decrypt work or roster churn. Each link tag gets its
 * own fixed windows; unknown tags are rejected before this limiter allocates anything.
 */

import type { PeerEnvelope } from './protocol';

export type FederationRateKind = 'request' | PeerEnvelope['kind'];

export type FederationRateRule = {
    limit: number;
    windowMs: number;
};

export const DEFAULT_FEDERATION_RATE_LIMITS: Record<FederationRateKind, FederationRateRule> = {
    // Broad per-peer ingress cap, checked before signature verification.
    request: { limit: 600, windowMs: 60_000 },
    // Hello retry while a link is pending is every 5s.
    hello: { limit: 30, windowMs: 60_000 },
    // Roster pushes happen on local-peer changes (at most every tick) or every 30s.
    roster: { limit: 60, windowMs: 60_000 },
    // Agent turns are slower than seconds; 120/min leaves headroom for bursts.
    deliver: { limit: 120, windowMs: 60_000 },
    // Each delivered turn may report start/completion/failure.
    event: { limit: 300, windowMs: 60_000 },
};

const DEFAULT_MAX_BUCKETS = 4_096;

type Bucket = {
    windowStart: number;
    count: number;
    windowMs: number;
};

export class FederationRateLimiter {
    private readonly buckets = new Map<string, Bucket>();
    private readonly rules: Partial<Record<FederationRateKind, FederationRateRule>>;
    private readonly now: () => number;
    private readonly maxBuckets: number;

    constructor(
        rules: Partial<Record<FederationRateKind, FederationRateRule>> = {},
        now: () => number = Date.now,
        maxBuckets: number = DEFAULT_MAX_BUCKETS,
    ) {
        this.rules = rules;
        this.now = now;
        this.maxBuckets = maxBuckets;
    }

    /** Counts one request and reports whether it is still inside the window's allowance. */
    allow(tag: string, kind: FederationRateKind): boolean {
        const rule = this.rules[kind] ?? DEFAULT_FEDERATION_RATE_LIMITS[kind];
        const now = this.now();
        const key = `${tag}\u0000${kind}`;
        let bucket = this.buckets.get(key);
        if (!bucket || now - bucket.windowStart >= rule.windowMs) {
            if (!bucket) {
                this.ensureCapacity(now);
            }
            bucket = { windowStart: now, count: 0, windowMs: rule.windowMs };
            this.buckets.set(key, bucket);
        }
        if (bucket.count >= rule.limit) {
            return false;
        }
        bucket.count += 1;
        return true;
    }

    /** Drops a peer's windows when its link is removed. */
    clear(tag: string): void {
        const prefix = `${tag}\u0000`;
        for (const key of [...this.buckets.keys()]) {
            if (key.startsWith(prefix)) {
                this.buckets.delete(key);
            }
        }
    }

    /** Visible for tests and diagnostics: how many distinct windows are tracked. */
    bucketCount(): number {
        return this.buckets.size;
    }

    private prune(now: number): void {
        for (const [key, bucket] of this.buckets) {
            if (now - bucket.windowStart >= bucket.windowMs) {
                this.buckets.delete(key);
            }
        }
    }

    private ensureCapacity(now: number): void {
        if (this.buckets.size < this.maxBuckets) return;
        this.prune(now);
        while (this.buckets.size >= this.maxBuckets) {
            this.evictOldest();
        }
    }

    private evictOldest(): void {
        const oldest = [...this.buckets.entries()]
            .sort((a, b) => a[1].windowStart - b[1].windowStart)[0];
        if (oldest) {
            this.buckets.delete(oldest[0]);
        }
    }
}
