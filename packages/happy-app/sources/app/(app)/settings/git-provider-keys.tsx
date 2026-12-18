import React, { useEffect, useState } from 'react';
import { Pressable } from 'react-native';
import { useLocalSearchParams } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Item } from '@/components/Item';
import { ItemGroup } from '@/components/ItemGroup';
import { ItemList } from '@/components/ItemList';
import { Modal } from '@/modal';
import { t } from '@/text';
import { useGitProviderConnection } from '@/sync/gitProviders/store';
import { useAllMachines } from '@/sync/storage';
import { sync } from '@/sync/sync';
import {
    deriveMachineSshKey,
    machineSshHostname,
    type MachineSshKey,
} from '@/sync/gitProviders/machineKeys';
import {
    addProviderSshKey,
    deleteProviderSshKey,
    listProviderSshKeys,
    parseSshPublicKey,
    type ManagedSshKey,
} from '@/sync/gitProviders/sshKeys';
import { GitProviderApiError, type GitProviderId } from '@/sync/gitProviders/types';

function providerErrorMessage(error: unknown): string {
    if (error instanceof GitProviderApiError) {
        if (error.status === 401 || error.status === 403) return t('gitProviders.authFailed');
        if (error.status === 422 || /already|duplicate|exists/i.test(error.message)) {
            return t('gitProviders.duplicateKey');
        }
        return `${t('gitProviders.requestFailed')} (${error.status})`;
    }
    if (error instanceof Error) return error.message;
    return t('gitProviders.requestFailed');
}

