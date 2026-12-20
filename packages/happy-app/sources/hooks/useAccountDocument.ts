import * as React from 'react';
import { useSyncExternalStore } from 'react';
import { AppState } from 'react-native';
import { useAuth } from '@/auth/AuthContext';
import {
    deriveAccountDocumentContext,
    getAccountDocumentEntry,
    mutateAccountDocument,
    refreshAccountDocument,
    subscribeAccountDocument,
    subscribeRelayKvNudge,
    type AccountDocumentContext,
    type AccountDocumentEntry,
    type AccountDocumentMerge,
} from '@/sync/accountDocuments';
import { useLocalSettings, useRelayEndpoints, useRelayHubConnected } from '@/sync/storage';
import { relayOriginFrom } from '@/sync/channels/measure';
import { channelEnabled } from '@/utils/enabledChannels';

const EMPTY_ENTRY: AccountDocumentEntry = {
    id: '',
    logicalKey: '',
    snapshot: null,
    pending: null,
    payload: null,
    loaded: false,
    refreshing: false,
    saving: false,
    error: null,
};

export type UseAccountDocumentOptions = {
    merge?: AccountDocumentMerge;
};

export type UseAccountDocumentResult = {
    context: AccountDocumentContext | null;
    entry: AccountDocumentEntry;
    relayUrl: string | null;
    getEntry: () => AccountDocumentEntry;
    refresh: () => Promise<void>;
    save: (payload: unknown) => Promise<AccountDocumentEntry | null>;
};

/**
 * React view of one account-scoped encrypted document.
 *
 * The local replica is read first; Relay refresh runs in the background on mount, when the hub
 * reconnects, after a `kv-updated` nudge, and when the App comes back to the foreground. Writes
 * land in the local replica and pending slot first, so an offline save still updates the UI.
 */
export function useAccountDocument(
    logicalKey: string,
    options: UseAccountDocumentOptions = {},
): UseAccountDocumentResult {
    const auth = useAuth();
    const secret = auth.credentials?.secret ?? null;
    const channelPriority = useLocalSettings().channelPriority;
    const relayEndpoints = useRelayEndpoints();
    // Respect the device's channel switch: with Relay off, documents still work from the local
    // replica and stay pending instead of reaching the default relay.
    const relayUrl = channelEnabled(channelPriority, 'relay')
        ? relayOriginFrom(relayEndpoints)
        : null;
    const hubConnected = useRelayHubConnected();
    const mergeRef = React.useRef(options.merge);
    mergeRef.current = options.merge;

    const [context, setContext] = React.useState<AccountDocumentContext | null>(null);

    React.useEffect(() => {
        let cancelled = false;
        // Clear immediately on account switch/logout so the previous account's replica is never
        // painted while the new context is derived.
        setContext(null);
        if (!secret) return;
        deriveAccountDocumentContext({ accountSecret: secret, logicalKey })
            .then((next) => {
                if (!cancelled) setContext(next);
            })
            .catch((error) => {
                console.error('Could not derive account document context', error);
            });
        return () => { cancelled = true; };
    }, [secret, logicalKey]);

    const subscribe = React.useCallback((listener: () => void) => {
        if (!context) return () => {};
        return subscribeAccountDocument(context, listener);
    }, [context]);
    const getSnapshot = React.useCallback(
        () => (context ? getAccountDocumentEntry(context) : EMPTY_ENTRY),
        [context],
    );
    const entry = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

    const refresh = React.useCallback(async () => {
        if (!context) return;
        await refreshAccountDocument(context, {
            relayUrl,
            merge: mergeRef.current,
        });
    }, [context, relayUrl]);

    React.useEffect(() => {
        if (!context) return;
        void refresh();
    }, [context, relayUrl, hubConnected, refresh]);

    React.useEffect(() => {
        if (!context) return;
        let timer: ReturnType<typeof setTimeout> | null = null;
        const unsubscribe = subscribeRelayKvNudge(() => {
            if (timer) return;
            timer = setTimeout(() => {
                timer = null;
                void refresh();
            }, 100);
        });
        return () => {
            unsubscribe();
            if (timer) clearTimeout(timer);
        };
    }, [context, refresh]);

    React.useEffect(() => {
        if (!context) return;
        const subscription = AppState.addEventListener('change', (state) => {
            if (state === 'active') void refresh();
        });
        return () => subscription.remove();
    }, [context, refresh]);

    const save = React.useCallback(async (payload: unknown) => {
        if (!context) return null;
        return await mutateAccountDocument(context, payload, {
            relayUrl,
            merge: mergeRef.current,
        });
    }, [context, relayUrl]);

    return { context, entry, relayUrl, getEntry: getSnapshot, refresh, save };
}
