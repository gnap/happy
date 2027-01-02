/**
 * Shared, versioned provider-usage document on the relay.
 *
 * Provider usage is one account-scoped account-auth document (namespace `usage`), encrypted with
 * a random DEK wrapped to the account and every verified daemon vault key. Each daemon pulls the
 * full document, seeds its in-memory cache, and only the daemon that wins the per-profile relay
 * lease probes and writes a new CAS version. A daemon that recently used a profile is preferred:
 * it starts refreshing immediately, and other daemons wait for it while its `lastUsedAt` is fresh.
 */
import { createHash, randomBytes } from 'node:crypto';
import nacl from 'tweetnacl';
import {
    AccountAuthError,
    accountAuthDaemonProof,
    buildAccountAuthRelayContext,
    decryptAccountAuthDocument,
    fetchAccountAuthDocument,
    parseAccountAuthDocument,
    sealAccountAuthDocument,
    writeAccountAuthDocument,
    type AccountAuthDocument,
    type AccountAuthEnvelope,
    type AccountAuthRelayContext,
    type AccountAuthWrap,
} from '@/auth/accountAuthDocument';
import { libsodiumEncryptForPublicKey } from '@/api/encryption';
import { deriveRelayIdentity } from '@/daemon/relay/identity';
import { loadOrCreateVaultKeyPair, type VaultKeyPair } from '@/daemon/profileVault';
import {
    getProviderUsage,
    mergeProviderUsageEntries,
    peekCachedProviderUsage,
    providerProfileSignature,
    peekUsableProviderUsage,
    seedProviderUsageEntry,
    type ProviderUsageContext,
    type ProviderUsageEntry,
    type ProviderUsageProfile,
} from './providerUsage';

export const USAGE_RELAY_ACCOUNT_ID = 'provider-usage';
export const PROVIDER_USAGE_RELAY_FRESH_MS = 55_000;
export const PROVIDER_USAGE_RELAY_FAILURE_RETRY_MS = 15_000;
export const USAGE_RECENT_WINDOW_MS = 10 * 60_000;
const PRIORITY_GRACE_MS = 2_500;
const LEASE_POLL_MS = 500;
const DEFAULT_WAIT_MS = 20_000;
const REFRESH_LEASE_PROVIDER = 'usage';
const REFRESH_LEASE_ACQUIRE_PREFIX = 'happy-refresh-lease-v1.acquire';
const REFRESH_LEASE_RELEASE_PREFIX = 'happy-refresh-lease-v1.release';
const RELAY_FETCH_TIMEOUT_MS = 10_000;

export type ProviderUsageRelayProfileRecord = {
    signature: string;
    entry?: ProviderUsageEntry;
    ownerMachineId?: string;
    ownerTag?: string;
    /** When the reading was captured; a cache-served probe can carry an older one. */
    refreshedAt?: number;
    /**
     * When a lease holder last checked this profile. Freshness is judged by this, not by
     * `refreshedAt`: a probe answered from the daemon's cache keeps the capture time, and
     * judging by that alone makes every reader see it stale and re-elect at once.
     */
    checkedAt?: number;
    attemptedAt?: number;
    lastUsedTag?: string;
    lastUsedAt?: number;
};

export type ProviderUsageRelayPayload = {
    accountId: string;
    schema: 1;
    updatedAt: number;
    profiles: Record<string, ProviderUsageRelayProfileRecord>;
};

function isRecord(value: unknown): value is Record<string, unknown> {
    return !!value && typeof value === 'object' && !Array.isArray(value);
}

function isFiniteNumber(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
}

function parseProviderUsageEntry(value: unknown): ProviderUsageEntry | null {
    if (!isRecord(value)) return null;
    if (typeof value.providerId !== 'string' || value.providerId.length === 0) return null;
    if (value.harness !== 'claude' && value.harness !== 'codex' && value.harness !== 'agy' && value.harness !== 'grok') return null;
    if (!Array.isArray(value.windows) || !isFiniteNumber(value.refreshedAt)) return null;
    if (value.profileId !== undefined && typeof value.profileId !== 'string') return null;
    if (value.planName !== undefined && typeof value.planName !== 'string') return null;
    if (value.accountName !== undefined && typeof value.accountName !== 'string') return null;
    if (value.exhausted !== undefined && typeof value.exhausted !== 'boolean') return null;
    if (value.credits !== undefined) {
        if (!isRecord(value.credits) || typeof value.credits.hasCredits !== 'boolean' || typeof value.credits.unlimited !== 'boolean') return null;
    }
    for (const window of value.windows) {
        if (!isRecord(window) || typeof window.id !== 'string' || typeof window.kind !== 'string' || !isFiniteNumber(window.usedPercent)) {
            return null;
        }
    }
    return value as unknown as ProviderUsageEntry;
}

