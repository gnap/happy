/**
 * Account-scoped usage snapshots and single-writer refresh coordination.
 *
 * Provider plans and Activity points live in Relay KV documents (encrypted and CAS-versioned by
 * the normal account-document layer). Like a rotating profile refresh token, only the holder of a
 * short relay lease may refresh the snapshot: it queries one preferred daemon (recorded per
 * profile in the document), writes the result through the KV CAS, and releases. Other devices
 * read the KV snapshot and wait for the `kv-updated` nudge instead of probing the same harnesses.
 */
import { encodeBase64 } from '@/encryption/base64';
import { encodeHex } from '@/encryption/hex';
import type { UsageDataPoint } from './apiUsage';
import { appVaultCrypto, type VaultCrypto } from './profileVault';
import { accountSigningKey } from './relayKv';
import {
    providerProfileSignature,
    type ProviderHarness,
    type ProviderUsageEntry,
    type ProviderUsageProfile,
} from './providerUsage';

export const PROVIDER_USAGE_DOCUMENT_LOGICAL_KEY = 'usage.providers.v1';
export const USAGE_ACTIVITY_DOCUMENT_LOGICAL_KEY = 'usage.activity.v1';

export const PROVIDER_USAGE_FRESH_MS = 55_000;
export const PROVIDER_USAGE_FAILURE_RETRY_MS = 15_000;
export const USAGE_ACTIVITY_FRESH_MS = 60_000;
export const USAGE_ACTIVITY_FAILURE_RETRY_MS = 15_000;

export const USAGE_REFRESH_LEASE_PROVIDER = 'usage';
export const USAGE_REFRESH_LEASE_ACQUIRE_PREFIX = 'happy-refresh-lease-v1.acquire';
export const USAGE_REFRESH_LEASE_RELEASE_PREFIX = 'happy-refresh-lease-v1.release';
const USAGE_REFRESH_ID_CONTEXT = 'happy-usage-refresh-v1';

export type ProviderUsageProfileRecord = {
    signature: string;
    entry?: ProviderUsageEntry;
    ownerMachineId?: string;
    ownerTag?: string;
    /** When the reading was captured. */
    refreshedAt?: number;
    /** When a lease holder last checked it; freshness is judged by the later of the two. */
    checkedAt?: number;
    attemptedAt?: number;
    /** Relay tag of the daemon that most recently used this profile. */
    lastUsedTag?: string;
    lastUsedAt?: number;
};

export type ProviderUsageDocument = {
    schema: 1;
    profiles: Record<string, ProviderUsageProfileRecord>;
    updatedAt: number;
};

export type UsageActivitySource = 'daemon' | 'server';

export type UsageActivityDocument = {
    schema: 1;
    windowKey: string;
    points: UsageDataPoint[];
    refreshedAt?: number;
    attemptedAt?: number;
    ownerMachineId?: string;
    source?: UsageActivitySource;
    updatedAt: number;
};

function isRecord(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
}

function isProviderHarness(value: unknown): value is ProviderHarness {
    return value === 'codex' || value === 'agy' || value === 'claude' || value === 'grok';
}

function isProviderUsageEntry(value: unknown): value is ProviderUsageEntry {
    if (!isRecord(value)) return false;
    if (typeof value.providerId !== 'string' || value.providerId.length === 0) return false;
    if (!isProviderHarness(value.harness)) return false;
    if (!Array.isArray(value.windows) || !isFiniteNumber(value.refreshedAt)) return false;
    if (value.profileId !== undefined && typeof value.profileId !== 'string') return false;
    if (value.planName !== undefined && typeof value.planName !== 'string') return false;
    if (value.accountName !== undefined && typeof value.accountName !== 'string') return false;
    return true;
}

