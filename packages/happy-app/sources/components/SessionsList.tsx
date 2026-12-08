import React from 'react';
import { useCoalesced } from '@/hooks/useCoalesced';
import { View, Pressable, SectionList, Platform, ActivityIndicator, RefreshControl } from 'react-native';
import { Swipeable } from 'react-native-gesture-handler';
import { Text } from '@/components/StyledText';
import { usePathname } from 'expo-router';
import { SessionListViewItem, useSessionIsFetching, useSessionNeedsRestart, useMachinePresenceMap } from '@/sync/storage';
import { MACHINE_PRESENCE_COLORS } from '@/sync/machinePresence';
import { Ionicons } from '@expo/vector-icons';
import { getSessionName, useSessionStatus, getSessionSubtitle, getSessionAvatarId, formatPathRelativeToHome } from '@/utils/sessionUtils';
import { Avatar } from './Avatar';
import { ActiveSessionsGroup } from './ActiveSessionsGroup';
import { ActiveSessionsGroupCompact } from './ActiveSessionsGroupCompact';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useSetting } from '@/sync/storage';
import { useVisibleSessionListViewData } from '@/hooks/useVisibleSessionListViewData';
import { Typography } from '@/constants/Typography';
import { Session } from '@/sync/storageTypes';
import { StatusDot } from './StatusDot';
import { formatMessageTime } from '@/sync/messageDividers';
import { sessionLastTurnEndAt } from '@/sync/sessionActivity';
import { isSessionArchived } from '@/sync/sessionArchive';
import { SessionStatusDot } from './SessionStatusDot';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { useHasSidebar } from '@/utils/responsive';
import { requestReview } from '@/utils/requestReview';
import { UpdateBanner } from './UpdateBanner';
import { layout } from './layout';
import { useNavigateToSession } from '@/hooks/useNavigateToSession';
import { t } from '@/text';
import { useRouter } from 'expo-router';
import { Item } from './Item';
import { ItemGroup } from './ItemGroup';
import { useHappyAction } from '@/hooks/useHappyAction';
import { sessionDelete } from '@/sync/ops';
import { sync } from '@/sync/sync';
import { HappyError } from '@/utils/errors';
import { Modal } from '@/modal';
import { SessionRowStatusIndicators } from './SessionRowStatusIndicators';

