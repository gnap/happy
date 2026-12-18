/**
 * App-side encrypted account documents: local replica, pending offline queue, and Relay KV sync.
 *
 * Every document is one opaque key under the account's vaultId. The local replica stores only the
 * signed encrypted envelopes; plaintext exists in memory after decryption. Writes land in the local
 * replica and a pending slot first, then publish to Relay with CAS. A conflict rebases the pending
 * payload onto the verified remote snapshot using the document's merge policy, and an offline write
 * stays queued until a refresh, a relay nudge, or the next mutation flushes it.
 */
import { loadAccountDocument, saveAccountDocument } from './persistence';
import { appVaultCrypto, vaultIdForPublicKey, type VaultCrypto } from './profileVault';
import {
    accountSecretBytes,
    accountSigningKey,
    fetchRelayKvSnapshot,
    opaqueRelayKvKey,
    openRelayKvDocument,
    publishRelayKvSnapshot,
    sealRelayKvDocument,
    verifyRelayKvSnapshot,
    type RelayKvSnapshot,
} from './relayKv';

export type AccountDocumentContext = {
    readonly vaultId: string;
    /** Opaque relay key derived from the account secret and the logical document key. */
    readonly key: string;
    readonly logicalKey: string;
    readonly accountPublicKey: Uint8Array;
    readonly accountSigningSecret: Uint8Array;
};

export type AccountDocumentMerge = (local: unknown, remote: unknown) => unknown;

export type AccountDocumentEntry = {
    readonly id: string;
    readonly logicalKey: string;
    readonly snapshot: RelayKvSnapshot | null;
    readonly pending: RelayKvSnapshot | null;
    /** Decrypted pending payload if present, else decrypted snapshot payload; null is a tombstone. */
    readonly payload: unknown;
    readonly loaded: boolean;
    readonly refreshing: boolean;
    readonly saving: boolean;
    readonly error: string | null;
};

export type AccountDocumentOptions = {
    relayUrl?: string | null;
    merge?: AccountDocumentMerge;
    fetch?: typeof fetch;
    crypto?: VaultCrypto;
};

const entries = new Map<string, AccountDocumentEntry>();
const listeners = new Map<string, Set<() => void>>();
const hydrateInflight = new Map<string, Promise<void>>();
const tails = new Map<string, Promise<unknown>>();
const nudgeListeners = new Set<() => void>();

function entryId(ctx: AccountDocumentContext): string {
    return `${ctx.vaultId}:${ctx.key}`;
}

function emptyEntry(ctx: AccountDocumentContext): AccountDocumentEntry {
    return {
        id: entryId(ctx),
        logicalKey: ctx.logicalKey,
        snapshot: null,
        pending: null,
        payload: null,
        loaded: false,
        refreshing: false,
        saving: false,
        error: null,
    };
}

function getEntry(ctx: AccountDocumentContext): AccountDocumentEntry {
    const id = entryId(ctx);
    let entry = entries.get(id);
    if (!entry) {
        entry = emptyEntry(ctx);
        entries.set(id, entry);
    }
    return entry;
}

function notify(id: string) {
    const set = listeners.get(id);
    if (!set) return;
    for (const listener of set) listener();
}

function setEntry(ctx: AccountDocumentContext, entry: AccountDocumentEntry) {
    entries.set(entry.id, entry);
    notify(entry.id);
}