export function parseProviderUsageDocument(value: unknown): ProviderUsageDocument | null {
    if (!isRecord(value) || value.schema !== 1 || !isFiniteNumber(value.updatedAt) || !isRecord(value.profiles)) {
        return null;
    }
    const profiles: Record<string, ProviderUsageProfileRecord> = {};
    for (const [profileId, raw] of Object.entries(value.profiles)) {
        if (!isRecord(raw) || typeof raw.signature !== 'string') return null;
        const record: ProviderUsageProfileRecord = { signature: raw.signature };
        if (raw.entry !== undefined) {
            if (!isProviderUsageEntry(raw.entry)) return null;
            record.entry = raw.entry;
        }
        if (raw.ownerMachineId !== undefined) {
            if (typeof raw.ownerMachineId !== 'string' || raw.ownerMachineId.length === 0) return null;
            record.ownerMachineId = raw.ownerMachineId;
        }
        if (raw.ownerTag !== undefined) {
            if (typeof raw.ownerTag !== 'string' || raw.ownerTag.length === 0) return null;
            record.ownerTag = raw.ownerTag;
        }
        if (raw.lastUsedTag !== undefined) {
            if (typeof raw.lastUsedTag !== 'string' || raw.lastUsedTag.length === 0) return null;
            record.lastUsedTag = raw.lastUsedTag;
        }
        if (raw.lastUsedAt !== undefined) {
            if (!isFiniteNumber(raw.lastUsedAt)) return null;
            record.lastUsedAt = raw.lastUsedAt;
        }
        if (raw.refreshedAt !== undefined) {
            if (!isFiniteNumber(raw.refreshedAt)) return null;
            record.refreshedAt = raw.refreshedAt;
        }
        if (raw.checkedAt !== undefined) {
            if (!isFiniteNumber(raw.checkedAt)) return null;
            record.checkedAt = raw.checkedAt;
        }
        if (raw.attemptedAt !== undefined) {
            if (!isFiniteNumber(raw.attemptedAt)) return null;
            record.attemptedAt = raw.attemptedAt;
        }
        profiles[profileId] = record;
    }
    return { schema: 1, profiles, updatedAt: value.updatedAt };
}

function isUsageDataPoint(value: unknown): value is UsageDataPoint {
    if (!isRecord(value)) return false;
    return isFiniteNumber(value.timestamp)
        && isRecord(value.tokens)
        && isRecord(value.cost)
        && isFiniteNumber(value.reportCount);
}

export function parseUsageActivityDocument(value: unknown): UsageActivityDocument | null {
    if (
        !isRecord(value)
        || value.schema !== 1
        || typeof value.windowKey !== 'string'
        || !Array.isArray(value.points)
        || !value.points.every(isUsageDataPoint)
        || !isFiniteNumber(value.updatedAt)
    ) {
        return null;
    }
    const document: UsageActivityDocument = {
        schema: 1,
        windowKey: value.windowKey,
        points: value.points as UsageDataPoint[],
        updatedAt: value.updatedAt,
    };
    if (value.refreshedAt !== undefined) {
        if (!isFiniteNumber(value.refreshedAt)) return null;
        document.refreshedAt = value.refreshedAt;
    }
    if (value.attemptedAt !== undefined) {
        if (!isFiniteNumber(value.attemptedAt)) return null;
        document.attemptedAt = value.attemptedAt;
    }
    if (value.ownerMachineId !== undefined) {
        if (typeof value.ownerMachineId !== 'string' || value.ownerMachineId.length === 0) return null;
        document.ownerMachineId = value.ownerMachineId;
    }
    if (value.source !== undefined) {
        if (value.source !== 'daemon' && value.source !== 'server') return null;
        document.source = value.source;
    }
    return document;
}

/** Profiles whose current auth/config changed or whose reading is older than the fresh window. */
export function providerUsageNeedsRefresh(
    document: ProviderUsageDocument | null,
    profiles: readonly ProviderUsageProfile[],
    nowMs: number,
): ProviderUsageProfile[] {
    return profiles.filter((profile) => {
        const signature = providerProfileSignature([profile]);
        const record = document?.profiles[profile.profileId];
        if (!record || record.signature !== signature) return true;
        const checked = Math.max(record.refreshedAt ?? -Infinity, record.checkedAt ?? -Infinity);
        if (record.entry && nowMs - checked < PROVIDER_USAGE_FRESH_MS) {
            return false;
        }
        if (record.attemptedAt !== undefined && nowMs - record.attemptedAt < PROVIDER_USAGE_FAILURE_RETRY_MS) {
            return false;
        }
        return true;
    });
}

export function providerEntriesFromDocument(
    document: ProviderUsageDocument | null,
    profiles: readonly ProviderUsageProfile[],
): ProviderUsageEntry[] {
    if (!document) return [];
    const entries: ProviderUsageEntry[] = [];
    for (const profile of profiles) {
        const record = document.profiles[profile.profileId];
        const entry = record?.entry;
        if (!entry) continue;
        // A document record is a reading of one credential/profile snapshot. After the profile's
        // auth, route or endpoint changes, keep the old reading hidden until the new signature
        // has been refreshed instead of showing another account's plan.
        if (record.signature !== providerProfileSignature([profile])) continue;
        if (entry.profileId && entry.profileId !== profile.profileId) continue;
        if (entry.harness !== profile.harness) continue;
        entries.push(entry);
    }
    return entries;
}