export function isProviderUsageRelayPayload(value: unknown): value is ProviderUsageRelayPayload {
    if (!isRecord(value) || value.schema !== 1 || typeof value.accountId !== 'string'
        || !isFiniteNumber(value.updatedAt) || !isRecord(value.profiles)) {
        return false;
    }
    for (const raw of Object.values(value.profiles)) {
        if (!isRecord(raw) || typeof raw.signature !== 'string') return false;
        if (raw.entry !== undefined && !parseProviderUsageEntry(raw.entry)) return false;
        for (const key of ['ownerMachineId', 'ownerTag', 'lastUsedTag'] as const) {
            if (raw[key] !== undefined && typeof raw[key] !== 'string') return false;
        }
        for (const key of ['refreshedAt', 'checkedAt', 'attemptedAt', 'lastUsedAt'] as const) {
            if (raw[key] !== undefined && !isFiniteNumber(raw[key])) return false;
        }
    }
    return true;
}

function b64(bytes: Uint8Array): string {
    return Buffer.from(bytes).toString('base64');
}

function unb64(text: string): Uint8Array {
    return new Uint8Array(Buffer.from(text, 'base64'));
}

function sha256Hex(input: string): string {
    return createHash('sha256').update(input).digest('hex');
}

/**
 * This daemon's lease id for one refresh: stable across restarts, secret to this machine.
 * The relay re-grants a lease to the id that holds it, so a daemon that died holding a lease
 * (crash, SIGKILL, restart) takes it straight back instead of waiting out the TTL; other
 * daemons cannot derive it.
 */
export function usageLeaseIdFor(ctx: Pick<UsageRelayContext, 'providerContext'>, refreshId: string): string {
    const machineKey = ctx.providerContext.machineKey;
    const secret = machineKey ? Buffer.from(machineKey).toString('base64') : '';
    return sha256Hex(`happy-usage-lease-v1\n${secret}\n${refreshId}`).slice(0, 32);
}

export type UsageRelayContext = AccountAuthRelayContext & {
    machineId: string;
    accountContentPublicKey: Uint8Array;
    providerContext: ProviderUsageContext;
    fetcher: typeof fetch;
    getMachineKeys: () => Record<string, string>;
};

export function buildUsageRelayContext(options: {
    providerContext: ProviderUsageContext;
    machineId?: string;
    getMachineKeys: () => Record<string, string>;
    fetcher?: typeof fetch;
}): UsageRelayContext | null {
    const ctx = options.providerContext;
    if (!ctx.relayUrl || !ctx.machineKey || !ctx.accountSigningPublicKey || !ctx.accountContentPublicKey) return null;
    const auth = buildAccountAuthRelayContext({
        namespace: 'usage',
        accountId: USAGE_RELAY_ACCOUNT_ID,
        happyHomeDir: ctx.happyHomeDir,
        relayUrl: ctx.relayUrl,
        machineKey: ctx.machineKey,
        accountSigningPublicKey: ctx.accountSigningPublicKey,
    });
    if (!auth) return null;
    return {
        ...auth,
        machineId: ctx.machineId ?? auth.machineTag,
        accountContentPublicKey: ctx.accountContentPublicKey,
        providerContext: ctx,
        fetcher: options.fetcher ?? fetch,
        getMachineKeys: options.getMachineKeys,
    };
}

function wrapBox(dek: Uint8Array, publicKey: Uint8Array): string {
    return b64(libsodiumEncryptForPublicKey(dek, publicKey));
}

function buildWraps(
    ctx: UsageRelayContext,
    dek: Uint8Array,
    existing: readonly AccountAuthWrap[],
): AccountAuthWrap[] {
    const wraps = new Map<string, AccountAuthWrap>();
    for (const wrap of existing) {
        wraps.set(`${wrap.kind}:${wrap.recipient}`, wrap);
    }
    const ensureDaemon = (tag: string, vaultPublicKey: string) => {
        if (!tag || !vaultPublicKey) return;
        if (wraps.has(`daemon:${tag}`)) return;
        let pub: Uint8Array;
        try {
            pub = unb64(vaultPublicKey);
        } catch {
            return;
        }
        if (pub.length !== nacl.box.publicKeyLength) return;
        wraps.set(`daemon:${tag}`, { recipient: tag, kind: 'daemon', box: wrapBox(dek, pub) });
    };
    ensureDaemon(ctx.machineTag, b64(ctx.keyPair.publicKey));
    for (const [tag, vaultPublicKey] of Object.entries(ctx.getMachineKeys())) {
        ensureDaemon(tag, vaultPublicKey);
    }
    if (!wraps.has('account:account')) {
        wraps.set('account:account', {
            recipient: 'account',
            kind: 'account',
            box: wrapBox(dek, ctx.accountContentPublicKey),
        });
    }
    return [...wraps.values()];
}

