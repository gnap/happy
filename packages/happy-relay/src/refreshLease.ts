/**
 * Single-writer leases for App-side provider token refresh.
 *
 * The relay never sees a provider token here: it only arbitrates which App may spend a
 * rotating refresh token. The lease is keyed by the account vault, provider and a hash-derived
 * refresh id; the holder refreshes, updates its encrypted account document through the KV CAS,
 * and releases. Other Apps wait for the KV update instead of replaying the old refresh token.
 */
import nacl from 'tweetnacl';

export const REFRESH_LEASE_ACQUIRE_PREFIX = 'happy-refresh-lease-v1.acquire';
export const REFRESH_LEASE_RELEASE_PREFIX = 'happy-refresh-lease-v1.release';
export const REFRESH_LEASE_WINDOW_MS = 60_000;
export const REFRESH_LEASE_DEFAULT_TTL_MS = 30_000;
/** Usage probes can traverse a profile's model route, so they need a longer writer lease. */
export const USAGE_REFRESH_LEASE_TTL_MS = 75_000;
export const REFRESH_ID_RE = /^[a-zA-Z0-9_-]{16,128}$/;
export const REFRESH_LEASE_PROVIDERS = ['github', 'bitbucket', 'codex', 'grok', 'usage'] as const;

export type RefreshLeaseProvider = (typeof REFRESH_LEASE_PROVIDERS)[number];

export function refreshLeaseAcquireMessage(parts: {
    vaultId: string;
    provider: RefreshLeaseProvider;
    refreshId: string;
    leaseId: string;
    at: number;
}): string {
    return [
        REFRESH_LEASE_ACQUIRE_PREFIX,
        parts.vaultId,
        parts.provider,
        parts.refreshId,
        parts.leaseId,
        String(parts.at),
    ].join('\n');
}

export function refreshLeaseReleaseMessage(parts: {
    vaultId: string;
    provider: RefreshLeaseProvider;
    refreshId: string;
    leaseId: string;
    at: number;
}): string {
    return [
        REFRESH_LEASE_RELEASE_PREFIX,
        parts.vaultId,
        parts.provider,
        parts.refreshId,
        parts.leaseId,
        String(parts.at),
    ].join('\n');
}

export function verifyRefreshLeaseProof(args: {
    message: string;
    publicKey: Uint8Array;
    signature: Uint8Array;
    at: number;
    now?: number;
    windowMs?: number;
}): boolean {
    if (
        !Number.isFinite(args.at)
        || args.publicKey.length !== nacl.sign.publicKeyLength
        || args.signature.length !== nacl.sign.signatureLength
    ) {
        return false;
    }
    const now = args.now ?? Date.now();
    if (Math.abs(now - args.at) > (args.windowMs ?? REFRESH_LEASE_WINDOW_MS)) return false;
    try {
        return nacl.sign.detached.verify(
            new TextEncoder().encode(args.message),
            args.signature,
            args.publicKey,
        );
    } catch {
        return false;
    }
}

export type RefreshLeaseKey = {
    vaultId: string;
    provider: RefreshLeaseProvider;
    refreshId: string;
};

export type RefreshLeaseRecord = RefreshLeaseKey & {
    leaseId: string;
    expiresAt: number;
};

export class RefreshLeaseStore {
    private readonly leases = new Map<string, RefreshLeaseRecord>();

    constructor(private readonly ttlMs: number = REFRESH_LEASE_DEFAULT_TTL_MS) {}

    private key(lease: RefreshLeaseKey): string {
        return `${lease.vaultId}\n${lease.provider}\n${lease.refreshId}`;
    }

    private prune(now: number): void {
        for (const [key, record] of this.leases) {
            if (record.expiresAt <= now) this.leases.delete(key);
        }
    }

    acquire(
        lease: RefreshLeaseKey & { leaseId: string },
        now: number = Date.now(),
        ttlMs: number = this.ttlMs,
    ): {
        granted: boolean;
        expiresAt: number;
    } {
        this.prune(now);
        const key = this.key(lease);
        const current = this.leases.get(key);
        if (current && current.leaseId !== lease.leaseId) {
            return { granted: false, expiresAt: current.expiresAt };
        }
        const expiresAt = now + ttlMs;
        this.leases.set(key, { ...lease, expiresAt });
        return { granted: true, expiresAt };
    }

    release(lease: RefreshLeaseKey & { leaseId: string }, now: number = Date.now()): boolean {
        this.prune(now);
        const key = this.key(lease);
        const current = this.leases.get(key);
        if (!current || current.leaseId !== lease.leaseId) return false;
        this.leases.delete(key);
        return true;
    }

    /** Test seam: number of live leases after pruning. */
    size(now: number = Date.now()): number {
        this.prune(now);
        return this.leases.size;
    }
}