function mergeProviderUsageRecord(
    local: ProviderUsageProfileRecord | undefined,
    remote: ProviderUsageProfileRecord | undefined,
): ProviderUsageProfileRecord | undefined {
    if (!local) return remote;
    if (!remote) return local;
    if (local.signature === remote.signature) {
        if (local.entry && !remote.entry) return local;
        if (!local.entry && remote.entry) return remote;
        if (local.entry && remote.entry) {
            const localRefreshed = local.refreshedAt ?? -1;
            const remoteRefreshed = remote.refreshedAt ?? -1;
            if (localRefreshed !== remoteRefreshed) {
                return localRefreshed > remoteRefreshed ? local : remote;
            }
        }
        const localAttempted = local.attemptedAt ?? -1;
        const remoteAttempted = remote.attemptedAt ?? -1;
        if (localAttempted !== remoteAttempted) {
            return localAttempted > remoteAttempted ? local : remote;
        }
        return local;
    }
    const localStamp = Math.max(local.refreshedAt ?? -1, local.attemptedAt ?? -1);
    const remoteStamp = Math.max(remote.refreshedAt ?? -1, remote.attemptedAt ?? -1);
    if (localStamp !== remoteStamp) return localStamp > remoteStamp ? local : remote;
    return local;
}

export function mergeProviderUsageDocuments(local: unknown, remote: unknown): ProviderUsageDocument | null {
    const localDoc = parseProviderUsageDocument(local);
    const remoteDoc = parseProviderUsageDocument(remote);
    if (!localDoc) return remoteDoc;
    if (!remoteDoc) return localDoc;
    const profiles: Record<string, ProviderUsageProfileRecord> = {};
    const ids = new Set([...Object.keys(localDoc.profiles), ...Object.keys(remoteDoc.profiles)]);
    for (const profileId of ids) {
        const merged = mergeProviderUsageRecord(
            localDoc.profiles[profileId],
            remoteDoc.profiles[profileId],
        );
        if (merged) profiles[profileId] = merged;
    }
    return {
        schema: 1,
        profiles,
        updatedAt: Math.max(localDoc.updatedAt, remoteDoc.updatedAt),
    };
}

export function rebuildProviderUsageDocument(params: {
    previous: ProviderUsageDocument | null;
    profiles: readonly ProviderUsageProfile[];
    staleProfileIds: ReadonlySet<string>;
    served: ReadonlyMap<string, { entry: ProviderUsageEntry; ownerMachineId: string }>;
    attemptedAt: number;
}): ProviderUsageDocument {
    const profiles: Record<string, ProviderUsageProfileRecord> = {};
    for (const profile of params.profiles) {
        const signature = providerProfileSignature([profile]);
        const previous = params.previous?.profiles[profile.profileId];
        const served = params.served.get(profile.profileId);
        if (served) {
            profiles[profile.profileId] = {
                signature,
                entry: served.entry,
                ownerMachineId: served.ownerMachineId,
                refreshedAt: served.entry.refreshedAt,
            };
            continue;
        }
        if (!params.staleProfileIds.has(profile.profileId) && previous) {
            profiles[profile.profileId] = { ...previous };
            continue;
        }
        const keepEntry = previous && previous.signature === signature && previous.entry !== undefined;
        profiles[profile.profileId] = {
            signature,
            ...(keepEntry
                ? {
                    entry: previous.entry,
                    ...(previous.refreshedAt !== undefined ? { refreshedAt: previous.refreshedAt } : {}),
                }
                : {}),
            ...(previous?.ownerMachineId ? { ownerMachineId: previous.ownerMachineId } : {}),
            attemptedAt: params.attemptedAt,
        };
    }
    return {
        schema: 1,
        profiles,
        updatedAt: params.attemptedAt,
    };
}

export function activityNeedsRefresh(
    document: UsageActivityDocument | null,
    windowKey: string,
    nowMs: number,
): boolean {
    if (!document || document.windowKey !== windowKey) return true;
    if (document.refreshedAt !== undefined && nowMs - document.refreshedAt < USAGE_ACTIVITY_FRESH_MS) {
        return false;
    }
    if (document.attemptedAt !== undefined && nowMs - document.attemptedAt < USAGE_ACTIVITY_FAILURE_RETRY_MS) {
        return false;
    }
    return true;
}

