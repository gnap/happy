import { AgentContentView } from '@/components/AgentContentView';
import { AgentInput } from '@/components/AgentInput';
import {
    getAvailableModels,
    getAvailablePermissionModes,
    getDefaultModelKey,
    getDefaultPermissionModeKey,
    getSessionModelName,
    resolveCurrentOption,
} from '@/components/modelModeOptions';
import { getSuggestions } from '@/components/autocomplete/suggestions';
import { ChatHeaderView } from '@/components/ChatHeaderView';
import { layout } from '@/components/layout';
import { ChatList } from '@/components/ChatList';
import { HappyHarnessChatList } from '@/components/happyHarness/HappyHarnessChatList';
import { useHappyHarnessTranscriptMode } from '@/components/happyHarness/useHappyHarnessTranscriptMode';
import { ChatHeaderScrim } from '@/components/ChatHeaderScrim';
import { WorktreeTabStrip, WORKTREE_TAB_STRIP_HEIGHT } from '@/components/WorktreeTabStrip';
import { TitlebarIconButton } from '@/components/TitlebarIconButton';
import { PanelIcon } from '@/components/PanelIcon';
import { SessionInspector } from '@/components/SessionInspector';
import { ActivityRailDrawer } from '@/components/ActivityRailDrawer';
import { EmptyMessages } from '@/components/EmptyMessages';
import { VoiceAssistantStatusBar } from '@/components/VoiceAssistantStatusBar';
import { useDraft } from '@/hooks/useDraft';
import { useHappyHarnessAgentApiState } from '@/hooks/useHappyHarnessAgentApi';
import { useHappyHarnessDraftSync } from '@/hooks/useHappyHarnessDraft';
import { useActivityRailVisible } from '@/hooks/useActivityRail';
import { useStartSiblingSession } from '@/hooks/useStartSiblingSession';
import { useArchiveCheckoutTab } from '@/hooks/useArchiveCheckoutTab';
import { pendingSiblingResolved } from '@/utils/siblingSession';
import { Modal } from '@/modal';
import { gitStatusSync } from '@/sync/gitStatusSync';
import { sessionAbort } from '@/sync/ops';
import { storage, useIsDataReady, useLocalSetting, useLocalSettingMutable, useRealtimeStatus, useSessionDesktop, useSessionGitStatus, useSessionListViewData, useSessionMessages, useSessionOnline, useSessionProjectGitStatus, useSessionRuntimeEntry, useSessionUsage, useSetting, useMachinesMap } from '@/sync/storage';
import { useSession } from '@/sync/storage';
import { Session } from '@/sync/storageTypes';
import { sync } from '@/sync/sync';
import { getProfileEnvironmentVariables } from '@/sync/settings';
import { permissionModeToAgentWire } from '@/sync/messageMeta';
import { agentApiReportedModel } from '@/sync/agentApi/usage';
import {
    agentHarnessConfigSupportsProviderSwitching,
    agentProviderActiveProfileName,
    listAgentProviderChoices,
    resolveAgentProviderChoice,
} from '@/sync/agentApi/config';
import {
    happyHarnessSlashText,
    happyHarnessSlashToolRequest,
    parseHappyHarnessSlashInvocation,
} from '@/sync/agentApi/slashCommands';
import type { AgentWireDraftValue } from '@slopus/happy-wire';
import { getBuiltInProfile } from '@/sync/profileUtils';
import { t } from '@/text';
import { useImagePicker } from '@/hooks/useImagePicker';
import { useFilePicker } from '@/hooks/useFilePicker';
import { tracking, trackMessageSent } from '@/track';
import { isRunningOnMac } from '@/utils/platform';
import { useDeviceType, useHasSidebar, useHeaderHeight, useIsLandscape, useIsTablet } from '@/utils/responsive';
import { useSessionChannel } from '@/hooks/useSessionChannel';
import { useSidebar } from '@/components/SidebarContext';
import { macCollapsedRevealWidth, useWindowChrome } from '@/utils/windowChrome';
import { formatPathRelativeToHome, getSessionAvatarId, getSessionName, useSessionStatus } from '@/utils/sessionUtils';
import { resolveSessionModelIdentity } from '@/utils/sessionModelLabel';
import { getActiveGoal } from '@/utils/goalUtils';
import { checkoutHeaderTitle, findProjectCheckout, worktreePlaceId } from '@/utils/projectHomeList';
import { isVersionSupported, MINIMUM_CLI_VERSION } from '@/utils/versionUtils';
import { Ionicons, Octicons } from '@expo/vector-icons';
import { useEffect } from 'react';
import { useRouter, useFocusEffect } from 'expo-router';
import * as React from 'react';
import { useMemo } from 'react';
import { ActivityIndicator, Animated, Platform, Pressable, StyleSheet, Text, View, PanResponder, useWindowDimensions } from 'react-native';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useUnistyles } from 'react-native-unistyles';
import { sessionIsRestarting } from '@/utils/sessionRestart';
import { log } from '@/log';
import type { ModelMode, PermissionMode } from '@/components/PermissionModeSelector';

/**
 * Dev-only commit timing for the chat surface.
 *
 * The frame probes say *when* the JS thread stalled; the Profiler says whether the stall was a
 * React commit and which phase it was. Only logs commits over 25ms, and only when the frame probe
 * setting is on, so normal development does not pay for it.
 */
const chatProfilerOnRender: React.ProfilerOnRenderCallback = (_id, phase, actualDuration, baseDuration) => {
    if (actualDuration >= 25) {
        log.log(`🔥 chat commit ${phase} actual=${Math.round(actualDuration)}ms base=${Math.round(baseDuration)}ms`);
    }
};

type ComposerAttachment = {
    data: string;
    mimeType: string;
    width?: number;
    height?: number;
    name: string;
    size: number;
};