export default React.memo(function GitProviderKeysScreen() {
    const params = useLocalSearchParams<{ provider?: string }>();
    const provider: GitProviderId = params.provider === 'bitbucket' ? 'bitbucket' : 'github';
    const { theme } = useUnistyles();
    const providerState = useGitProviderConnection(provider);
    const connection = providerState.connection;

    const machines = useAllMachines();
    const [keys, setKeys] = useState<ManagedSshKey[]>([]);
    const [machineKeys, setMachineKeys] = useState<MachineSshKey[]>([]);
    const [loading, setLoading] = useState(false);
    const [busy, setBusy] = useState(false);
    const [loadError, setLoadError] = useState<string | null>(null);

    useEffect(() => {
        let cancelled = false;
        const pairs = machines
            .map((machine) => ({ machine, machineKey: sync.getMachineKey(machine.id) }))
            .filter((pair): pair is { machine: typeof pair.machine; machineKey: Uint8Array } => pair.machineKey !== null);
        if (pairs.length === 0) {
            setMachineKeys([]);
            return;
        }
        Promise.all(pairs.map((pair) => deriveMachineSshKey({
            machineId: pair.machine.id,
            machineKey: pair.machineKey,
            hostname: machineSshHostname({
                machineId: pair.machine.id,
                host: pair.machine.metadata?.host,
                displayName: pair.machine.metadata?.displayName,
            }),
        })))
            .then((derived) => {
                if (!cancelled) setMachineKeys(derived);
            })
            .catch(() => {
                if (!cancelled) setMachineKeys([]);
            });
        return () => { cancelled = true; };
    }, [machines]);

    useEffect(() => {
        let cancelled = false;
        if (!connection) {
            setKeys([]);
            setLoadError(null);
            return;
        }
        setLoading(true);
        setLoadError(null);
        listProviderSshKeys(connection)
            .then((list) => {
                if (!cancelled) setKeys(list);
            })
            .catch((error) => {
                if (!cancelled) setLoadError(providerErrorMessage(error));
            })
            .finally(() => {
                if (!cancelled) setLoading(false);
            });
        return () => { cancelled = true; };
    }, [connection]);

    async function handleAddKey() {
        if (!connection) return;
        const label = await Modal.prompt(
            t('gitProviders.sshKeyLabelTitle'),
            undefined,
            {
                placeholder: t('gitProviders.sshKeyLabelPlaceholder'),
                confirmText: t('common.continue'),
            },
        );
        if (label === null) return;
        const publicKey = await Modal.prompt(
            t('gitProviders.sshKeyPublicKeyTitle'),
            t('gitProviders.sshKeyPublicKeyHint'),
            {
                placeholder: t('gitProviders.sshKeyPublicKeyPlaceholder'),
                confirmText: t('common.save'),
            },
        );
        if (!publicKey?.trim()) return;
        try {
            parseSshPublicKey(publicKey);
        } catch {
            Modal.alert(t('common.error'), t('gitProviders.unsupportedKey'));
            return;
        }
        setBusy(true);
        try {
            const added = await addProviderSshKey(connection, {
                key: publicKey,
                label: label.trim() || 'Happy',
            });
            setKeys((current) => [
                ...current.filter((key) => key.remoteKeyId !== added.remoteKeyId),
                added,
            ]);
            Modal.alert(t('common.success'), t('gitProviders.sshKeyAdded'));
        } catch (error) {
            Modal.alert(t('common.error'), providerErrorMessage(error));
        } finally {
            setBusy(false);
        }
    }

    async function handleAddMachineKey(machineKey: MachineSshKey) {
        if (!connection || busy) return;
        setBusy(true);
        try {
            const added = await addProviderSshKey(connection, {
                key: machineKey.publicKey,
                label: machineKey.hostname,
            });
            setKeys((current) => [
                ...current.filter((key) => key.remoteKeyId !== added.remoteKeyId),
                added,
            ]);
        } catch (error) {
            Modal.alert(t('common.error'), providerErrorMessage(error));
        } finally {
            setBusy(false);
        }
    }

    async function handleRemoveMachineKey(machineKey: MachineSshKey, remote: ManagedSshKey) {
        if (!connection || busy) return;
        const confirmed = await Modal.confirm(
            t('gitProviders.removeSshKeyTitle'),
            t('gitProviders.removeSshKeyMessage'),
            { confirmText: t('common.delete'), destructive: true },
        );
        if (!confirmed) return;
        setBusy(true);
        try {
            await deleteProviderSshKey(connection, remote.remoteKeyId);
            setKeys((current) => current.filter((entry) => entry.remoteKeyId !== remote.remoteKeyId));
        } catch (error) {
            Modal.alert(t('common.error'), providerErrorMessage(error));
        } finally {
            setBusy(false);
        }
    }

    async function handleRemoveKey(key: ManagedSshKey) {
        if (!connection) return;
        const confirmed = await Modal.confirm(
            t('gitProviders.removeSshKeyTitle'),
            t('gitProviders.removeSshKeyMessage'),
            { confirmText: t('common.delete'), destructive: true },
        );
        if (!confirmed) return;
        setBusy(true);
        try {
            await deleteProviderSshKey(connection, key.remoteKeyId);
            setKeys((current) => current.filter((entry) => entry.remoteKeyId !== key.remoteKeyId));
        } catch (error) {
            Modal.alert(t('common.error'), providerErrorMessage(error));
        } finally {
            setBusy(false);
        }
    }

    const providerByCanonical = new Map<string, ManagedSshKey>();
    for (const key of keys) {
        try {
            providerByCanonical.set(parseSshPublicKey(key.publicKey).key, key);
        } catch {
            // An unexpected provider key shape simply does not match a machine key.
        }
    }

    const providerName = provider === 'github' ? t('gitProviders.github') : t('gitProviders.bitbucket');
    const account = connection
        ? connection.provider === 'github'
            ? connection.login
            : connection.email
        : '';

    return (
        <ItemList>
            <ItemGroup
                title={t('gitProviders.sshKeysTitle')}
                footer={loadError
                    ? `${t('gitProviders.listKeysFailed')} ${loadError}`
                    : connection
                        ? t('gitProviders.sshKeyPublicKeyOnlyHint')
                        : t('gitProviders.notConnectedYet')}
            >
                <Item
                    testID="git-provider-keys-provider"
                    title={providerName}
                    subtitle={connection
                        ? t('gitProviders.connectedAs', { account })
                        : t('gitProviders.notConnected')}
                    icon={
                        <Ionicons
                            name={provider === 'github' ? 'logo-github' : 'git-network-outline'}
                            size={29}
                            color={connection ? theme.colors.status.connected : theme.colors.textSecondary}
                        />
                    }
                    showChevron={false}
                />
                <Item
                    testID="git-provider-keys-add"
                    title={t('gitProviders.addSshKey')}
                    icon={<Ionicons name="add-circle-outline" size={29} color="#007AFF" />}
                    disabled={!connection || busy}
                    loading={busy}
                    onPress={handleAddKey}
                    showChevron={false}
                />
            </ItemGroup>

            <ItemGroup
                title={t('gitProviders.machineSshKeys')}
                footer={machineKeys.length === 0
                    ? t('gitProviders.noMachineKeys')
                    : t('gitProviders.machineSshKeysHint')}
            >
                {machineKeys.map((machineKey) => {
                    const remote = providerByCanonical.get(machineKey.key);
                    return (
                        <Item
                            key={machineKey.machineId}
                            testID={`machine-ssh-key-${machineKey.machineId}`}
                            title={machineKey.hostname}
                            subtitle={`${machineKey.fingerprint}\n${machineKey.publicKey}`}
                            subtitleLines={3}
                            showChevron={false}
                            rightElement={remote ? (
                                <Pressable
                                    testID={`machine-ssh-key-remove-${machineKey.machineId}`}
                                    accessibilityLabel={t('gitProviders.removeSshKeyTitle')}
                                    onPress={() => { void handleRemoveMachineKey(machineKey, remote); }}
                                    disabled={busy}
                                    style={styles.deleteButton}
                                >
                                    <Ionicons name="trash-outline" size={20} color={theme.colors.textDestructive} />
                                </Pressable>
                            ) : (
                                <Pressable
                                    testID={`machine-ssh-key-add-${machineKey.machineId}`}
                                    accessibilityLabel={t('gitProviders.addSshKey')}
                                    onPress={() => { void handleAddMachineKey(machineKey); }}
                                    disabled={!connection || busy}
                                    style={styles.deleteButton}
                                >
                                    <Ionicons
                                        name="add-circle-outline"
                                        size={24}
                                        color={connection ? '#007AFF' : theme.colors.textSecondary}
                                    />
                                </Pressable>
                            )}
                        />
                    );
                })}
            </ItemGroup>

            <ItemGroup
                title={t('gitProviders.sshKeys')}
                footer={keys.length === 0 && !loading && connection
                    ? t('gitProviders.noSshKeys')
                    : undefined}
            >
                {loading && keys.length === 0 && (
                    <Item
                        title={t('common.loading')}
                        loading
                        showChevron={false}
                    />
                )}
                {keys.map((key) => (
                    <Item
                        key={key.remoteKeyId}
                        testID={`git-provider-key-${key.remoteKeyId}`}
                        title={key.label || t('gitProviders.sshKeys')}
                        subtitle={`${key.fingerprint}\n${key.publicKey}`}
                        subtitleLines={3}
                        showChevron={false}
                        rightElement={(
                            <Pressable
                                testID={`git-provider-key-delete-${key.remoteKeyId}`}
                                accessibilityLabel={t('gitProviders.removeSshKeyTitle')}
                                onPress={() => { void handleRemoveKey(key); }}
                                disabled={busy}
                                style={styles.deleteButton}
                            >
                                <Ionicons name="trash-outline" size={20} color={theme.colors.textDestructive} />
                            </Pressable>
                        )}
                    />
                ))}
            </ItemGroup>
        </ItemList>
    );
});

const styles = StyleSheet.create({
    deleteButton: {
        padding: 8,
    },
});