export function buildUsageActivityDocument(params: {
    windowKey: string;
    points: readonly UsageDataPoint[];
    refreshedAt: number;
    source?: UsageActivitySource;
    ownerMachineId?: string;
}): UsageActivityDocument {
    return {
        schema: 1,
        windowKey: params.windowKey,
        points: [...params.points],
        refreshedAt: params.refreshedAt,
        updatedAt: params.refreshedAt,
        ...(params.source ? { source: params.source } : {}),
        ...(params.source === 'daemon' && params.ownerMachineId
            ? { ownerMachineId: params.ownerMachineId }
            : {}),
    };
}

export function failedUsageActivityDocument(params: {
    previous: UsageActivityDocument | null;
    windowKey: string;
    attemptedAt: number;
}): UsageActivityDocument {
    const previous = params.previous;
    const sameWindow = previous?.windowKey === params.windowKey;
    return {
        schema: 1,
        windowKey: params.windowKey,
        points: previous ? [...previous.points] : [],
        ...(sameWindow && previous?.refreshedAt !== undefined
            ? { refreshedAt: previous.refreshedAt }
            : {}),
        ...(previous?.source ? { source: previous.source } : {}),
        ...(previous?.ownerMachineId ? { ownerMachineId: previous.ownerMachineId } : {}),
        attemptedAt: params.attemptedAt,
        updatedAt: params.attemptedAt,
    };
}

export function mergeUsageActivityDocuments(local: unknown, remote: unknown): UsageActivityDocument | null {
    const localDoc = parseUsageActivityDocument(local);
    const remoteDoc = parseUsageActivityDocument(remote);
    if (!localDoc) return remoteDoc;
    if (!remoteDoc) return localDoc;
    if (localDoc.windowKey === remoteDoc.windowKey) {
        const localRefreshed = localDoc.refreshedAt ?? -1;
        const remoteRefreshed = remoteDoc.refreshedAt ?? -1;
        if (localRefreshed !== remoteRefreshed) {
            return localRefreshed > remoteRefreshed ? localDoc : remoteDoc;
        }
        const localAttempted = localDoc.attemptedAt ?? -1;
        const remoteAttempted = remoteDoc.attemptedAt ?? -1;
        if (localAttempted !== remoteAttempted) {
            return localAttempted > remoteAttempted ? localDoc : remoteDoc;
        }
        return localDoc;
    }
    const localStamp = Math.max(localDoc.refreshedAt ?? -1, localDoc.attemptedAt ?? -1);
    const remoteStamp = Math.max(remoteDoc.refreshedAt ?? -1, remoteDoc.attemptedAt ?? -1);
    if (localStamp !== remoteStamp) return localStamp > remoteStamp ? localDoc : remoteDoc;
    return localDoc;
}

export type UsageMachineCandidate = {
    id: string;
    presence?: string;
};

function usagePresenceRank(presence: string | undefined): number {
    if (presence === 'lan') return 0;
    if (presence === 'relay') return 1;
    if (presence === 'server') return 2;
    return 3;
}

export function usageMachineCandidates(
    machines: readonly { id: string }[],
    presence: Readonly<Record<string, string | undefined>>,
): UsageMachineCandidate[] {
    return machines
        .filter((machine) => (presence[machine.id] ?? 'offline') !== 'offline')
        .map((machine) => ({ id: machine.id, presence: presence[machine.id] }))
        .sort((left, right) => {
            const byPresence = usagePresenceRank(left.presence) - usagePresenceRank(right.presence);
            return byPresence !== 0 ? byPresence : left.id.localeCompare(right.id);
        });
}

export function preferredActivityCandidates(
    candidates: readonly UsageMachineCandidate[],
    ownerMachineId: string | undefined,
): UsageMachineCandidate[] {
    if (!ownerMachineId) return [...candidates];
    const preferred = candidates.find((candidate) => candidate.id === ownerMachineId);
    if (!preferred) return [...candidates];
    return [preferred, ...candidates.filter((candidate) => candidate.id !== ownerMachineId)];
}

export type ProviderUsageFetchResult =
    | { kind: 'ok'; providers: ProviderUsageEntry[] }
    | { kind: 'error'; message: string };

