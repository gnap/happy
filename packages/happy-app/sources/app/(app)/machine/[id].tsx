import React, { useEffect, useState, useMemo, useCallback, useRef } from 'react';
import { View, Text, ScrollView, ActivityIndicator, RefreshControl, Platform, Pressable, TextInput } from 'react-native';
import { useLocalSearchParams, useRouter, Stack } from 'expo-router';
import { Item } from '@/components/Item';
import { ItemGroup } from '@/components/ItemGroup';
import { ItemList } from '@/components/ItemList';
import { Typography } from '@/constants/Typography';
import { useSessions, useAllMachines, useMachine, useDaemonVersions, useMachinePresence } from '@/sync/storage';
import { Ionicons, Octicons } from '@expo/vector-icons';
import type { Machine, Session } from '@/sync/storageTypes';
import type { LanFederationStatus } from '@/sync/lan/client';
import { machineStopDaemon, machineUpdateMetadata } from '@/sync/ops';
import { Modal } from '@/modal';
import { formatPathRelativeToHome, getSessionName, getSessionSubtitle } from '@/utils/sessionUtils';
import { machineIsReachable } from '@/utils/machineUtils';
import { sync } from '@/sync/sync';
import { useUnistyles, StyleSheet } from 'react-native-unistyles';
import { t } from '@/text';
import { useNavigateToSession } from '@/hooks/useNavigateToSession';
import { resolveAbsolutePath } from '@/utils/pathUtils';
import { MultiTextInput, type MultiTextInputHandle } from '@/components/MultiTextInput';
import { randomUUID } from 'expo-crypto';
import { getRigMachineCatalog, getRigMachineSpawnSelection, isRigMachineMetadata } from '@/sync/rigMachine';

const styles = StyleSheet.create((theme) => ({
    pathInputContainer: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        paddingHorizontal: 16,
        paddingVertical: 16,
    },
    pathInput: {
        flex: 1,
        borderRadius: 8,
        backgroundColor: theme.colors.input?.background ?? theme.colors.groupped.background,
        borderWidth: 1,
        borderColor: theme.colors.divider,
        minHeight: 44,
        position: 'relative',
        paddingHorizontal: 12,
        paddingVertical: Platform.select({ web: 10, ios: 8, default: 10 }) as any,
    },
    inlineSendButton: {
        position: 'absolute',
        right: 8,
        bottom: 10,
        width: 32,
        height: 32,
        borderRadius: 16,
        justifyContent: 'center',
        alignItems: 'center',
    },
    inlineSendActive: {
        backgroundColor: theme.colors.button.primary.background,
    },
    inlineSendInactive: {
        // Use a darker neutral in light theme to avoid blending into input
        backgroundColor: Platform.select({
            ios: theme.colors.permissionButton?.inactive?.background ?? theme.colors.surfaceHigh,
            android: theme.colors.permissionButton?.inactive?.background ?? theme.colors.surfaceHigh,
            default: theme.colors.permissionButton?.inactive?.background ?? theme.colors.surfaceHigh,
        }) as any,
    },
}));