export type FetchedUsageDocument = {
    doc: AccountAuthDocument;
    payload: ProviderUsageRelayPayload;
    dek: Uint8Array;
};

export async function fetchUsageRelayDocument(ctx: UsageRelayContext, now = Date.now()): Promise<FetchedUsageDocument | null> {
    try {
        const doc = await fetchAccountAuthDocument(ctx, ctx.fetcher, now);
        if (!doc) return null;
        const { dek, payload } = decryptAccountAuthDocument(doc, USAGE_RELAY_ACCOUNT_ID, ctx, isProviderUsageRelayPayload);
        return { doc, payload, dek };
    } catch (error) {
        if (error instanceof AccountAuthError) {
            // No wrap for this machine / not a recipient yet / corrupt: treat as unavailable;
            // the App or another daemon adds the wrap on its next write.
            return null;
        }
        throw error;
    }
}

function samePayload(a: ProviderUsageRelayPayload, b: ProviderUsageRelayPayload): boolean {
    return JSON.stringify(a) === JSON.stringify(b);
}

async function createUsageDocument(
    ctx: UsageRelayContext,
    payload: ProviderUsageRelayPayload,
    now: number,
): Promise<{ ok: true; version: number; payload: ProviderUsageRelayPayload } | { ok: false; current: FetchedUsageDocument | null }> {
    const dek = new Uint8Array(randomBytes(32));
    const nonce = new Uint8Array(randomBytes(nacl.secretbox.nonceLength));
    const ciphertext = nacl.secretbox(new TextEncoder().encode(JSON.stringify(payload)), nonce, dek);
    const envelope: AccountAuthEnvelope = {
        schema: 1,
        vaultId: ctx.vaultId,
        docId: ctx.docId,
        version: 1,
        keyEpoch: randomBytes(16).toString('hex'),
        nonce: b64(nonce),
        ciphertext: b64(ciphertext),
        wraps: buildWraps(ctx, dek, []),
        updatedAt: now,
    };
    let result: Awaited<ReturnType<typeof writeAccountAuthDocument>>;
    try {
        result = await writeAccountAuthDocument(ctx, ctx.fetcher, 0, envelope, now);
    } catch (error) {
        if (error instanceof AccountAuthError) return { ok: false, current: null };
        throw error;
    }
    if (result.ok) return { ok: true, version: result.version, payload };
    return {
        ok: false,
        current: result.current ? await openFetched(ctx, result.current) : null,
    };
}

async function openFetched(ctx: UsageRelayContext, doc: AccountAuthDocument): Promise<FetchedUsageDocument | null> {
    try {
        const { dek, payload } = decryptAccountAuthDocument(doc, USAGE_RELAY_ACCOUNT_ID, ctx, isProviderUsageRelayPayload);
        return { doc, payload, dek };
    } catch {
        return null;
    }
}

/**
 * Apply `update` to the latest relay document under the CAS loop. `update` may return the same
 * payload to skip writing. Missing wraps are added on every write.
 */
async function updateUsageRelayDocument(
    ctx: UsageRelayContext,
    update: (payload: ProviderUsageRelayPayload, now: number) => ProviderUsageRelayPayload | null,
    now = Date.now(),
): Promise<ProviderUsageRelayPayload | null> {
    let current = await fetchUsageRelayDocument(ctx, now);
    for (let attempt = 0; attempt < 5; attempt += 1) {
        const basePayload: ProviderUsageRelayPayload = current?.payload ?? {
            accountId: USAGE_RELAY_ACCOUNT_ID,
            schema: 1,
            updatedAt: now,
            profiles: {},
        };
        const next = update(basePayload, now);
        if (!next) return basePayload;
        if (current && samePayload(next, basePayload)) {
            const missingWrap = next && !current.doc.envelope.wraps.some((wrap) => wrap.kind === 'daemon' && wrap.recipient === ctx.machineTag);
            if (!missingWrap) return basePayload;
        }
        if (!current) {
            const created = await createUsageDocument(ctx, next, now);
            if (created.ok) return created.payload;
            current = created.current;
            continue;
        }
        const wraps = buildWraps(ctx, current.dek, current.doc.envelope.wraps);
        const envelope = sealAccountAuthDocument(
            { ...current.doc.envelope, wraps },
            next,
            current.dek,
            now,
        );
        let result: Awaited<ReturnType<typeof writeAccountAuthDocument>>;
        try {
            result = await writeAccountAuthDocument(ctx, ctx.fetcher, current.doc.version, envelope, now);
        } catch (error) {
            if (error instanceof AccountAuthError) return null;
            throw error;
        }
        if (result.ok) return next;
        current = result.current ? await openFetched(ctx, result.current) : null;
        if (!current) {
            current = await fetchUsageRelayDocument(ctx, now).catch(() => null);
        }
    }
    return current?.payload ?? null;
}

