import * as React from 'react';
import { AppState } from 'react-native';
import { useAuth } from '@/auth/AuthContext';
import { useLocalSettings, useRelayEndpoints, useRelayHubConnected } from '@/sync/storage';
import { deriveAccountDocumentContext, type AccountDocumentContext } from '@/sync/accountDocuments';
import { channelEnabled } from '@/utils/enabledChannels';
import { relayOriginFrom } from '@/sync/channels/measure';
import { sync } from '@/sync/sync';
import {
    getProviderUsageRelaySnapshot,
    refreshProviderUsageRelay,
    retainProviderUsageRelayPoller,
    subscribeProviderUsageRelay,
    triggerProviderUsageRelayRefresh,
} from '@/sync/providerUsageRelay';
import type { ProviderUsageDocument } from '@/sync/usageRefresh';

const REFRESH_INTERVAL_MS = 30_000;
const LOGICAL_KEY = 'usage.providers.relay';

/** The derivation is per account, not per reader: every mounted reader shares one. */
const contextBySecret = new Map<string, Promise<AccountDocumentContext>>();

function accountContextFor(secret: string): Promise<AccountDocumentContext> {
    let pending = contextBySecret.get(secret);
    if (!pending) {
        pending = deriveAccountDocumentContext({ accountSecret: secret, logicalKey: LOGICAL_KEY });
        pending.catch(() => contextBySecret.delete(secret));
        contextBySecret.set(secret, pending);
    }
    return pending;
}

function onForeground(callback: () => void): () => void {
    const subscription = AppState.addEventListener('change', (state) => {
        if (state === 'active') callback();
    });
    return () => subscription.remove();
}

/**
 * Provider usage shared document pulled from the relay. The relay holds the full versioned
 * snapshot. However many components call this hook, the App runs one poller (first mount starts
 * it, last unmount stops it): it fetches on start, on foreground, when the relay hub connects and
 * on a slow interval, and concurrent triggers share one request. Older responses never replace a
 * newer version.
 */
export function useProviderUsageRelay(): {
    document: ProviderUsageDocument | null;
    version: number | null;
    refresh: (options?: { fresh?: boolean }) => Promise<void>;
} {
    const auth = useAuth();
    const secret = auth.credentials?.secret ?? null;
    const channelPriority = useLocalSettings().channelPriority;
    const relayEndpoints = useRelayEndpoints();
    const hubConnected = useRelayHubConnected();
    const relayUrl = React.useMemo(
        () => (channelEnabled(channelPriority, 'relay') ? relayOriginFrom(relayEndpoints) : null),
        [channelPriority, relayEndpoints],
    );
    const [context, setContext] = React.useState<AccountDocumentContext | null>(null);

    React.useEffect(() => {
        let cancelled = false;
        setContext(null);
        if (!secret) return;
        accountContextFor(secret)
            .then((next) => { if (!cancelled) setContext(next); })
            .catch((error) => console.error('Could not derive provider usage relay context', error));
        return () => { cancelled = true; };
    }, [secret]);

    React.useEffect(() => {
        if (!context || !relayUrl) return;
        return retainProviderUsageRelayPoller({
            key: `${relayUrl}|${context.vaultId}`,
            refresh: () => refreshProviderUsageRelay({
                relayUrl,
                vaultId: context.vaultId,
                accountSigningSecret: context.accountSigningSecret,
                openAccountBox: (bundle) => sync.encryption.decryptAccountBox(bundle),
            }),
            intervalMs: REFRESH_INTERVAL_MS,
            onForeground,
        });
    }, [context, relayUrl]);

    // A hub (re)connect is a good moment to catch up; every reader sees it, one request runs.
    React.useEffect(() => {
        if (hubConnected) void triggerProviderUsageRelayRefresh();
    }, [hubConnected]);

    const snapshot = React.useSyncExternalStore(
        subscribeProviderUsageRelay,
        getProviderUsageRelaySnapshot,
        getProviderUsageRelaySnapshot,
    );

    return { document: snapshot?.document ?? null, version: snapshot?.version ?? null, refresh: triggerProviderUsageRelayRefresh };
}