/**
 * Queries one preferred daemon at a time for the still-missing profiles. The owner recorded for
 * a profile wins when that machine is reachable; otherwise candidates are tried in channel order.
 * One daemon always receives the whole remaining batch so a healthy machine resolves every account
 * it can in a single RPC; other machines are only used as failover for profiles it omitted.
 */
export async function queryProviderUsageByOwner(options: {
    profiles: readonly ProviderUsageProfile[];
    ownerByProfileId: Readonly<Record<string, string | undefined>>;
    candidates: readonly UsageMachineCandidate[];
    isOnCooldown?: (machineId: string, now: number) => boolean;
    call: (machineId: string, profiles: ProviderUsageProfile[]) => Promise<ProviderUsageFetchResult>;
    now?: () => number;
}): Promise<{
    served: Map<string, { entry: ProviderUsageEntry; ownerMachineId: string }>;
    failures: Array<{ machineId: string; message: string }>;
}> {
    const remaining = new Map(options.profiles.map((profile) => [profile.profileId, profile]));
    const served = new Map<string, { entry: ProviderUsageEntry; ownerMachineId: string }>();
    const failures: Array<{ machineId: string; message: string }> = [];
    const tried = new Set<string>();
    const now = options.now ?? Date.now;
    const candidates = [...options.candidates];

    while (remaining.size > 0) {
        const at = now();
        const untried = candidates.filter((candidate) =>
            !tried.has(candidate.id)
            && !(options.isOnCooldown?.(candidate.id, at) ?? false));
        if (untried.length === 0) break;

        const untriedIds = new Set(untried.map((candidate) => candidate.id));
        const ownerCounts = new Map<string, number>();
        for (const profile of remaining.values()) {
            const owner = options.ownerByProfileId[profile.profileId];
            if (owner && untriedIds.has(owner)) {
                ownerCounts.set(owner, (ownerCounts.get(owner) ?? 0) + 1);
            }
        }
        let chosen = untried[0]!;
        let bestOwnerCount = ownerCounts.get(chosen.id) ?? 0;
        for (const candidate of untried) {
            const count = ownerCounts.get(candidate.id) ?? 0;
            if (count > bestOwnerCount) {
                chosen = candidate;
                bestOwnerCount = count;
            }
        }
        tried.add(chosen.id);

        let result: ProviderUsageFetchResult;
        try {
            result = await options.call(chosen.id, [...remaining.values()]);
        } catch (error) {
            result = { kind: 'error', message: error instanceof Error ? error.message : String(error) };
        }
        if (result.kind === 'ok') {
            for (const entry of result.providers) {
                const profileId = entry.profileId;
                if (!profileId) continue;
                const profile = remaining.get(profileId);
                if (!profile || profile.harness !== entry.harness) continue;
                served.set(profileId, { entry, ownerMachineId: chosen.id });
                remaining.delete(profileId);
            }
            continue;
        }
        failures.push({ machineId: chosen.id, message: result.message });
    }

    return { served, failures };
}

export function usageRefreshLeaseAcquireMessage(parts: {
    vaultId: string;
    refreshId: string;
    leaseId: string;
    at: number;
}): string {
    return [
        USAGE_REFRESH_LEASE_ACQUIRE_PREFIX,
        parts.vaultId,
        USAGE_REFRESH_LEASE_PROVIDER,
        parts.refreshId,
        parts.leaseId,
        String(parts.at),
    ].join('\n');
}

export function usageRefreshLeaseReleaseMessage(parts: {
    vaultId: string;
    refreshId: string;
    leaseId: string;
    at: number;
}): string {
    return [
        USAGE_REFRESH_LEASE_RELEASE_PREFIX,
        parts.vaultId,
        USAGE_REFRESH_LEASE_PROVIDER,
        parts.refreshId,
        parts.leaseId,
        String(parts.at),
    ].join('\n');
}

export async function usageRefreshLeaseId(options: {
    accountSigningSecret: Uint8Array;
    descriptor: string;
    crypto?: VaultCrypto;
}): Promise<string> {
    const crypto = options.crypto ?? appVaultCrypto();
    const mac = await crypto.hmacSha256(
        options.accountSigningSecret,
        new TextEncoder().encode(`${USAGE_REFRESH_ID_CONTEXT}\n${options.descriptor}`),
    );
    return encodeHex(mac).toLowerCase();
}

export function newUsageLeaseId(crypto: VaultCrypto = appVaultCrypto()): string {
    return encodeHex(crypto.randomBytes(16)).toLowerCase();
}