const stylesheet = StyleSheet.create((theme) => ({
    container: {
        flex: 1,
        flexDirection: 'row',
        justifyContent: 'center',
        alignItems: 'stretch',
        backgroundColor: theme.colors.groupped.background,
    },
    /** The phone's home ground is the page; the rows are cards on it. */
    containerCarded: {
        backgroundColor: theme.colors.groupped.background,
    },
    containerSidebar: {
        backgroundColor: 'transparent',
    },
    contentContainer: {
        flex: 1,
        maxWidth: layout.maxWidth,
    },
    headerSection: {
        backgroundColor: theme.colors.groupped.background,
        paddingHorizontal: 20,
        paddingTop: 22,
        paddingBottom: 7,
    },
    headerSectionCarded: {
        backgroundColor: theme.colors.groupped.background,
        paddingHorizontal: 16,
    },
    headerSectionSidebar: {
        backgroundColor: 'transparent',
    },
    headerText: {
        fontSize: 11,
        fontWeight: '600',
        color: theme.colors.groupped.sectionTitle,
        letterSpacing: 0.7,
        textTransform: 'uppercase',
        ...Typography.default('semiBold'),
    },
    /** "Show archived" / "Hide archived", between two hairlines at the end of the live list. */
    archiveToggle: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 12,
        paddingHorizontal: 20,
        paddingTop: 22,
        paddingBottom: 30,
        backgroundColor: theme.colors.groupped.background,
    },
    archiveToggleCarded: {
        paddingHorizontal: 16,
    },
    archiveToggleSidebar: {
        paddingHorizontal: 16,
        paddingTop: 12,
        paddingBottom: 12,
    },
    archiveRule: {
        flex: 1,
        height: StyleSheet.hairlineWidth,
        backgroundColor: theme.colors.divider,
    },
    archiveRuleSidebar: {
        backgroundColor: theme.colors.divider,
    },
    archiveToggleLabelRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
    },
    archiveToggleLabel: {
        fontSize: 13,
        color: theme.colors.textSecondary,
        ...Typography.default('semiBold'),
    },
    archiveToggleLabelSidebar: {
        fontSize: 11,
        ...Typography.ui('medium'),
    },
    /** An archived row is present but quiet; the archive divider names why. */
    archivedContent: {
        opacity: 0.55,
    },
    projectGroup: {
        paddingHorizontal: 20,
        paddingVertical: 12,
        backgroundColor: theme.colors.groupped.background,
    },
    projectGroupCarded: {
        paddingHorizontal: 16,
        paddingTop: 24,
        paddingBottom: 7,
        backgroundColor: theme.colors.groupped.background,
    },
    projectGroupSidebar: {
        backgroundColor: 'transparent',
        paddingHorizontal: 16,
        paddingTop: 12,
        paddingBottom: 4,
    },
    projectGroupTitle: {
        fontSize: 13,
        lineHeight: 18,
        fontWeight: '600',
        color: theme.colors.text,
        letterSpacing: -0.05,
        ...Typography.default('semiBold'),
    },
    projectGroupTitleSidebar: {
        // Sentence case and the UI face: the path is a place, not a system
        // label. The mono uppercase line was the old Desktop sidebar's look.
        fontSize: 12,
        lineHeight: 16,
        letterSpacing: 0,
        color: theme.colors.textSecondary,
        ...Typography.ui('medium'),
    },
    projectGroupSubtitle: {
        fontSize: 11,
        color: theme.colors.textSecondary,
        marginTop: 2,
        ...Typography.default(),
    },
    hostGroup: {
        paddingHorizontal: 20,
        paddingTop: 7,
        paddingBottom: 3,
        backgroundColor: theme.colors.groupped.background,
        flexDirection: 'row',
        justifyContent: 'center',
        alignItems: 'center',
    },
    hostGroupCarded: {
        backgroundColor: theme.colors.groupped.background,
        paddingHorizontal: 16,
        justifyContent: 'flex-start',
    },
    hostGroupSidebar: {
        backgroundColor: 'transparent',
    },
    hostGroupText: {
        fontSize: 10,
        color: theme.colors.textSecondary,
        textAlign: 'center',
        ...Typography.default('semiBold'),
    },
    hostGroupTextSidebar: {
        fontSize: 11,
        lineHeight: 15,
        textAlign: 'left',
        ...Typography.ui('medium'),
    },
    hostGroupCount: {
        fontSize: 9,
        color: theme.colors.textSecondary,
        marginLeft: 6,
        ...Typography.default(),
    },
    /** Gap between the machine presence dot and the host label, inside the centered header row. */
    hostGroupDot: {
        marginRight: 4,
    },
    sessionItem: {
        minHeight: 64,
        flexDirection: 'row',
        alignItems: 'center',
        paddingHorizontal: 20,
        paddingVertical: 11,
        backgroundColor: theme.colors.surface,
    },
    sessionItemCarded: {
        minHeight: 68,
        paddingHorizontal: 16,
        backgroundColor: 'transparent',
    },
    sessionItemSidebar: {
        minHeight: 32,
        paddingHorizontal: 10,
        borderRadius: 8,
        backgroundColor: 'transparent',
    },
    sessionItemContainer: {
        overflow: 'hidden',
        backgroundColor: theme.colors.surface,
    },
    sessionItemContainerCarded: {
        marginHorizontal: 16,
        backgroundColor: theme.colors.surface,
    },
    sessionItemContainerSidebar: {
        marginHorizontal: 8,
        backgroundColor: 'transparent',
    },
    sessionItemFirstCarded: {
        borderTopLeftRadius: 26,
        borderTopRightRadius: 26,
    },
    sessionItemLastCarded: {
        borderBottomLeftRadius: 26,
        borderBottomRightRadius: 26,
    },
    sessionItemDivider: {
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: theme.colors.divider,
    },
    sessionItemSelected: {
        backgroundColor: theme.colors.surfaceSelected,
    },
    sessionContent: {
        flex: 1,
        marginLeft: 14,
        justifyContent: 'center',
    },
    sessionContentSidebar: {
        marginLeft: 8,
    },
    sessionTitleRow: {
        flexDirection: 'row',
        alignItems: 'center',
        marginBottom: 2,
    },
    /** The row's last activity, at the title line's trailing edge, as the new home draws it. */
    sessionTime: {
        marginLeft: 8,
        fontSize: 13,
        color: theme.colors.textSecondary,
        ...Typography.default('regular'),
    },
    sessionTitle: {
        fontSize: 16,
        lineHeight: 21,
        fontWeight: '600',
        flex: 1,
        letterSpacing: -0.15,
        ...Typography.default('semiBold'),
    },
    sessionTitleCarded: {
        fontSize: 17,
        lineHeight: 22,
    },
    sessionTitleSidebar: {
        fontSize: 13,
        lineHeight: 18,
        fontWeight: '500',
        color: theme.dark ? '#CAC4D0' : '#49454F',
        ...Typography.ui('medium'),
    },
    sessionItemSelectedSidebar: {
        backgroundColor: theme.dark ? '#2C2C2E' : '#EAEAEA',
    },
    sessionTitleConnected: {
        color: theme.colors.text,
    },
    sessionTitleDisconnected: {
        color: theme.colors.textSecondary,
    },
    sessionSubtitle: {
        fontSize: 13,
        lineHeight: 17,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    statusRow: {
        flexDirection: 'row',
        alignItems: 'center',
        marginTop: 3,
    },
    statusDotContainer: {
        alignItems: 'center',
        justifyContent: 'center',
        height: 16,
        marginRight: 4,
    },
    statusText: {
        fontSize: 12,
        fontWeight: '500',
        lineHeight: 16,
        ...Typography.default(),
    },
    avatarContainer: {
        position: 'relative',
        width: 42,
        height: 42,
        alignItems: 'center',
        justifyContent: 'center',
    },
    avatarContainerSidebar: {
        width: 22,
        height: 22,
    },
    draftIconContainer: {
        position: 'absolute',
        bottom: -2,
        right: -2,
        width: 17,
        height: 17,
        alignItems: 'center',
        justifyContent: 'center',
    },
    draftIconOverlay: {
        color: theme.colors.textSecondary,
    },
    artifactsSection: {
        paddingHorizontal: 16,
        paddingBottom: 12,
        backgroundColor: theme.colors.groupped.background,
    },
    swipeAction: {
        width: 112,
        height: '100%',
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: theme.colors.status.error,
    },
    swipeActionText: {
        marginTop: 4,
        fontSize: 12,
        color: '#FFFFFF',
        textAlign: 'center',
        ...Typography.default('semiBold'),
    },
    fetchingIndicator: {
        marginLeft: 6,
        flexShrink: 0,
    },
}));