function mergeRecord(
    previous: ProviderUsageRelayProfileRecord | undefined,
    next: ProviderUsageRelayProfileRecord,
): ProviderUsageRelayProfileRecord {
    if (!previous) return next;
    // A parsed reading only adds or updates windows; a partial one (for example a failed
    // rate-limit read that still returned daily tokens) must not erase known windows.
    const sameSignature = previous.signature === next.signature;
    const entry = next.entry !== undefined
        ? (sameSignature && previous.entry !== undefined
            ? mergeProviderUsageEntries(previous.entry, next.entry)
            : next.entry)
        : (sameSignature ? previous.entry : undefined);
    const merged: ProviderUsageRelayProfileRecord = {
        ...previous,
        ...next,
        signature: next.signature,
    };
    if (entry !== undefined) merged.entry = entry;
    else delete merged.entry;
    // Keep the freshest last-used hint from both sides.
    const previousUsed = previous.lastUsedAt ?? -1;
    const nextUsed = next.lastUsedAt ?? -1;
    if (previousUsed > nextUsed) {
        merged.lastUsedTag = previous.lastUsedTag;
        merged.lastUsedAt = previous.lastUsedAt;
    }
    return merged;
}

function recordIsFresh(
    record: ProviderUsageRelayProfileRecord | undefined,
    signature: string,
    now: number,
): boolean {
    if (!record || record.signature !== signature) return false;
    const checked = Math.max(record.refreshedAt ?? -Infinity, record.checkedAt ?? -Infinity);
    if (record.entry && now - checked < PROVIDER_USAGE_RELAY_FRESH_MS) {
        return true;
    }
    if (!record.entry && typeof record.attemptedAt === 'number' && now - record.attemptedAt < PROVIDER_USAGE_RELAY_FAILURE_RETRY_MS) {
        return true;
    }
    return false;
}

function profileNeedsRefresh(
    record: ProviderUsageRelayProfileRecord | undefined,
    signature: string,
    now: number,
): boolean {
    return !recordIsFresh(record, signature, now);
}

function leaseAcquireMessage(vaultId: string, refreshId: string, leaseId: string, at: number): string {
    return [REFRESH_LEASE_ACQUIRE_PREFIX, vaultId, REFRESH_LEASE_PROVIDER, refreshId, leaseId, String(at)].join('\n');
}

function leaseReleaseMessage(vaultId: string, refreshId: string, leaseId: string, at: number): string {
    return [REFRESH_LEASE_RELEASE_PREFIX, vaultId, REFRESH_LEASE_PROVIDER, refreshId, leaseId, String(at)].join('\n');
}

function leaseHeaders(ctx: UsageRelayContext, message: string, at: number): Record<string, string> {
    const signature = nacl.sign.detached(new TextEncoder().encode(message), ctx.relayIdentity.secretKey);
    return {
        'content-type': 'application/json',
        'x-happy-daemon-pub': b64(ctx.relayIdentity.publicKey),
        'x-happy-daemon-at': String(at),
        'x-happy-daemon-sig': b64(signature),
    };
}

async function acquireUsageLease(
    ctx: UsageRelayContext,
    refreshId: string,
    leaseId: string,
    now: number,
): Promise<'granted' | 'held' | 'unsupported' | 'failed'> {
    const message = leaseAcquireMessage(ctx.vaultId, refreshId, leaseId, now);
    try {
        const response = await ctx.fetcher(`${ctx.relayUrl}/oauth/refresh/lease`, {
            method: 'POST',
            headers: leaseHeaders(ctx, message, now),
            body: JSON.stringify({
                vaultId: ctx.vaultId,
                provider: REFRESH_LEASE_PROVIDER,
                refreshId,
                leaseId,
            }),
            signal: AbortSignal.timeout(RELAY_FETCH_TIMEOUT_MS),
        });
        if (response.status === 200) return 'granted';
        if (response.status === 409) return 'held';
        if (response.status === 404) return 'unsupported';
        return 'failed';
    } catch {
        return 'failed';
    }
}

