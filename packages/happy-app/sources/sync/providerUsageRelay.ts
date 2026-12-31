/**
 * App side of the shared provider-usage document.
 *
 * Daemons elect one prober per profile, probe it, and publish the full encrypted document to the
 * relay (namespace `usage`, CAS-versioned). The App only pulls the full document and reads it:
 * versions only move forward, so a slower response can never replace a newer snapshot.
 */
import {
    accountAuthDocIdOf,
    fetchAccountAuthDocument,
    openAccountAuthPayload,
    type AccountAuthDocument,
} from './accountAuthDocument';
import {
    parseProviderUsageDocument,
    type ProviderUsageDocument,
} from './usageRefresh';
import type { VaultCrypto } from './profileVault';

export const PROVIDER_USAGE_RELAY_ACCOUNT_ID = 'provider-usage';

export type ProviderUsageRelaySnapshot = {
    version: number;
    document: ProviderUsageDocument;
};

let latest: ProviderUsageRelaySnapshot | null = null;
const listeners = new Set<() => void>();

function notify() {
    for (const listener of listeners) listener();
}

export function subscribeProviderUsageRelay(listener: () => void): () => void {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
}

export function getProviderUsageRelaySnapshot(): ProviderUsageRelaySnapshot | null {
    return latest;
}

export function resetProviderUsageRelayForTest(): void {
    latest = null;
    notify();
}

type RelayPoller = {
    key: string;
    refresh: () => Promise<unknown>;
    refs: number;
    inFlight: Promise<void> | null;
    stop: () => void;
};

let poller: RelayPoller | null = null;

/**
 * One poller for the whole App, however many components read the document. Each reader retains
 * it with the same key (relay + account); the first starts the interval and foreground trigger,
 * the last release stops them. A different key (account or relay switch) replaces the poller.
 * Concurrent triggers share one in-flight request.
 */
export function retainProviderUsageRelayPoller(options: {
    key: string;
    refresh: () => Promise<unknown>;
    intervalMs: number;
    /** Registers a foreground callback; returns its unsubscribe. */
    onForeground?: (callback: () => void) => () => void;
}): () => void {
    if (poller && poller.key !== options.key) {
        poller.stop();
        poller = null;
    }
    if (!poller) {
        const created: RelayPoller = {
            key: options.key,
            refresh: options.refresh,
            refs: 0,
            inFlight: null,
            stop: () => undefined,
        };
        const timer = setInterval(() => { void triggerProviderUsageRelayRefresh(); }, options.intervalMs);
        const unsubscribe = options.onForeground?.(() => { void triggerProviderUsageRelayRefresh(); });
        created.stop = () => {
            clearInterval(timer);
            unsubscribe?.();
        };
        poller = created;
        void triggerProviderUsageRelayRefresh();
    }
    const held = poller;
    held.refs += 1;
    let released = false;
    return () => {
        if (released) return;
        released = true;
        held.refs -= 1;
        if (held.refs > 0 || poller !== held) return;
        held.stop();
        poller = null;
    };
}

/**
 * Refresh through the active poller; concurrent callers share one request. `fresh` is for a caller
 * that knows the document just changed (it asked a daemon to write it): it waits out a request
 * that started earlier and then fetches again, instead of sharing the stale one.
 */
export function triggerProviderUsageRelayRefresh(options: { fresh?: boolean } = {}): Promise<void> {
    const active = poller;
    if (!active) return Promise.resolve();
    if (active.inFlight) {
        if (!options.fresh) return active.inFlight;
        return active.inFlight.then(() => triggerProviderUsageRelayRefresh());
    }
    const run = (async () => {
        try {
            await active.refresh();
        } catch (error) {
            // Keep the previous snapshot; the next trigger retries.
            console.warn('📊 provider usage relay refresh failed:', error instanceof Error ? error.message : String(error));
        } finally {
            active.inFlight = null;
        }
    })();
    active.inFlight = run;
    return run;
}

export function resetProviderUsageRelayPollerForTest(): void {
    poller?.stop();
    poller = null;
}

export async function providerUsageRelayDocId(crypto?: VaultCrypto): Promise<string> {
    return await accountAuthDocIdOf('usage', PROVIDER_USAGE_RELAY_ACCOUNT_ID, crypto);
}

/**
 * Pull the full document. Pass the openAccountBox from the App encryption to decrypt the payload.
 * Returns the accepted snapshot (possibly the older cached one when the relay has no newer
 * version).
 */
export async function refreshProviderUsageRelay(options: {
    relayUrl: string;
    vaultId: string;
    accountSigningSecret: Uint8Array;
    openAccountBox: (bundle: Uint8Array) => Uint8Array | null | Promise<Uint8Array | null>;
    fetch?: typeof fetch;
    now?: number;
    crypto?: VaultCrypto;
}): Promise<ProviderUsageRelaySnapshot | null> {
    const docId = await providerUsageRelayDocId(options.crypto);
    const doc = await fetchAccountAuthDocument({
        namespace: 'usage',
        relayUrl: options.relayUrl,
        vaultId: options.vaultId,
        docId,
        accountSigningSecret: options.accountSigningSecret,
        ...(options.fetch ? { fetch: options.fetch } : {}),
        ...(options.now !== undefined ? { now: options.now } : {}),
        ...(options.crypto ? { crypto: options.crypto } : {}),
    });
    if (!doc) return latest;
    if (latest && doc.version <= latest.version) return latest;
    const payload = await openAccountAuthPayload<unknown>({
        document: doc,
        openAccountBox: options.openAccountBox,
        ...(options.crypto ? { crypto: options.crypto } : {}),
    });
    const parsed = parseProviderUsageDocument(payload);
    if (!parsed) {
        console.warn(`📊 provider usage relay v${doc.version}: payload did not parse; keeping v${latest?.version ?? '-'}`);
        return latest;
    }
    const previousVersion = latest?.version ?? null;
    latest = { version: doc.version, document: parsed };
    console.log(`📊 provider usage relay v${previousVersion ?? '-'} → v${doc.version}: ${Object.keys(parsed.profiles).length} profiles`);
    notify();
    return latest;
}

export function applyProviderUsageRelayDocumentForTest(doc: AccountAuthDocument, payload: unknown): ProviderUsageDocument | null {
    const parsed = parseProviderUsageDocument(payload);
    if (!parsed) return null;
    latest = { version: doc.version, document: parsed };
    notify();
    return parsed;
}