export function SessionsList() {
    const styles = stylesheet;
    const { theme } = useUnistyles();
    const safeArea = useSafeAreaInsets();
    // The list commits at most once a second: see `useCoalesced` — a commit costs 80–140 ms and
    // the store wrote it 2–4 times a second, so the cadence is the whole cost.
    const data = useCoalesced(useVisibleSessionListViewData(), 1000);
    // Resolved once per render rather than per host-group item: the row renderer is a map/switch,
    // where a hook call per item would break the rules of hooks.
    const machinePresence = useMachinePresenceMap();
    const pathname = usePathname();
    const hasSidebar = useHasSidebar();
    const carded = Platform.OS === 'ios' && !hasSidebar;
    const navigateToSession = useNavigateToSession();
    const compactSessionView = useSetting('compactSessionView');
    const sessionListGrouping = useSetting('sessionListGrouping');
    const grouped = sessionListGrouping === 'project';
    const router = useRouter();
    const selectable = hasSidebar;
    const experiments = useSetting('experiments');
    // Always call useMemo unconditionally to satisfy Rules of Hooks.
    // When selectable is false the memo result is discarded in favour of raw data.
    const dataWithSelectedMemo = React.useMemo(() => {
        if (!selectable || !data) return null;
        return data.map(item => ({
            ...item,
            selected: item.type === 'session'
                // The route may address the row by any of its names: the row id,
                // the client-owned uid, or the server's id. Compare all of them,
                // and at a segment boundary so a prefix never selects a row.
                ? [item.session.id, item.session.sessionUid, item.session.serverSessionId]
                    .some(id => id
                        ? pathname === `/session/${id}` || pathname.startsWith(`/session/${id}/`)
                        : false)
                : false
        }));
    }, [selectable, data, pathname]);
    const dataWithSelected = selectable ? dataWithSelectedMemo : data;

    // Track which project groups are collapsed
    const [collapsedProjects, setCollapsedProjects] = React.useState<Set<string>>(new Set());
    // Track which host groups have offline sessions hidden (key: "projectPath|host")
    const [hiddenOfflineHosts, setHiddenOfflineHosts] = React.useState<Set<string>>(new Set());
    // The archive is collapsed by default; the divider at the end of the live list reveals it.
    const [showArchived, setShowArchived] = React.useState(false);
    const [isRefreshing, setIsRefreshing] = React.useState(false);

    const handleRefresh = React.useCallback(async () => {
        setIsRefreshing(true);
        try {
            await sync.refreshSessions();
        } finally {
            setIsRefreshing(false);
        }
    }, []);

    // Filter out items inside collapsed project groups and hidden offline sessions
    const visibleData = React.useMemo(() => {
        if (!dataWithSelected) return null;
        const result: typeof dataWithSelected = [];
        let skipUntilNextProject = false;
        let currentProjectPath = '';
        let currentHost = '';
        let hideOffline = false;

        for (const item of dataWithSelected) {
            if (item.type === 'worktree-group') {
                currentProjectPath = item.projectPath;
                skipUntilNextProject = collapsedProjects.has(item.projectPath);
                result.push(item);
                continue;
            }
            if (item.type === 'host-group') {
                currentHost = item.host;
                hideOffline = hiddenOfflineHosts.has(currentProjectPath + '|' + item.host);
                if (!skipUntilNextProject) result.push(item);
                continue;
            }
            if (skipUntilNextProject) continue;
            if (item.type === 'session' && hideOffline && currentHost && !item.online) continue;
            result.push(item);
        }
        return result;
    }, [dataWithSelected, collapsedProjects, hiddenOfflineHosts]);

    /**
     * The live list plus the archive divider; the archived rows after it are carried in the data
     * but stay out of the list until the divider names them. Slicing here keeps the reveal a
     * render concern: the store still builds one stable list whether or not it is shown.
     */
    const shownData = React.useMemo(() => {
        if (!visibleData || showArchived) return visibleData;
        const archiveIndex = visibleData.findIndex((item) => item.type === 'archive-toggle');
        return archiveIndex === -1 ? visibleData : visibleData.slice(0, archiveIndex + 1);
    }, [visibleData, showArchived]);

    // Convert visibleData into sections for SectionList. Each worktree-group
    // becomes a section header; items before the first worktree-group go into a
    // preamble section with an invisible header.
    interface Section {
        header: SessionListViewItem & { selected?: boolean } | null;
        data: (SessionListViewItem & { selected?: boolean })[];
    }
    const sections: Section[] = React.useMemo(() => {
        if (!shownData) return [];
        const result: Section[] = [];
        let current: Section = { header: null, data: [] };
        for (const item of shownData) {
            if (item.type === 'worktree-group') {
                if (current.header !== null || current.data.length > 0) {
                    result.push(current);
                }
                current = { header: item, data: [] };
            } else {
                current.data.push(item);
            }
        }
        if (current.header !== null || current.data.length > 0) {
            result.push(current);
        }
        return result;
    }, [shownData]);


    const renderSectionHeader = React.useCallback(({ section }: { section: { header: SessionListViewItem & { selected?: boolean } | null } }) => {
        if (!section.header) return null;
        // Flat grouping is the same rows with their project and machine lines folded away;
        // the project grouping is the filter's other choice, on every width.
        if (!grouped) return null;
        const item = section.header;
        if (item.type !== 'worktree-group') return null;
        const isCollapsed = collapsedProjects.has(item.projectPath);
        return (
            <Pressable
                testID={`project-group-${item.projectPath}`}
                onPress={() => setCollapsedProjects(prev => {
                    const next = new Set(prev);
                    if (next.has(item.projectPath)) next.delete(item.projectPath);
                    else next.add(item.projectPath);
                    return next;
                })}
                style={({ pressed }) => [
                    styles.projectGroup,
                    carded && styles.projectGroupCarded,
                    hasSidebar && styles.projectGroupSidebar,
                    { flexDirection: 'row', alignItems: 'center', opacity: pressed ? 0.7 : 1 },
                ]}
            >
                <Ionicons name={isCollapsed ? "chevron-forward" : "chevron-down"} size={hasSidebar ? 12 : 14} color="#8E8E93" style={{ marginRight: 6 }} />
                {!hasSidebar && <Ionicons name="folder-outline" size={14} color="#8E8E93" style={{ marginRight: 8 }} />}
                <Text style={[styles.projectGroupTitle, hasSidebar && styles.projectGroupTitleSidebar]} numberOfLines={1}>
                    {item.projectPath
                        ? formatPathRelativeToHome(item.projectPath, item.homeDir)
                        : item.branch || 'Other'}
                </Text>
            </Pressable>
        );
    }, [collapsedProjects, carded, grouped, hasSidebar, styles.projectGroup, styles.projectGroupTitle]);

        // Request review
    React.useEffect(() => {
        if (data && data.length > 0) {
            requestReview();
        }
    }, [data && data.length > 0]);

    // Early return if no data yet
    if (!data) {
        return (
            <View style={styles.container} />
        );
    }

    // A session row is keyed by the session alone. With the position in the key, one session
    // arriving at the top changed the key of every row below it, so React unmounted and remounted
    // all of them instead of moving one. Group rows keep the position: the same project can appear
    // once under the online sessions and again under a date, and only the position tells them apart.
    const keyExtractor = React.useCallback((item: SessionListViewItem & { selected?: boolean }, index: number) => {
        switch (item.type) {
            case 'header': return `header-${item.title}-${index}`;
            case 'active-sessions': return 'active-sessions';
            case 'project-group': return `project-group-${item.machine.id}-${item.displayPath}-${index}`;
            case 'host-group': return `host-group-${item.projectPath}-${item.host}-${index}`;
            case 'archive-toggle': return 'archive-toggle';
            case 'session': return `session-${item.session.id}`;
            default: return `item-${index}`;
        }
    }, []);

    const renderItem = React.useCallback(({ item, index }: { item: SessionListViewItem & { selected?: boolean }, index: number }) => {
        switch (item.type) {
            case 'header':
                return (
                    <View style={[styles.headerSection, carded && styles.headerSectionCarded, hasSidebar && styles.headerSectionSidebar]}>
                        <Text style={styles.headerText}>
                            {item.title}
                        </Text>
                    </View>
                );

            case 'active-sessions':
                // Extract just the session ID from pathname (e.g., /session/abc123/file -> abc123)
                let selectedId: string | undefined;
                if (hasSidebar && pathname.startsWith('/session/')) {
                    const parts = pathname.split('/');
                    selectedId = parts[2]; // parts[0] is empty, parts[1] is 'session', parts[2] is the ID
                }

                const ActiveComponent = compactSessionView ? ActiveSessionsGroupCompact : ActiveSessionsGroup;
                return (
                    <ActiveComponent
                        sessions={item.sessions}
                        selectedSessionId={selectedId}
                    />
                );

            case 'project-group':
                if (!grouped) return null;
                return (
                    <View style={[styles.projectGroup, carded && styles.projectGroupCarded, hasSidebar && styles.projectGroupSidebar]}>
                        <Text style={[styles.projectGroupTitle, hasSidebar && styles.projectGroupTitleSidebar]}>
                            {item.displayPath}
                        </Text>
                        <Text style={styles.projectGroupSubtitle}>
                            {item.machine.metadata?.displayName || item.machine.metadata?.host || item.machine.id}
                        </Text>
                    </View>
                );


            case 'host-group': {
                if (!grouped) return null;
                const hostKey = item.projectPath + '|' + item.host;
                const isHidingOffline = hiddenOfflineHosts.has(hostKey);
                const hasOffline = item.totalCount > item.onlineCount;
                // Unknown machineId (sessions whose metadata predates it, or a mixed group) falls
                // back to `offline` rather than guessing.
                const presence = (item.machineId ? machinePresence[item.machineId] : undefined) ?? 'offline';
                return (
                    <Pressable
                        onPress={hasOffline ? () => setHiddenOfflineHosts(prev => {
                            const next = new Set(prev);
                            if (next.has(hostKey)) next.delete(hostKey);
                            else next.add(hostKey);
                            return next;
                        }) : undefined}
                        style={({ pressed }) => [
                            styles.hostGroup,
                            carded && styles.hostGroupCarded,
                            hasSidebar && styles.hostGroupSidebar,
                            { opacity: hasOffline && pressed ? 0.7 : 1 },
                        ]}
                    >
                        <StatusDot
                            color={MACHINE_PRESENCE_COLORS[presence]}
                            style={styles.hostGroupDot}
                        />
                        <Text style={[styles.hostGroupText, hasSidebar && styles.hostGroupTextSidebar]} numberOfLines={1}>
                            {item.host || 'Unknown'}{' · '}{item.onlineCount}/{item.totalCount} online{presence === 'lan' ? ` · ${t('status.lan')}` : presence === 'relay' ? ` · ${t('sessionInfo.channelRelay')}` : ''}{hasOffline ? (isHidingOffline ? ' ▸' : ' ▾') : ''}
                        </Text>
                    </Pressable>
                );
            }

            case 'archive-toggle':
                return (
                    <Pressable
                        testID="archive-toggle"
                        onPress={() => setShowArchived((shown) => !shown)}
                        accessibilityRole="button"
                        accessibilityLabel={showArchived ? t('session.hideArchived') : t('session.showArchived')}
                        style={({ pressed }) => [
                            styles.archiveToggle,
                            carded && styles.archiveToggleCarded,
                            hasSidebar && styles.archiveToggleSidebar,
                            { opacity: pressed ? 0.6 : 1 },
                        ]}
                    >
                        <View style={[styles.archiveRule, hasSidebar && styles.archiveRuleSidebar]} />
                        <View style={styles.archiveToggleLabelRow}>
                            <Ionicons
                                name={showArchived ? 'chevron-up' : 'chevron-down'}
                                size={12}
                                color={theme.colors.textSecondary}
                            />
                            <Text style={[styles.archiveToggleLabel, hasSidebar && styles.archiveToggleLabelSidebar]}>
                                {showArchived ? t('session.hideArchived') : t('session.showArchived')}
                            </Text>
                        </View>
                        <View style={[styles.archiveRule, hasSidebar && styles.archiveRuleSidebar]} />
                    </Pressable>
                );

            case 'session':
                // Determine card styling based on position within date group
                const nextItem = index < (shownData?.length || 0) - 1 && shownData ? shownData[index + 1] : null;

                const isGroupBoundary = (type: string) => type === 'header' || type === 'host-group' || type === 'worktree-group' || type === 'active-sessions' || type === 'archive-toggle';
                const isLast = nextItem ? isGroupBoundary(nextItem.type) : true;
                const previousItem = index > 0 && shownData ? shownData[index - 1] : null;
                const isFirst = !previousItem || previousItem.type !== 'session';

                return (
                    <SessionItem
                        session={item.session}
                        selected={item.selected}
                        isFirst={isFirst}
                        isLast={isLast}
                        carded={carded}
                        sidebar={hasSidebar}
                    />
                );

            default:
                return null;
        }
    }, [pathname, shownData, compactSessionView, grouped, collapsedProjects, hiddenOfflineHosts, hasSidebar, carded, showArchived, theme.colors.textSecondary]);


    // Remove this section as we'll use FlatList for all items now


    const HeaderComponent = React.useCallback(() => {
        return (
            <UpdateBanner />
        );
    }, []);

    // Footer removed - all sessions now shown inline

    /**
     * The list element, reused across re-renders that do not change it.
     *
     * This component re-renders for its other subscriptions too (machine presence, settings,
     * pathname), and each of those renders used to reconcile the whole `SectionList` subtree —
     * measured at 100–140 ms per commit. Returning the same element lets React skip that subtree
     * when the data and handlers are unchanged.
     *
     * The window is deliberately small. The default (21 viewports) mounted every one of the ~170
     * items — 15k of the app's 18k fibers — so each daily list update reconciled the entire list
     * even though a screen shows a dozen rows. These are the numbers the chat list already runs
     * with; rows here vary in height, so there is no `getItemLayout` and the window is the only
     * bound on how much a data commit touches.
     */
    const list = React.useMemo(() => (
        <SectionList
            testID="sessions-list"
            sections={sections}
            renderItem={renderItem}
            renderSectionHeader={renderSectionHeader}
            keyExtractor={keyExtractor}
            contentContainerStyle={{ paddingBottom: safeArea.bottom + 128, maxWidth: layout.maxWidth }}
            ListHeaderComponent={HeaderComponent}
            stickySectionHeadersEnabled={true}
            initialNumToRender={12}
            maxToRenderPerBatch={8}
            updateCellsBatchingPeriod={50}
            windowSize={7}
            refreshControl={
                <RefreshControl refreshing={isRefreshing} onRefresh={handleRefresh} />
            }
        />
    ), [sections, renderItem, renderSectionHeader, keyExtractor, HeaderComponent, isRefreshing, handleRefresh, safeArea.bottom]);

    return (
        <View style={[styles.container, carded && styles.containerCarded, hasSidebar && styles.containerSidebar]}>
            <View style={styles.contentContainer}>
                <View style={{ flex: 1 }}>
                    {list}
                </View>
            </View>
        </View>
    );
}