export default function MachineDetailScreen() {
    const { theme } = useUnistyles();
    const { id: machineId } = useLocalSearchParams<{ id: string }>();
    const router = useRouter();
    /** What this machine last said it is running, which is the only current version there is. */
    const daemonVersions = useDaemonVersions();
    const sessions = useSessions();
    const machine = useMachine(machineId!);
    /**
     * Whether anything is reaching this machine, from the channels.
     *
     * What every status on this page is drawn from, and what the spawn buttons ask too: the spawn
     * ladder rides the daemon's own channels first, so a machine the server has not heard from is
     * still a machine that can start a session. Reading the server flag instead made both look
     * stopped.
     */
    const reachable = machineIsReachable(useMachinePresence(machineId));
    const isRigMachine = isRigMachineMetadata(machine?.metadata);
    const rigCatalog = useMemo(() => getRigMachineCatalog(machine?.metadata), [machine?.metadata]);
    const rigSpawnSelection = useMemo(() => getRigMachineSpawnSelection(rigCatalog), [rigCatalog]);

    const navigateToSession = useNavigateToSession();
    const [isRefreshing, setIsRefreshing] = useState(false);
    const [isStoppingDaemon, setIsStoppingDaemon] = useState(false);
    const [isRenamingMachine, setIsRenamingMachine] = useState(false);
    const [customPath, setCustomPath] = useState('');
    const [isSpawning, setIsSpawning] = useState(false);
    const inputRef = useRef<MultiTextInputHandle>(null);
    const [showAllPaths, setShowAllPaths] = useState(false);
    const machines = useAllMachines();
    const [federation, setFederation] = useState<LanFederationStatus | null>(null);
    const [federationLoading, setFederationLoading] = useState(false);
    const [federationBusy, setFederationBusy] = useState<string | null>(null);

    const otherMachines = useMemo(
        () => machines.filter((candidate) => candidate.id !== machineId),
        [machines, machineId],
    );

    const machineNameOf = useCallback((candidate: Machine | null | undefined): string => (
        candidate?.metadata?.displayName || candidate?.metadata?.host || candidate?.id || ''
    ), []);

    /**
     * The daemon's links, read when the screen opens and after every link change.
     *
     * Null is "this machine did not answer", not "no links": a machine on a build that predates the
     * route and a machine that is offline look the same here, and neither may be drawn as an empty
     * list that says the feature is off.
     */
    const loadFederation = useCallback(async () => {
        if (!machineId || !reachable) {
            setFederation(null);
            return;
        }
        setFederationLoading(true);
        try {
            setFederation(await sync.federationStatus(machineId));
        } finally {
            setFederationLoading(false);
        }
    }, [machineId, reachable]);

    useEffect(() => {
        void loadFederation();
    }, [loadFederation]);

    // A link is pending until the two daemons finish their signed hello. Poll while that is true;
    // the pull-to-refresh is for the rest of the page, not for a state that resolves in seconds.
    useEffect(() => {
        if (!federation?.links.some((link) => link.state === 'pending')) return;
        const timer = setInterval(() => void loadFederation(), 3_000);
        return () => clearInterval(timer);
    }, [federation, loadFederation]);

    // The LAN route becomes available a moment after the screen mounts (discovery/token). A failed
    // first read must not leave the section permanently saying the machine did not answer.
    useEffect(() => {
        if (!reachable) return;
        const timer = setInterval(() => void loadFederation(), 10_000);
        return () => clearInterval(timer);
    }, [reachable, loadFederation]);

    const runFederationAction = useCallback(async (
        other: Machine,
        action: 'link' | 'unlink',
    ) => {
        if (!machineId) return;
        const name = machineNameOf(other);
        setFederationBusy(other.id);
        try {
            const result = action === 'link'
                ? await sync.linkFederation(machineId, other.id)
                : await sync.unlinkFederation(machineId, other.id);
            if (!result.ok) {
                Modal.alert(t('common.error'), result.error ?? t('machine.federationError'));
                return;
            }
            await loadFederation();
        } finally {
            setFederationBusy(null);
        }
    }, [machineId, machineNameOf, loadFederation]);

    /**
     * One row per other machine, not a picker page.
     *
     * A daemon link is a fact about a pair of machines this App already lists, so the pair is the
     * interaction: tapping the row links it, tapping a linked row asks to unlink it.
     */
    const handleFederationRow = useCallback((other: Machine) => {
        const link = federation?.links.find((candidate) => candidate.machineId === other.id);
        const name = machineNameOf(other);
        if (link?.state === 'active') {
            Modal.alert(
                t('machine.unlinkFederationTitle'),
                t('machine.unlinkFederationBody', { machine: name }),
                [
                    { text: t('common.cancel'), style: 'cancel' },
                    {
                        text: t('machine.unlinkDaemon'),
                        style: 'destructive',
                        onPress: () => void runFederationAction(other, 'unlink'),
                    },
                ],
            );
            return;
        }
        Modal.alert(
            t('machine.linkFederationTitle'),
            t('machine.linkFederationBody', { machine: name }),
            [
                { text: t('common.cancel'), style: 'cancel' },
                {
                    text: t('machine.linkDaemon'),
                    onPress: () => void runFederationAction(other, 'link'),
                },
            ],
        );
    }, [federation, machineNameOf, runFederationAction]);

    // Variant D only

    const machineSessions = useMemo(() => {
        if (!sessions || !machineId) return [];

        return sessions.filter(item => {
            if (typeof item === 'string') return false;
            const session = item as Session;
            return session.metadata?.machineId === machineId;
        }) as Session[];
    }, [sessions, machineId]);

    const previousSessions = useMemo(() => {
        return [...machineSessions]
            .sort((a, b) => (b.updatedAt || 0) - (a.updatedAt || 0))
            .slice(0, 5);
    }, [machineSessions]);

    const recentPaths = useMemo(() => {
        const paths = new Set<string>();
        machineSessions.forEach(session => {
            if (session.metadata?.path) {
                paths.add(session.metadata.path);
            }
        });
        return Array.from(paths).sort();
    }, [machineSessions]);

    const pathsToShow = useMemo(() => {
        if (showAllPaths) return recentPaths;
        return recentPaths.slice(0, 5);
    }, [recentPaths, showAllPaths]);

    // Determine daemon status from metadata
    const daemonStatus = useMemo(() => {
        if (!machine) return 'unknown';

        // Check metadata for daemon status
        const metadata = machine.metadata as any;
        if (metadata?.daemonLastKnownStatus === 'shutting-down') {
            return 'stopped';
        }

        // What the channels are reaching it over. The server's own connection is the spawn question,
        // not this one: a daemon this device is talking to over the LAN is alive while the server has
        // no connection to it.
        return reachable ? 'likely alive' : 'stopped';
    }, [machine, reachable]);

    const handleStopDaemon = async () => {
        // Show confirmation modal using alert with buttons
        Modal.alert(
            'Stop Daemon?',
            'You will not be able to spawn new sessions on this machine until you restart the daemon on your computer again. Your current sessions will stay alive.',
            [
                {
                    text: 'Cancel',
                    style: 'cancel'
                },
                {
                    text: 'Stop Daemon',
                    style: 'destructive',
                    onPress: async () => {
                        setIsStoppingDaemon(true);
                        try {
                            const result = await machineStopDaemon(machineId!);
                            Modal.alert('Daemon Stopped', result.message);
                            // Refresh to get updated metadata
                            await sync.refreshMachines();
                        } catch (error) {
                            Modal.alert(t('common.error'), 'Failed to stop daemon. It may not be running.');
                        } finally {
                            setIsStoppingDaemon(false);
                        }
                    }
                }
            ]
        );
    };

    // inline control below

    const handleRefresh = async () => {
        setIsRefreshing(true);
        try {
            await sync.refreshMachines();
            await loadFederation();
        } finally {
            setIsRefreshing(false);
        }
    };

    const handleRenameMachine = async () => {
        if (!machine || !machineId) return;

        const newDisplayName = await Modal.prompt(
            'Rename Machine',
            'Give this machine a custom name. Leave empty to use the default hostname.',
            {
                defaultValue: machine.metadata?.displayName || '',
                placeholder: machine.metadata?.host || 'Enter machine name',
                cancelText: t('common.cancel'),
                confirmText: t('common.rename')
            }
        );

        if (newDisplayName !== null) {
            setIsRenamingMachine(true);
            try {
                const updatedMetadata = {
                    ...machine.metadata!,
                    displayName: newDisplayName.trim() || undefined
                };
                
                await machineUpdateMetadata(
                    machineId,
                    updatedMetadata,
                    machine.metadataVersion
                );
                
                Modal.alert(t('common.success'), 'Machine renamed successfully');
            } catch (error) {
                Modal.alert(
                    'Error',
                    error instanceof Error ? error.message : 'Failed to rename machine'
                );
                // Refresh to get latest state
                await sync.refreshMachines();
            } finally {
                setIsRenamingMachine(false);
            }
        }
    };

    const handleStartSession = async (approvedNewDirectoryCreation: boolean = false): Promise<void> => {
        if (!machine || !machineId) return;
        try {
            const pathToUse = (customPath.trim() || '~');
            if (!reachable) return;
            if (isRigMachine && !rigSpawnSelection) {
                Modal.alert(t('common.error'), t('newSession.failedToStart'));
                return;
            }
            setIsSpawning(true);
            const absolutePath = resolveAbsolutePath(pathToUse, machine?.metadata?.homeDir);
            // Same ladder as the new-session screen: the machine's own channels first, the server
            // only when neither can answer. A rig machine is asked for a Happy Agent session with
            // its catalog defaults and a client-owned request id; pending answers retry the same id.
            const rigRequestId = isRigMachine ? randomUUID() : undefined;
            const spawnOptions = isRigMachine
                ? {
                    machineId: machineId!,
                    directory: absolutePath,
                    approvedNewDirectoryCreation: true,
                    agent: 'rig' as const,
                    clientRequestId: rigRequestId,
                    spawnRequestId: rigRequestId,
                    providerId: rigSpawnSelection!.providerId,
                    modelId: rigSpawnSelection!.modelId,
                    effort: rigSpawnSelection!.effort,
                    permissionMode: rigSpawnSelection!.permissionMode,
                }
                : {
                    machineId: machineId!,
                    directory: absolutePath,
                    approvedNewDirectoryCreation,
                };
            let result = await sync.spawnSessionOnMachine(spawnOptions);
            if (isRigMachine) {
                for (let attempt = 0; result.type === 'pending' && attempt < 6; attempt += 1) {
                    const retryAfterMs = result.retryAfterMs;
                    await new Promise((resolve) => setTimeout(
                        resolve,
                        Math.min(10_000, Math.max(250, retryAfterMs ?? rigCatalog?.pendingRetryAfterMs ?? 2_000)),
                    ));
                    result = await sync.spawnSessionOnMachine(spawnOptions);
                }
            }
            switch (result.type) {
                case 'success':
                    // Dismiss machine picker & machine detail screen
                    router.back();
                    router.back();
                    navigateToSession(result.sessionId);
                    break;
                case 'accepted':
                    // The machine has a process; the server id follows through its sink. Open
                    // the row at its stable address instead of waiting for that id.
                    router.back();
                    router.back();
                    navigateToSession(result.sessionUid ?? result.tag);
                    break;
                case 'requestToApproveDirectoryCreation': {
                    const approved = await Modal.confirm('Create Directory?', `The directory '${result.directory}' does not exist. Would you like to create it?`, { cancelText: t('common.cancel'), confirmText: t('common.create') });
                    if (approved) {
                        await handleStartSession(true);
                    }
                    break;
                }
                case 'pending':
                    Modal.alert(t('common.success'), t('newSession.sessionCreatedPending'));
                    break;
                case 'error':
                    Modal.alert(t('common.error'), result.errorMessage);
                    break;
            }
        } catch (error) {
            let errorMessage = 'Failed to start session. Make sure the daemon is running on the target machine.';
            if (error instanceof Error && !error.message.includes('Failed to spawn session')) {
                errorMessage = error.message;
            }
            Modal.alert(t('common.error'), errorMessage);
        } finally {
            setIsSpawning(false);
        }
    };

    const pastUsedRelativePath = useCallback((session: Session) => {
        if (!session.metadata) return 'unknown path';
        return formatPathRelativeToHome(session.metadata.path, session.metadata.homeDir);
    }, []);

    if (!machine) {
        return (
            <>
                <Stack.Screen
                    options={{
                        headerShown: true,
                        headerTitle: '',
                        headerBackTitle: t('machine.back')
                    }}
                />
                <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center' }}>
                    <Text style={[Typography.default(), { fontSize: 16, color: '#666' }]}>
                        Machine not found
                    </Text>
                </View>
            </>
        );
    }

    const metadata = machine.metadata;
    const machineName = metadata?.displayName || metadata?.host || 'unknown machine';

    const spawnButtonDisabled = !customPath.trim() || isSpawning || !reachable || (isRigMachine && !rigSpawnSelection);

    return (
        <>
            <Stack.Screen
                options={{
                    headerShown: true,
                    headerTitle: () => (
                        <View style={{ alignItems: 'center' }}>
                            <View style={{ flexDirection: 'row', alignItems: 'center' }}>
                                <Ionicons
                                    name="desktop-outline"
                                    size={18}
                                    color={theme.colors.header.tint}
                                    style={{ marginRight: 6 }}
                                />
                                <Text style={[Typography.default('semiBold'), { fontSize: 17, color: theme.colors.header.tint }]}>
                                    {machineName}
                                </Text>
                            </View>
                            <View style={{ flexDirection: 'row', alignItems: 'center', marginTop: 2 }}>
                                <View style={{
                                    width: 6,
                                    height: 6,
                                    borderRadius: 3,
                                    backgroundColor: reachable ? '#34C759' : '#999',
                                    marginRight: 4
                                }} />
                                <Text style={[Typography.default(), {
                                    fontSize: 12,
                                    color: reachable ? '#34C759' : '#999'
                                }]}>
                                    {reachable ? t('status.online') : t('status.offline')}
                                </Text>
                            </View>
                        </View>
                    ),
                    headerRight: () => (
                        <Pressable
                            onPress={handleRenameMachine}
                            hitSlop={10}
                            style={{
                                opacity: isRenamingMachine ? 0.5 : 1
                            }}
                            disabled={isRenamingMachine}
                        >
                            <Octicons
                                name="pencil"
                                size={24}
                                color={theme.colors.text}
                            />
                        </Pressable>
                    ),
                    headerBackTitle: t('machine.back')
                }}
            />
            <ItemList
                refreshControl={
                    <RefreshControl
                        refreshing={isRefreshing}
                        onRefresh={handleRefresh}
                    />
                }
                keyboardShouldPersistTaps="handled"
            >
                {/* Launch section */}
                {machine && (
                    <>
                        {!reachable && (
                            <ItemGroup>
                                <Item
                                    title={t('machine.offlineUnableToSpawn')}
                                    subtitle={t('machine.offlineHelp')}
                                    subtitleLines={0}
                                    showChevron={false}
                                />
                            </ItemGroup>
                        )}
                        <ItemGroup title={t('machine.launchNewSessionInDirectory')}>
                        <View style={{ opacity: reachable ? 1 : 0.5 }}>
                            <View style={styles.pathInputContainer}>
                                <View style={[styles.pathInput, { paddingVertical: 8 }]}>
                                    <MultiTextInput
                                        ref={inputRef}
                                        value={customPath}
                                        onChangeText={setCustomPath}
                                        placeholder={'Enter custom path'}
                                        maxHeight={76}
                                        paddingTop={8}
                                        paddingBottom={8}
                                        paddingRight={48}
                                    />
                                    <Pressable
                                        onPress={() => handleStartSession()}
                                        disabled={spawnButtonDisabled}
                                        style={[
                                            styles.inlineSendButton,
                                            spawnButtonDisabled ? styles.inlineSendInactive : styles.inlineSendActive
                                        ]}
                                    >
                                        <Ionicons
                                            name="play"
                                            size={16}
                                            color={spawnButtonDisabled ? theme.colors.textSecondary : theme.colors.button.primary.tint}
                                            style={{ marginLeft: 1 }}
                                        />
                                    </Pressable>
                                </View>
                            </View>
                            <View style={{ paddingTop: 4 }} />
                            {pathsToShow.map((path, index) => {
                                const display = formatPathRelativeToHome(path, machine.metadata?.homeDir);
                                const isSelected = customPath.trim() === display;
                                const isLast = index === pathsToShow.length - 1;
                                const hideDivider = isLast && pathsToShow.length <= 5;
                                return (
                                    <Item
                                        key={path}
                                        title={display}
                                        leftElement={<Ionicons name="folder-outline" size={18} color={theme.colors.textSecondary} />}
                                        onPress={reachable ? () => {
                                            setCustomPath(display);
                                            setTimeout(() => inputRef.current?.focus(), 50);
                                        } : undefined}
                                        disabled={!reachable}
                                        selected={isSelected}
                                        showChevron={false}
                                        pressableStyle={isSelected ? { backgroundColor: theme.colors.surfaceSelected } : undefined}
                                        showDivider={!hideDivider}
                                    />
                                );
                            })}
                            {recentPaths.length > 5 && (
                                <Item
                                    title={showAllPaths ? t('machineLauncher.showLess') : t('machineLauncher.showAll', { count: recentPaths.length })}
                                    onPress={() => setShowAllPaths(!showAllPaths)}
                                    showChevron={false}
                                    showDivider={false}
                                    titleStyle={{
                                        textAlign: 'center',
                                        color: (theme as any).dark ? theme.colors.button.primary.tint : theme.colors.button.primary.background
                                    }}
                                />
                            )}
                        </View>
                        </ItemGroup>
                    </>
                )}

                {/* Daemon */}
                <ItemGroup title={t('machine.daemon')}>
                        <Item
                            title={t('machine.status')}
                            detail={daemonStatus}
                            detailStyle={{
                                color: daemonStatus === 'likely alive' ? '#34C759' : '#FF9500'
                            }}
                            showChevron={false}
                        />
                        <Item
                            title={t('machine.stopDaemon')}
                            titleStyle={{ 
                                color: daemonStatus === 'stopped' ? '#999' : '#FF9500' 
                            }}
                            onPress={daemonStatus === 'stopped' ? undefined : handleStopDaemon}
                            disabled={isStoppingDaemon || daemonStatus === 'stopped'}
                            rightElement={
                                isStoppingDaemon ? (
                                    <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                                ) : (
                                    <Ionicons 
                                        name="stop-circle" 
                                        size={20} 
                                        color={daemonStatus === 'stopped' ? '#999' : '#FF9500'} 
                                    />
                                )
                            }
                        />
                        {machine.daemonState && (
                            <>
                                {machine.daemonState.pid && (
                                    <Item
                                        title={t('machine.lastKnownPid')}
                                        subtitle={String(machine.daemonState.pid)}
                                        subtitleStyle={{ fontFamily: 'Menlo', fontSize: 13 }}
                                    />
                                )}
                                {machine.daemonState.httpPort && (
                                    <Item
                                        title={t('machine.lastKnownHttpPort')}
                                        subtitle={String(machine.daemonState.httpPort)}
                                        subtitleStyle={{ fontFamily: 'Menlo', fontSize: 13 }}
                                    />
                                )}
                                {machine.daemonState.startTime && (
                                    <Item
                                        title={t('machine.startedAt')}
                                        subtitle={new Date(machine.daemonState.startTime).toLocaleString()}
                                    />
                                )}
                                {(() => {
                                    // What the machine says it is running now, if it has answered; the two
                                    // fallbacks are records of the past, kept for a machine that never has.
                                    const live = daemonVersions[machine.id];
                                    const version = live?.running || machine.daemonState.startedWithCliVersion || machine.metadata?.happyCliVersion;
                                    if (!version) return null;
                                    return (
                                        <Item
                                            title={t('machine.cliVersion')}
                                            subtitle={version}
                                            subtitleStyle={{ fontFamily: 'Menlo', fontSize: 13 }}
                                            rightElement={live?.restartRequired ? (
                                                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
                                                    <Ionicons name="refresh-outline" size={16} color="#FF9500" />
                                                    <Text style={{ fontSize: 12, color: '#FF9500' }}>{t('machine.restartRequired')}</Text>
                                                </View>
                                            ) : undefined}
                                        />
                                    );
                                })()}
                            </>
                        )}
                        <Item
                            title={t('machine.daemonStateVersion')}
                            subtitle={String(machine.daemonStateVersion)}
                        />
                </ItemGroup>

                {/* Daemon links */}
                <ItemGroup title={t('machine.federation')}>
                    {federationLoading && !federation ? (
                        <Item
                            title={t('machine.federationPending')}
                            showChevron={false}
                            rightElement={<ActivityIndicator size="small" color={theme.colors.textSecondary} />}
                        />
                    ) : !reachable || !federation ? (
                        <Item
                            title={t('machine.federationUnavailable')}
                            subtitleLines={0}
                            showChevron={false}
                        />
                    ) : otherMachines.length === 0 ? (
                        <Item
                            title={t('machine.noOtherMachines')}
                            subtitleLines={0}
                            showChevron={false}
                        />
                    ) : (
                        otherMachines.map((other) => {
                            const link = federation.links.find((candidate) => candidate.machineId === other.id);
                            const stateLabel = link?.state === 'active'
                                ? t('machine.federationLinked')
                                : link?.state === 'error'
                                    ? t('machine.federationError')
                                    : t('machine.federationPending');
                            return (
                                <Item
                                    key={other.id}
                                    title={machineNameOf(other)}
                                    subtitle={link
                                        ? `${stateLabel} · ${t('machine.linkedPeers', { count: link.remotePeerCount })}`
                                        : t('machine.linkDaemon')}
                                    onPress={federationBusy ? undefined : () => handleFederationRow(other)}
                                    disabled={!!federationBusy}
                                    rightElement={federationBusy === other.id ? (
                                        <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                                    ) : (
                                        <Ionicons
                                            name={link?.state === 'active' ? 'unlink-outline' : 'link-outline'}
                                            size={20}
                                            color={link?.state === 'active' ? '#FF9500' : theme.colors.textSecondary}
                                        />
                                    )}
                                />
                            );
                        })
                    )}
                </ItemGroup>

                {/* Previous Sessions (debug view) */}
                {previousSessions.length > 0 && (
                    <ItemGroup title={'Previous Sessions (up to 5 most recent)'}>
                        {previousSessions.map(session => (
                            <Item
                                key={session.id}
                                title={getSessionName(session)}
                                subtitle={getSessionSubtitle(session)}
                                onPress={() => navigateToSession(session.id)}
                                rightElement={<Ionicons name="chevron-forward" size={20} color="#C7C7CC" />}
                            />
                        ))}
                    </ItemGroup>
                )}

                {/* Machine */}
                <ItemGroup title={t('machine.machineGroup')}>
                        <Item
                            title={t('machine.host')}
                            subtitle={metadata?.host || machineId}
                        />
                        <Item
                            title={t('machine.machineId')}
                            subtitle={machineId}
                            subtitleStyle={{ fontFamily: 'Menlo', fontSize: 12 }}
                        />
                        {metadata?.username && (
                            <Item
                                title={t('machine.username')}
                                subtitle={metadata.username}
                            />
                        )}
                        {metadata?.homeDir && (
                            <Item
                                title={t('machine.homeDirectory')}
                                subtitle={metadata.homeDir}
                                subtitleStyle={{ fontFamily: 'Menlo', fontSize: 13 }}
                            />
                        )}
                        {metadata?.platform && (
                            <Item
                                title={t('machine.platform')}
                                subtitle={metadata.platform}
                            />
                        )}
                        {metadata?.arch && (
                            <Item
                                title={t('machine.architecture')}
                                subtitle={metadata.arch}
                            />
                        )}
                        <Item
                            title={t('machine.lastSeen')}
                            subtitle={machine.activeAt ? new Date(machine.activeAt).toLocaleString() : t('machine.never')}
                        />
                        <Item
                            title={t('machine.metadataVersion')}
                            subtitle={String(machine.metadataVersion)}
                        />
                </ItemGroup>
            </ItemList>
        </>
    );
}