async function releaseUsageLease(
    ctx: UsageRelayContext,
    refreshId: string,
    leaseId: string,
    now: number,
): Promise<void> {
    const message = leaseReleaseMessage(ctx.vaultId, refreshId, leaseId, now);
    try {
        await ctx.fetcher(`${ctx.relayUrl}/oauth/refresh/release`, {
            method: 'POST',
            headers: leaseHeaders(ctx, message, now),
            body: JSON.stringify({
                vaultId: ctx.vaultId,
                provider: REFRESH_LEASE_PROVIDER,
                refreshId,
                leaseId,
            }),
            signal: AbortSignal.timeout(RELAY_FETCH_TIMEOUT_MS),
        });
    } catch {
        /* the lease expires on its own */
    }
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

function seedFromPayload(
    ctx: UsageRelayContext,
    payload: ProviderUsageRelayPayload,
    profiles: readonly ProviderUsageProfile[],
    now: number,
): void {
    for (const profile of profiles) {
        const record = payload.profiles[profile.profileId];
        if (!record?.entry || record.signature !== providerProfileSignature(profile)) continue;
        // Seed with the record's own check time, fresh or not: a reading a few minutes old is
        // still a known reading (the cache drops it once stale), and a failed probe after a
        // restart must not turn it into "unknown".
        const checkedAt = Math.max(record.refreshedAt ?? -Infinity, record.checkedAt ?? -Infinity);
        if (!Number.isFinite(checkedAt)) continue;
        seedProviderUsageEntry(profile, ctx.providerContext, record.entry, Math.min(checkedAt, now));
    }
}

export type UsageRelayManager = {
    /** Pull the relay document and seed fresh readings into the local cache. */
    syncFromRelay(): Promise<ProviderUsageRelayPayload | null>;
    /** Make the relay document fresh for these profiles, probing only when this daemon wins. */
    ensureFresh(profiles: readonly ProviderUsageProfile[], options?: { waitMs?: number }): Promise<void>;
    /**
     * Make every profile selectable as soon as possible: seed from the relay, wait only for
     * profiles with neither a recent reading nor a recent attempt, and refresh the rest in the
     * background. For ranking, where a reading a few minutes old is good enough and a minute of
     * probing is not.
     */
    ensureUsable(profiles: readonly ProviderUsageProfile[], options?: { waitMs?: number }): Promise<void>;
    /** Note that a profile is in use here; refreshes it and marks this daemon as its recent user. */
    noteProfileUsed(profileId: string): void;
    /** Push a live observation from a local session into the shared document. */
    observeLive(profileId: string): void;
    start(): void;
    stop(): void;
};

export function createProviderUsageRelayManager(options: {
    context: ProviderUsageContext;
    getProfiles: () => readonly ProviderUsageProfile[];
    getMachineKeys: () => Record<string, string>;
    fetcher?: typeof fetch;
    now?: () => number;
    log?: (message: string) => void;
}): UsageRelayManager {
    const now = options.now ?? Date.now;
    const log = options.log ?? (() => {});
    const relayCtx = () => buildUsageRelayContext({
        providerContext: options.context,
        getMachineKeys: options.getMachineKeys,
        ...(options.fetcher ? { fetcher: options.fetcher } : {}),
    });
    const lastUsed = new Map<string, number>();
    const pushedUsed = new Map<string, number>();
    const pushTimers = new Map<string, ReturnType<typeof setTimeout>>();
    const refreshTimers = new Map<string, ReturnType<typeof setTimeout>>();
    const ensureInFlight = new Map<string, Promise<void>>();
    let timer: ReturnType<typeof setInterval> | null = null;

    const profileById = (profileId: string): ProviderUsageProfile | null =>
        options.getProfiles().find((profile) => profile.profileId === profileId) ?? null;

    const pushLastUsed = async (profileId: string): Promise<void> => {
        const ctx = relayCtx();
        if (!ctx) return;
        const usedAt = lastUsed.get(profileId);
        if (!usedAt) return;
        const profile = profileById(profileId);
        if (!profile) return;
        const signature = providerProfileSignature(profile);
        await updateUsageRelayDocument(ctx, (payload, at) => {
            const previous = payload.profiles[profileId];
            if (previous && previous.signature === signature && (previous.lastUsedAt ?? -1) >= usedAt) return null;
            return {
                ...payload,
                updatedAt: at,
                profiles: {
                    ...payload.profiles,
                    [profileId]: mergeRecord(previous, {
                        signature,
                        lastUsedTag: ctx.machineTag,
                        lastUsedAt: usedAt,
                    }),
                },
            };
        }, now()).catch((error) => {
            if (error instanceof AccountAuthError) return;
            log(`push last-used failed for ${profileId.slice(0, 8)}: ${error instanceof Error ? error.message : String(error)}`);
        });
    };

    const pushLiveEntry = async (profileId: string): Promise<void> => {
        const ctx = relayCtx();
        if (!ctx) return;
        const profile = profileById(profileId);
        if (!profile) return;
        const entry = peekCachedProviderUsage(profileId);
        if (!entry || entry.harness !== profile.harness) return;
        const signature = providerProfileSignature(profile);
        const usedAt = lastUsed.get(profileId);
        await updateUsageRelayDocument(ctx, (payload, at) => {
            const previous = payload.profiles[profileId];
            if (previous && previous.signature === signature
                && (previous.refreshedAt ?? -1) >= entry.refreshedAt
                && usedAt === undefined) {
                return null;
            }
            const nextRecord = mergeRecord(previous, {
                signature,
                entry,
                ownerMachineId: ctx.machineId,
                ownerTag: ctx.machineTag,
                refreshedAt: entry.refreshedAt,
                ...(usedAt !== undefined ? { lastUsedTag: ctx.machineTag, lastUsedAt: usedAt } : {}),
            });
            return { ...payload, updatedAt: at, profiles: { ...payload.profiles, [profileId]: nextRecord } };
        }, now()).catch((error) => {
            if (error instanceof AccountAuthError) return;
            log(`push live usage failed for ${profileId.slice(0, 8)}: ${error instanceof Error ? error.message : String(error)}`);
        });
    };

    /** Resolves once `promise` settles or `ms` elapses, whichever is first. */
    const waitAtMost = async (ms: number, promise: Promise<unknown>): Promise<void> => {
        if (ms <= 0) return;
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            await Promise.race([
                promise.catch(() => undefined),
                new Promise<void>((resolve) => {
                    timer = setTimeout(resolve, ms);
                    timer.unref?.();
                }),
            ]);
        } finally {
            if (timer) clearTimeout(timer);
        }
    };

    /**
     * Start (or join) one profile's refresh: read the relay, take the lease, probe, write.
     * Deduplicated per profile; a caller never starts a second probe while one is in flight.
     * Never rejects, so a timed-out caller can leave it running in the background.
     */
    const refreshProfile = (profile: ProviderUsageProfile, leaseWaitMs: number): Promise<void> => {
        const existing = ensureInFlight.get(profile.profileId);
        if (existing) return existing;
        let task!: Promise<void>;
        task = (async () => {
            const ctx = relayCtx();
            if (!ctx) return;
            const signature = providerProfileSignature(profile);
            let fetched = await fetchUsageRelayDocument(ctx, now());
            const atStart = now();
            if (fetched && recordIsFresh(fetched.payload.profiles[profile.profileId], signature, atStart)) {
                seedFromPayload(ctx, fetched.payload, [profile], atStart);
                return;
            }
            // Prefer the daemon that recently used this profile: give it a short head start
            // before competing for the lease.
            const record = fetched?.payload.profiles[profile.profileId];
            const recentOther = record?.lastUsedTag
                && record.lastUsedTag !== ctx.machineTag
                && typeof record.lastUsedAt === 'number'
                && atStart - record.lastUsedAt < USAGE_RECENT_WINDOW_MS;
            if (recentOther) {
                const graceEnd = atStart + PRIORITY_GRACE_MS;
                while (now() < graceEnd) {
                    await sleep(LEASE_POLL_MS);
                    fetched = await fetchUsageRelayDocument(ctx, now()).catch(() => fetched);
                    if (fetched && recordIsFresh(fetched.payload.profiles[profile.profileId], signature, now())) {
                        seedFromPayload(ctx, fetched.payload, [profile], now());
                        return;
                    }
                }
            }
            const refreshId = sha256Hex(`happy-usage-refresh-v1\n${ctx.vaultId}\n${profile.profileId}\n${signature}`);
            const leaseId = usageLeaseIdFor(ctx, refreshId);
            const deadline = now() + leaseWaitMs;
            let lease: 'granted' | 'held' | 'unsupported' | 'failed' = 'held';
            while (now() < deadline) {
                lease = await acquireUsageLease(ctx, refreshId, leaseId, now());
                if (lease !== 'held') break;
                await sleep(LEASE_POLL_MS);
                fetched = await fetchUsageRelayDocument(ctx, now()).catch(() => fetched);
                if (fetched && recordIsFresh(fetched.payload.profiles[profile.profileId], signature, now())) {
                    seedFromPayload(ctx, fetched.payload, [profile], now());
                    return;
                }
            }
            if (lease === 'held') {
                // Another daemon is still probing; use whatever the document now holds.
                fetched = await fetchUsageRelayDocument(ctx, now()).catch(() => fetched);
                if (fetched) seedFromPayload(ctx, fetched.payload, [profile], now());
                return;
            }
            if (lease !== 'granted') {
                // Relay lease unavailable: keep the local probe path so Smart Profile still works.
                const response = await getProviderUsage({ profiles: [profile] }, options.context).catch(() => null);
                const entry = response?.providers.find((candidate) => candidate.profileId === profile.profileId && candidate.harness === profile.harness);
                if (entry) seedProviderUsageEntry(profile, options.context, entry);
                return;
            }
            try {
                // Re-read under the lease so the write is based on the latest version.
                fetched = await fetchUsageRelayDocument(ctx, now());
                const response = await getProviderUsage({ profiles: [profile] }, options.context);
                const entry = response.providers.find((candidate) => candidate.profileId === profile.profileId && candidate.harness === profile.harness);
                const usedAt = lastUsed.get(profile.profileId);
                await updateUsageRelayDocument(ctx, (payload, at) => {
                    const previous = payload.profiles[profile.profileId];
                    const nextRecord = mergeRecord(previous, {
                        signature,
                        ...(entry
                            ? { entry, refreshedAt: entry.refreshedAt }
                            : previous && previous.signature === signature && previous.entry
                                ? { refreshedAt: previous.refreshedAt }
                                : { attemptedAt: at }),
                        ownerMachineId: ctx.machineId,
                        ownerTag: ctx.machineTag,
                        ...(entry ? { checkedAt: at } : { attemptedAt: at }),
                        ...(usedAt !== undefined ? { lastUsedTag: ctx.machineTag, lastUsedAt: usedAt } : {}),
                    });
                    return { ...payload, updatedAt: at, profiles: { ...payload.profiles, [profile.profileId]: nextRecord } };
                }, now());
                if (entry) seedProviderUsageEntry(profile, options.context, entry);
                log(`refreshed ${profile.harness}:${profile.profileId.slice(0, 8)} ${entry ? `windows=${entry.windows.length}` : 'failed'}`);
            } finally {
                await releaseUsageLease(ctx, refreshId, leaseId, now());
            }
        })().catch((error) => {
            log(`refresh ${profile.harness}:${profile.profileId.slice(0, 8)} failed: ${error instanceof Error ? error.message : String(error)}`);
        }).finally(() => {
            if (ensureInFlight.get(profile.profileId) === task) ensureInFlight.delete(profile.profileId);
        });
        ensureInFlight.set(profile.profileId, task);
        return task;
    };

    /**
     * Make these profiles fresh. Profiles needing a probe are refreshed in parallel (the probe
     * layer caps how many run at once) and this resolves when they settle. Callers that must not
     * wait for a slow probe race this against their own budget; the refresh keeps running.
     */
    const ensureFresh = async (
        profiles: readonly ProviderUsageProfile[],
        ensureOptions: { waitMs?: number } = {},
    ): Promise<void> => {
        const ctx = relayCtx();
        if (!ctx || profiles.length === 0) return;
        const current = await fetchUsageRelayDocument(ctx, now()).catch(() => null);
        if (current) seedFromPayload(ctx, current.payload, profiles, now());
        const waitMs = ensureOptions.waitMs ?? DEFAULT_WAIT_MS;
        const tasks: Promise<void>[] = [];
        for (const profile of profiles) {
            const signature = providerProfileSignature(profile);
            const record = current?.payload.profiles[profile.profileId];
            if (record && recordIsFresh(record, signature, now())) {
                seedFromPayload(ctx, current!.payload, [profile], now());
                continue;
            }
            tasks.push(refreshProfile(profile, waitMs));
        }
        await Promise.allSettled(tasks);
    };

    const ensureUsable = async (
        profiles: readonly ProviderUsageProfile[],
        ensureOptions: { waitMs?: number } = {},
    ): Promise<void> => {
        const ctx = relayCtx();
        if (!ctx || profiles.length === 0) return;
        const current = await fetchUsageRelayDocument(ctx, now()).catch(() => null);
        if (current) seedFromPayload(ctx, current.payload, profiles, now());
        const at = now();
        // A member with a recent reading can be ranked now; everything is refreshed in the
        // background so the caller is not held up by a slow probe.
        if (profiles.some((profile) => peekUsableProviderUsage(profile.profileId) !== null)) {
            void ensureFresh(profiles, ensureOptions).catch((error) => {
                log(`background refresh failed: ${error instanceof Error ? error.message : String(error)}`);
            });
            return;
        }
        // Nothing usable yet. Waiting only helps a member that has not been tried recently: a
        // recent attempt without a reading (no usage endpoint, probe just failed) would only
        // make the caller wait for "unknown". Those are retried in the background.
        const recentlyAttempted = (profile: ProviderUsageProfile): boolean => {
            const record = current?.payload.profiles[profile.profileId];
            return !!record
                && record.signature === providerProfileSignature(profile)
                && typeof record.attemptedAt === 'number'
                && at - record.attemptedAt < USAGE_RECENT_WINDOW_MS;
        };
        const waitable = profiles.filter((profile) => !recentlyAttempted(profile));
        const rest = profiles.filter((profile) => recentlyAttempted(profile));
        if (rest.length > 0) {
            void ensureFresh(rest, ensureOptions).catch((error) => {
                log(`background refresh failed: ${error instanceof Error ? error.message : String(error)}`);
            });
        }
        if (waitable.length > 0) {
            const waitMs = ensureOptions.waitMs ?? DEFAULT_WAIT_MS;
            const pending = ensureFresh(waitable, { waitMs }).catch((error) => {
                log(`usage wait failed: ${error instanceof Error ? error.message : String(error)}`);
            });
            await waitAtMost(waitMs, pending);
        }
    };

    return {
        async syncFromRelay() {
            const ctx = relayCtx();
            if (!ctx) return null;
            const fetched = await fetchUsageRelayDocument(ctx, now());
            if (!fetched) return null;
            seedFromPayload(ctx, fetched.payload, options.getProfiles(), now());
            return fetched.payload;
        },
        ensureFresh,
        ensureUsable,
        noteProfileUsed(profileId: string) {
            const at = now();
            lastUsed.set(profileId, at);
            if (refreshTimers.has(profileId)) return;
            const timerId = setTimeout(() => {
                refreshTimers.delete(profileId);
                const lastPush = pushedUsed.get(profileId) ?? 0;
                if (at - lastPush >= 5_000) {
                    pushedUsed.set(profileId, at);
                    void pushLastUsed(profileId);
                }
                const profile = profileById(profileId);
                if (profile) void refreshProfile(profile, DEFAULT_WAIT_MS).catch(() => undefined);
            }, 300);
            timerId.unref?.();
            refreshTimers.set(profileId, timerId);
        },
        observeLive(profileId: string) {
            lastUsed.set(profileId, now());
            if (pushTimers.has(profileId)) return;
            const timerId = setTimeout(() => {
                pushTimers.delete(profileId);
                void pushLiveEntry(profileId);
            }, 1_500);
            timerId.unref?.();
            pushTimers.set(profileId, timerId);
        },
        start() {
            if (timer) return;
            let loopRunning = false;
            timer = setInterval(() => {
                if (loopRunning) return;
                loopRunning = true;
                void (async () => {
                    const payload = await this.syncFromRelay().catch(() => null);
                    if (!payload) return;
                    const at = now();
                    const recentlyUsed = options.getProfiles().filter((profile) => {
                        const usedAt = lastUsed.get(profile.profileId)
                            ?? payload.profiles[profile.profileId]?.lastUsedAt;
                        if (usedAt === undefined || at - usedAt >= USAGE_RECENT_WINDOW_MS) return false;
                        const record = payload.profiles[profile.profileId];
                        const owner = record?.lastUsedTag;
                        return owner === undefined || owner === relayCtx()?.machineTag;
                    });
                    await Promise.allSettled(recentlyUsed
                        .filter((profile) => profileNeedsRefresh(payload.profiles[profile.profileId], providerProfileSignature(profile), at))
                        .map((profile) => refreshProfile(profile, 5_000)));
                })().catch(() => undefined).finally(() => { loopRunning = false; });
            }, 30_000);
            timer.unref?.();
        },
        stop() {
            if (timer) clearInterval(timer);
            timer = null;
            for (const pending of pushTimers.values()) clearTimeout(pending);
            for (const pending of refreshTimers.values()) clearTimeout(pending);
            pushTimers.clear();
            refreshTimers.clear();
        },
    };
}