export const SessionView = React.memo((props: { id: string }) => {
    const sessionId = props.id;
    const router = useRouter();
    const session = useSession(sessionId);
    // Message-derived usage (reducer latestUsage). Declared before the header memo because the
    // header's model subtitle reads the real provider-reported model from it.
    const sessionUsage = useSessionUsage(sessionId);
    // Happy Harness transcripts are drawn from the Agent API store and may have no legacy reducer
    // usage yet; its run usage carries the same provider-reported model. The configured mode can
    // be a profile alias, so the serving model must come from this reported pair when available.
    const happyHarnessAgentApi = useHappyHarnessAgentApiState(sessionId);
    const happyHarnessReportedModel = React.useMemo(
        () => session?.metadata?.flavor === 'happy-agent'
            ? agentApiReportedModel(happyHarnessAgentApi)
            : null,
        [session?.metadata?.flavor, happyHarnessAgentApi],
    );
    const sessionChannel = useSessionChannel(sessionId);
    const sessionListGrouping = useSetting('sessionListGrouping');
    const sessionListViewData = useSessionListViewData();
    const checkoutLocation = React.useMemo(
        () => sessionListGrouping === 'project'
            ? findProjectCheckout(sessionListViewData, sessionId)
            : null,
        [sessionListGrouping, sessionListViewData, sessionId],
    );
    const checkoutTabs = checkoutLocation?.checkout.tabs ?? [];
    const checkoutId = checkoutLocation
        ? worktreePlaceId(checkoutLocation.project.id, checkoutLocation.checkout.workspaceId)
        : '';
    const sessionGitStatus = useSessionGitStatus(sessionId);
    const projectGitStatus = useSessionProjectGitStatus(sessionId);
    const checkoutGitStatus = projectGitStatus || sessionGitStatus;
    // The activity rail is where working-tree changes belong: the composer already carries the
    // controls that belong to writing a message.
    const isDataReady = useIsDataReady();
    /**
     * Whether this screen has to wait for the initial sync at all.
     *
     * It only matters when the session itself is unknown: the gate exists so a session screen
     * opened before the list arrives does not flash "session deleted". When the session is already
     * in the store — restored from cache on a reload — the conversation, its header and its
     * messages are all there. Gating on the *list* being ready meant a spinner until the initial
     * sync finished: measured on a device, 8.7 s of blank with 72 hydrated messages underneath,
     * released only by the ready timeout.
     */
    const waitingForFirstData = !isDataReady && !session;
    const { theme } = useUnistyles();
    const safeArea = useSafeAreaInsets();
    const sidebar = useSidebar();
    const windowChrome = useWindowChrome();
    const isMacShell = Platform.OS === 'macos';
    const isLandscape = useIsLandscape();
    const deviceType = useDeviceType();
    const hasSidebar = useHasSidebar();
    const hideHeader = isLandscape && deviceType === 'phone' && !hasSidebar && Platform.OS !== 'web';
    /**
     * The phone's conversation runs under its transparent header, with the
     * native scrim appearing as it scrolls beneath. Wide panes keep the header
     * as a real row; landscape phones have their own back control.
     */
    const overlayHeader = Platform.OS === 'ios' && !hasSidebar && !isLandscape && !hideHeader;
    const headerScroll = React.useRef(new Animated.Value(0)).current;
    const handleHeaderScroll = React.useCallback((offset: number) => {
        headerScroll.setValue(offset);
    }, [headerScroll]);
    const openSessionInPlace = React.useCallback((nextId: string) => {
        router.setParams({ id: nextId });
    }, [router]);
    const {
        startSibling,
        openComposer,
        starting: startingSibling,
        pending: pendingSibling,
    } = useStartSiblingSession(session, openSessionInPlace, checkoutTabs.map((chat) => chat.session.id));
    const {
        visibleTabs: checkoutTabsVisible,
        requestArchive: requestArchiveTab,
        archiveMenu: archiveCheckoutTabMenu,
    } = useArchiveCheckoutTab(sessionId, checkoutTabs, openSessionInPlace);
    // The placeholder stands in only until the real tab lands; a tab outside the checkout's
    // baseline is that row, even before the hook has caught up with it.
    const showPendingSibling = startingSibling && !pendingSiblingResolved(
        pendingSibling,
        checkoutTabs.map((chat) => chat.session),
    );
    const headerHeight = useHeaderHeight();
    const showWorktreeTabs = !hideHeader && sessionListGrouping === 'project' && checkoutLocation !== null && checkoutTabs.length > 0;
    const showInlineWorktreeTabs = showWorktreeTabs && !isMacShell;
    const tabStripHeight = showInlineWorktreeTabs ? WORKTREE_TAB_STRIP_HEIGHT : 0;
    const macTabStrip = React.useMemo(() => (
        showWorktreeTabs && isMacShell ? (
            <WorktreeTabStrip
                variant="titlebar"
                tabs={checkoutTabsVisible}
                selectedSessionId={sessionId}
                checkoutId={checkoutId}
                onSelect={openSessionInPlace}
                onTabLongPress={requestArchiveTab}
                onAdd={startSibling}
                onAddLongPress={openComposer}
                adding={showPendingSibling}
            />
        ) : null
    ), [
        showWorktreeTabs,
        isMacShell,
        checkoutTabsVisible,
        sessionId,
        checkoutId,
        openSessionInPlace,
        requestArchiveTab,
        startSibling,
        openComposer,
        showPendingSibling,
    ]);
    /**
     * Landscape on an iPhone reports a zero top safe area — the notch is on the
     * side — while the compact status bar still draws its clock across the top.
     * Reserve enough for it so the conversation header's title starts under the
     * time instead of through it.
     */
    const headerTopInset = isMacShell
        ? 0
        : (isLandscape ? Math.max(safeArea.top, 20) : safeArea.top);
    const realtimeStatus = useRealtimeStatus();
    const isTablet = useIsTablet();
    const showActivityRail = useActivityRailVisible();
    const { width: windowWidth } = useWindowDimensions();
    /**
     * The Tauri/desktop shell is a card layout with an optional side pane, not
     * a permanent third column. The rail starts closed there; the header's
     * toggle opens the 340pt pane and the chat takes the full card otherwise.
     */
    const desktopShell = (Platform.OS === 'web' || isRunningOnMac()) && windowWidth >= 1000;
    const [storedActivityRailOpen, setStoredActivityRailOpen] = useLocalSettingMutable('activityRailOpen');
    // Visible by default; a reader who closes it keeps it closed across reloads (and opens it
    // again with the header control).
    const activityRailOpen = storedActivityRailOpen ?? true;
    const setActivityRailOpen = React.useCallback((next: boolean | ((open: boolean) => boolean)) => {
        setStoredActivityRailOpen(typeof next === 'function' ? next(activityRailOpen) : next);
    }, [activityRailOpen, setStoredActivityRailOpen]);
    const activityRailShown = showActivityRail && activityRailOpen;
    const [railWidth, setRailWidth] = React.useState(desktopShell ? 302 : layout.activityRailWidth);
    const railWidthRef = React.useRef(railWidth);
    railWidthRef.current = railWidth;
    const railHandleRef = React.useRef<View>(null);
    const railDragStart = React.useRef(desktopShell ? 302 : layout.activityRailWidth);
    React.useEffect(() => {
        if (Platform.OS !== 'web') return;
        const node = railHandleRef.current as unknown as HTMLElement | null;
        if (!node) return;
        let active = false;
        let startX = 0;
        let startWidth = 0;
        const move = (event: PointerEvent) => {
            if (!active) return;
            const width = Math.min(360, Math.max(240, Math.round(startWidth - (event.clientX - startX))));
            setRailWidth(width);
        };
        const up = () => {
            if (!active) return;
            active = false;
            document.body.style.cursor = '';
            window.removeEventListener('pointermove', move);
            window.removeEventListener('pointerup', up);
        };
        const down = (event: PointerEvent) => {
            if (event.button !== 0) return;
            event.preventDefault();
            event.stopPropagation();
            active = true;
            startX = event.clientX;
            startWidth = railWidthRef.current;
            document.body.style.cursor = 'col-resize';
            window.addEventListener('pointermove', move);
            window.addEventListener('pointerup', up);
        };
        node.addEventListener('pointerdown', down);
        return () => {
            node.removeEventListener('pointerdown', down);
            up();
        };
    }, [activityRailShown]);
    const railResize = React.useMemo(() => PanResponder.create({
        onStartShouldSetPanResponder: () => true,
        onMoveShouldSetPanResponder: (_, gesture) => Math.abs(gesture.dx) > 2,
        onPanResponderGrant: () => {
            railDragStart.current = railWidth;
        },
        onPanResponderMove: (_, gesture) => {
            setRailWidth(Math.min(360, Math.max(240, Math.round(railDragStart.current - gesture.dx))));
        },
    }), [railWidth]);
    /**
     * On iOS the rail is not permanent: it slides in over the conversation from the right edge,
     * dimming the messages behind it. The wide-layout rail above stays a real column.
     */
    const [activityDrawerOpen, setActivityDrawerOpen] = React.useState(false);
    const activityDrawerAvailable = Platform.OS === 'ios' && !activityRailShown;
    const railToggleVisible = !!session && (showActivityRail || activityDrawerAvailable);
    const activityToggleActive = activityRailShown || (activityDrawerAvailable && activityDrawerOpen);
    const handleActivityTogglePress = React.useCallback(() => {
        if (showActivityRail) {
            setActivityRailOpen((open) => !open);
        } else {
            setActivityDrawerOpen((open) => !open);
        }
    }, [setActivityRailOpen, showActivityRail]);
    const titlebarActionsActive = isMacShell && showWorktreeTabs;
    const titlebarActivityButton = React.useMemo(() => (
        railToggleVisible ? (
            <TitlebarIconButton
                testID="session-activity-toggle"
                accessibilityLabel={t('session.activityPanel')}
                onPress={handleActivityTogglePress}
                icon={(
                    <PanelIcon
                        kind={activityToggleActive ? 'panel-collapse' : 'panel-expand'}
                        size={16}
                        color={theme.colors.header.tint}
                    />
                )}
            />
        ) : null
    ), [
        railToggleVisible,
        handleActivityTogglePress,
        activityToggleActive,
        theme.colors.header.tint,
    ]);
    /**
     * The drawer's reveal target is a strip at the right edge of the session content. The body is
     * inset by the landscape safe area, so the visible content edge is where an edge gesture can
     * start; a strip inside the conversation column missed those touches.
     */
    const drawerEdgeSwipe = React.useMemo(() => Gesture.Pan()
        .runOnJS(true)
        .enabled(activityDrawerAvailable && !activityDrawerOpen)
        .activeOffsetX([-10, 10])
        .failOffsetY([-20, 20])
        .onEnd((event) => {
            if (event.translationX < -40) setActivityDrawerOpen(true);
        }), [activityDrawerAvailable, activityDrawerOpen]);
    React.useEffect(() => {
        setActivityDrawerOpen(false);
    }, [sessionId]);
    React.useEffect(() => {
        // The rail is a real column again; an overlay would only duplicate it.
        if (activityRailShown) {
            setActivityDrawerOpen(false);
        }
    }, [activityRailShown]);
    /** Whether anything is reaching this session — the only part the header draws. */
    const isSessionOnline = useSessionOnline(sessionId, session?.metadata?.machineId);
    /**
     * What the owning machine says it is doing with the session.
     *
     * A restart is the one state in which nothing is reaching the session and it is still on its
     * way: the old process is being replaced, so every channel reads "not live" while the screen
     * should not dim. The machine knows it; the restarted session may have no socket yet, so this
     * is the only party that can say so.
     */
    const sessionRuntime = useSessionRuntimeEntry(sessionId);

    // The other half of tap-to-screen: the press log is the tap, this is the screen being on it.
    useFocusEffect(React.useCallback(() => {
        log.log(`🖥️ session screen focused: ${sessionId}`);
    }, [sessionId]));

    // One line on the screen's first render. Between the press and the focus log there are two
    // different costs — navigation and rendering this screen — and a single "opening is slow"
    // number cannot tell them apart.
    const firstRender = React.useRef(false);
    if (!firstRender.current) {
        firstRender.current = true;
        log.log(`🖥️ session view first render: ${sessionId}`);
    }

    // Compute header props based on session state
    const headerProps = useMemo(() => {
        if (waitingForFirstData) {
            // Loading state - show empty header
            return {
                title: '',
                subtitle: undefined,
                avatarId: undefined,
                onAvatarPress: undefined,
                isLive: false,
                flavor: null
            };
        }

        if (!session) {
            // Deleted state - show deleted message in header
            return {
                title: t('errors.sessionDeleted'),
                subtitle: undefined,
                avatarId: undefined,
                onAvatarPress: undefined,
                isLive: false,
                flavor: null
            };
        }

        // Normal state - show session info
        // The same question the status line below asks, so the header and the input bar cannot
        // disagree about whether this session is being reached. The machine's own phase is the
        // current answer; `restartingAt` is the part an older machine can say, read only when it
        // has no projection to speak with — the two never contradict each other, one is just all
        // an older build knows how to say.
        const runtimeInFlight = sessionRuntime?.phase === 'Scheduling'
            || sessionRuntime?.phase === 'Starting'
            || sessionRuntime?.phase === 'Restarting';
        const isLive = isSessionOnline
            || runtimeInFlight
            || (sessionRuntime?.phase === undefined && sessionIsRestarting(session));
        const modelIdentity = resolveSessionModelIdentity({
            usageModel: happyHarnessReportedModel?.model ?? sessionUsage?.model,
            modelKey: happyHarnessReportedModel?.modelKey ?? sessionUsage?.modelKey,
            contextModel: sessionUsage?.contextModel,
            configuredModel: session.metadata?.sessionModel,
            fallbackOriginalModel: session.metadata?.modelFallback?.originalModel,
            fallbackModel: session.metadata?.modelFallback?.fallbackModel,
        });
        // Before the first turn reports usage, the header still has to name the model the
        // composer is set to. The provider's real result (when it exists) wins in `modelIdentity`;
        // this is only the selected option's display name.
        const selectedModelName = session.metadata?.models?.find(
            (model) => model.code === session.metadata?.currentModelCode,
        )?.value;
        const sessionName = getSessionName(session);
        const title = checkoutLocation
            ? (checkoutHeaderTitle(checkoutLocation.checkout, session.metadata, checkoutGitStatus) || sessionName)
            : sessionName;
        return {
            title,
            subtitle: session.metadata?.path ? formatPathRelativeToHome(session.metadata.path, session.metadata?.homeDir) : undefined,
            avatarId: getSessionAvatarId(session),
            onAvatarPress: () => router.push(`/session/${sessionId}/info`),
            channel: { kind: sessionChannel.channel, pinned: sessionChannel.pinned, link: sessionChannel.link },
            modelLabel: modelIdentity.label ?? selectedModelName,
            modelMismatch: modelIdentity.mismatch,
            isLive,
            flavor: session.metadata?.flavor || null,
            tintColor: isLive ? '#000' : '#8E8E93'
        };
    }, [session, sessionUsage?.model, sessionUsage?.modelKey, sessionUsage?.contextModel, happyHarnessReportedModel?.model, happyHarnessReportedModel?.modelKey, waitingForFirstData, sessionId, router, isSessionOnline, sessionRuntime?.phase, sessionChannel, checkoutLocation, checkoutGitStatus]);

    const macCardRim = theme.dark ? 'rgba(255, 255, 255, 0.07)' : 'rgba(0, 0, 0, 0.08)';
    const macCollapsedTabsInset = isMacShell ? macCollapsedRevealWidth(windowChrome) : 0;
    const macTabBar = isMacShell && showWorktreeTabs ? (
        <View
            style={{
                height: 40,
                flexDirection: 'row',
                alignItems: 'stretch',
                borderBottomWidth: StyleSheet.hairlineWidth,
                borderBottomColor: theme.colors.divider,
                paddingLeft: sidebar?.isCollapsed ? macCollapsedTabsInset : 0,
            }}
        >
            <View style={{ flex: 1, minWidth: 0 }}>{macTabStrip}</View>
            {titlebarActivityButton ? (
                <View style={{ alignItems: 'center', justifyContent: 'center', paddingRight: 8 }}>
                    {titlebarActivityButton}
                </View>
            ) : null}
        </View>
    ) : null;

    const conversationColumn = (
        <View style={{ flex: 1, minWidth: 0 }}>
            {/* Header - always shown on desktop/Mac, hidden in landscape mode only on actual phones */}
            {!hideHeader && (
                <View style={{
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    right: 0,
                    zIndex: 1000,
                    // The activity drawer's backdrop lives inside the column, so
                    // the header would otherwise stay bright above the dim. Hide
                    // it while the panel is up; the backdrop tap closes.
                    opacity: activityDrawerAvailable && activityDrawerOpen ? 0 : 1,
                }}
                pointerEvents={activityDrawerAvailable && activityDrawerOpen ? 'none' : 'auto'}
                >
                    <ChatHeaderView
                        {...headerProps}
                        hideSidebarToggle={Platform.OS === 'macos'}
                        rightActions={!titlebarActionsActive && railToggleVisible ? (
                            <Pressable
                                testID="session-activity-toggle"
                                onPress={handleActivityTogglePress}
                                hitSlop={12}
                                accessibilityRole="button"
                                accessibilityLabel={t('session.activityPanel')}
                                style={{
                                    width: 36,
                                    height: 36,
                                    alignItems: 'center',
                                    justifyContent: 'center',
                                }}
                            >
                                {Platform.OS === 'macos' ? (
                                    <PanelIcon
                                        kind={activityToggleActive ? 'panel-collapse' : 'panel-expand'}
                                        size={16}
                                        color={theme.colors.header.tint}
                                    />
                                ) : (
                                    <Octicons
                                        name={activityToggleActive ? 'sidebar-collapse' : 'sidebar-expand'}
                                        size={20}
                                        color={theme.colors.header.tint}
                                        style={{
                                            opacity: activityToggleActive ? 1 : 0.55,
                                            transform: [{ scaleX: -1 }],
                                        }}
                                    />
                                )}
                            </Pressable>
                        ) : undefined}
                        onBackPress={() => router.back()}
                    />
                    {showInlineWorktreeTabs && (
                        <WorktreeTabStrip
                            tabs={checkoutTabsVisible}
                            selectedSessionId={sessionId}
                            checkoutId={checkoutId}
                            onSelect={openSessionInPlace}
                            onTabLongPress={requestArchiveTab}
                            onAdd={startSibling}
                            onAddLongPress={openComposer}
                            adding={showPendingSibling}
                        />
                    )}
                    {archiveCheckoutTabMenu}
                    {/* Voice status bar below header - not on tablet (shown in sidebar) */}
                    {!isTablet && realtimeStatus !== 'disconnected' && (
                        <VoiceAssistantStatusBar variant="full" />
                    )}
                </View>
            )}

            {overlayHeader && (
                <ChatHeaderScrim
                    progress={headerScroll}
                    height={safeArea.top + headerHeight + (!isTablet && realtimeStatus !== 'disconnected' ? 48 : 0) + tabStripHeight + 34}
                />
            )}

            {/* Content based on state */}
            <View style={{ flex: 1, paddingTop: !hideHeader ? (overlayHeader ? 0 : headerTopInset + headerHeight + (!isTablet && realtimeStatus !== 'disconnected' ? 48 : 0) + tabStripHeight) : 0 }}>
                {waitingForFirstData ? (
                    // Loading state
                    <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center' }}>
                        <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                    </View>
                ) : !session ? (
                    // Deleted state
                    <View style={{ flex: 1, justifyContent: 'center', alignItems: 'center' }}>
                        <Ionicons name="trash-outline" size={48} color={theme.colors.textSecondary} />
                        <Text style={{ color: theme.colors.text, fontSize: 20, marginTop: 16, fontWeight: '600' }}>{t('errors.sessionDeleted')}</Text>
                        <Text style={{ color: theme.colors.textSecondary, fontSize: 15, marginTop: 8, textAlign: 'center', paddingHorizontal: 32 }}>{t('errors.sessionDeletedDescription')}</Text>
                    </View>
                ) : (
                    // Normal session view
                    <SessionViewLoaded
                        key={sessionId}
                        sessionId={sessionId}
                        session={session}
                        activityInRail={activityRailShown}
                        onOpenActivity={activityDrawerAvailable ? () => setActivityDrawerOpen(true) : undefined}
                        onScrollOffset={handleHeaderScroll}
                        topExtra={tabStripHeight}
                    />
                )}
            </View>
            {/* Right-edge reveal for the activity drawer: a 20pt strip on the session body's
                visible right edge, present only while the panel is closed. */}
            {session && activityDrawerAvailable && !activityDrawerOpen && (
                <GestureDetector gesture={drawerEdgeSwipe}>
                    <View
                        testID="activity-drawer-edge"
                        collapsable={false}
                        style={{
                            position: 'absolute',
                            top: 0,
                            bottom: 0,
                            right: 0,
                            width: 20,
                            zIndex: 210,
                        }}
                    />
                </GestureDetector>
            )}

        </View>
    );

    const renderInspector = (fillHeight: boolean) => session ? (
        <SessionInspector
            sessionId={sessionId}
            session={session}
            width={fillHeight ? layout.activityRailWidth : railWidth}
            fillHeight={fillHeight}
            topInset={isMacShell ? 0 : safeArea.top}
            bottomInset={isMacShell ? 0 : safeArea.bottom}
            tasks={session.agentState?.backgroundTasks ?? null}
            subagents={session.agentState?.subagents ?? null}
            goal={getActiveGoal(session)}
            crons={isSessionOnline ? (session.agentState?.crons ?? null) : null}
            onOpenSubagent={(id) => router.push(`/session/${sessionId}/agent/${id}`)}
        />
    ) : null;

    // Wide layouts keep the rail as a real column. On iOS without that room, the same rail
    // becomes a drawer that follows a left swipe from the right edge and dims the conversation.
    const sessionBody = isMacShell ? (
        <View style={{ flex: 1, flexDirection: 'row' }}>
            <View
                style={{
                    flex: 1,
                    minWidth: 0,
                    flexDirection: 'column',
                    borderRadius: 10,
                    borderWidth: StyleSheet.hairlineWidth,
                    borderColor: macCardRim,
                    backgroundColor: theme.colors.surface,
                    overflow: 'hidden',
                }}
            >
                {macTabBar}
                {conversationColumn}
            </View>
            {activityRailShown && session ? (
                <>
                    <View
                        testID="activity-rail-resize"
                        style={{ width: 8, alignSelf: 'stretch', zIndex: 10 }}
                        {...railResize.panHandlers}
                    />
                    <View
                        style={{
                            width: railWidth,
                            flexGrow: 0,
                            flexShrink: 0,
                            // The inspector sizes its width with flexBasis. In this card wrapper's
                            // default column direction that basis becomes a height (302pt), so the
                            // activity list stopped above the card bottom and looked occluded.
                            flexDirection: 'row',
                            borderRadius: 10,
                            borderWidth: StyleSheet.hairlineWidth,
                            borderColor: macCardRim,
                            backgroundColor: theme.dark ? '#1D1D1D' : '#FAFAFA',
                            overflow: 'hidden',
                        }}
                    >
                        {renderInspector(false)}
                    </View>
                </>
            ) : null}
        </View>
    ) : activityRailShown && session ? (
        <View style={{ flex: 1, flexDirection: 'row' }}>
            {conversationColumn}
            {Platform.OS === 'web' ? (
                <View
                    ref={railHandleRef}
                    testID="activity-rail-resize"
                    style={{ width: 10, alignSelf: 'stretch', zIndex: 10, cursor: 'col-resize' } as any}
                />
            ) : (
                <View
                    testID="activity-rail-resize"
                    style={{ width: 10, alignSelf: 'stretch', zIndex: 10 }}
                    {...railResize.panHandlers}
                />
            )}
            {renderInspector(false)}
        </View>
    ) : activityDrawerAvailable && session ? (
        <ActivityRailDrawer
            open={activityDrawerOpen}
            onClose={() => setActivityDrawerOpen(false)}
            width={layout.activityRailWidth}
            drawer={renderInspector(true)}
        >
            {conversationColumn}
        </ActivityRailDrawer>
    ) : (
        conversationColumn
    );

    return (
        <>
            {/* Status bar shadow for landscape mode */}
            {isLandscape && deviceType === 'phone' && !hasSidebar && (
                <View style={{
                    position: 'absolute',
                    top: 0,
                    left: 0,
                    right: 0,
                    height: safeArea.top,
                    backgroundColor: theme.colors.surface,
                    zIndex: 1000,
                    shadowColor: theme.colors.shadow.color,
                    shadowOffset: {
                        width: 0,
                        height: 2,
                    },
                    shadowOpacity: theme.colors.shadow.opacity,
                    shadowRadius: 3,
                    elevation: 5,
                }} />
            )}

            {sessionBody}
        </>
    );
});


