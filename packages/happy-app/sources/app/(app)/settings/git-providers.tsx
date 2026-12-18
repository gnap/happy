import React, { useEffect, useRef, useState } from 'react';
import { useRouter } from 'expo-router';
import * as Clipboard from 'expo-clipboard';
import * as WebBrowser from 'expo-web-browser';
import { Ionicons } from '@expo/vector-icons';
import { useUnistyles } from 'react-native-unistyles';
import { Item } from '@/components/Item';
import { ItemGroup } from '@/components/ItemGroup';
import { ItemList } from '@/components/ItemList';
import { Modal } from '@/modal';
import { t } from '@/text';
import { useGitProviderConnection } from '@/sync/gitProviders/store';
import {
    connectGitHubToken,
    githubDeviceFlowClientId,
    pollGitHubDeviceToken,
    startGitHubDeviceFlow,
} from '@/sync/gitProviders/github';
import { connectBitbucketToken } from '@/sync/gitProviders/bitbucket';
import { GitProviderApiError, type GitProviderId } from '@/sync/gitProviders/types';

type DeviceFlowState = {
    readonly deviceCode: string;
    readonly userCode: string;
    readonly verificationUri: string;
    readonly interval: number;
    readonly expiresAt: number;
};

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

function syncFooter(entry: { error: string | null; pending: unknown }, invalid: boolean): string | undefined {
    if (invalid) return t('gitProviders.invalidDocument');
    if (entry.error) return t('gitProviders.syncError');
    if (entry.pending) return t('gitProviders.pendingSync');
    return undefined;
}