// Sub-component that handles session message logic
const SessionItem = React.memo(({ session, selected, isFirst, isLast, carded, sidebar }: {
    session: Session;
    selected?: boolean;
    isFirst?: boolean;
    isLast?: boolean;
    carded?: boolean;
    sidebar?: boolean;
}) => {
    const styles = stylesheet;
    // The mark is asked here, from the machine, so a machine status update does not rebuild the list.
    const needsRestart = useSessionNeedsRestart(session);
    const sessionStatus = useSessionStatus(session);
    const sessionName = getSessionName(session);
    const isFetching = useSessionIsFetching(session.id);
    const sessionSubtitle = getSessionSubtitle(session);
    const isWorktree = session.metadata?.isWorktree === true;
    const archived = isSessionArchived(session);
    const avatarSize = isWorktree ? 32 : 42;
    const navigateToSession = useNavigateToSession();
    const hasSidebar = useHasSidebar();
    const swipeableRef = React.useRef<Swipeable | null>(null);
    const swipeEnabled = Platform.OS !== 'web';

    const [deletingSession, performDelete] = useHappyAction(async () => {
        const result = await sessionDelete(session.id);
        if (!result.success) {
            throw new HappyError(result.message || t('sessionInfo.failedToDeleteSession'), false);
        }
    });

    const handleDelete = React.useCallback(() => {
        swipeableRef.current?.close();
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

    const avatarId = React.useMemo(() => {
        return getSessionAvatarId(session);
    }, [session]);

    const itemContent = (
        <Pressable
            style={[
                styles.sessionItem,
                carded && styles.sessionItemCarded,
                sidebar && styles.sessionItemSidebar,
                selected && styles.sessionItemSelected,
                sidebar && selected && styles.sessionItemSelectedSidebar,
            ]}
            testID={`session-row-${session.id}`}
            onPressIn={() => {
                if (hasSidebar) {
                    navigateToSession(session.id);
                }
            }}
            onPress={() => {
                if (!hasSidebar) {
                    navigateToSession(session.id);
                }
            }}
        >
            <View style={[styles.avatarContainer, sidebar && styles.avatarContainerSidebar, archived && styles.archivedContent]}>
                <Avatar id={avatarId} size={carded ? 40 : sidebar ? 22 : avatarSize} monochrome={!sessionStatus.isLive} flavor={session.metadata?.flavor} />
                {session.draft && (
                    <View style={styles.draftIconContainer}>
                        <Ionicons
                            name="create-outline"
                            size={12}
                            style={styles.draftIconOverlay}
                        />
                    </View>
                )}
            </View>
            <View style={[styles.sessionContent, sidebar && styles.sessionContentSidebar, archived && styles.archivedContent]}>
                {/* Title line */}
                <View style={styles.sessionTitleRow}>
                    <Text style={[
                        styles.sessionTitle,
                        carded && styles.sessionTitleCarded,
                        sessionStatus.isLive ? styles.sessionTitleConnected : styles.sessionTitleDisconnected,
                        sidebar && styles.sessionTitleSidebar,
                        isWorktree && { fontSize: 13 }
                    ]} numberOfLines={1}>
                        {sessionName}
                    </Text>
                    <SessionRowStatusIndicators session={session} needsRestart={needsRestart} />
                    {isFetching && (
                        <ActivityIndicator size="small" style={styles.fetchingIndicator} />
                    )}
                    {!sidebar
                        && (!sessionStatus.isLive || sessionStatus.state === 'waiting')
                        && sessionLastTurnEndAt(session) !== undefined && (
                        <Text style={styles.sessionTime}>
                            {formatMessageTime(sessionLastTurnEndAt(session)!, undefined, t('time.yesterday'))}
                        </Text>
                    )}
                </View>

                {/* Subtitle line */}
                {!sidebar && (
                    <Text style={[styles.sessionSubtitle, isWorktree && { fontSize: 11 }]} numberOfLines={1}>
                        {sessionSubtitle}
                    </Text>
                )}

                {/* A resting, healthy session already says so through its avatar and
                    title; the status line is only for a state worth naming. */}
                {!sidebar && sessionStatus.shouldShowStatus
                    && !(carded && sessionStatus.state === 'disconnected') && (
                    <View style={styles.statusRow}>
                        <View style={styles.statusDotContainer}>
                            <SessionStatusDot sessionId={session.id} color={sessionStatus.statusDotColor} isPulsing={sessionStatus.isPulsing} />
                        </View>
                        <Text style={[
                            styles.statusText,
                            { color: sessionStatus.statusColor }
                        ]}>
                            {sessionStatus.statusText}
                        </Text>
                    </View>
                )}
            </View>
        </Pressable>
    );

    const containerStyles = [
        styles.sessionItemContainer,
        carded && styles.sessionItemContainerCarded,
        carded && isFirst && styles.sessionItemFirstCarded,
        carded && isLast && styles.sessionItemLastCarded,
        sidebar && styles.sessionItemContainerSidebar,
        !isLast && !sidebar && styles.sessionItemDivider,
    ];

    if (!swipeEnabled) {
        return (
            <View style={containerStyles}>
                {itemContent}
            </View>
        );
    }

    const renderRightActions = () => (
        <Pressable
            style={styles.swipeAction}
            onPress={handleDelete}
            disabled={deletingSession}
        >
            <Ionicons name="trash-outline" size={20} color="#FFFFFF" />
            <Text style={styles.swipeActionText} numberOfLines={2}>
                {t('sessionInfo.deleteSession')}
            </Text>
        </Pressable>
    );

    return (
        <View style={containerStyles}>
            <Swipeable
                ref={swipeableRef}
                renderRightActions={renderRightActions}
                overshootRight={false}
                enabled={!deletingSession}
            >
                {itemContent}
            </Swipeable>
        </View>
    );
});
