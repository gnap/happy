import React, { useCallback, useEffect, useState } from 'react';
import { View, Text, Platform, Pressable } from 'react-native';
import { Stack, useRouter, useLocalSearchParams } from 'expo-router';
import { isRunningOnMac } from '@/utils/platform';
import { Ionicons } from '@expo/vector-icons';
import { Typography } from '@/constants/Typography';
import { Item } from '@/components/Item';
import { ItemGroup } from '@/components/ItemGroup';
import { ItemList } from '@/components/ItemList';
import { Avatar } from '@/components/Avatar';
import { storage, useDaemonVersions, useSession, useIsDataReady, useSessionMessages, useSessionUsage, useMachine, useSessionRuntimeEntry, useSetting, useSessionDesktop, useMachineCapabilitySnapshot } from '@/sync/storage';
import { sync, type ChannelReason } from '@/sync/sync';
import { useSessionChannel } from '@/hooks/useSessionChannel';
import { CHANNEL_ICONS } from '@/sync/machinePresence';
import { getSessionName, useSessionStatus, formatOSPlatform, formatPathRelativeToHome, getSessionAvatarId, sessionRuntimeStatusText } from '@/utils/sessionUtils';
import { agentPresentation } from '@/components/AgentTurnRow';
import { getAvailablePermissionModes, getSessionModelName, resolveCurrentOption } from '@/components/modelModeOptions';
import { getBuiltInProfile, getProfilesForAgent } from '@/sync/profileUtils';
import { findSmartProfileChoice, getSmartProfileChoices, isSmartProfileIdValidForAgent } from '@/sync/smartProfiles';
import { SANDBOX_ISOLATION_LABELS, type SandboxIsolationLevel } from '@/components/AgentInput';
import { sessionRuntimeDisplay } from '@/utils/sessionRuntimeStatus';
import { sessionIsRestarting } from '@/utils/sessionRestart';
import { resolveSessionModelIdentity } from '@/utils/sessionModelLabel';
import { useHappyHarnessAgentApiState } from '@/hooks/useHappyHarnessAgentApi';
import { agentApiReportedModel } from '@/sync/agentApi/usage';
import * as Clipboard from 'expo-clipboard';
import { Modal } from '@/modal';
import { sessionArchive, sessionDelete, sessionRestart, sessionUpdateRequirements } from '@/sync/ops';
import { desktopRequirementNeedsAttention } from '@/sync/daemonSessionList';
import { useUnistyles } from 'react-native-unistyles';
import { layout } from '@/components/layout';
import { t } from '@/text';
import { isVersionSupported, MINIMUM_CLI_VERSION, isSessionRestartRecommended } from '@/utils/versionUtils';
import { CodeView } from '@/components/CodeView';
import { Session } from '@/sync/storageTypes';
import { useHappyAction } from '@/hooks/useHappyAction';
import { HappyError } from '@/utils/errors';
import { getCachedLastSeq, subscribeToCachedLastSeq } from '@/sync/cache/messageCache';
import type { SessionChannel } from '@/sync/lan/types';
import { getBitmapSegments } from '@/sync/cacheSegment';
import {
    ContextActionMenu,
    contextActionAnchor,
    type ContextActionAnchor,
    type ContextActionItem,
} from '@/components/ContextActionMenu';

