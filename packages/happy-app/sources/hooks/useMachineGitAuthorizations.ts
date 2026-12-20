import * as React from 'react';
import { useFocusEffect } from 'expo-router';
import { deriveMachineSshKey, machineSshHostname, type MachineSshKey } from '@/sync/gitProviders/machineKeys';
import { useGitProviderConnection } from '@/sync/gitProviders/store';
import {
    addProviderSshKey,
    deleteProviderSshKey,
    findProviderKeyForPublicKey,
    listProviderSshKeys,
} from '@/sync/gitProviders/sshKeys';
import type { GitProviderConnection, GitProviderId } from '@/sync/gitProviders/types';
import { sync } from '@/sync/sync';

export type MachineGitAuthorizationProviderState = {
    readonly documentLoaded: boolean;
    readonly connected: boolean;
    readonly account: string | null;
    readonly loading: boolean;
    readonly busy: boolean;
    readonly authorized: boolean;
    readonly error: unknown;
};

export type MachineGitAuthorizations = {
    readonly machineKey: MachineSshKey | null;
    readonly machineKeyLoading: boolean;
    readonly machineKeyError: unknown;
    readonly providers: Record<GitProviderId, MachineGitAuthorizationProviderState>;
    readonly setAuthorized: (provider: GitProviderId, authorized: boolean) => Promise<void>;
    readonly refresh: () => Promise<void>;
};

type ProviderEntry = {
    checked: boolean;
    loading: boolean;
    busy: boolean;
    authorized: boolean;
    remoteKeyId: string | null;
    error: unknown;
};

type WithProviderConnection = <T>(run: (connection: GitProviderConnection) => Promise<T>) => Promise<T>;

const INITIAL_ENTRY: ProviderEntry = {
    checked: false,
    loading: false,
    busy: false,
    authorized: false,
    remoteKeyId: null,
    error: null,
};

const INITIAL_ENTRIES: Record<GitProviderId, ProviderEntry> = {
    github: { ...INITIAL_ENTRY },
    bitbucket: { ...INITIAL_ENTRY },
};

function accountOf(connection: GitProviderConnection | null): string | null {
    if (!connection) return null;
    return connection.provider === 'github'
        ? connection.login
        : connection.displayName || connection.email;
}

/**
 * Reads and toggles the GitHub/Bitbucket SSH-key authorization of one machine.
 *
 * Both provider connections are encrypted account documents, so this hook is also the single
 * place a machine screen learns whether the machine key is registered remotely. The printed key
 * is derived locally from the machine key; only the public key is ever uploaded.
 */
