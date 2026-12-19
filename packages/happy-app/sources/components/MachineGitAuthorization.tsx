import * as React from 'react';
import { ActivityIndicator } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useUnistyles } from 'react-native-unistyles';
import { Item } from '@/components/Item';
import { ItemGroup } from '@/components/ItemGroup';
import { Switch } from '@/components/Switch';
import { Modal } from '@/modal';
import { t } from '@/text';
import { useMachineGitAuthorizations, type MachineGitAuthorizationProviderState } from '@/hooks/useMachineGitAuthorizations';
import type { GitProviderId } from '@/sync/gitProviders/types';
import { gitProviderErrorMessage } from '@/utils/gitProviderErrors';

export type MachineGitAuthorizationRow = {
    readonly connected: boolean;
    readonly account: string | null;
    readonly loading: boolean;
    readonly busy: boolean;
    readonly authorized: boolean;
    readonly error: string | null;
};

export type MachineGitAuthorizationSectionProps = {
    readonly rows: Record<GitProviderId, MachineGitAuthorizationRow>;
    readonly hasMachineKey: boolean;
    readonly keyLoading: boolean;
    readonly onToggle: (provider: GitProviderId, authorized: boolean) => void;
    readonly onOpenProviders?: () => void;
};

/**
 * The two per-provider authorization rows, without any store dependency so the layout fixture can
 * exercise every state. The live screen wraps this with `MachineGitAuthorization`.
 */
export const MachineGitAuthorizationSection = React.memo(function MachineGitAuthorizationSection(
    props: MachineGitAuthorizationSectionProps,
) {
    const { theme } = useUnistyles();

    const renderRow = (provider: GitProviderId) => {
        const row = props.rows[provider];
        const name = provider === 'github' ? t('gitProviders.github') : t('gitProviders.bitbucket');
        const loading = props.keyLoading || row.loading;
        const subtitle = row.connected
            ? (loading ? t('common.loading') : row.error ?? t('gitProviders.connectedAs', { account: row.account ?? '' }))
            : (loading ? t('common.loading') : t('gitProviders.notConnected'));
        const canOpenProviders = !row.connected && !loading && !!props.onOpenProviders;

        return (
            <Item
                key={provider}
                testID={`machine-git-${provider}`}
                title={name}
                subtitle={subtitle}
                icon={
                    <Ionicons
                        name={provider === 'github' ? 'logo-github' : 'git-network-outline'}
                        size={29}
                        color={row.connected ? theme.colors.status.connected : theme.colors.textSecondary}
                    />
                }
                onPress={canOpenProviders ? props.onOpenProviders : undefined}
                showChevron={canOpenProviders}
                rightElement={row.connected || loading ? (
                    loading || row.busy ? (
                        <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                    ) : (
                        <Switch
                            testID={`machine-git-${provider}-switch`}
                            value={row.authorized}
                            disabled={!props.hasMachineKey || row.busy}
                            onValueChange={(next) => props.onToggle(provider, next)}
                        />
                    )
                ) : undefined}
            />
        );
    };

    const footer = props.keyLoading
        ? t('machine.gitAuthorizationKeyPending')
        : !props.hasMachineKey
            ? t('machine.gitAuthorizationNoKey')
            : t('machine.gitAuthorizationHint');

    return (
        <ItemGroup title={t('machine.gitAuthorization')} footer={footer}>
            {renderRow('github')}
            {renderRow('bitbucket')}
        </ItemGroup>
    );
});

function rowFromState(state: MachineGitAuthorizationProviderState): MachineGitAuthorizationRow {
    return {
        connected: state.connected,
        account: state.account,
        loading: state.loading,
        busy: state.busy,
        authorized: state.authorized,
        error: state.error ? gitProviderErrorMessage(state.error) : null,
    };
}

/** Per-machine GitHub/Bitbucket authorization backed by the paired machine key. */
export const MachineGitAuthorization = React.memo(function MachineGitAuthorization(props: {
    machineId: string;
    host?: string | null;
    displayName?: string | null;
    onOpenProviders?: () => void;
}) {
    const auth = useMachineGitAuthorizations({
        machineId: props.machineId,
        host: props.host,
        displayName: props.displayName,
    });

    const handleToggle = React.useCallback((provider: GitProviderId, next: boolean) => {
        if (!next) {
            void Modal.confirm(
                t('gitProviders.removeSshKeyTitle'),
                t('gitProviders.removeSshKeyMessage'),
                { confirmText: t('common.delete'), destructive: true },
            ).then((confirmed) => {
                if (!confirmed) return;
                void auth.setAuthorized(provider, false).catch((error) => {
                    Modal.alert(t('common.error'), gitProviderErrorMessage(error));
                });
            });
            return;
        }
        void auth.setAuthorized(provider, true).catch((error) => {
            Modal.alert(t('common.error'), gitProviderErrorMessage(error));
        });
    }, [auth.setAuthorized]);

    return (
        <MachineGitAuthorizationSection
            rows={{
                github: rowFromState(auth.providers.github),
                bitbucket: rowFromState(auth.providers.bitbucket),
            }}
            hasMachineKey={auth.machineKey !== null}
            keyLoading={auth.machineKeyLoading}
            onToggle={handleToggle}
            onOpenProviders={props.onOpenProviders}
        />
    );
});