function signedLeaseHeaders(
    message: string,
    accountSigningSecret: Uint8Array,
    at: number,
    crypto: VaultCrypto,
): Record<string, string> {
    const pair = accountSigningKey(accountSigningSecret, crypto);
    const signature = crypto.signDetached(
        new TextEncoder().encode(message),
        pair.secretKey,
    );
    return {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'x-happy-account-pub': encodeBase64(pair.publicKey),
        'x-happy-account-at': String(at),
        'x-happy-account-sig': encodeBase64(signature),
    };
}

export type UsageLeaseAcquireResult =
    | { readonly kind: 'granted'; readonly expiresAt: number }
    | { readonly kind: 'held'; readonly expiresAt?: number }
    | { readonly kind: 'unsupported' }
    | { readonly kind: 'unauthorized' }
    | { readonly kind: 'failed'; readonly status?: number; readonly error?: string };

export async function acquireUsageLease(options: {
    relayUrl: string;
    vaultId: string;
    accountSigningSecret: Uint8Array;
    refreshId: string;
    leaseId: string;
    fetch?: typeof fetch;
    now?: number;
    crypto?: VaultCrypto;
}): Promise<UsageLeaseAcquireResult> {
    const crypto = options.crypto ?? appVaultCrypto();
    const at = options.now ?? Date.now();
    const fetcher = options.fetch ?? fetch;
    let response: Response;
    try {
        response = await fetcher(`${options.relayUrl.replace(/\/+$/, '')}/oauth/refresh/lease`, {
            method: 'POST',
            headers: signedLeaseHeaders(
                usageRefreshLeaseAcquireMessage({
                    vaultId: options.vaultId,
                    refreshId: options.refreshId,
                    leaseId: options.leaseId,
                    at,
                }),
                options.accountSigningSecret,
                at,
                crypto,
            ),
            body: JSON.stringify({
                vaultId: options.vaultId,
                provider: USAGE_REFRESH_LEASE_PROVIDER,
                refreshId: options.refreshId,
                leaseId: options.leaseId,
            }),
        });
    } catch (error) {
        return { kind: 'failed', error: error instanceof Error ? error.message : String(error) };
    }
    if (response.status === 200) {
        try {
            const body = await response.json() as { expiresAt?: unknown };
            if (typeof body.expiresAt === 'number' && Number.isFinite(body.expiresAt)) {
                return { kind: 'granted', expiresAt: body.expiresAt };
            }
        } catch { /* fall through */ }
        return { kind: 'failed', status: response.status, error: 'invalid lease response' };
    }
    if (response.status === 409) {
        try {
            const body = await response.json() as { expiresAt?: unknown };
            return {
                kind: 'held',
                ...(typeof body.expiresAt === 'number' && Number.isFinite(body.expiresAt)
                    ? { expiresAt: body.expiresAt }
                    : {}),
            };
        } catch {
            return { kind: 'held' };
        }
    }
    if (response.status === 400 || response.status === 404) return { kind: 'unsupported' };
    if (response.status === 401 || response.status === 403) return { kind: 'unauthorized' };
    return { kind: 'failed', status: response.status, error: `Relay answered ${response.status}` };
}

export async function releaseUsageLease(options: {
    relayUrl: string;
    vaultId: string;
    accountSigningSecret: Uint8Array;
    refreshId: string;
    leaseId: string;
    fetch?: typeof fetch;
    now?: number;
    crypto?: VaultCrypto;
}): Promise<boolean> {
    const crypto = options.crypto ?? appVaultCrypto();
    const at = options.now ?? Date.now();
    const fetcher = options.fetch ?? fetch;
    try {
        const response = await fetcher(`${options.relayUrl.replace(/\/+$/, '')}/oauth/refresh/release`, {
            method: 'POST',
            headers: signedLeaseHeaders(
                usageRefreshLeaseReleaseMessage({
                    vaultId: options.vaultId,
                    refreshId: options.refreshId,
                    leaseId: options.leaseId,
                    at,
                }),
                options.accountSigningSecret,
                at,
                crypto,
            ),
            body: JSON.stringify({
                vaultId: options.vaultId,
                provider: USAGE_REFRESH_LEASE_PROVIDER,
                refreshId: options.refreshId,
                leaseId: options.leaseId,
            }),
        });
        if (!response.ok) return false;
        const body = await response.json() as { released?: unknown };
        return body.released === true;
    } catch {
        return false;
    }
}