export function useMachineGitAuthorizations(options: {
    machineId: string | null | undefined;
    host?: string | null;
    displayName?: string | null;
}): MachineGitAuthorizations {
    const githubState = useGitProviderConnection('github');
    const bitbucketState = useGitProviderConnection('bitbucket');
    const githubConnection = githubState.connection?.provider === 'github' ? githubState.connection : null;
    const bitbucketConnection = bitbucketState.connection?.provider === 'bitbucket' ? bitbucketState.connection : null;

    const [machineKey, setMachineKey] = React.useState<MachineSshKey | null>(null);
    const [machineKeyLoading, setMachineKeyLoading] = React.useState(true);
    const [machineKeyError, setMachineKeyError] = React.useState<unknown>(null);
    const [entries, setEntries] = React.useState<Record<GitProviderId, ProviderEntry>>(INITIAL_ENTRIES);

    const connectionsRef = React.useRef<Record<GitProviderId, GitProviderConnection | null>>({
        github: githubConnection,
        bitbucket: bitbucketConnection,
    });
    connectionsRef.current = { github: githubConnection, bitbucket: bitbucketConnection };
    const withConnectionRef = React.useRef<Record<GitProviderId, WithProviderConnection>>({
        github: githubState.withConnection,
        bitbucket: bitbucketState.withConnection,
    });
    withConnectionRef.current = {
        github: githubState.withConnection,
        bitbucket: bitbucketState.withConnection,
    };
    const machineKeyRef = React.useRef<MachineSshKey | null>(machineKey);
    machineKeyRef.current = machineKey;
    const entriesRef = React.useRef(entries);
    entriesRef.current = entries;
    const loadSeqRef = React.useRef<Record<GitProviderId, number>>({ github: 0, bitbucket: 0 });

    const setProviderEntry = React.useCallback((provider: GitProviderId, patch: Partial<ProviderEntry>) => {
        const next = {
            ...entriesRef.current,
            [provider]: { ...entriesRef.current[provider], ...patch },
        };
        entriesRef.current = next;
        setEntries(next);
    }, []);

    React.useEffect(() => {
        let cancelled = false;
        setMachineKey(null);
        setMachineKeyError(null);
        const machineKeyBytes = options.machineId ? sync.getMachineKey(options.machineId) : null;
        if (!machineKeyBytes) {
            setMachineKeyLoading(false);
            return;
        }
        setMachineKeyLoading(true);
        deriveMachineSshKey({
            machineId: options.machineId!,
            machineKey: machineKeyBytes,
            hostname: machineSshHostname({
                machineId: options.machineId!,
                host: options.host,
                displayName: options.displayName,
            }),
        })
            .then((derived) => {
                if (cancelled) return;
                setMachineKey(derived);
                setMachineKeyLoading(false);
            })
            .catch((error) => {
                if (cancelled) return;
                setMachineKeyError(error);
                setMachineKeyLoading(false);
            });
        return () => { cancelled = true; };
    }, [options.machineId, options.host, options.displayName]);

    const loadProvider = React.useCallback(async (
        provider: GitProviderId,
        connection: GitProviderConnection | null,
        key: MachineSshKey | null,
    ) => {
        const seq = ++loadSeqRef.current[provider];
        if (entriesRef.current[provider].busy) return;
        if (!connection || !key) {
            setProviderEntry(provider, {
                checked: true,
                loading: false,
                busy: false,
                authorized: false,
                remoteKeyId: null,
                error: null,
            });
            return;
        }
        setProviderEntry(provider, { loading: true, error: null });
        try {
            const keys = await withConnectionRef.current[provider]((activeConnection) => listProviderSshKeys(activeConnection));
            if (seq !== loadSeqRef.current[provider]) return;
            const remote = findProviderKeyForPublicKey(keys, key.publicKey);
            setProviderEntry(provider, {
                checked: true,
                loading: false,
                authorized: !!remote,
                remoteKeyId: remote?.remoteKeyId ?? null,
                error: null,
            });
        } catch (error) {
            if (seq !== loadSeqRef.current[provider]) return;
            setProviderEntry(provider, {
                checked: true,
                loading: false,
                authorized: false,
                remoteKeyId: null,
                error,
            });
        }
    }, [setProviderEntry]);

    React.useEffect(() => {
        void loadProvider('github', githubConnection, machineKey);
        void loadProvider('bitbucket', bitbucketConnection, machineKey);
    }, [loadProvider, githubConnection, bitbucketConnection, machineKey]);

    const refresh = React.useCallback(async () => {
        await Promise.all([
            loadProvider('github', connectionsRef.current.github, machineKeyRef.current),
            loadProvider('bitbucket', connectionsRef.current.bitbucket, machineKeyRef.current),
        ]);
    }, [loadProvider]);

    useFocusEffect(React.useCallback(() => {
        void refresh();
    }, [refresh]));

    const setAuthorized = React.useCallback(async (provider: GitProviderId, authorized: boolean) => {
        const connection = connectionsRef.current[provider];
        const key = machineKeyRef.current;
        const current = entriesRef.current[provider];
        if (!connection || !key || current.busy) return;
        if (authorized === current.authorized) return;

        // Invalidate an in-flight list read so it cannot overwrite the toggle result.
        loadSeqRef.current[provider] += 1;
        setProviderEntry(provider, { busy: true, error: null });
        try {
            if (authorized) {
                const added = await withConnectionRef.current[provider]((activeConnection) => addProviderSshKey(activeConnection, {
                    key: key.publicKey,
                    label: key.hostname,
                }));
                setProviderEntry(provider, {
                    checked: true,
                    busy: false,
                    authorized: true,
                    remoteKeyId: added.remoteKeyId,
                    error: null,
                });
            } else {
                const remoteKeyId = entriesRef.current[provider].remoteKeyId;
                if (remoteKeyId) {
                    await withConnectionRef.current[provider]((activeConnection) =>
                        deleteProviderSshKey(activeConnection, remoteKeyId));
                }
                setProviderEntry(provider, {
                    checked: true,
                    busy: false,
                    authorized: false,
                    remoteKeyId: null,
                    error: null,
                });
            }
        } catch (error) {
            setProviderEntry(provider, { busy: false, error });
            throw error;
        }
    }, [setProviderEntry]);

    const view = React.useCallback((
        provider: GitProviderId,
        connection: GitProviderConnection | null,
        documentLoaded: boolean,
    ): MachineGitAuthorizationProviderState => {
        const entry = entries[provider];
        const waitingForList = connection !== null && !entry.checked && entry.error === null;
        return {
            documentLoaded,
            connected: connection !== null,
            account: accountOf(connection),
            loading: !documentLoaded || machineKeyLoading || entry.loading || waitingForList,
            busy: entry.busy,
            authorized: connection !== null && entry.authorized,
            error: entry.error,
        };
    }, [entries, machineKeyLoading]);

    return {
        machineKey,
        machineKeyLoading,
        machineKeyError,
        providers: {
            github: view('github', githubConnection, githubState.entry.loaded),
            bitbucket: view('bitbucket', bitbucketConnection, bitbucketState.entry.loaded),
        },
        setAuthorized,
        refresh,
    };
}
