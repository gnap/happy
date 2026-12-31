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