function formatCompactTokens(value: number): string {
    if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(2)}M`;
    if (value >= 1_000) return `${(value / 1_000).toFixed(1)}K`;
    return String(value);
}

function usageContextLine(usage: NonNullable<Session['latestUsage']>): string {
    const used = formatCompactTokens(usage.contextSize);
    const window = usage.contextWindowTokens;
    if (usage.contextPct !== undefined && window !== undefined && window > 0) {
        return `${usage.contextPct}% · ${used} / ${formatCompactTokens(window)}`;
    }
    if (window !== undefined && window > 0) {
        return `${used} / ${formatCompactTokens(window)}`;
    }
    return used;
}

function usageTokenLine(usage: NonNullable<Session['latestUsage']>): string {
    return formatCompactTokens(
        usage.inputTokens + usage.outputTokens + usage.cacheRead + usage.cacheCreation,
    );
}

function channelReasonText(reason: ChannelReason): string {
    switch (reason) {
        case 'reachable': return t('sessionInfo.channelWhyReachable');
        case 'not-declared': return t('sessionInfo.channelWhyNotDeclared');
        case 'not-on-network': return t('sessionInfo.channelWhyNotOnNetwork');
        case 'no-machine-key': return t('sessionInfo.channelWhyNoKey');
        case 'by-priority': return t('sessionInfo.channelWhyByPriority');
        case 'server-down-relay': return t('sessionInfo.channelWhyServerDownRelay');
        default: return t('sessionInfo.channelWhyUnknown');
    }
}

/**
 * Segmented cache progress bar.
 * Each segment represents 100 messages; green = fully cached in memory, gray = not yet loaded.
 * Segments are ordered left (oldest) → right (newest), mirroring the scroll direction.
 */
function CacheProgressBar({
    totalSeq,
    cachedBitmap,
}: {
    totalSeq: number;
    cachedBitmap: number;
}) {
    const { theme } = useUnistyles();
    if (totalSeq <= 0) return null;

    const segments = getBitmapSegments(cachedBitmap, totalSeq);
    if (segments.length === 0) return null;

    return (
        <View style={{ height: 4, marginHorizontal: 16, marginBottom: 6, flexDirection: 'row', gap: 2 }}>
            {segments.map((cached, i) => (
                <View
                    key={i}
                    style={{
                        flex: 1,
                        height: '100%',
                        borderRadius: 1,
                        backgroundColor: cached ? '#34C759' : theme.colors.divider,
                    }}
                />
            ))}
        </View>
    );
}

function formatSandboxMetadata(sandbox: unknown, homeDir?: string): string {
    if (sandbox === null || sandbox === undefined) {
        return 'Disabled';
    }

    if (typeof sandbox === 'string') {
        return sandbox;
    }

    if (typeof sandbox !== 'object') {
        return String(sandbox);
    }

    const value = sandbox as Record<string, unknown>;
    if (value.enabled === false) {
        return 'Disabled';
    }

    const parts: string[] = ['Enabled'];
    const isolation = typeof value.sessionIsolation === 'string' ? value.sessionIsolation : undefined;
    const networkMode = typeof value.networkMode === 'string' ? value.networkMode : undefined;
    const workspaceRoot = typeof value.workspaceRoot === 'string' ? value.workspaceRoot : undefined;

    if (isolation) {
        parts.push(`isolation=${isolation}`);
    }
    if (networkMode) {
        parts.push(`network=${networkMode}`);
    }
    if (workspaceRoot) {
        parts.push(`workspace=${formatPathRelativeToHome(workspaceRoot, homeDir)}`);
    }

    return parts.join(' | ');
}

function formatDangerouslySkipPermissionsMetadata(
    value: unknown,
    flavor: string | null | undefined,
    permissionMode: Session['permissionMode'],
    sandbox: unknown,
): string {
    if (typeof value === 'boolean') {
        return value ? 'Enabled' : 'Disabled';
    }

    if (permissionMode === 'bypassPermissions' || permissionMode === 'yolo' || permissionMode === 'force') {
        return 'Enabled';
    }

    if (flavor === 'claude' && sandbox && typeof sandbox === 'object') {
        const sandboxValue = sandbox as Record<string, unknown>;
        if (sandboxValue.enabled === true) {
            return 'Enabled';
        }
    }

    return 'Unknown';
}

function SessionInfoContent({ session }: { session: Session }) {
    const desktop = useSessionDesktop(session.id);
    const machineCapabilities = useMachineCapabilitySnapshot(session.metadata?.machineId);
    const guiCapability = machineCapabilities?.capabilities.find((capability) => capability.id === 'gui');
    const guiRequirementUnavailable = guiCapability?.state === 'unavailable' || guiCapability?.state === 'unsupported';
    const sessionUsage = useSessionUsage(session.id);
    const happyHarnessAgentApi = useHappyHarnessAgentApiState(session.id);
    const happyHarnessReportedModel = session.metadata?.flavor === 'happy-agent'
        ? agentApiReportedModel(happyHarnessAgentApi)
        : null;
    const { theme } = useUnistyles();
    const router = useRouter();
    // The native screen's bar is clear over the page and lets iOS 26's soft scroll edge be the
    // shade as the list moves under it (`HeaderBar.appearance` in the native client). On older
    // iOS there is no scroll edge, so the same bar keeps a real system material instead of letting
    // content run under a clear strip. The wide layout keeps its flat header.
    const nativeIosHeader = Platform.OS === 'ios' && !isRunningOnMac();
    const iosMajorVersion = nativeIosHeader ? parseInt(String(Platform.Version), 10) : 0;
    const devModeEnabled = __DEV__;
    const sessionName = getSessionName(session);
    const sessionStatus = useSessionStatus(session);
    const canUseProfiles = true;
    const canUseSandbox = true;
    const canRestart = true;
    /**
     * What the owning machine last said about this session's lifecycle, and what that adds up to.
     *
     * The row already draws the short version of both; this page shows the projection itself —
     * the phase and the two generation numbers — because "the machine says it is restarting" is
     * only checkable when the values behind it are visible.
     */
    const runtime = useSessionRuntimeEntry(session.id);
    const runtimeDisplay = sessionRuntimeDisplay(runtime);
    /**
     * Whether restarting this session would actually change its build.
     *
     * The baseline is the machine's own report — the build it has on disk, or the one it is running
     * when it has not said — asked for over the channel in use, so the answer comes from the same
     * place the rest of the App's picture of that machine comes from.
     */
    const daemonVersions = useDaemonVersions();
    const channel = useSessionChannel(session.id);
    const channelSubtitle = channel.pinned
        ? t('sessionInfo.channelPinned')
        : `${t('sessionInfo.channelAuto')} · ${channelReasonText(channel.reason)}`;
    // Session-level choices live here, where the composer no longer has room for them.
    const customProfiles = useSetting('profiles');
    const flavor = session.metadata?.flavor;
    const agentType = flavor === 'codex' ? 'codex'
        : flavor === 'gemini' ? 'gemini'
            : flavor === 'agy' ? 'agy'
                : flavor === 'grok' ? 'grok'
                    : flavor === 'cursor' || flavor === 'cursor-acp' || flavor === 'acp-cursor' ? 'cursor'
                        : flavor === 'claude' ? 'claude'
                            : undefined;
    const availableProfiles = getProfilesForAgent(customProfiles, agentType);
    const currentProfile = session.profileId
        ? availableProfiles.find((profile) => profile.id === session.profileId)
            ?? getBuiltInProfile(session.profileId)
        : null;
    const currentSmartProfileId = session.smartProfileId !== undefined
        ? session.smartProfileId
        : (session.metadata?.currentSmartProfileId ?? null);
    const smartProfileActive = isSmartProfileIdValidForAgent(currentSmartProfileId, agentType, customProfiles);
    const activeSmartProfile = findSmartProfileChoice(currentSmartProfileId, agentType, customProfiles);
    const smartProfileChoices = getSmartProfileChoices(agentType, customProfiles);
    const profileMenuSmartChoices = smartProfileActive && activeSmartProfile
        && !smartProfileChoices.some((choice) => choice.id === activeSmartProfile.id)
        ? [...smartProfileChoices, activeSmartProfile]
        : smartProfileChoices;
    const availablePermissionModes = getAvailablePermissionModes(flavor, session.metadata, t);
    const currentPermissionMode = resolveCurrentOption(availablePermissionModes, [
        session.permissionMode,
        session.metadata?.currentOperatingModeCode,
    ]);
    const [actionMenu, setActionMenu] = useState<{
        anchor?: ContextActionAnchor;
        items: ContextActionItem[];
        testID: string;
    } | null>(null);
    const openActionMenu = useCallback((event: unknown, items: ContextActionItem[], testID: string) => {
        setActionMenu({ anchor: contextActionAnchor(event), items, testID });
    }, []);
    const handleChooseProfile = useCallback((event?: unknown) => {
        const apply = (profileId: string | null) => {
            storage.getState().updateSessionSmartProfileId(session.id, null);
            storage.getState().updateSessionProfileId(session.id, profileId);
            sync.applySettings({ lastUsedProfile: profileId });
        };
        const applySmart = (smartProfileId: string) => {
            storage.getState().clearSessionProfileId(session.id);
            storage.getState().updateSessionSmartProfileId(session.id, smartProfileId);
            sync.applySettings({ lastUsedSmartProfile: smartProfileId });
        };
        const smartItems: ContextActionItem[] = profileMenuSmartChoices.map((choice) => ({
            id: `smart-profile-${choice.id}`,
            label: t('agentInput.profile.smartProfile'),
            subtitle: choice.id === currentSmartProfileId && currentProfile?.name
                ? currentProfile.name
                : choice.members.map((member) => member.name).join(' · '),
            checked: smartProfileActive && choice.id === currentSmartProfileId,
            onSelect: () => applySmart(choice.id),
        }));
        const items: ContextActionItem[] = [
            ...smartItems,
            ...(smartItems.length > 0 ? [{ separator: true } as const] : []),
            ...availableProfiles.map((profile) => ({
                id: `profile-${profile.id}`,
                label: profile.name,
                checked: !smartProfileActive && currentProfile?.id === profile.id,
                onSelect: () => apply(profile.id),
            })),
            { separator: true },
            {
                id: 'profile-none',
                label: t('agentInput.profile.none'),
                checked: !smartProfileActive && !session.profileId,
                onSelect: () => apply(null),
            },
        ];
        openActionMenu(event, items, 'info-profile-menu');
    }, [availableProfiles, currentProfile?.id, currentSmartProfileId, openActionMenu, profileMenuSmartChoices, session.id, session.profileId, smartProfileActive]);
    const handleChoosePermissionMode = useCallback((event?: unknown) => {
        const choose = (key: typeof availablePermissionModes[number]['key']) => {
            storage.getState().updateSessionPermissionMode(session.id, key);
        };
        const items: ContextActionItem[] = availablePermissionModes.map((mode) => ({
            id: `permission-${mode.key}`,
            label: mode.name,
            subtitle: mode.description ?? undefined,
            checked: currentPermissionMode?.key === mode.key,
            onSelect: () => choose(mode.key),
        }));
        openActionMenu(event, items, 'info-permission-menu');
    }, [availablePermissionModes, currentPermissionMode?.key, openActionMenu, session.id]);
    const currentSandboxIsolation = (session.sandboxIsolation ?? 'off') as SandboxIsolationLevel;
    const handleChooseSandboxIsolation = useCallback((event?: unknown) => {
        const choose = (level: SandboxIsolationLevel) => {
            storage.getState().updateSessionSandboxIsolation(session.id, level);
        };
        const items: ContextActionItem[] = (Object.entries(SANDBOX_ISOLATION_LABELS) as [SandboxIsolationLevel, string][]).map(([level, label]) => ({
            id: `sandbox-${level}`,
            label,
            checked: level === currentSandboxIsolation,
            onSelect: () => choose(level),
        }));
        openActionMenu(event, items, 'info-sandbox-menu');
    }, [currentSandboxIsolation, openActionMenu, session.id]);
    const handleChooseChannel = useCallback((event?: unknown) => {
        const current = channel.pinned ? channel.channel : null;
        const choose = (value: SessionChannel | null) => {
            sync.setSessionChannel(session.id, value);
        };
        const items: ContextActionItem[] = [
            { id: 'channel-auto', label: t('sessionInfo.channelAuto'), checked: current === null, onSelect: () => choose(null) },
            { id: 'channel-lan', label: t('status.lan'), checked: current === 'lan', onSelect: () => choose('lan') },
            { id: 'channel-relay', label: t('sessionInfo.channelRelay'), checked: current === 'relay', onSelect: () => choose('relay') },
            { id: 'channel-server', label: t('sessionInfo.channelServer'), checked: current === 'server', onSelect: () => choose('server') },
        ];
        openActionMenu(event, items, 'info-channel-menu');
    }, [channel.pinned, channel.channel, openActionMenu, session.id]);
    const [updatingRequirements, doUpdateRequirements] = useHappyAction(async (requiresGui: boolean) => {
        if (!session.metadata?.machineId) {
            throw new HappyError(t('sessionInfo.noMachineId'), false);
        }
        const result = await sessionUpdateRequirements(
            session.id,
            session.metadata.machineId,
            requiresGui ? [{ capability: 'gui', version: 1 }] : [],
        );
        if (!result.success) {
            const capabilityError = result.capabilityError;
            const message = capabilityError
                ? (capabilityError.capability === 'gui' && capabilityError.action === 'login'
                    ? t('sessionInfo.needsDesktop')
                    : capabilityError.message)
                : result.error || t('common.error');
            throw new HappyError(message, false);
        }
    });
    const handleChooseGuiRequirement = useCallback((event?: unknown) => {
        const required = desktop?.required === true;
        const items: ContextActionItem[] = [
            {
                id: 'gui-no',
                label: t('common.no'),
                checked: !required,
                onSelect: () => { void doUpdateRequirements(false); },
            },
            {
                id: 'gui-yes',
                label: t('common.yes'),
                checked: required,
                disabled: !required && guiRequirementUnavailable,
                ...(!required && guiRequirementUnavailable
                    ? { subtitle: t('sessionInfo.needsDesktop') }
                    : {}),
                onSelect: () => { void doUpdateRequirements(true); },
            },
        ];
        openActionMenu(event, items, 'info-gui-requirement-menu');
    }, [desktop?.required, doUpdateRequirements, guiRequirementUnavailable, openActionMenu]);
    const { cachedBitmap, oldestSeq, newestSeq } = useSessionMessages(session.id);
    
    // Check if CLI version is outdated
    const isCliOutdated = session.metadata?.version && !isVersionSupported(session.metadata.version, MINIMUM_CLI_VERSION);

    const handleCopySessionId = useCallback(async () => {
        if (!session) return;
        try {
            await Clipboard.setStringAsync(session.id);
            Modal.alert(t('common.success'), t('sessionInfo.happySessionIdCopied'));
        } catch (error) {
            Modal.alert(t('common.error'), t('sessionInfo.failedToCopySessionId'));
        }
    }, [session]);

    const handleCopyMetadata = useCallback(async () => {
        if (!session?.metadata) return;
        try {
            await Clipboard.setStringAsync(JSON.stringify(session.metadata, null, 2));
            Modal.alert(t('common.success'), t('sessionInfo.metadataCopied'));
        } catch (error) {
            Modal.alert(t('common.error'), t('sessionInfo.failedToCopyMetadata'));
        }
    }, [session]);

    // Use HappyAction for archiving - it handles errors automatically
    const [archivingSession, performArchive] = useHappyAction(async () => {
        const result = await sessionArchive(session.id, session.metadata?.machineId!);
        if (!result.success) {
            throw new HappyError(
                result.message
                    ?? (result.reason === 'unsupported'
                        ? t('sessionInfo.archiveUnsupported')
                        : t('sessionInfo.failedToArchiveSession')),
                false,
            );
        }
        // Success - navigate back
        router.back();
        router.back();
    });

    const handleArchiveSession = useCallback(() => {
        Modal.alert(
            t('sessionInfo.archiveSession'),
            t('sessionInfo.archiveSessionConfirm'),
            [
                { text: t('common.cancel'), style: 'cancel' },
                {
                    text: t('sessionInfo.archiveSession'),
                    style: 'destructive',
                    onPress: performArchive
                }
            ]
        );
    }, [performArchive]);

    // Check if the session was spanwed by an older CLI than the machine currently runs.
    const machine = useMachine(session.metadata?.machineId ?? '');
    /**
     * What the machine says it is running, which is the baseline the session is judged against.
     *
     * Asked for over the channel in use, and failing that read from the machine's own record — the
     * daemon writes that field, so it is a report rather than the server's opinion of one. What it
     * used to be judged against was `machine.metadata.happyCliVersion`, the server's copy, and a
     * copy that is missing or stale makes the rule answer "no restart needed" for a session that is
     * older than everything around it.
     */
    const machineVersions = session.metadata?.machineId ? daemonVersions[session.metadata.machineId] : undefined;
    // The build on disk first, because that is what a restart produces: the daemon spawns the next
    // session from the file, not from the process it happens to be running. Then the daemon's own
    // build, then the two record fields, oldest source last.
    const daemonBuild = machineVersions?.onDisk
        ?? machineVersions?.running
        ?? machine?.daemonState?.startedWithCliVersion
        ?? machine?.metadata?.happyCliVersion;
    const sessionNeedsRestart = isSessionRestartRecommended(session.metadata?.version, daemonBuild)
        && !sessionIsRestarting(session);
    /**
     * What the connection row says, and how it is tinted.
     *
     * Three words, because there are three facts: connected, stopped, and the one this App has no
     * other way to express — a restart it asked for and is waiting on. Tinting it with the status
     * colour rather than the green/grey pair keeps that row and the status line above it from
     * disagreeing about what is happening.
     */
    const connectionWord = sessionStatus.state === 'restarting'
        ? t('status.restarting')
        : sessionStatus.isConnected ? t('status.online') : t('status.offline');
    // The channel glyph answers about the channel's own link, which is not the same as whether the
    // session is reachable: the LAN can serve reads while its push/send socket is reconnecting, and
    // that is the state a green glyph used to hide.
    const channelLinkTint = channel.link === 'connected' ? '#34C759'
        : channel.link === 'connecting' ? theme.colors.status.connecting
            : channel.link === 'off' ? '#8E8E93'
                : null;
    const connectionTint = channelLinkTint ?? (sessionStatus.state === 'restarting'
        ? sessionStatus.statusColor
        : sessionStatus.isConnected ? "#34C759" : "#8E8E93");
    // What the decision was made of, once per session: an answer nobody can check is how this
    // question became a mystery in the first place.
    const loggedDecision = React.useRef<string | null>(null);
    const decision = `session ${session.id} version=${session.metadata?.version ?? '-'} machine=${session.metadata?.machineId?.slice(0, 8) ?? '-'} onDisk=${machineVersions?.onDisk ?? '-'} running=${machineVersions?.running ?? '-'} record=${machine?.daemonState?.startedWithCliVersion ?? '-'} server=${machine?.metadata?.happyCliVersion ?? '-'} needsRestart=${sessionNeedsRestart}`;
    React.useEffect(() => {
        if (loggedDecision.current !== decision) {
            loggedDecision.current = decision;
            console.log(`🔄 restart decision: ${decision}`);
        }
    }, [decision]);

    // Use HappyAction for restart. The session's own requirements decide where the daemon
    // places it; the App does not ask the user to choose a provider (for example desktop vs
    // daemon). If the machine cannot satisfy a requirement, the daemon returns that refusal and
    // it is shown as the error rather than offering another restart path.
    const [restartingSession, doRestartSession] = useHappyAction(async () => {
        if (!session.metadata?.machineId) {
            throw new HappyError(t('sessionInfo.noMachineId'), false);
        }
        // The generation this device saw the session at, so the machine can tell a repeat of this
        // tap from a new restart: a machine already past it answers that the restart happened
        // instead of replacing the process a second time. It is the *observed* generation, not the
        // log's newest want — during a restart the want is one ahead of the process, and sending
        // that would read as a caller ahead of the machine.
        //
        // Zero means this device has no generation (a server-imported or local-first row), not
        // "the process is at generation zero". Sending it to a machine that has actually observed
        // generation 4 reads as a stale repeat and is refused as already applied.
        const observedGeneration = runtime?.observedGeneration;
        const result = await sessionRestart(session.id, session.metadata.machineId, {
            ...(observedGeneration !== undefined && observedGeneration > 0 ? { generation: observedGeneration } : {}),
        });
        if (!result.success) {
            const capabilityError = result.capabilityError;
            const message = capabilityError
                ? (capabilityError.capability === 'gui' && capabilityError.action === 'login'
                    ? t('sessionInfo.needsDesktop')
                    : capabilityError.message)
                : result.error || t('sessionInfo.failedToRestartSession');
            throw new HappyError(message, false);
        }
    });

    const handleRestartSession = useCallback(() => {
        Modal.alert(
            t('sessionInfo.restartSession'),
            t('sessionInfo.restartSessionConfirm'),
            [
                { text: t('common.cancel'), style: 'cancel' },
                {
                    text: t('sessionInfo.restartSession'),
                    style: 'destructive',
                    onPress: () => doRestartSession(),
                },
            ]
        );
    }, [doRestartSession]);

    // Use HappyAction for deletion - it handles errors automatically
    const [deletingSession, performDelete] = useHappyAction(async () => {
        const result = await sessionDelete(session.id);
        if (!result.success) {
            throw new HappyError(result.message || t('sessionInfo.failedToDeleteSession'), false);
        }
        // Success - no alert needed, UI will update to show deleted state
    });

    const handleDeleteSession = useCallback(() => {
        Modal.alert(
            t('sessionInfo.deleteSession'),
            t('sessionInfo.deleteSessionWarning'),
            [
                { text: t('common.cancel'), style: 'cancel' },
                {
                    text: t('sessionInfo.deleteSession'),
                    style: 'destructive',
                    onPress: performDelete
                }
            ]
        );
    }, [performDelete]);

    const [cachedLastSeq, setCachedLastSeq] = useState<number | null>(null);
    useEffect(() => {
        getCachedLastSeq(session.id).then(setCachedLastSeq);
        const unsubscribe = subscribeToCachedLastSeq((sessionId, lastSeq) => {
            if (sessionId === session.id) setCachedLastSeq(lastSeq);
        });
        return unsubscribe;
    }, [session?.id]);

    const [rebuildingCache, performRebuildCache] = useHappyAction(async () => {
        await sync.rebuildMessageCache(session.id);
        setCachedLastSeq(null);
    });

    const handleRebuildMessageCache = useCallback(() => {
        Modal.alert(
            t('sessionInfo.rebuildMessageCache'),
            t('sessionInfo.rebuildMessageCacheConfirm'),
            [
                { text: t('common.cancel'), style: 'cancel' },
                {
                    text: t('sessionInfo.rebuildMessageCache'),
                    style: 'destructive',
                    onPress: performRebuildCache
                }
            ]
        );
    }, [performRebuildCache]);

    /**
     * The bar's overflow entry. The native screen keeps its loading diagnostics there so they stay
     * reachable when the body never shows; ours always shows, so the same spot carries the two
     * recovery actions that would otherwise be buried in the list: rebuild the cache and copy the
     * facts a bug report needs.
     */
    const handleOpenHeaderActions = useCallback((event?: unknown) => {
        const items: ContextActionItem[] = [
            { id: 'rebuild-cache', label: t('sessionInfo.rebuildMessageCache'), onSelect: handleRebuildMessageCache },
            { id: 'copy-metadata', label: t('sessionInfo.copyMetadata'), onSelect: () => { void handleCopyMetadata(); } },
            { id: 'copy-session-id', label: t('sessionInfo.happySessionId'), onSelect: () => { void handleCopySessionId(); } },
        ];
        openActionMenu(event, items, 'info-quick-actions-menu');
    }, [handleRebuildMessageCache, handleCopyMetadata, handleCopySessionId, openActionMenu]);

    const formatDate = useCallback((timestamp: number) => {
        return new Date(timestamp).toLocaleString();
    }, []);

    const handleCopyUpdateCommand = useCallback(async () => {
        const updateCommand = 'npm install -g happy-coder@latest';
        try {
            await Clipboard.setStringAsync(updateCommand);
            Modal.alert(t('common.success'), updateCommand);
        } catch (error) {
            Modal.alert(t('common.error'), t('common.error'));
        }
    }, []);

    /**
     * The two model facts the session holds: what the SDK was configured with
     * at init, and what the latest result says actually answered. The header
     * draws the result; this page is where both are visible together.
     */
    const modelIdentity = resolveSessionModelIdentity({
        usageModel: happyHarnessReportedModel?.model ?? sessionUsage?.model ?? session.latestUsage?.model,
        modelKey: happyHarnessReportedModel?.modelKey ?? sessionUsage?.modelKey ?? session.latestUsage?.modelKey,
        contextModel: sessionUsage?.contextModel ?? session.latestUsage?.contextModel,
        configuredModel: session.metadata?.sessionModel,
        fallbackOriginalModel: session.metadata?.modelFallback?.originalModel,
        fallbackModel: session.metadata?.modelFallback?.fallbackModel,
    });
    /** Both sides of a mismatch, not just the model that answered. */
    const modelMismatchLabel = (() => {
        const answered = modelIdentity.resultKey ?? modelIdentity.resultModel;
        if (!modelIdentity.mismatch || !answered) {
            return t('sessionInfo.modelLabel');
        }
        const baseline = modelIdentity.fallbackFrom ?? modelIdentity.initModel;
        return baseline ? `${baseline} → ${answered}` : `→ ${answered}`;
    })();

    return (
        <>
            <Stack.Screen
                options={{
                    // Kept on the bar rather than repeated in the list: the native screen puts its
                    // recovery actions in an overflow menu for exactly the moment the body is the
                    // thing that cannot tell you what went wrong.
                    headerRight: () => (
                        <Pressable
                            testID="session-info-actions"
                            onPress={handleOpenHeaderActions}
                            hitSlop={12}
                            accessibilityRole="button"
                            accessibilityLabel={t('sessionInfo.quickActions')}
                            style={{ paddingHorizontal: 8, paddingVertical: 4 }}
                        >
                            <Ionicons name="ellipsis-horizontal" size={22} color={theme.colors.header.tint} />
                        </Pressable>
                    ),
                    ...(nativeIosHeader ? {
                        headerTransparent: true,
                        headerStyle: { backgroundColor: 'transparent' },
                        ...(iosMajorVersion >= 26
                            ? { scrollEdgeEffects: { top: 'soft' as const } }
                            : { headerBlurEffect: 'systemMaterial' as const }),
                    } : {}),
                }}
            />
            <ItemList testID="session-info">
                {/* Session Header — the profile head of the unified session detail. */}
                <View style={{ maxWidth: layout.maxWidth, alignSelf: 'center', width: '100%', paddingHorizontal: 16 }}>
                    <View style={{ alignItems: 'center', paddingTop: 12, paddingBottom: 24 }}>
                        <Avatar id={getSessionAvatarId(session)} size={88} monochrome={!sessionStatus.isLive} flavor={session.metadata?.flavor} />
                        <Text style={{
                            fontSize: 28,
                            lineHeight: 34,
                            marginTop: 14,
                            textAlign: 'center',
                            color: theme.colors.text,
                            ...Typography.ui('medium')
                        }}>
                            {sessionName}
                        </Text>
                        <Text testID="session-info-subtitle" style={{
                            fontSize: 17,
                            lineHeight: 22,
                            marginTop: 2,
                            textAlign: 'center',
                            color: theme.colors.textSecondary,
                            ...Typography.ui('regular')
                        }}>
                            {agentPresentation(session.metadata?.flavor).name} · {sessionStatus.statusText}
                        </Text>
                        <View testID="session-info-tiles" style={{ flexDirection: 'row', gap: 10, marginTop: 24, alignSelf: 'stretch' }}>
                            <View testID="session-info-tile-model" style={{
                                flex: 1, height: 80, borderRadius: 22, backgroundColor: theme.colors.surface,
                                paddingHorizontal: 16, justifyContent: 'center',
                            }}>
                                <Text numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.6} style={{
                                    fontSize: 24,
                                    color: modelIdentity.mismatch ? theme.colors.textDestructive : theme.colors.text,
                                    ...Typography.ui('semiBold'),
                                }}>
                                    {modelIdentity.label ?? getSessionModelName(session.metadata, session.modelMode, t) ?? t('profiles.defaultModel')}
                                </Text>
                                <Text
                                    testID={modelIdentity.mismatch ? 'session-info-model-mismatch' : undefined}
                                    numberOfLines={1}
                                    adjustsFontSizeToFit
                                    minimumFontScale={0.7}
                                    style={{
                                        fontSize: 13,
                                        color: modelIdentity.mismatch ? theme.colors.textDestructive : theme.colors.textSecondary,
                                        marginTop: 2,
                                        ...Typography.ui('regular'),
                                    }}
                                >
                                    {modelMismatchLabel}
                                </Text>
                            </View>
                            <View testID="session-info-tile-created" style={{
                                flex: 1, height: 80, borderRadius: 22, backgroundColor: theme.colors.surface,
                                paddingHorizontal: 16, justifyContent: 'center',
                            }}>
                                <Text numberOfLines={1} adjustsFontSizeToFit minimumFontScale={0.6} style={{
                                    fontSize: 24, color: theme.colors.text, ...Typography.ui('semiBold'),
                                }}>
                                    {formatDate(session.createdAt)}
                                </Text>
                                <Text style={{ fontSize: 13, color: theme.colors.textSecondary, marginTop: 2, ...Typography.ui('regular') }}>
                                    {t('sessionInfo.created')}
                                </Text>
                            </View>
                        </View>
                    </View>
                </View>

                {/* CLI Version Warning */}
                {isCliOutdated && (
                    <ItemGroup>
                        <Item
                            title={t('sessionInfo.cliVersionOutdated')}
                            subtitle={t('sessionInfo.updateCliInstructions')}
                            icon={<Ionicons name="warning-outline" size={29} color="#FF9500" />}
                            showChevron={false}
                            onPress={handleCopyUpdateCommand}
                        />
                    </ItemGroup>
                )}

                <ItemGroup title={t('session.sessionSettings')}>
                    {canUseProfiles && (
                        <Item
                            title={smartProfileActive
                                ? t('agentInput.profile.smartProfile')
                                : (currentProfile?.name ?? t('agentInput.profile.none'))}
                            subtitle={smartProfileActive && currentProfile
                                ? `${t('agentInput.profile.smartProfileCurrent')}: ${currentProfile.name}`
                                : t('agentInput.profileLabel')}
                            icon={<Ionicons name="person-outline" size={29} color="#007AFF" />}
                            onPress={handleChooseProfile}
                        />
                    )}
                    {(
                        <Item
                            title={currentPermissionMode?.name ?? t('agentInput.permissionMode.default')}
                            subtitle={currentPermissionMode?.description ?? t('agentInput.permissionMode.title')}
                            icon={<Ionicons name="shield-checkmark-outline" size={29} color="#007AFF" />}
                            onPress={handleChoosePermissionMode}
                        />
                    )}
                    {canUseSandbox && (
                        <Item
                            title={SANDBOX_ISOLATION_LABELS[currentSandboxIsolation]}
                            subtitle={t('sandbox.isolationTitle')}
                            icon={<Ionicons name="cube-outline" size={29} color="#007AFF" />}
                            onPress={handleChooseSandboxIsolation}
                            showDivider={false}
                        />
                    )}
                </ItemGroup>

                {session.latestUsage && (
                    <ItemGroup title={t('sessionInfo.usage')}>
                        <Item
                            title={t('sessionInfo.context')}
                            subtitle={usageContextLine(session.latestUsage)}
                            icon={<Ionicons name="pie-chart-outline" size={29} color="#007AFF" />}
                            showChevron={false}
                        />
                        <Item
                            title={t('usage.totalTokens')}
                            subtitle={usageTokenLine(session.latestUsage)}
                            icon={<Ionicons name="analytics-outline" size={29} color="#007AFF" />}
                            showChevron={false}
                            showDivider={false}
                        />
                    </ItemGroup>
                )}

                {/* Quick Actions */}
                <ItemGroup title={t('sessionInfo.quickActions')}>
                    {session.metadata?.machineId && (
                        <Item
                            title={t('sessionInfo.viewMachine')}
                            subtitle={t('sessionInfo.viewMachineSubtitle')}
                            icon={<Ionicons name="server-outline" size={29} color="#007AFF" />}
                            onPress={() => router.push(`/machine/${session.metadata?.machineId}`)}
                        />
                    )}
                    <Item
                        testID="session-info-gui-requirement"
                        title={t('newSession.desktopSession')}
                        detail={desktop?.required ? t('common.yes') : t('common.no')}
                        icon={<Ionicons
                            name="desktop-outline"
                            size={29}
                            color={desktopRequirementNeedsAttention(desktop) ? '#FF9500' : '#5856D6'}
                        />}
                        onPress={handleChooseGuiRequirement}
                    />
                    {/* Restart is always available; what is not always true is that a newer build is
                        waiting. That claim is only made when the session's build differs from the one the
                        machine says it has, read from the machine itself over whichever channel is in
                        use — the same baseline the machine page shows. A label that is always on says
                        nothing, which is how a session running the current build came to be told it
                        needed updating and why nobody could tell what the rule was. */}
                    {canRestart && (
                    <Item
                        title={t('sessionInfo.restartSession')}
                        subtitle={(() => {
                            // The value the row is actually handed, next to the decision itself: the two
                            // disagreeing is a rendering question, and agreeing is a question about the
                            // decision — which is the difference between looking at the wrong place and
                            // looking at the wrong rule.
                            const subtitle = sessionNeedsRestart ? t('sessionInfo.restartSessionSubtitle') : undefined;
                            console.log(`🔄 restart row: needsRestart=${sessionNeedsRestart} subtitle=${subtitle ? 'set' : 'none'}`);
                            return subtitle;
                        })()}
                        icon={<Ionicons name="sync-circle-outline" size={29} color="#FF9500" />}
                        onPress={handleRestartSession}
                    />
                    )}
                    <Item
                        title={t('session.subagents')}
                        icon={<Ionicons name="git-branch-outline" size={29} color="#5856D6" />}
                        onPress={() => router.push(`/session/${session.id}/agents`)}
                    />
                    <Item
                        title={t('sessionInfo.rebuildMessageCache')}
                        subtitle={t('sessionInfo.rebuildMessageCacheSubtitle')}
                        icon={<Ionicons name="refresh-outline" size={29} color="#FF9500" />}
                        onPress={handleRebuildMessageCache}
                    />
                </ItemGroup>

                {/* Session Details */}
                <ItemGroup>
                    <Item
                        title={t('sessionInfo.happySessionId')}
                        subtitle={`${session.id.substring(0, 8)}...${session.id.substring(session.id.length - 8)}`}
                        icon={<Ionicons name="finger-print-outline" size={29} color="#007AFF" />}
                        onPress={handleCopySessionId}
                    />
                    {session.metadata?.claudeSessionId && (
                        <Item
                            title={t('sessionInfo.claudeCodeSessionId')}
                            subtitle={`${session.metadata.claudeSessionId.substring(0, 8)}...${session.metadata.claudeSessionId.substring(session.metadata.claudeSessionId.length - 8)}`}
                            icon={<Ionicons name="code-outline" size={29} color="#9C27B0" />}
                            onPress={async () => {
                                try {
                                    await Clipboard.setStringAsync(session.metadata!.claudeSessionId!);
                                    Modal.alert(t('common.success'), t('sessionInfo.claudeCodeSessionIdCopied'));
                                } catch (error) {
                                    Modal.alert(t('common.error'), t('sessionInfo.failedToCopyClaudeCodeSessionId'));
                                }
                            }}
                        />
                    )}
                    <Item
                        title={t('sessionInfo.lastUpdated')}
                        subtitle={formatDate(session.updatedAt)}
                        icon={<Ionicons name="time-outline" size={29} color="#007AFF" />}
                        showChevron={false}
                    />
                    <View>
                        <Item
                            title={t('sessionInfo.sequence')}
                            subtitle={t('sessionInfo.sequenceSubtitle')}
                            // The server's counter when there is one, and what this device has actually
                            // loaded when there is not: a session the server cannot describe (the server
                            // channel is off) would otherwise read as a permanent 0.
                            detail={session.seq > 0
                                ? (cachedLastSeq != null && cachedLastSeq !== session.seq ? `${cachedLastSeq}/${session.seq}` : session.seq.toString())
                                : (newestSeq > 0 ? `loaded ${oldestSeq}–${newestSeq}` : '—')}
                            icon={<Ionicons name="git-commit-outline" size={29} color="#007AFF" />}
                            showChevron={false}
                            showDivider={false}
                        />
                        {/* The bar is drawn from the server's counter, so it has nothing to say when
                            there is not one. */}
                        {session.seq > 0 && (
                            <CacheProgressBar
                                totalSeq={session.seq}
                                cachedBitmap={cachedBitmap}
                            />
                        )}
                    </View>
                </ItemGroup>

                {/* Metadata */}
                {session.metadata && (
                    <ItemGroup title={t('sessionInfo.metadata')}>
                        <Item
                            title={t('sessionInfo.host')}
                            subtitle={session.metadata.host}
                            icon={<Ionicons name="desktop-outline" size={29} color="#5856D6" />}
                            showChevron={false}
                        />
                        <Item
                            title={t('sessionInfo.path')}
                            subtitle={formatPathRelativeToHome(session.metadata.path, session.metadata.homeDir)}
                            icon={<Ionicons name="folder-outline" size={29} color="#5856D6" />}
                            showChevron={false}
                        />
                        {session.metadata.version && (
                            <Item
                                title={t('sessionInfo.cliVersion')}
                                subtitle={session.metadata.version}
                                detail={isCliOutdated ? '⚠️' : undefined}
                                icon={<Ionicons name="git-branch-outline" size={29} color={isCliOutdated ? "#FF9500" : "#5856D6"} />}
                                showChevron={false}
                            />
                        )}
                        {session.metadata.os && (
                            <Item
                                title={t('sessionInfo.operatingSystem')}
                                subtitle={formatOSPlatform(session.metadata.os)}
                                icon={<Ionicons name="hardware-chip-outline" size={29} color="#5856D6" />}
                                showChevron={false}
                            />
                        )}
                        <Item
                            title={t('sessionInfo.aiProvider')}
                            subtitle={(() => {
                                const flavor = (session.metadata.flavor || 'claude').toLowerCase();
                                if (flavor === 'claude') return t('sessionInfo.aiProviderName.claude');
                                if (flavor === 'cursor' || flavor === 'acp-cursor') return t('sessionInfo.aiProviderName.cursor');
                                if (flavor === 'gemini') return t('sessionInfo.aiProviderName.gemini');
                                if (flavor === 'agy') return t('sessionInfo.aiProviderName.agy');
                                if (flavor === 'grok') return t('sessionInfo.aiProviderName.grok');
                                if (flavor === 'codex' || flavor === 'gpt' || flavor === 'openai') return t('sessionInfo.aiProviderName.codex');
                                if (flavor === 'happy-agent' || flavor === 'happy') return t('sessionInfo.aiProviderName.happy');
                                return session.metadata.flavor ?? 'Claude';
                            })()}
                            icon={<Ionicons name="sparkles-outline" size={29} color="#5856D6" />}
                            showChevron={false}
                        />
                        <Item
                            title="Sandbox"
                            subtitle={formatSandboxMetadata(session.metadata.sandbox, session.metadata.homeDir)}
                            icon={<Ionicons name="shield-outline" size={29} color="#5856D6" />}
                            showChevron={false}
                        />
                        <Item
                            title="Dangerously Skip Permissions"
                            subtitle={formatDangerouslySkipPermissionsMetadata(
                                session.metadata.dangerouslySkipPermissions,
                                session.metadata.flavor,
                                session.permissionMode,
                                session.metadata.sandbox,
                            )}
                            icon={<Ionicons name="warning-outline" size={29} color="#5856D6" />}
                            showChevron={false}
                        />
                        {session.metadata.hostPid && (
                            <Item
                                title={t('sessionInfo.processId')}
                                subtitle={session.metadata.hostPid.toString()}
                                icon={<Ionicons name="terminal-outline" size={29} color="#5856D6" />}
                                showChevron={false}
                            />
                        )}
                        {session.metadata.happyHomeDir && (
                            <Item
                                title={t('sessionInfo.happyHome')}
                                subtitle={formatPathRelativeToHome(session.metadata.happyHomeDir, session.metadata.homeDir)}
                                icon={<Ionicons name="home-outline" size={29} color="#5856D6" />}
                                showChevron={false}
                            />
                        )}
                        <Item
                            title={t('sessionInfo.copyMetadata')}
                            icon={<Ionicons name="copy-outline" size={29} color="#007AFF" />}
                            onPress={handleCopyMetadata}
                        />
                    </ItemGroup>
                )}

                {/* Agent State */}
                {session.agentState && (
                    <ItemGroup title={t('sessionInfo.agentState')}>
                        <Item
                            title={t('sessionInfo.controlledByUser')}
                            detail={session.agentState.controlledByUser ? t('common.yes') : t('common.no')}
                            icon={<Ionicons name="person-outline" size={29} color="#FF9500" />}
                            showChevron={false}
                        />
                        {session.agentState.requests && Object.keys(session.agentState.requests).length > 0 && (
                            <Item
                                title={t('sessionInfo.pendingRequests')}
                                detail={Object.keys(session.agentState.requests).length.toString()}
                                icon={<Ionicons name="hourglass-outline" size={29} color="#FF9500" />}
                                showChevron={false}
                            />
                        )}
                    </ItemGroup>
                )}

                {/* Activity */}
                <ItemGroup title={t('sessionInfo.activity')}>
                    <Item
                        title={t('sessionInfo.thinking')}
                        detail={session.thinking ? t('common.yes') : t('common.no')}
                        icon={<Ionicons name="bulb-outline" size={29} color={session.thinking ? "#FFCC00" : "#8E8E93"} />}
                        showChevron={false}
                    />
                    {session.thinking && (
                        <Item
                            title={t('sessionInfo.thinkingSince')}
                            subtitle={formatDate(session.thinkingAt)}
                            icon={<Ionicons name="timer-outline" size={29} color="#FFCC00" />}
                            showChevron={false}
                        />
                    )}
                </ItemGroup>

                {/* The channel and the machine's lifecycle: diagnostics, at the end. */}
                {/* What the machine says it is doing, when it says anything. An older daemon
                    contributes no entry at all, which is why the group is absent rather than
                    showing zeros. */}
                {runtime && (
                    <ItemGroup title={t('sessionInfo.machineStatus')}>
                        <Item
                            title={runtimeDisplay
                                ? sessionRuntimeStatusText(runtimeDisplay)
                                : runtime.phase ?? t('status.unknown')}
                            subtitle={[
                                // The want, the observed phase, then the two revisions behind
                                // them: the machine's own values rather than a sentence about
                                // them, so a wrong verdict can be traced to the field that is wrong.
                                runtime.desiredLifecycle,
                                runtimeDisplay && runtime.phase ? runtime.phase : undefined,
                                t('sessionInfo.machineStatusDetail', {
                                    generation: runtime.generation ?? 0,
                                    observed: runtime.observedGeneration ?? 0,
                                }),
                            ].filter(Boolean).join(' · ')}
                            subtitleLines={0}
                            icon={<Ionicons
                                name={runtimeDisplay?.kind === 'blocked'
                                    ? 'alert-circle-outline'
                                    : runtimeDisplay?.kind === 'applying'
                                        ? 'sync-circle-outline'
                                        : runtime.divergence !== undefined
                                            // A want the reader stopped drawing because it went
                                            // stale is not the same as a settled one: the phase
                                            // shown is the last thing the machine said.
                                            ? 'ellipse-outline'
                                            : 'checkmark-circle-outline'}
                                size={29}
                                color={runtimeDisplay?.kind === 'blocked'
                                    ? '#FF3B30'
                                    : runtimeDisplay?.kind === 'applying'
                                        ? '#007AFF'
                                        : runtime.divergence !== undefined
                                            ? '#8E8E93'
                                            : '#34C759'}
                            />}
                            showChevron={false}
                        />
                    </ItemGroup>
                )}

                <ItemGroup title={t('sessionInfo.connectionStatus')}>
                    <Item
                        title={t('sessionInfo.connectionStatus')}
                        detail={`${connectionWord} · ${channel.channel === 'lan' ? t('status.lan') : channel.channel === 'relay' ? t('sessionInfo.channelRelay') : t('sessionInfo.channelServer')}${channel.link === 'connecting' ? ` · ${t('status.connecting')}` : channel.link === 'off' ? ` · ${t('status.disconnected')}` : ''}`}
                        subtitle={channelSubtitle}
                        subtitleLines={0}
                        icon={<Ionicons name={CHANNEL_ICONS[channel.channel]} size={29} color={connectionTint} />}
                        onPress={handleChooseChannel}
                    />
                </ItemGroup>

                {/* Destructive actions, together, last. */}
                <ItemGroup>
                    {sessionStatus.isConnected && (
                        <Item
                            title={t('sessionInfo.archiveSession')}
                            subtitle={t('sessionInfo.archiveSessionSubtitle')}
                            icon={<Ionicons name="archive-outline" size={29} color="#FF3B30" />}
                            onPress={handleArchiveSession}
                        />
                    )}
                    {!sessionStatus.isConnected && !session.active && (
                        <Item
                            title={t('sessionInfo.deleteSession')}
                            subtitle={t('sessionInfo.deleteSessionSubtitle')}
                            icon={<Ionicons name="trash-outline" size={29} color="#FF3B30" />}
                            onPress={handleDeleteSession}
                        />
                    )}
                </ItemGroup>

                {/* Raw JSON (Dev Mode Only) */}
                {devModeEnabled && (
                    <ItemGroup title="Raw JSON (Dev Mode)">
                        {session.agentState && (
                            <>
                                <Item
                                    title="Agent State"
                                    icon={<Ionicons name="code-working-outline" size={29} color="#FF9500" />}
                                    showChevron={false}
                                />
                                <View style={{ marginHorizontal: 16, marginBottom: 12 }}>
                                    <CodeView 
                                        code={JSON.stringify(session.agentState, null, 2)}
                                        language="json"
                                    />
                                </View>
                            </>
                        )}
                        {session.metadata && (
                            <>
                                <Item
                                    title="Metadata"
                                    icon={<Ionicons name="information-circle-outline" size={29} color="#5856D6" />}
                                    showChevron={false}
                                />
                                <View style={{ marginHorizontal: 16, marginBottom: 12 }}>
                                    <CodeView 
                                        code={JSON.stringify(session.metadata, null, 2)}
                                        language="json"
                                    />
                                </View>
                            </>
                        )}
                        {sessionStatus && (
                            <>
                                <Item
                                    title="Session Status"
                                    icon={<Ionicons name="analytics-outline" size={29} color="#007AFF" />}
                                    showChevron={false}
                                />
                                <View style={{ marginHorizontal: 16, marginBottom: 12 }}>
                                    <CodeView 
                                        code={JSON.stringify({
                                            isConnected: sessionStatus.isConnected,
                                            statusText: sessionStatus.statusText,
                                            statusColor: sessionStatus.statusColor,
                                            statusDotColor: sessionStatus.statusDotColor,
                                            isPulsing: sessionStatus.isPulsing
                                        }, null, 2)}
                                        language="json"
                                    />
                                </View>
                            </>
                        )}
                        {runtime && (
                            <>
                                <Item
                                    title="Session Runtime"
                                    icon={<Ionicons name="pulse-outline" size={29} color="#FF3B30" />}
                                    showChevron={false}
                                />
                                <View style={{ marginHorizontal: 16, marginBottom: 12 }}>
                                    <CodeView
                                        code={JSON.stringify(runtime, null, 2)}
                                        language="json"
                                    />
                                </View>
                            </>
                        )}
                        {/* Full Session Object */}
                        <Item
                            title="Full Session Object"
                            icon={<Ionicons name="document-text-outline" size={29} color="#34C759" />}
                            showChevron={false}
                        />
                        <View style={{ marginHorizontal: 16, marginBottom: 12 }}>
                            <CodeView 
                                code={JSON.stringify(session, null, 2)}
                                language="json"
                            />
                        </View>
                    </ItemGroup>
                )}
            </ItemList>
            <ContextActionMenu
                visible={actionMenu !== null}
                anchor={actionMenu?.anchor}
                items={actionMenu?.items ?? []}
                onClose={() => setActionMenu(null)}
                testID={actionMenu?.testID}
            />
        </>
    );
}

export default React.memo(() => {
    const { theme } = useUnistyles();
    const { id } = useLocalSearchParams<{ id: string }>();
    const session = useSession(id);
    const isDataReady = useIsDataReady();

    // Handle three states: loading, deleted, and exists
    if (!isDataReady) {
        // Still loading data
        return (
            <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
                <Ionicons name="hourglass-outline" size={48} color={theme.colors.textSecondary} />
                <Text style={{ color: theme.colors.textSecondary, fontSize: 17, marginTop: 16, ...Typography.default('semiBold') }}>{t('common.loading')}</Text>
            </View>
        );
    }

    if (!session) {
        // Session has been deleted or doesn't exist
        return (
            <View style={{ flex: 1, alignItems: 'center', justifyContent: 'center' }}>
                <Ionicons name="trash-outline" size={48} color={theme.colors.textSecondary} />
                <Text style={{ color: theme.colors.text, fontSize: 20, marginTop: 16, ...Typography.default('semiBold') }}>{t('errors.sessionDeleted')}</Text>
                <Text style={{ color: theme.colors.textSecondary, fontSize: 15, marginTop: 8, textAlign: 'center', paddingHorizontal: 32, ...Typography.default() }}>{t('errors.sessionDeletedDescription')}</Text>
            </View>
        );
    }

    return <SessionInfoContent session={session} />;
});