export default React.memo(function GitProvidersScreen() {
    const router = useRouter();
    const { theme } = useUnistyles();
    const github = useGitProviderConnection('github');
    const bitbucket = useGitProviderConnection('bitbucket');

    const [githubBusy, setGithubBusy] = useState(false);
    const [bitbucketBusy, setBitbucketBusy] = useState(false);
    const [flow, setFlow] = useState<DeviceFlowState | null>(null);
    const clientId = githubDeviceFlowClientId();

    const saveGitHubRef = useRef(github.saveConnection);
    saveGitHubRef.current = github.saveConnection;

    // Poll one GitHub Device Flow authorization until it completes, expires, or is cancelled.
    useEffect(() => {
        if (!flow || !clientId) return;
        let cancelled = false;
        let timer: ReturnType<typeof setTimeout> | null = null;
        let intervalMs = Math.max(1, flow.interval) * 1000;
        let polling = false;

        const stopWithError = (message: string) => {
            if (cancelled) return;
            setFlow(null);
            Modal.alert(t('common.error'), message);
        };

        const schedule = () => {
            timer = setTimeout(poll, intervalMs);
        };

        const poll = async () => {
            if (cancelled || polling) return;
            if (Date.now() >= flow.expiresAt) {
                stopWithError(t('gitProviders.deviceFlowExpired'));
                return;
            }
            polling = true;
            try {
                const result = await pollGitHubDeviceToken({
                    clientId,
                    deviceCode: flow.deviceCode,
                });
                if (cancelled) return;
                if (result.kind === 'token') {
                    const connection = await connectGitHubToken({ token: result.token });
                    if (cancelled) return;
                    await saveGitHubRef.current(connection);
                    if (cancelled) return;
                    setFlow(null);
                    return;
                }
                polling = false;
                if (result.kind === 'slow-down') {
                    intervalMs = Math.max(1, result.interval) * 1000;
                    schedule();
                    return;
                }
                if (result.kind === 'expired') {
                    stopWithError(t('gitProviders.deviceFlowExpired'));
                    return;
                }
                if (result.kind === 'denied') {
                    stopWithError(t('gitProviders.deviceFlowDenied'));
                    return;
                }
                schedule();
            } catch (error) {
                if (cancelled) return;
                polling = false;
                stopWithError(providerErrorMessage(error));
            }
        };

        schedule();
        return () => {
            cancelled = true;
            if (timer) clearTimeout(timer);
        };
    }, [flow, clientId]);

    async function startGitHubFlow() {
        if (!clientId) {
            await promptForGitHubToken();
            return;
        }
        setGithubBusy(true);
        try {
            const started = await startGitHubDeviceFlow({ clientId });
            setFlow({
                deviceCode: started.deviceCode,
                userCode: started.userCode,
                verificationUri: started.verificationUri,
                interval: started.interval,
                expiresAt: Date.now() + started.expiresIn * 1000,
            });
        } catch (error) {
            Modal.alert(t('common.error'), providerErrorMessage(error));
        } finally {
            setGithubBusy(false);
        }
    }

    async function promptForGitHubToken() {
        const token = await Modal.prompt(
            t('gitProviders.tokenPromptTitle'),
            t('gitProviders.tokenPromptMessage'),
            {
                placeholder: t('gitProviders.tokenPlaceholder'),
                inputType: 'secure-text',
                confirmText: t('common.continue'),
            },
        );
        if (!token?.trim()) return;
        setGithubBusy(true);
        try {
            const connection = await connectGitHubToken({ token: token.trim() });
            await github.saveConnection(connection);
        } catch (error) {
            Modal.alert(t('common.error'), providerErrorMessage(error));
        } finally {
            setGithubBusy(false);
        }
    }

    async function connectBitbucket() {
        const email = await Modal.prompt(
            t('gitProviders.bitbucketEmailTitle'),
            t('gitProviders.bitbucketEmailMessage'),
            {
                placeholder: t('gitProviders.bitbucketEmailPlaceholder'),
                inputType: 'email-address',
                confirmText: t('common.continue'),
            },
        );
        if (!email?.trim()) return;
        const token = await Modal.prompt(
            t('gitProviders.bitbucketTokenTitle'),
            t('gitProviders.bitbucketScopeHint'),
            {
                placeholder: t('gitProviders.bitbucketTokenPlaceholder'),
                inputType: 'secure-text',
                confirmText: t('common.continue'),
            },
        );
        if (!token?.trim()) return;
        setBitbucketBusy(true);
        try {
            const connection = await connectBitbucketToken({
                email: email.trim(),
                token: token.trim(),
            });
            await bitbucket.saveConnection(connection);
        } catch (error) {
            Modal.alert(t('common.error'), providerErrorMessage(error));
        } finally {
            setBitbucketBusy(false);
        }
    }

    async function disconnectProvider(provider: GitProviderId, save: (next: null) => Promise<unknown>) {
        const name = provider === 'github' ? t('gitProviders.github') : t('gitProviders.bitbucket');
        const confirmed = await Modal.confirm(
            t('gitProviders.disconnectConfirm', { provider: name }),
            t('gitProviders.disconnectConfirmMessage'),
            { confirmText: t('modals.disconnect'), destructive: true },
        );
        if (!confirmed) return;
        if (provider === 'github') setGithubBusy(true);
        else setBitbucketBusy(true);
        try {
            await save(null);
        } catch (error) {
            Modal.alert(t('common.error'), providerErrorMessage(error));
        } finally {
            if (provider === 'github') setGithubBusy(false);
            else setBitbucketBusy(false);
        }
    }

    const githubConnection = github.connection?.provider === 'github' ? github.connection : null;
    const bitbucketConnection = bitbucket.connection?.provider === 'bitbucket' ? bitbucket.connection : null;
    const githubInvalid = github.decoding.kind === 'invalid';
    const bitbucketInvalid = bitbucket.decoding.kind === 'invalid';

    const githubSubtitle = githubConnection
        ? t('gitProviders.connectedAs', { account: githubConnection.login })
        : t('gitProviders.notConnected');
    const bitbucketSubtitle = bitbucketConnection
        ? t('gitProviders.connectedAs', {
            account: bitbucketConnection.displayName || bitbucketConnection.email,
        })
        : t('gitProviders.notConnected');

    return (
        <ItemList>
            <ItemGroup
                title={t('gitProviders.github')}
                footer={syncFooter(github.entry, githubInvalid) ?? t('gitProviders.tokenStoredHint')}
            >
                <Item
                    testID="git-provider-github-status"
                    title={t('gitProviders.github')}
                    subtitle={githubSubtitle}
                    icon={
                        <Ionicons
                            name="logo-github"
                            size={29}
                            color={githubConnection ? theme.colors.status.connected : theme.colors.textSecondary}
                        />
                    }
                    showChevron={false}
                />
                {flow ? (
                    <>
                        <Item
                            testID="git-provider-github-device-code"
                            title={flow.userCode}
                            subtitle={t('gitProviders.deviceCodeInstructions')}
                            icon={<Ionicons name="key-outline" size={29} color="#007AFF" />}
                            onPress={async () => {
                                await Clipboard.setStringAsync(flow.userCode);
                                Modal.alert(t('common.copied'), flow.userCode);
                            }}
                            showChevron={false}
                        />
                        <Item
                            testID="git-provider-github-device-open"
                            title={t('gitProviders.openGitHub')}
                            subtitle={t('gitProviders.waitingForAuthorization')}
                            icon={<Ionicons name="open-outline" size={29} color="#007AFF" />}
                            onPress={() => { void WebBrowser.openBrowserAsync(flow.verificationUri); }}
                        />
                        <Item
                            testID="git-provider-github-device-cancel"
                            title={t('common.cancel')}
                            destructive
                            showChevron={false}
                            onPress={() => setFlow(null)}
                        />
                    </>
                ) : githubConnection ? (
                    <>
                        <Item
                            testID="git-provider-github-ssh-keys"
                            title={t('gitProviders.manageSshKeys')}
                            icon={<Ionicons name="key-outline" size={29} color="#5856D6" />}
                            onPress={() => router.push('/settings/git-provider-keys?provider=github' as any)}
                        />
                        <Item
                            testID="git-provider-github-reauthorize"
                            title={t('gitProviders.reauthorize')}
                            icon={<Ionicons name="refresh-outline" size={29} color="#FF9500" />}
                            onPress={startGitHubFlow}
                            loading={githubBusy}
                            showChevron={false}
                        />
                        <Item
                            testID="git-provider-github-disconnect"
                            title={t('gitProviders.disconnect')}
                            icon={<Ionicons name="log-out-outline" size={29} color="#FF3B30" />}
                            destructive
                            onPress={() => disconnectProvider('github', github.saveConnection)}
                            loading={githubBusy || github.entry.saving}
                            showChevron={false}
                        />
                    </>
                ) : (
                    <>
                        {clientId ? (
                            <Item
                                testID="git-provider-github-connect"
                                title={t('gitProviders.connectGitHub')}
                                icon={<Ionicons name="logo-github" size={29} color="#24292F" />}
                                onPress={startGitHubFlow}
                                loading={githubBusy}
                                showChevron={false}
                            />
                        ) : (
                            <Item
                                testID="git-provider-github-device-unavailable"
                                title={t('gitProviders.connectGitHub')}
                                subtitle={t('gitProviders.deviceFlowUnavailable')}
                                showChevron={false}
                                disabled
                            />
                        )}
                        <Item
                            testID="git-provider-github-connect-token"
                            title={t('gitProviders.connectWithToken')}
                            icon={<Ionicons name="key-outline" size={29} color="#007AFF" />}
                            onPress={promptForGitHubToken}
                            loading={githubBusy}
                            showChevron={false}
                        />
                    </>
                )}
            </ItemGroup>

            <ItemGroup
                title={t('gitProviders.bitbucket')}
                footer={syncFooter(bitbucket.entry, bitbucketInvalid) ?? t('gitProviders.tokenStoredHint')}
            >
                <Item
                    testID="git-provider-bitbucket-status"
                    title={t('gitProviders.bitbucket')}
                    subtitle={bitbucketConnection
                        ? `${bitbucketSubtitle} · ${bitbucketConnection.email}`
                        : bitbucketSubtitle}
                    icon={
                        <Ionicons
                            name="git-network-outline"
                            size={29}
                            color={bitbucketConnection ? theme.colors.status.connected : theme.colors.textSecondary}
                        />
                    }
                    showChevron={false}
                />
                {bitbucketConnection ? (
                    <>
                        <Item
                            testID="git-provider-bitbucket-ssh-keys"
                            title={t('gitProviders.manageSshKeys')}
                            icon={<Ionicons name="key-outline" size={29} color="#5856D6" />}
                            onPress={() => router.push('/settings/git-provider-keys?provider=bitbucket' as any)}
                        />
                        <Item
                            testID="git-provider-bitbucket-reauthorize"
                            title={t('gitProviders.reauthorize')}
                            icon={<Ionicons name="refresh-outline" size={29} color="#FF9500" />}
                            onPress={connectBitbucket}
                            loading={bitbucketBusy}
                            showChevron={false}
                        />
                        <Item
                            testID="git-provider-bitbucket-disconnect"
                            title={t('gitProviders.disconnect')}
                            icon={<Ionicons name="log-out-outline" size={29} color="#FF3B30" />}
                            destructive
                            onPress={() => disconnectProvider('bitbucket', bitbucket.saveConnection)}
                            loading={bitbucketBusy || bitbucket.entry.saving}
                            showChevron={false}
                        />
                    </>
                ) : (
                    <Item
                        testID="git-provider-bitbucket-connect"
                        title={t('gitProviders.connectBitbucket')}
                        icon={<Ionicons name="git-network-outline" size={29} color="#0052CC" />}
                        onPress={connectBitbucket}
                        loading={bitbucketBusy}
                        showChevron={false}
                    />
                )}
            </ItemGroup>
        </ItemList>
    );
});