function SessionViewLoaded({ sessionId, session, activityInRail, onOpenActivity, onScrollOffset, topExtra }: { sessionId: string, session: Session, activityInRail: boolean, onOpenActivity?: () => void, onScrollOffset?: (offset: number) => void, topExtra?: number }) {
    /** This session runs in the user's desktop session (Happy Sidecar), and whether one is up. */
    const desktopState = useSessionDesktop(sessionId);
    /** Whether anything is reaching the session: a dead process has no schedules to show. */
    const sessionOnline = useSessionOnline(sessionId, session.metadata?.machineId);
    const { theme } = useUnistyles();
    const router = useRouter();
    const safeArea = useSafeAreaInsets();
    const isLandscape = useIsLandscape();
    const deviceType = useDeviceType();
    const hasSidebar = useHasSidebar();
    const chromeHeaderHeight = useHeaderHeight();
    const [message, setMessage] = React.useState('');
    const [attachments, setAttachments] = React.useState<ComposerAttachment[]>([]);
    const { pickImage, pickCamera } = useImagePicker();
    const { pickFile } = useFilePicker();
    const realtimeStatus = useRealtimeStatus();
    const { messages, isLoaded, isFetching } = useSessionMessages(sessionId);
    const happyHarnessAgentApi = useHappyHarnessAgentApiState(sessionId);
    const acknowledgedCliVersions = useLocalSetting('acknowledgedCliVersions');
    const perfFrameProbe = useLocalSetting('perfFrameProbe');

    // Check if CLI version is outdated and not already acknowledged
    const cliVersion = session.metadata?.version;
    const machineId = session.metadata?.machineId;
    const isCliOutdated = cliVersion && !isVersionSupported(cliVersion, MINIMUM_CLI_VERSION);
    const isAcknowledged = machineId && acknowledgedCliVersions[machineId] === cliVersion;
    const shouldShowCliWarning = isCliOutdated && !isAcknowledged;
    const flavor = session.metadata?.flavor;
    const pendingApiQuestionIds = new Set(
        Object.values(happyHarnessAgentApi?.questions ?? {})
            .filter((question) => question.status === 'pending')
            .map((question) => question.id),
    );
    const hasLegacyHarnessInteraction = Object.entries(session.agentState?.requests ?? {})
        .some(([id]) => !pendingApiQuestionIds.has(id));
    const happyHarnessMode = useHappyHarnessTranscriptMode({
        sessionId,
        flavor,
        api: happyHarnessAgentApi,
        hasLegacyInteraction: hasLegacyHarnessInteraction,
        hasTarget: flavor === 'happy-agent' && sync.hasAgentApiTarget(sessionId),
    });
    const useHappyHarnessTranscript = happyHarnessMode === 'happy' && happyHarnessAgentApi !== null;
    const happyHarnessAgentApiContext = useHappyHarnessTranscript
        ? happyHarnessAgentApi?.bootstrap?.context ?? null
        : null;
    const happyHarnessTranscriptLoading = happyHarnessMode === 'loading';
    const happyHarnessMessageCount = useHappyHarnessTranscript
        ? (happyHarnessAgentApi?.runs ?? []).reduce((count, run) => count + (run.messages?.length ?? 0), 0)
            + (happyHarnessAgentApi?.pending?.length ?? 0)
        : 0;
    const profiles = useSetting('profiles');
    const happyAgentProfileEnv = React.useMemo(() => {
        if (flavor !== 'happy-agent' || !session.profileId) return undefined;
        const profile = profiles.find((candidate) => candidate.id === session.profileId)
            ?? getBuiltInProfile(session.profileId);
        return profile ? getProfileEnvironmentVariables(profile) : undefined;
    }, [flavor, session.profileId, profiles]);
    const happyHarnessConfig = happyHarnessAgentApi?.config ?? null;
    const providerSwitchingSupported = useHappyHarnessTranscript
        && agentHarnessConfigSupportsProviderSwitching(happyHarnessConfig);
    const happyHarnessConfiguredProviderId = happyHarnessAgentApi?.bootstrap?.draft?.value?.providerId
        ?? happyHarnessAgentApi?.bootstrap?.mode?.providerId
        ?? session.metadata?.currentModelProviderId
        ?? 'happy';
    const happyHarnessActiveProfileId = session.metadata?.profileId ?? session.profileId ?? null;
    const happyHarnessProviderChoices = React.useMemo(
        () => providerSwitchingSupported ? listAgentProviderChoices(happyHarnessConfig) : [],
        [providerSwitchingSupported, happyHarnessConfig],
    );
    const selectedHappyHarnessProvider = React.useMemo(
        () => providerSwitchingSupported
            ? resolveAgentProviderChoice(
                happyHarnessConfig,
                happyHarnessConfiguredProviderId,
                happyHarnessActiveProfileId,
            )
            : null,
        [
            providerSwitchingSupported,
            happyHarnessConfig,
            happyHarnessConfiguredProviderId,
            happyHarnessActiveProfileId,
        ],
    );
    const happyHarnessProviderModels = selectedHappyHarnessProvider?.models ?? [];
    const happyHarnessProviderName = selectedHappyHarnessProvider?.name ?? null;
    const happyHarnessActiveMemberName = providerSwitchingSupported
        ? agentProviderActiveProfileName(happyHarnessConfig, profiles, happyHarnessActiveProfileId)
        : null;
    const availableModels = React.useMemo(() => {
        // With a provider directory the model list comes from the selected provider entry so
        // switching accounts/families never offers a model the target cannot serve.
        if (flavor === 'happy-agent' && providerSwitchingSupported && happyHarnessProviderModels.length > 0) {
            return happyHarnessProviderModels;
        }
        // Happy Agent offers the same stable tier keys as the other harnesses, derived from the
        // selected profile family rather than from whatever concrete model it last resolved to.
        if (flavor === 'happy-agent' && happyAgentProfileEnv) {
            return getAvailableModels(flavor, session.metadata, t, happyAgentProfileEnv);
        }
        return getAvailableModels(flavor, session.metadata, t);
    }, [
        flavor,
        session.metadata,
        happyAgentProfileEnv,
        providerSwitchingSupported,
        happyHarnessProviderModels,
    ]);
    const availableModes = React.useMemo(() => (
        getAvailablePermissionModes(flavor, session.metadata, t)
    ), [flavor, session.metadata]);

    const canChangeModel = true;
    const canChangeReasoning = true;
    const canChangePermission = true;
    const canAbort = true;

    const permissionMode = React.useMemo<PermissionMode | null>(() => {
        // ACP names Antigravity's mode `accept-edits`; the App's own vocabulary is `acceptEdits`.
        const normalize = (key: string | null | undefined) =>
            flavor === 'agy' && key === 'accept-edits' ? 'acceptEdits' : key;
        return resolveCurrentOption(availableModes, [
            normalize(session.permissionMode),
            normalize(session.metadata?.currentOperatingModeCode),
            getDefaultPermissionModeKey(flavor),
        ]);
    }, [availableModes, session.permissionMode, session.metadata?.currentOperatingModeCode, flavor]);

    const modelMode = React.useMemo<ModelMode | null>(() => (
        resolveCurrentOption(availableModels, [
            session.modelMode,
            session.metadata?.currentModelCode,
            getDefaultModelKey(flavor, happyAgentProfileEnv),
        ])
    ), [availableModels, session.modelMode, session.metadata, flavor, happyAgentProfileEnv]);

    // A profile switch can change the family of abstract models Happy Agent offers (Opus -> Sol).
    // Keep the persisted selection in the new catalog so the next message carries a valid key.
    React.useEffect(() => {
        if (flavor !== 'happy-agent' || !session.modelMode || availableModels.length === 0) return;
        if (availableModels.some((model) => model.key === session.modelMode)) return;
        const fallback = resolveCurrentOption(availableModels, [
            session.metadata?.currentModelCode,
            getDefaultModelKey(flavor, happyAgentProfileEnv),
        ]) ?? availableModels[0];
        if (fallback) {
            storage.getState().updateSessionModelMode(sessionId, fallback.key);
        }
    }, [
        flavor,
        session.modelMode,
        session.metadata?.currentModelCode,
        availableModels,
        happyAgentProfileEnv,
        sessionId,
    ]);

    const maxMode = React.useMemo(() => {
        if (session.maxMode !== undefined && session.maxMode !== null) {
            return session.maxMode;
        }
        return session.metadata?.currentMaxMode ?? false;
    }, [session.maxMode, session.metadata?.currentMaxMode]);

    const thinkingLevel = React.useMemo((): string | null => {
        if (session.thinkingLevel !== undefined && session.thinkingLevel !== null) {
            return session.thinkingLevel;
        }
        // Fall back to the CLI's metadata: `currentEffort` for Claude, the ACP
        // `currentThoughtLevelCode` for Antigravity and other ACP agents.
        const mdEffort = session.metadata?.currentEffort ?? session.metadata?.currentThoughtLevelCode;
        if (mdEffort === 'low' || mdEffort === 'medium' || mdEffort === 'high' || mdEffort === 'xhigh' || mdEffort === 'max') {
            return mdEffort;
        }
        return null;
    }, [session.thinkingLevel, session.metadata]);

    /** The effort values this harness advertises (Antigravity's `thought_level`, for example). */
    const availableEffortLevels = React.useMemo(() => {
        const levels = (session.metadata?.thoughtLevels ?? [])
            .map((option) => option.code)
            .filter((code) => ['auto', 'low', 'medium', 'high', 'xhigh', 'max'].includes(code));
        return levels.length > 0 ? levels : undefined;
    }, [session.metadata?.thoughtLevels]);

    const sessionStatus = useSessionStatus(session);
    const sessionChannel = useSessionChannel(sessionId);
    const sessionUsage = useSessionUsage(sessionId);
    const maxContextSize = React.useMemo(() => {
        const fromAgentApi = happyHarnessAgentApiContext?.contextWindow;
        if (fromAgentApi) {
            return fromAgentApi;
        }
        const fromUsage = sessionUsage?.contextWindowTokens ?? session.latestUsage?.contextWindowTokens;
        if (fromUsage) {
            return fromUsage;
        }
        const code = session.metadata?.currentModelCode;
        if (!code || !session.metadata?.models) return undefined;
        return session.metadata.models.find(m => m.code === code)?.contextTokens;
    }, [
        happyHarnessAgentApiContext?.contextWindow,
        sessionUsage?.contextWindowTokens,
        session.latestUsage?.contextWindowTokens,
        session.metadata,
        session.metadata?.currentModelCode,
        session.metadata?.models,
    ]);
    const alwaysShowContextSize = useSetting('alwaysShowContextSize');

    const happyHarnessAgentApiController = useHappyHarnessTranscript
        ? sync.getAgentApiSession(sessionId) ?? null
        : null;
    const rememberHappyHarnessProviderLocally = React.useCallback((providerId: string) => {
        if (!providerSwitchingSupported || !providerId || providerId === 'happy') return;
        const choice = resolveAgentProviderChoice(
            happyHarnessConfig,
            providerId,
            happyHarnessActiveProfileId,
        );
        if (!choice) return;
        if (choice.kind === 'smart_profile') {
            // Smart Profile selects the concrete account per turn; keep the local restart seeds
            // aligned without pinning a stale member profile.
            storage.getState().clearSessionProfileId(sessionId);
            storage.getState().updateSessionSmartProfileId(sessionId, choice.id);
        } else if (choice.kind === 'profile' && choice.profileId) {
            storage.getState().updateSessionProfileId(sessionId, choice.profileId);
            storage.getState().updateSessionSmartProfileId(sessionId, null);
        }
    }, [
        providerSwitchingSupported,
        happyHarnessConfig,
        happyHarnessActiveProfileId,
        sessionId,
    ]);
    const happyHarnessDraftMode = React.useMemo(() => {
        const draft = happyHarnessAgentApi?.bootstrap?.draft?.value ?? null;
        const applied = happyHarnessAgentApi?.bootstrap?.mode ?? null;
        return {
            providerId: draft?.providerId
                ?? applied?.providerId
                ?? session.metadata?.currentModelProviderId
                ?? 'happy',
            modelId: modelMode?.key ?? session.modelMode ?? draft?.modelId ?? applied?.modelId ?? '',
            effort: thinkingLevel ?? draft?.effort ?? applied?.effort ?? '',
            serviceTier: (session as { serviceTier?: string | null }).serviceTier
                ?? draft?.serviceTier
                ?? applied?.serviceTier
                ?? null,
            permissionMode: permissionModeToAgentWire(permissionMode?.key ?? session.permissionMode),
        };
    }, [
        happyHarnessAgentApi?.bootstrap?.draft?.value,
        happyHarnessAgentApi?.bootstrap?.mode,
        session.metadata?.currentModelProviderId,
        modelMode?.key,
        session.modelMode,
        session,
        thinkingLevel,
        permissionMode?.key,
        session.permissionMode,
    ]);
    const applyRemoteHappyHarnessDraftMode = React.useCallback((remote: AgentWireDraftValue) => {
        rememberHappyHarnessProviderLocally(remote.providerId);
        const remotePermission = remote.permissionMode === 'read_only'
            ? 'plan'
            : remote.permissionMode === 'workspace_write'
                ? 'acceptEdits'
                : remote.permissionMode === 'full_access'
                    ? 'bypassPermissions'
                    : 'default';
        storage.getState().updateSessionPermissionMode(sessionId, remotePermission);
        const remoteProvider = providerSwitchingSupported
            ? resolveAgentProviderChoice(
                happyHarnessConfig,
                remote.providerId,
                happyHarnessActiveProfileId,
            )
            : null;
        const remoteModels = remoteProvider?.models && remoteProvider.models.length > 0
            ? remoteProvider.models
            : availableModels;
        if (remote.modelId && remoteModels.some((candidate) => candidate.key === remote.modelId)) {
            storage.getState().updateSessionModelMode(sessionId, remote.modelId);
        }
        if (remote.effort && (!availableEffortLevels || availableEffortLevels.includes(remote.effort))) {
            storage.getState().updateSessionThinkingLevel(sessionId, remote.effort);
        }
    }, [
        sessionId,
        availableModels,
        availableEffortLevels,
        rememberHappyHarnessProviderLocally,
        providerSwitchingSupported,
        happyHarnessConfig,
        happyHarnessActiveProfileId,
    ]);
    const draftSync = useHappyHarnessDraftSync({
        sessionId,
        enabled: useHappyHarnessTranscript,
        controller: happyHarnessAgentApiController,
        state: happyHarnessAgentApi,
        value: message,
        onChangeText: setMessage,
        mode: happyHarnessDraftMode,
        onRemoteMode: applyRemoteHappyHarnessDraftMode,
    });
    const markHappyHarnessDraftEdit = draftSync.markLocalEdit;
    const handleMessageChange = React.useCallback((text: string) => {
        if (useHappyHarnessTranscript) markHappyHarnessDraftEdit();
        setMessage(text);
    }, [useHappyHarnessTranscript, markHappyHarnessDraftEdit]);

    // Use draft hook for auto-saving message drafts. The Agent API owns the draft when the Happy
    // Harness session is on the new path, so the local cache only restores legacy sessions.
    const { clearDraft } = useDraft(sessionId, message, handleMessageChange, {
        restore: !useHappyHarnessTranscript,
    });

    const sendComposerText = React.useCallback((sentText: string, sentAttachments: ComposerAttachment[]) => {
        const slashCatalog = useHappyHarnessTranscript
            ? happyHarnessAgentApi?.bootstrap?.slashCommands ?? []
            : [];
        const invocation = useHappyHarnessTranscript && sentAttachments.length === 0
            ? parseHappyHarnessSlashInvocation(sentText, slashCatalog)
            : null;
        const directSlashCommand = invocation && invocation.command.kind !== 'skill'
            ? invocation
            : null;
        if (directSlashCommand && happyHarnessAgentApiController) {
            if (useHappyHarnessTranscript) markHappyHarnessDraftEdit();
            setMessage('');
            setAttachments([]);
            clearDraft();
            void happyHarnessAgentApiController.invokeSlashCommand(directSlashCommand.command.name, {
                ...(directSlashCommand.arguments !== undefined
                    ? { arguments: directSlashCommand.arguments }
                    : {}),
                mode: happyHarnessDraftMode,
            }).catch((error) => {
                log.log(`slash command failed: ${error instanceof Error ? error.message : String(error)}`);
                if (useHappyHarnessTranscript) markHappyHarnessDraftEdit();
                setMessage((current) => current.length === 0 ? sentText : current);
                setAttachments((current) => current.length === 0 ? sentAttachments : current);
            });
            return;
        }
        const toolRequest = invocation ? happyHarnessSlashToolRequest(invocation.command) : null;
        const outgoingText = invocation?.command.kind === 'skill'
            ? happyHarnessSlashText(invocation.command, invocation.arguments)
            : sentText;
        if (useHappyHarnessTranscript) markHappyHarnessDraftEdit();
        setMessage('');
        setAttachments([]);
        clearDraft();
        const sentFiles = sentAttachments.length > 0 ? sentAttachments.map(a => ({
            name: a.name,
            size: a.size,
            mimeType: a.mimeType,
            data: a.data,
            width: a.width,
            height: a.height,
        })) : undefined;
        void sync.sendMessage(
            sessionId,
            outgoingText,
            undefined,
            undefined,
            sentFiles,
            undefined,
            toolRequest ? { toolRequest } : undefined,
        ).then((sent) => {
            if (sent) {
                trackMessageSent();
                return;
            }
            // A refused send gets its text and attachments back, unless the composer
            // has already moved on to a new message.
            if (useHappyHarnessTranscript) markHappyHarnessDraftEdit();
            setMessage((current) => current.length === 0 ? sentText : current);
            setAttachments((current) => current.length === 0 ? sentAttachments : current);
        }).catch((error) => {
            log.log(`chat send handler failed: ${error instanceof Error ? error.message : String(error)}`);
            if (useHappyHarnessTranscript) markHappyHarnessDraftEdit();
            setMessage((current) => current.length === 0 ? sentText : current);
            setAttachments((current) => current.length === 0 ? sentAttachments : current);
        });
    }, [
        sessionId,
        useHappyHarnessTranscript,
        happyHarnessAgentApi?.bootstrap?.slashCommands,
        happyHarnessAgentApiController,
        happyHarnessDraftMode,
        markHappyHarnessDraftEdit,
        clearDraft,
    ]);

    // Handle dismissing CLI version warning
    const handleDismissCliWarning = React.useCallback(() => {
        if (machineId && cliVersion) {
            storage.getState().applyLocalSettings({
                acknowledgedCliVersions: {
                    ...acknowledgedCliVersions,
                    [machineId]: cliVersion
                }
            });
        }
    }, [machineId, cliVersion, acknowledgedCliVersions]);

    // Function to update permission mode; Happy Harness also persists the selected mode on the
    // shared composer draft so another device sees it before the next message is sent.
    const updatePermissionMode = React.useCallback((mode: PermissionMode) => {
        if (useHappyHarnessTranscript) markHappyHarnessDraftEdit();
        storage.getState().updateSessionPermissionMode(sessionId, mode.key);
    }, [sessionId, useHappyHarnessTranscript, markHappyHarnessDraftEdit]);

    const updateModelMode = React.useCallback((mode: ModelMode) => {
        if (useHappyHarnessTranscript) markHappyHarnessDraftEdit();
        storage.getState().updateSessionModelMode(sessionId, mode.key);
    }, [sessionId, useHappyHarnessTranscript, markHappyHarnessDraftEdit]);

    const updateMaxMode = React.useCallback((enabled: boolean) => {
        storage.getState().updateSessionMaxMode(sessionId, enabled);
    }, [sessionId]);

    const updateThinkingLevel = React.useCallback((level: string | null) => {
        if (useHappyHarnessTranscript) markHappyHarnessDraftEdit();
        storage.getState().updateSessionThinkingLevel(sessionId, level);
    }, [sessionId, useHappyHarnessTranscript, markHappyHarnessDraftEdit]);
    const updateServiceTier = React.useCallback((tier: string | null) => {
        if (useHappyHarnessTranscript) markHappyHarnessDraftEdit();
        storage.getState().updateSessionServiceTier(sessionId, tier);
    }, [sessionId, useHappyHarnessTranscript, markHappyHarnessDraftEdit]);
    const updateHappyHarnessProvider = React.useCallback((providerId: string) => {
        if (!useHappyHarnessTranscript) return;
        markHappyHarnessDraftEdit();
        rememberHappyHarnessProviderLocally(providerId);
        const choice = resolveAgentProviderChoice(
            happyHarnessConfig,
            providerId,
            happyHarnessActiveProfileId,
        );
        const currentModelId = happyHarnessDraftMode.modelId;
        const targetModelId = choice && choice.models.length > 0
            ? choice.models.some((model) => model.key === currentModelId)
                ? currentModelId
                : choice.models[0]!.key
            : currentModelId;
        if (targetModelId && targetModelId !== currentModelId) {
            storage.getState().updateSessionModelMode(sessionId, targetModelId);
        }
        const controller = happyHarnessAgentApiController;
        if (!controller) return;
        const currentDraft = controller.store.getState().bootstrap?.draft?.value ?? null;
        const nextDraft: AgentWireDraftValue = {
            text: currentDraft?.text ?? message,
            providerId,
            modelId: targetModelId,
            effort: happyHarnessDraftMode.effort,
            serviceTier: happyHarnessDraftMode.serviceTier,
            permissionMode: happyHarnessDraftMode.permissionMode,
        };
        // Persist immediately: the debounced draft save would let an instant send carry the
        // previous providerId.
        void controller.saveDraft(nextDraft).catch((error) => {
            log.log(`provider switch draft save failed for ${sessionId.slice(-8)}: ${error instanceof Error ? error.message : String(error)}`);
        });
    }, [
        useHappyHarnessTranscript,
        markHappyHarnessDraftEdit,
        rememberHappyHarnessProviderLocally,
        happyHarnessConfig,
        happyHarnessActiveProfileId,
        happyHarnessDraftMode,
        sessionId,
        happyHarnessAgentApiController,
        message,
    ]);

    const sessionProfileId = session.profileId ?? null;
    const sessionSmartProfileId = session.smartProfileId !== undefined
        ? session.smartProfileId
        : (session.metadata?.currentSmartProfileId ?? null);
    const machinesById = useMachinesMap();
    const smartProfilesSupported = session.metadata?.machineId
        ? machinesById[session.metadata.machineId]?.daemonState?.smartProfile === true
        : false;
    const updateProfileId = React.useCallback((profileId: string | null) => {
        storage.getState().updateSessionProfileId(sessionId, profileId);
        sync.applySettings({ lastUsedProfile: profileId });
    }, [sessionId]);
    const updateSmartProfileId = React.useCallback((smartProfileId: string | null) => {
        if (smartProfileId) {
            // Smart Profile picks the concrete account per turn; drop a fixed-profile local override
            // so the CLI's metadata.profileId can report the active member.
            storage.getState().clearSessionProfileId(sessionId);
        }
        storage.getState().updateSessionSmartProfileId(sessionId, smartProfileId);
        sync.applySettings({ lastUsedSmartProfile: smartProfileId });
    }, [sessionId]);

    const agentTypeForProfile = React.useMemo((): 'claude' | 'codex' | 'cursor' | 'gemini' | 'agy' | 'grok' | undefined => {
        if (flavor === 'codex') return 'codex';
        if (flavor === 'gemini') return 'gemini';
        if (flavor === 'agy') return 'agy';
        if (flavor === 'grok') return 'grok';
        // Historical ACP Cursor sessions use the Cursor profile compatibility.
        if (flavor === 'cursor' || flavor === 'cursor-acp' || flavor === 'acp-cursor') return 'cursor';
        if (flavor === 'claude') return 'claude';
        return undefined;
    }, [flavor]);

    // Memoize header-dependent styles to prevent re-renders
    const headerDependentStyles = React.useMemo(() => ({
        contentContainer: {
            flex: 1
        },
        flatListStyle: {
            marginTop: 0 // No marginTop needed since header is handled by parent
        },
    }), []);


    // Trigger session visibility when this screen is focused.
    useFocusEffect(
        React.useCallback(() => {
            sync.onSessionVisible(sessionId);
            gitStatusSync.getSync(sessionId);

            return () => {
                sync.onSessionHidden(sessionId);
            };
        }, [sessionId])
    );

    const hasHappyHarnessPendingQuestion = useHappyHarnessTranscript
        && Object.values(happyHarnessAgentApi?.questions ?? {}).some((question) => question.status === 'pending');
    const hasTranscriptContent = useHappyHarnessTranscript
        ? happyHarnessMessageCount > 0
            || (happyHarnessAgentApi?.pending?.length ?? 0) > 0
            || hasHappyHarnessPendingQuestion
        : messages.length > 0;
    let content = (
        <>
            {!happyHarnessTranscriptLoading && hasTranscriptContent && (
                useHappyHarnessTranscript && happyHarnessAgentApi ? (
                    <HappyHarnessChatList
                        session={session}
                        state={happyHarnessAgentApi}
                        agentApiController={happyHarnessAgentApiController}
                        modelMode={modelMode}
                        onScrollOffset={onScrollOffset}
                        topExtra={topExtra}
                    />
                ) : (
                    <ChatList session={session} modelMode={modelMode} onScrollOffset={onScrollOffset} topExtra={topExtra} />
                )
            )}
        </>
    );
    const placeholder = happyHarnessTranscriptLoading ? (
        <ActivityIndicator size="small" color={theme.colors.textSecondary} />
    ) : !hasTranscriptContent ? (
        useHappyHarnessTranscript ? (
            happyHarnessAgentApi?.loading
                ? <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                : <EmptyMessages session={session} />
        ) : (
            <>
                {/* `session.seq` is the *server's* count of what a session has said, and it is 0 for a
                    session the server cannot describe — which is every session when the server channel is
                    switched off. Reading that as "this session has nothing" showed the empty state over a
                    load that was still running, so a read in flight now wins over it. */}
                {isLoaded && !isFetching && session.seq <= 0 ? (
                    <EmptyMessages session={session} />
                ) : (
                    <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                )}
            </>
        )
    ) : null;

    // The composer badges and the rail read the same fields; compute them once here so the
    // composer cannot disagree with the session about what is running.
    const activityGoal = getActiveGoal(session);
    const activityBackgroundTasks = session.agentState?.backgroundTasks ?? null;
    const activitySubagents = session.agentState?.subagents ?? null;
    const activityCrons = sessionOnline ? (session.agentState?.crons ?? null) : null;

    const input = (
        <>
            <AgentInput
            activityInRail={activityInRail}
            onOpenActivity={onOpenActivity}
            desktopState={desktopState}
            placeholder={t('session.inputPlaceholder')}
            value={message}
            onChangeText={handleMessageChange}
            sessionId={sessionId}
            permissionMode={permissionMode}
            onPermissionModeChange={canChangePermission ? updatePermissionMode : undefined}
            availableModes={availableModes}
            modelMode={modelMode}
            availableModels={availableModels}
            onModelModeChange={canChangeModel ? updateModelMode : undefined}
            maxMode={maxMode}
            onMaxModeChange={updateMaxMode}
            thinkingLevel={thinkingLevel}
            onThinkingLevelChange={canChangeReasoning ? updateThinkingLevel : undefined}
            availableEffortLevels={availableEffortLevels}
            agentType={agentTypeForProfile}
            profileId={sessionProfileId}
            onProfileChange={updateProfileId}
            smartProfileId={smartProfilesSupported ? sessionSmartProfileId : null}
            onSmartProfileChange={updateSmartProfileId}
            smartProfileActiveProfileId={session.metadata?.profileId ?? sessionProfileId}
            smartProfileSupported={smartProfilesSupported}
            providerId={providerSwitchingSupported ? (selectedHappyHarnessProvider?.id ?? happyHarnessConfiguredProviderId) : undefined}
            providerName={happyHarnessProviderName ?? undefined}
            providerChoices={providerSwitchingSupported ? happyHarnessProviderChoices : undefined}
            onProviderChange={
                providerSwitchingSupported && happyHarnessAgentApi?.availability === 'available'
                    ? updateHappyHarnessProvider
                    : undefined
            }
            providerActiveMemberId={happyHarnessActiveProfileId}
            providerActiveMemberName={happyHarnessActiveMemberName ?? undefined}
            metadata={session.metadata}
            isSendDisabled={!sync.encryption.getSessionEncryption(sessionId)}
            connectionStatus={(() => {
                const hasEncryption = sync.encryption.getSessionEncryption(sessionId);
                // The channel is known whether or not the key is: it is how the App is reaching the
                // session, and while a key is being fetched that is exactly what a reader wants to
                // see — a page that says only "handshaking" cannot be told apart from one whose
                // channel is dead, which is the state this text is most often mistaken for.
                const channel = { kind: sessionChannel.channel, pinned: sessionChannel.pinned, link: sessionChannel.link };
                if (!hasEncryption) {
                    return {
                        text: t('session.encrypting'),
                        color: theme.colors.warning,
                        dotColor: theme.colors.warning,
                        isPulsing: true,
                        channel,
                        goal: activityGoal,
                        backgroundTasks: activityBackgroundTasks,
                        subagents: activitySubagents,
                        crons: activityCrons,
                    };
                }
                // The live line in the transcript now says what the turn is
                // doing, so during a turn the composer keeps the channel and
                // the online state instead of repeating the blue activity
                // text. Being reachable is still worth knowing.
                const working = sessionStatus.state === 'working';
                return {
                    text: working ? t('status.online') : sessionStatus.statusText,
                    color: working ? '#34C759' : sessionStatus.statusColor,
                    dotColor: working ? '#34C759' : sessionStatus.statusDotColor,
                    isPulsing: working ? false : sessionStatus.isPulsing,
                    channel,
                    goal: activityGoal,
                    backgroundTasks: activityBackgroundTasks,
                    subagents: activitySubagents,
                    crons: activityCrons,
                };
            })()}
            onSend={() => {
                if (message.trim() || attachments.length > 0) {
                    sendComposerText(message, attachments);
                }
            }}
            onSuggestionRun={(suggestion) => {
                sendComposerText(suggestion.text, attachments);
            }}
            onAttach={async () => {
                const img = await pickImage();
                if (!img) return;
                setAttachments(prev => [...prev, img]);
            }}
            onAttachCamera={async () => {
                const img = await pickCamera();
                if (!img) return;
                setAttachments(prev => [...prev, img]);
            }}
            onAttachFile={async () => {
                const file = await pickFile();
                if (file) setAttachments(prev => [...prev, file]);
            }}
            attachments={attachments}
            onRemoveAttachment={(i) => setAttachments(prev => prev.filter((_, idx) => idx !== i))}
            onAbort={canAbort ? () => sessionAbort(sessionId) : undefined}
            showAbortButton={canAbort && sessionStatus.state === 'working'}
            // Autocomplete configuration
            autocompletePrefixes={['@', '/']}
            autocompleteSuggestions={(query) => getSuggestions(sessionId, query)}
            usageData={(() => {
                const base = sessionUsage ?? session.latestUsage;
                const contextSize = happyHarnessAgentApiContext?.contextTokens ?? base?.contextSize;
                const contextWindowTokens = happyHarnessAgentApiContext?.contextWindow ?? base?.contextWindowTokens;
                if (!base && contextSize === undefined && contextWindowTokens === undefined) return undefined;
                return {
                    inputTokens: base?.inputTokens ?? 0,
                    outputTokens: base?.outputTokens ?? 0,
                    cacheCreation: base?.cacheCreation ?? 0,
                    cacheRead: base?.cacheRead ?? 0,
                    cacheCreationBreakdown: base?.cacheCreationBreakdown,
                    contextSize: contextSize ?? 0,
                    contextWindowTokens,
                    contextPct: happyHarnessAgentApiContext ? undefined : base?.contextPct,
                    contextModel: happyHarnessAgentApiContext?.modelId ?? base?.contextModel,
                    contextBreakdown: base?.contextBreakdown,
                };
            })()}
            alwaysShowContextSize={alwaysShowContextSize}
            maxContextSize={maxContextSize}
            canChangeModel={canChangeModel}
            canChangeReasoning={canChangeReasoning}
            canChangePermission={canChangePermission}
            canAbort={canAbort}
            />
        </>
    );


    return (
        <>
            {/* CLI Version Warning Overlay - Subtle centered pill */}
            {shouldShowCliWarning && !(isLandscape && deviceType === 'phone' && !hasSidebar) && (
                <Pressable
                    onPress={handleDismissCliWarning}
                    style={{
                        position: 'absolute',
                        // Clear the status bar and the header row: on an iPad in
                        // landscape the old `top: 8` put this pill over both the
                        // clock and the session title capsule. This pill is only
                        // drawn when the header is, so both always exist.
                        top: (isLandscape ? Math.max(safeArea.top, 20) : safeArea.top) + chromeHeaderHeight + (topExtra ?? 0) + 8,
                        alignSelf: 'center',
                        backgroundColor: '#FFF3CD',
                        borderRadius: 100, // Fully rounded pill
                        paddingHorizontal: 14,
                        paddingVertical: 7,
                        flexDirection: 'row',
                        alignItems: 'center',
                        zIndex: 998, // Below voice bar but above content
                        shadowColor: '#000',
                        shadowOffset: { width: 0, height: 2 },
                        shadowOpacity: 0.15,
                        shadowRadius: 4,
                        elevation: 4,
                    }}
                >
                    <Ionicons name="warning-outline" size={14} color="#FF9500" style={{ marginRight: 6 }} />
                    <Text style={{
                        fontSize: 12,
                        color: '#856404',
                        fontWeight: '600'
                    }}>
                        {t('sessionInfo.cliVersionOutdated')}
                    </Text>
                    <Ionicons name="close" size={14} color="#856404" style={{ marginLeft: 8 }} />
                </Pressable>
            )}

            {/* Main content area - no padding since header is overlay. The message list and the
                composer center themselves in the conversation column; the rail lives outside it. */}
            <View style={{ flexBasis: 0, flexGrow: 1, alignItems: 'center', paddingBottom: safeArea.bottom + ((isRunningOnMac() || Platform.OS === 'web') ? 32 : 0) }}>
                <View style={{ flex: 1, width: '100%', maxWidth: hasSidebar ? undefined : layout.maxWidth }}>
                    <AgentContentView
                        content={perfFrameProbe && __DEV__
                            ? <React.Profiler id="session-chat" onRender={chatProfilerOnRender}>{content}</React.Profiler>
                            : content}
                        input={input}
                        placeholder={placeholder}
                    />
                </View>
            </View >

            {/* Back button for landscape phone mode when header is hidden */}
            {
                isLandscape && deviceType === 'phone' && !hasSidebar && (
                    <Pressable
                        onPress={() => router.back()}
                        style={{
                            position: 'absolute',
                            top: safeArea.top + 8,
                            left: 16,
                            width: 44,
                            height: 44,
                            borderRadius: 22,
                            backgroundColor: `rgba(${theme.dark ? '28, 23, 28' : '255, 255, 255'}, 0.9)`,
                            alignItems: 'center',
                            justifyContent: 'center',
                            ...Platform.select({
                                ios: {
                                    shadowColor: '#000',
                                    shadowOffset: { width: 0, height: 2 },
                                    shadowOpacity: 0.1,
                                    shadowRadius: 4,
                                },
                                android: {
                                    elevation: 2,
                                }
                            }),
                        }}
                        hitSlop={15}
                    >
                        <Ionicons
                            name={Platform.OS === 'ios' ? 'chevron-back' : 'arrow-back'}
                            size={Platform.select({ ios: 28, default: 24 })}
                            color="#000"
                        />
                    </Pressable>
                )
            }
        </>
    )
}