function patchEntry(ctx: AccountDocumentContext, patch: Partial<AccountDocumentEntry>) {
    setEntry(ctx, { ...getEntry(ctx), ...patch });
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/** Serialize mutations/refreshes per document so an older publish cannot clear a newer edit. */
function serialized<T>(id: string, fn: () => Promise<T>): Promise<T> {
    const previous = tails.get(id) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(fn);
    tails.set(id, next);
    return next;
}

export async function deriveAccountDocumentContext(options: {
    accountSecret: string;
    logicalKey: string;
    crypto?: VaultCrypto;
}): Promise<AccountDocumentContext> {
    const crypto = options.crypto ?? appVaultCrypto();
    const accountSigningSecret = accountSecretBytes(options.accountSecret);
    if (accountSigningSecret.length !== 32) {
        throw new Error('Invalid account secret length');
    }
    const pair = accountSigningKey(accountSigningSecret, crypto);
    const vaultId = await vaultIdForPublicKey(pair.publicKey, crypto);
    const key = await opaqueRelayKvKey(accountSigningSecret, options.logicalKey, crypto);
    return {
        vaultId,
        key,
        logicalKey: options.logicalKey,
        accountPublicKey: pair.publicKey,
        accountSigningSecret,
    };
}

function verifySnapshot(
    ctx: AccountDocumentContext,
    snapshot: RelayKvSnapshot,
    crypto: VaultCrypto,
): boolean {
    return verifyRelayKvSnapshot({
        snapshot,
        vaultId: ctx.vaultId,
        key: ctx.key,
        accountPublicKey: ctx.accountPublicKey,
        crypto,
    });
}

async function openPayload(
    ctx: AccountDocumentContext,
    snapshot: RelayKvSnapshot,
    crypto: VaultCrypto,
): Promise<unknown> {
    if (snapshot.envelope.deleted === true) return null;
    return await openRelayKvDocument({
        snapshot,
        accountSigningSecret: ctx.accountSigningSecret,
        crypto,
    });
}

async function sealPayload(
    ctx: AccountDocumentContext,
    version: number,
    payload: unknown,
    crypto: VaultCrypto,
): Promise<RelayKvSnapshot> {
    const deleted = payload === null;
    return await sealRelayKvDocument({
        vaultId: ctx.vaultId,
        key: ctx.key,
        version,
        payload: deleted ? null : payload,
        accountSigningSecret: ctx.accountSigningSecret,
        deleted,
        crypto,
    });
}

function persist(ctx: AccountDocumentContext, snapshot: RelayKvSnapshot | null, pending: RelayKvSnapshot | null) {
    saveAccountDocument(ctx.vaultId, ctx.key, { snapshot, pending });
}

async function hydrateAccountDocument(ctx: AccountDocumentContext, crypto: VaultCrypto): Promise<void> {
    if (getEntry(ctx).loaded) return;
    const id = entryId(ctx);
    const existing = hydrateInflight.get(id);
    if (existing) return existing;
    const task = (async () => {
        const stored = loadAccountDocument(ctx.vaultId, ctx.key);
        let snapshot = stored.snapshot && verifySnapshot(ctx, stored.snapshot, crypto)
            ? stored.snapshot
            : null;
        let pending = stored.pending && verifySnapshot(ctx, stored.pending, crypto)
            ? stored.pending
            : null;
        if (pending) {
            const base = snapshot?.version ?? 0;
            if (pending.version !== base + 1) {
                // Inconsistent replica: the pending slot can only be one version past the snapshot.
                pending = null;
            }
        }
        let payload: unknown = null;
        let error: string | null = null;
        const source = pending ?? snapshot;
        if (source) {
            try {
                payload = await openPayload(ctx, source, crypto);
            } catch (e) {
                // Local ciphertext is unreadable; drop the replica and let the relay restore it.
                snapshot = null;
                pending = null;
                payload = null;
                error = errorMessage(e);
            }
        }
        setEntry(ctx, {
            ...getEntry(ctx),
            snapshot,
            pending,
            payload,
            loaded: true,
            error,
        });
        if (snapshot !== stored.snapshot || pending !== stored.pending) {
            persist(ctx, snapshot, pending);
        }
    })();
    hydrateInflight.set(id, task);
    try {
        await task;
    } finally {
        hydrateInflight.delete(id);
    }
}

async function rebasePendingOntoRemote(
    ctx: AccountDocumentContext,
    remote: RelayKvSnapshot,
    options: AccountDocumentOptions,
    crypto: VaultCrypto,
): Promise<void> {
    const entry = getEntry(ctx);
    if (!entry.pending) return;
    const remotePayload = await openPayload(ctx, remote, crypto);
    const localPayload = await openPayload(ctx, entry.pending, crypto);
    const merged = options.merge ? options.merge(localPayload, remotePayload) : localPayload;
    const sealed = await sealPayload(ctx, remote.version + 1, merged, crypto);
    const next: AccountDocumentEntry = {
        ...entry,
        snapshot: remote,
        pending: sealed,
        payload: merged === undefined ? null : merged,
        loaded: true,
        error: null,
    };
    setEntry(ctx, next);
    persist(ctx, remote, sealed);
}

async function flushPendingInternal(
    ctx: AccountDocumentContext,
    options: AccountDocumentOptions,
): Promise<AccountDocumentEntry> {
    const crypto = options.crypto ?? appVaultCrypto();
    await hydrateAccountDocument(ctx, crypto);
    const relayUrl = options.relayUrl?.trim();
    if (!relayUrl) return getEntry(ctx);

    for (let attempt = 0; attempt < 4; attempt += 1) {
        let entry = getEntry(ctx);
        let pending = entry.pending;
        if (!pending) return entry;
        const base = entry.snapshot?.version ?? 0;
        if (pending.version !== base + 1) {
            // Re-seal the latest intended payload at the next version rather than sending a body
            // the relay rejects as bad-version.
            pending = await sealPayload(ctx, base + 1, entry.payload ?? null, crypto);
            entry = { ...entry, pending };
            setEntry(ctx, entry);
            persist(ctx, entry.snapshot, pending);
        }

        patchEntry(ctx, { saving: true });
        let result;
        try {
            result = await publishRelayKvSnapshot({
                relayUrl,
                vaultId: ctx.vaultId,
                key: ctx.key,
                accountPublicKey: ctx.accountPublicKey,
                expectedVersion: base,
                snapshot: pending,
                fetch: options.fetch,
            });
        } catch {
            // Offline or unreachable relay: the mutation stays in the pending slot.
            patchEntry(ctx, { saving: false });
            return getEntry(ctx);
        }

        if (result.kind === 'published') {
            const current = getEntry(ctx);
            // A newer local mutation may have replaced the pending slot while this publish was in
            // flight. In that case keep it queued instead of dropping the edit.
            const newerPending = current.pending !== pending;
            const next: AccountDocumentEntry = {
                ...current,
                snapshot: pending,
                pending: newerPending ? current.pending : null,
                saving: false,
                error: null,
            };
            setEntry(ctx, next);
            persist(ctx, next.snapshot, next.pending);
            if (next.pending) continue;
            return next;
        }

        if (result.kind === 'conflict') {
            let remote = result.snapshot;
            if (remote && !verifySnapshot(ctx, remote, crypto)) remote = null;
            if (!remote) {
                try {
                    const fetched = await fetchRelayKvSnapshot({
                        relayUrl,
                        vaultId: ctx.vaultId,
                        key: ctx.key,
                        accountSigningSecret: ctx.accountSigningSecret,
                        crypto,
                        fetch: options.fetch,
                    });
                    remote = fetched && verifySnapshot(ctx, fetched, crypto) ? fetched : null;
                } catch {
                    remote = null;
                }
            }
            if (!remote || remote.version < base) {
                // Do not reset or regress the version: a relay without the document (or behind the
                // local copy) may have lost its durable volume, and silently accepting an old write
                // would resurrect stale state.
                patchEntry(ctx, {
                    saving: false,
                    error: 'Relay document is missing its current version',
                });
                return getEntry(ctx);
            }
            await rebasePendingOntoRemote(ctx, remote, options, crypto);
            continue;
        }

        patchEntry(ctx, {
            saving: false,
            error: result.error ?? `Relay answered ${result.status}`,
        });
        return getEntry(ctx);
    }

    patchEntry(ctx, { saving: false, error: 'Could not resolve document version conflict' });
    return getEntry(ctx);
}

async function refreshInternal(
    ctx: AccountDocumentContext,
    options: AccountDocumentOptions,
): Promise<AccountDocumentEntry> {
    const crypto = options.crypto ?? appVaultCrypto();
    await hydrateAccountDocument(ctx, crypto);
    const relayUrl = options.relayUrl?.trim();
    if (!relayUrl) return getEntry(ctx);

    patchEntry(ctx, { refreshing: true });
    try {
        const remote = await fetchRelayKvSnapshot({
            relayUrl,
            vaultId: ctx.vaultId,
            key: ctx.key,
            accountSigningSecret: ctx.accountSigningSecret,
            crypto,
            fetch: options.fetch,
        });
        if (remote) {
            if (!verifySnapshot(ctx, remote, crypto)) {
                throw new Error('Relay document proof is not signed by this account');
            }
            const entry = getEntry(ctx);
            if (entry.pending) {
                const base = entry.snapshot?.version ?? 0;
                if (remote.version > base) {
                    await rebasePendingOntoRemote(ctx, remote, options, crypto);
                }
            } else if (!entry.snapshot || remote.version > entry.snapshot.version) {
                const payload = await openPayload(ctx, remote, crypto);
                setEntry(ctx, {
                    ...entry,
                    snapshot: remote,
                    pending: null,
                    payload,
                    loaded: true,
                    error: null,
                });
                persist(ctx, remote, null);
            }
        }
        const afterFetch = getEntry(ctx);
        if (afterFetch.pending) {
            await flushPendingInternal(ctx, options);
            patchEntry(ctx, { refreshing: false });
            return getEntry(ctx);
        }
        patchEntry(ctx, { refreshing: false, error: null });
        return getEntry(ctx);
    } catch (e) {
        // A network failure while the local replica already rendered is normal offline use; leave
        // the local document visible and keep any pending mutation queued. Proof/decrypt errors are
        // real failures and stay visible.
        patchEntry(ctx, {
            refreshing: false,
            error: e instanceof TypeError ? null : errorMessage(e),
        });
        return getEntry(ctx);
    }
}

/** Refresh one document from Relay, verifying the account proof before touching the replica. */
export function refreshAccountDocument(
    ctx: AccountDocumentContext,
    options: AccountDocumentOptions = {},
): Promise<AccountDocumentEntry> {
    return serialized(entryId(ctx), () => refreshInternal(ctx, options));
}

/** Publish the pending mutation, if any, rebasing on 409. */
export function flushAccountDocument(
    ctx: AccountDocumentContext,
    options: AccountDocumentOptions = {},
): Promise<AccountDocumentEntry> {
    return serialized(entryId(ctx), () => flushPendingInternal(ctx, options));
}

/**
 * Write a full document payload locally first, then publish. Pass `null` to write a tombstone.
 * A failed/offline publish leaves the encrypted pending envelope in the local replica.
 */
export function mutateAccountDocument(
    ctx: AccountDocumentContext,
    payload: unknown,
    options: AccountDocumentOptions = {},
): Promise<AccountDocumentEntry> {
    return serialized(entryId(ctx), async () => {
        const crypto = options.crypto ?? appVaultCrypto();
        await hydrateAccountDocument(ctx, crypto);
        const entry = getEntry(ctx);
        const base = entry.snapshot?.version ?? 0;
        const pending = await sealPayload(ctx, base + 1, payload, crypto);
        const next: AccountDocumentEntry = {
            ...entry,
            pending,
            payload,
            loaded: true,
            error: null,
        };
        setEntry(ctx, next);
        persist(ctx, entry.snapshot, pending);
        if (!options.relayUrl?.trim()) return next;
        return await flushPendingInternal(ctx, options);
    });
}

/** Synchronous local view, used with `useSyncExternalStore`. */
export function getAccountDocumentEntry(ctx: AccountDocumentContext): AccountDocumentEntry {
    return getEntry(ctx);
}

export function subscribeAccountDocument(
    ctx: AccountDocumentContext,
    listener: () => void,
): () => void {
    const id = entryId(ctx);
    let set = listeners.get(id);
    if (!set) {
        set = new Set();
        listeners.set(id, set);
    }
    set.add(listener);
    return () => {
        set!.delete(listener);
        if (set!.size === 0) listeners.delete(id);
    };
}

/** Called when the relay hub says some document changed (it deliberately does not say which). */
export function subscribeRelayKvNudge(listener: () => void): () => void {
    nudgeListeners.add(listener);
    return () => { nudgeListeners.delete(listener); };
}

export function notifyRelayKvNudge() {
    for (const listener of nudgeListeners) listener();
}

/** Test helper: forget in-memory state without touching persisted storage or listeners. */
export function resetAccountDocumentsForTests() {
    entries.clear();
    hydrateInflight.clear();
    tails.clear();
}
