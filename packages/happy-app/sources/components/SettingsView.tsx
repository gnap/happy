import { View, ScrollView, Pressable, Platform, Linking } from 'react-native';
import { Image } from 'expo-image';
import * as React from 'react';
import { Text } from '@/components/StyledText';
import { useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import Constants from 'expo-constants';
import { useAuth } from '@/auth/AuthContext';
import { Typography } from "@/constants/Typography";
import { Item } from '@/components/Item';
import { ItemGroup } from '@/components/ItemGroup';
import { ItemList } from '@/components/ItemList';
import { useConnectTerminal } from '@/hooks/useConnectTerminal';
import { useEntitlement, useLocalSettingMutable, useSetting } from '@/sync/storage';
import { sync } from '@/sync/sync';
import { isUsingCustomServer } from '@/sync/serverConfig';
import { trackPaywallButtonClicked, trackWhatsNewClicked } from '@/track';
import { Modal } from '@/modal';
import { useMultiClick } from '@/hooks/useMultiClick';
import { useAllMachines, useMachinesMap, useMachinePresenceMap, useLanSightings, useRelayDirectory, useRelayEndpoints, useMachineBadgeInputs } from '@/sync/storage';
import { collectMachineChoices } from '@/sync/machineChoices';
import { MachinePresenceBadge } from '@/components/MachinePresenceBadge';
import { MACHINE_PRESENCE_COLORS } from '@/sync/machinePresence';
import { machineIsReachable } from '@/utils/machineUtils';
import { useUnistyles } from 'react-native-unistyles';
import { layout } from '@/components/layout';
import { useHappyAction } from '@/hooks/useHappyAction';
import { useGitProviderConnection } from '@/sync/gitProviders/store';
import { disconnectService } from '@/sync/apiServices';
import { useProfile } from '@/sync/storage';
import { getDisplayName, getAvatarUrl, getBio } from '@/sync/profile';
import { Avatar } from '@/components/Avatar';
import { t } from '@/text';

/** What the machine list is sorted by: the name it shows, or the id when it has none. */
function machineSortName(machine: { id: string; metadata?: { host?: string | null } | null }): string {
    return (machine.metadata?.host || machine.id).toLowerCase();
}

export const SettingsView = React.memo(function SettingsView() {
    const { theme } = useUnistyles();
    const router = useRouter();
    const appVersion = Constants.expoConfig?.version || '1.0.0';
    const auth = useAuth();
    const [devModeEnabled, setDevModeEnabled] = useLocalSettingMutable('devModeEnabled');
    const isPro = __DEV__ || useEntitlement('pro');
    const experiments = useSetting('experiments');
    const isCustomServer = isUsingCustomServer();
    // Unfiltered: `useAllMachines` hides every machine the server reports inactive, which would
    // hide exactly the hosts worth looking at here — an offline machine is still worth listing
    // (it may be reachable on the LAN), and hiding it also hides the reason it is interesting.
    const machinesById = useMachinesMap();
    /**
     * Online first, and within that, by name.
     *
     * The reachable machines are the ones being looked for, so they belong at the top — but the
     * *order inside each group* has to be one nobody has to re-read. This used to be "most recently
     * active", which reshuffled the list every time a machine merely reported in, and a list that
     * reorders under the finger is one where the wrong machine gets tapped.
     *
     * So a machine's row moves when its state changes — which is information, and rare — and never
     * because something somewhere else did something.
     */
    /** What a machine's glyphs should show, from the channels — the same source the session list uses. */
    const badgeInputs = useMachineBadgeInputs();
    /** How each machine is being reached, which is also what the sort below orders them by. */
    const machinePresence = useMachinePresenceMap();
    const allMachines = React.useMemo(
        () => Object.values(machinesById).sort((a, b) => {
            // Online-first, where online means anything is reaching it — the server's own flag is
            // the spawn question, and a machine on the LAN sorted below an unreachable one.
            const online = (machineIsReachable(machinePresence[b.id] ?? 'offline') ? 1 : 0)
                - (machineIsReachable(machinePresence[a.id] ?? 'offline') ? 1 : 0);
            if (online !== 0) return online;
            const byName = machineSortName(a).localeCompare(machineSortName(b));
            return byName !== 0 ? byName : a.id.localeCompare(b.id);
        }),
        [machinesById, machinePresence]
    );
    /** One row per computer: Happy CLI and Happy Agent on the same host are siblings. */
    const machineChoices = React.useMemo(() => collectMachineChoices(allMachines), [allMachines]);
    const lanSightings = useLanSightings();
    const relayDirectory = useRelayDirectory();
    const relayEndpoints = useRelayEndpoints();
    const profile = useProfile();
    const githubProvider = useGitProviderConnection('github');
    const bitbucketProvider = useGitProviderConnection('bitbucket');
    const displayName = getDisplayName(profile);
    const avatarUrl = getAvatarUrl(profile);
    const bio = getBio(profile);

    const { connectTerminal, connectWithUrl, isLoading } = useConnectTerminal();

    const handleGitHub = async () => {
        const url = 'https://github.com/slopus/happy';
        const supported = await Linking.canOpenURL(url);
        if (supported) {
            await Linking.openURL(url);
        }
    };

    const handleReportIssue = async () => {
        const url = 'https://github.com/slopus/happy/issues';
        const supported = await Linking.canOpenURL(url);
        if (supported) {
            await Linking.openURL(url);
        }
    };

    const handleSubscribe = async () => {
        trackPaywallButtonClicked();
        const result = await sync.presentPaywall();
        if (!result.success) {
            console.error('Failed to present paywall:', result.error);
        } else if (result.purchased) {
            console.log('Purchase successful!');
        }
    };

    // Use the multi-click hook for version clicks
    const handleVersionClick = useMultiClick(() => {
        // Toggle dev mode
        const newDevMode = !devModeEnabled;
        setDevModeEnabled(newDevMode);
        Modal.alert(
            t('modals.developerMode'),
            newDevMode ? t('modals.developerModeEnabled') : t('modals.developerModeDisabled')
        );
    }, {
        requiredClicks: 10,
        resetTimeout: 2000
    });

    // Connection status
    const isAnthropicConnected = profile.connectedServices?.includes('anthropic') || false;
    const githubAccount = githubProvider.connection?.provider === 'github'
        ? githubProvider.connection.login
        : null;
    const bitbucketAccount = bitbucketProvider.connection?.provider === 'bitbucket'
        ? (bitbucketProvider.connection.displayName || bitbucketProvider.connection.email)
        : null;

    // Anthropic connection
    const [connectingAnthropic, connectAnthropic] = useHappyAction(async () => {
        router.push('/settings/connect/claude');
    });

    // Anthropic disconnection
    const [disconnectingAnthropic, handleDisconnectAnthropic] = useHappyAction(async () => {
        const confirmed = await Modal.confirm(
            t('modals.disconnectService', { service: 'Claude' }),
            t('modals.disconnectServiceConfirm', { service: 'Claude' }),
            { confirmText: t('modals.disconnect'), destructive: true }
        );
        if (confirmed) {
            await disconnectService(auth.credentials!, 'anthropic');
            await sync.refreshProfile();
        }
    });


    return (

        <ItemList style={{ paddingTop: 0 }}>
            {/* The unified profile head: the account's picture, name and line
                on the grouped ground. The old white logo card was the last
                remnant of the pre-card settings page. */}
            <View style={{ maxWidth: layout.maxWidth, alignSelf: 'center', width: '100%' }}>
                <View style={{ alignItems: 'center', paddingTop: 24, paddingBottom: 4, paddingHorizontal: 24 }}>
                    {profile.firstName ? (
                        <>
                            <View style={{ marginBottom: 12 }}>
                                <Avatar
                                    id={profile.id}
                                    size={90}
                                    imageUrl={avatarUrl}
                                    thumbhash={profile.avatar?.thumbhash}
                                />
                            </View>
                            <Text style={{ fontSize: 22, lineHeight: 28, fontWeight: '600', color: theme.colors.text, textAlign: 'center' }}>
                                {displayName}
                            </Text>
                            {bio && (
                                <Text style={{ fontSize: 13, lineHeight: 18, color: theme.colors.textSecondary, textAlign: 'center', marginTop: 2 }}>
                                    {bio}
                                </Text>
                            )}
                        </>
                    ) : (
                        <Image
                            source={theme.dark ? require('@/assets/images/logotype-light.png') : require('@/assets/images/logotype-dark.png')}
                            contentFit="contain"
                            style={{ width: 240, height: 72 }}
                        />
                    )}
                </View>
            </View>

            {/* Connect Terminal - Only show on native platforms */}
            {Platform.OS !== 'web' && (
                <ItemGroup>
                    <Item
                        title={t('settings.scanQrCodeToAuthenticate')}
                        icon={<Ionicons name="qr-code-outline" size={29} color="#007AFF" />}
                        onPress={connectTerminal}
                        loading={isLoading}
                        showChevron={false}
                    />
                    <Item
                        title={t('connect.enterUrlManually')}
                        icon={<Ionicons name="link-outline" size={29} color="#007AFF" />}
                        onPress={async () => {
                            const url = await Modal.prompt(
                                t('modals.authenticateTerminal'),
                                t('modals.pasteUrlFromTerminal'),
                                {
                                    placeholder: 'happy://terminal?...',
                                    confirmText: t('common.authenticate')
                                }
                            );
                            if (url?.trim()) {
                                connectWithUrl(url.trim());
                            }
                        }}
                        showChevron={false}
                    />
                </ItemGroup>
            )}

            {/* Support Us */}
            <ItemGroup>
                <Item
                    title={t('settings.supportUs')}
                    subtitle={isPro ? t('settings.supportUsSubtitlePro') : t('settings.supportUsSubtitle')}
                    icon={<Ionicons name="heart" size={29} color="#FF3B30" />}
                    showChevron={false}
                    onPress={isPro ? undefined : handleSubscribe}
                />
            </ItemGroup>

            <ItemGroup title={t('settings.connectedAccounts')}>
                <Item
                    testID="settings-connect-claude"
                    title="Claude Code"
                    subtitle={isAnthropicConnected
                        ? t('settingsAccount.statusActive')
                        : t('settings.connectAccount')
                    }
                    icon={
                        <Image
                            source={require('@/assets/images/icon-claude.png')}
                            style={{ width: 29, height: 29 }}
                            contentFit="contain"
                        />
                    }
                    onPress={isAnthropicConnected ? handleDisconnectAnthropic : connectAnthropic}
                    loading={connectingAnthropic || disconnectingAnthropic}
                    showChevron={false}
                />
            </ItemGroup>

            <ItemGroup title={t('settings.gitProviders')}>
                <Item
                    testID="settings-git-provider-github"
                    title={t('gitProviders.github')}
                    subtitle={githubAccount
                        ? t('gitProviders.connectedAs', { account: githubAccount })
                        : t('gitProviders.notConnected')
                    }
                    icon={
                        <Ionicons
                            name="logo-github"
                            size={29}
                            color={githubAccount ? theme.colors.status.connected : theme.colors.textSecondary}
                        />
                    }
                    onPress={() => router.push('/settings/git-providers' as any)}
                />
                <Item
                    testID="settings-git-provider-bitbucket"
                    title={t('gitProviders.bitbucket')}
                    subtitle={bitbucketAccount
                        ? t('gitProviders.connectedAs', { account: bitbucketAccount })
                        : t('gitProviders.notConnected')
                    }
                    icon={
                        <Ionicons
                            name="git-network-outline"
                            size={29}
                            color={bitbucketAccount ? theme.colors.status.connected : theme.colors.textSecondary}
                        />
                    }
                    onPress={() => router.push('/settings/git-providers' as any)}
                />
            </ItemGroup>

            {/* Social */}
            {/* <ItemGroup title={t('settings.social')}>
                <Item
                    title={t('navigation.friends')}
                    subtitle={t('friends.manageFriends')}
                    icon={<Ionicons name="people-outline" size={29} color="#007AFF" />}
                    onPress={() => router.push('/friends')}
                />
            </ItemGroup> */}

            {/* Machines (sorted: online first, then last seen desc) */}
            {allMachines.length > 0 && (
                <ItemGroup title={t('settings.machines')}>
                    {machineChoices.map((choice) => {
                        // Which channel this device would actually use, named. One word cannot say
                        // "on our network" and "reachable some other way" at once, and the whole
                        // question here is whether a machine is on *this* network — so the row says
                        // which channel it is on, and the colour is that channel's own.
                        const presences = choice.machineIds.map((id) => machinePresence[id] ?? 'offline');
                        const presence = presences.find((candidate) => candidate !== 'offline') ?? 'offline';
                        const isOnline = presence !== 'offline' && presence !== 'server';
                        const statusLabel = presence === 'lan' ? t('status.lan')
                            : presence === 'relay' ? t('sessionInfo.channelRelay')
                                : presence === 'server' ? t('sessionInfo.channelServer')
                                    : t('status.offline');
                        const machine = choice.machines[0] ?? null;
                        const host = machine?.metadata?.host || 'Unknown';
                        const displayName = machine?.metadata?.displayName;
                        const platform = machine?.metadata?.platform || '';

                        // Use displayName if available, otherwise use host
                        const title = choice.name;

                        // Build subtitle: show hostname if different from title, plus platform and status
                        let subtitle = '';
                        if (displayName && displayName !== host) {
                            subtitle = host;
                        }
                        if (platform) {
                            subtitle = subtitle ? `${subtitle} • ${platform}` : platform;
                        }
                        subtitle = subtitle ? `${subtitle} • ${statusLabel}` : statusLabel;

                        return (
                            <Item
                                key={choice.id}
                                title={title}
                                subtitle={subtitle}
                                icon={
                                    <Ionicons
                                        name="desktop-outline"
                                        size={29}
                                        color={isOnline ? theme.colors.status.connected : theme.colors.status.disconnected}
                                    />
                                }
                                rightElement={
                                    <MachinePresenceBadge
                                        machineId={choice.id}
                                        {...badgeInputs(choice.id)}
                                    />
                                }
                                onPress={() => router.push(`/machine/${choice.id}`)}
                            />
                        );
                    })}
                </ItemGroup>
            )}

            {/* Features */}
            <ItemGroup title={t('settings.features')}>
                <Item
                    title={t('settings.account')}
                    subtitle={t('settings.accountSubtitle')}
                    icon={<Ionicons name="person-circle-outline" size={29} color="#007AFF" />}
                    onPress={() => router.push('/settings/account')}
                />
                <Item
                    testID="settings-appearance"
                    title={t('settings.appearance')}
                    subtitle={t('settings.appearanceSubtitle')}
                    icon={<Ionicons name="color-palette-outline" size={29} color="#5856D6" />}
                    onPress={() => router.push('/settings/appearance')}
                />
                <Item
                    title={t('settings.voiceAssistant')}
                    subtitle={t('settings.voiceAssistantSubtitle')}
                    icon={<Ionicons name="mic-outline" size={29} color="#34C759" />}
                    onPress={() => router.push('/settings/voice')}
                />
                <Item
                    testID="settings-features"
                    title={t('settings.featuresTitle')}
                    subtitle={t('settings.featuresSubtitle')}
                    icon={<Ionicons name="flask-outline" size={29} color="#FF9500" />}
                    onPress={() => router.push('/settings/features')}
                />
                <Item
                    testID="settings-profiles"
                    title={t('settings.profiles')}
                    subtitle={t('settings.profilesSubtitle')}
                    icon={<Ionicons name="person-outline" size={29} color="#AF52DE" />}
                    onPress={() => router.push('/settings/profiles')}
                />
                {experiments && (
                    <Item
                        title={t('settings.usage')}
                        subtitle={t('settings.usageSubtitle')}
                        icon={<Ionicons name="analytics-outline" size={29} color="#007AFF" />}
                        onPress={() => router.push('/settings/usage')}
                    />
                )}
            </ItemGroup>

            {/* Developer */}
            {(__DEV__ || devModeEnabled) && (
                <ItemGroup title={t('settings.developer')}>
                    <Item
                        title={t('settings.developerTools')}
                        icon={<Ionicons name="construct-outline" size={29} color="#5856D6" />}
                        onPress={() => router.push('/dev')}
                        testID="settings-developer-tools"
                    />
                </ItemGroup>
            )}

            {/* About */}
            <ItemGroup title={t('settings.about')} footer={t('settings.aboutFooter')}>
                <Item
                    title={t('settings.whatsNew')}
                    subtitle={t('settings.whatsNewSubtitle')}
                    icon={<Ionicons name="sparkles-outline" size={29} color="#FF9500" />}
                    onPress={() => {
                        trackWhatsNewClicked();
                        router.push('/changelog');
                    }}
                    testID="settings-whats-new"
                />
                <Item
                    title={t('settings.github')}
                    icon={<Ionicons name="logo-github" size={29} color={theme.colors.text} />}
                    detail="slopus/happy"
                    onPress={handleGitHub}
                />
                <Item
                    title={t('settings.reportIssue')}
                    icon={<Ionicons name="bug-outline" size={29} color="#FF3B30" />}
                    onPress={handleReportIssue}
                />
                <Item
                    title={t('settings.privacyPolicy')}
                    icon={<Ionicons name="shield-checkmark-outline" size={29} color="#007AFF" />}
                    onPress={async () => {
                        const url = 'https://happy.engineering/privacy/';
                        const supported = await Linking.canOpenURL(url);
                        if (supported) {
                            await Linking.openURL(url);
                        }
                    }}
                />
                <Item
                    title={t('settings.termsOfService')}
                    icon={<Ionicons name="document-text-outline" size={29} color="#007AFF" />}
                    onPress={async () => {
                        const url = 'https://github.com/slopus/happy/blob/main/TERMS.md';
                        const supported = await Linking.canOpenURL(url);
                        if (supported) {
                            await Linking.openURL(url);
                        }
                    }}
                />
                {Platform.OS === 'ios' && (
                    <Item
                        title={t('settings.eula')}
                        icon={<Ionicons name="document-text-outline" size={29} color="#007AFF" />}
                        onPress={async () => {
                            const url = 'https://www.apple.com/legal/internet-services/itunes/dev/stdeula/';
                            const supported = await Linking.canOpenURL(url);
                            if (supported) {
                                await Linking.openURL(url);
                            }
                        }}
                    />
                )}
                <Item
                    title={t('common.version')}
                    detail={appVersion}
                    icon={<Ionicons name="information-circle-outline" size={29} color={theme.colors.textSecondary} />}
                    onPress={handleVersionClick}
                    showChevron={false}
                />
            </ItemGroup>

        </ItemList>
    );
});
