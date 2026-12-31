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
    subscribeProviderUsageRelay,
} from '@/sync/providerUsageRelay';
import type { ProviderUsageDocument } from '@/sync/usageRefresh';

const REFRESH_INTERVAL_MS = 30_000;

/**
 * Provider usage shared document pulled from the relay. The relay holds the full versioned
 * snapshot; this hook fetches it on mount, on foreground, when the relay hub connects and on a
 * slow interval. Older responses never replace a newer version.
 */
export function useProviderUsageRelay(): {
    document: ProviderUsageDocument | null;
    version: number | null;
    refresh: () => Promise<void>;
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
        deriveAccountDocumentContext({ accountSecret: secret, logicalKey: 'usage.providers.relay' })
            .then((next) => { if (!cancelled) setContext(next); })
            .catch((error) => console.error('Could not derive provider usage relay context', error));
        return () => { cancelled = true; };
    }, [secret]);

    const refresh = React.useCallback(async () => {
        if (!context || !relayUrl) return;
        try {
            await refreshProviderUsageRelay({
                relayUrl,
                vaultId: context.vaultId,
                accountSigningSecret: context.accountSigningSecret,
                openAccountBox: (bundle) => sync.encryption.decryptAccountBox(bundle),
            });
        } catch (error) {
            // Keep the previous snapshot; the next trigger retries.
            console.warn('📊 provider usage relay refresh failed:', error instanceof Error ? error.message : String(error));
        }
    }, [context, relayUrl]);

    React.useEffect(() => {
        if (!context || !relayUrl) return;
        void refresh();
    }, [context, relayUrl, hubConnected, refresh]);

    React.useEffect(() => {
        if (!context || !relayUrl) return;
        const timer = setInterval(() => { void refresh(); }, REFRESH_INTERVAL_MS);
        return () => clearInterval(timer);
    }, [context, relayUrl, refresh]);

    React.useEffect(() => {
        if (!context || !relayUrl) return;
        const subscription = AppState.addEventListener('change', (state) => {
            if (state === 'active') void refresh();
        });
        return () => subscription.remove();
    }, [context, relayUrl, refresh]);

    const snapshot = React.useSyncExternalStore(
        subscribeProviderUsageRelay,
        getProviderUsageRelaySnapshot,
        getProviderUsageRelaySnapshot,
    );

    return { document: snapshot?.document ?? null, version: snapshot?.version ?? null, refresh };
}
