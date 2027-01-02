import React from 'react';
import { useCoalesced } from '@/hooks/useCoalesced';
import { View, Pressable, FlatList, Platform, ActivityIndicator, RefreshControl } from 'react-native';
import { Text } from '@/components/StyledText';
import { usePathname } from 'expo-router';
import { SessionListViewItem, useSessionIsFetching, useSessionNeedsRestart, useMachinePresenceMap, useSessionUnread } from '@/sync/storage';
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
import { sessionArchive, sessionDelete } from '@/sync/ops';
import { sync } from '@/sync/sync';
import { HappyError } from '@/utils/errors';
import { SessionRowStatusIndicators } from './SessionRowStatusIndicators';
import { SessionRowDot } from './SessionRowDot';
import { ShimmerText } from './ShimmerText';
import { foldSidebarSessions } from '@/utils/projectHomeList';
import { contextActionAnchor, type ContextActionAnchor } from './ContextActionMenu';
import { SessionActionMenu } from './SessionActionMenu';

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
        // The native home is light cards on the page, the reverse of Settings' grouped page:
        // cards are the grouped fill and the page behind them is the plain background.
        backgroundColor: theme.colors.surface,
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
        backgroundColor: theme.colors.surface,
        paddingHorizontal: 16,
    },
    headerSectionSidebar: {
        backgroundColor: 'transparent',
    },
    headerText: {
        fontSize: 14,
        lineHeight: 18,
        fontWeight: '600',
        color: theme.colors.groupped.sectionTitle,
        letterSpacing: 0.1,
        ...Typography.default('semiBold'),
    },
    /** The archived section label, between two hairlines at the end of the list. */
    archiveHeader: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 12,
        paddingHorizontal: 20,
        paddingTop: 22,
        paddingBottom: 30,
        backgroundColor: theme.colors.groupped.background,
    },
    archiveHeaderCarded: {
        paddingHorizontal: 16,
    },
    archiveHeaderSidebar: {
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
        fontSize: 14,
        lineHeight: 18,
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
        // A project header sits inside a date group. The date row already carries
        // the separation; 24 more points here made every project cost ~50pt of
        // chrome before its first session, and read as a blank sticky band.
        paddingTop: 12,
        paddingBottom: 4,
        backgroundColor: theme.colors.surface,
    },
    projectGroupSidebar: {
        // Sticky section header: it must paint the sidebar's ground, not be
        // transparent. With a transparent fill the rows scrolling under it
        // (and the next project header) showed through the project title.
        // Keep this in step with SidebarView.container.
        backgroundColor: theme.dark ? '#1E1E1E' : '#F5F5F5',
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
        backgroundColor: theme.colors.surface,
        paddingHorizontal: 16,
        // The machine line belongs to the project header above it, not a section
        // of its own; keep it visually attached.
        paddingTop: 4,
        paddingBottom: 2,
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
        marginBottom: 8,
        borderRadius: 26,
        backgroundColor: theme.colors.groupped.background,
    },
    sessionItemContainerSidebar: {
        marginHorizontal: 8,
        backgroundColor: 'transparent',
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
    archivedBadge: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 3,
        marginRight: 6,
        paddingHorizontal: 5,
        paddingVertical: 2,
        borderRadius: 4,
        backgroundColor: theme.colors.surfaceHighest,
        flexShrink: 0,
    },
    archivedBadgeText: {
        fontSize: 10,
        lineHeight: 13,
        color: theme.colors.textSecondary,
        ...Typography.default('semiBold'),
    },
    /** The row's last activity, at the title line's trailing edge, as the new home draws it. */
    sessionTime: {
        marginLeft: 8,
        fontSize: 13,
        lineHeight: 22,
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
        fontSize: 15,
        lineHeight: 20,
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
        fontSize: 15,
        lineHeight: 20,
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
    const selectedCacheRef = React.useRef(new WeakMap<object, { selected: boolean; wrapped: any }>());
    const previousSelectedRef = React.useRef<any[] | null>(null);
    const dataWithSelectedMemo = React.useMemo(() => {
        if (!selectable || !data) {
            previousSelectedRef.current = null;
            return null;
        }
        const cache = selectedCacheRef.current;
        const previous = previousSelectedRef.current;
        let allSame = previous !== null && previous.length === data.length;
        const mapped = data.map((item, index) => {
            const selected = item.type === 'session'
                // The route may address the row by any of its names: the row id,
                // the client-owned uid, or the server's id. Compare all of them,
                // and at a segment boundary so a prefix never selects a row.
                ? [item.session.id, item.session.sessionUid, item.session.serverSessionId]
                    .some(id => id
                        ? pathname === `/session/${id}` || pathname.startsWith(`/session/${id}/`)
                        : false)
                : false;
            // The list builder keeps unchanged row objects, but spreading each row to add
            // `selected` used to give every cell a new item identity — SectionList/FlatList
            // then re-rendered every visible row on any background session update. Reuse the
            // wrapped row while the row and its selected state are unchanged.
            let entry = cache.get(item);
            if (!entry || entry.selected !== selected) {
                entry = { selected, wrapped: { ...item, selected } };
                cache.set(item, entry);
            }
            if (allSame && previous![index] !== entry.wrapped) {
                allSame = false;
            }
            return entry.wrapped;
        });
        if (allSame) {
            return previous!;
        }
        previousSelectedRef.current = mapped;
        return mapped;
    }, [selectable, data, pathname]);
    const dataWithSelected = selectable ? dataWithSelectedMemo : data;

    // Track which project groups are collapsed
    const [collapsedProjects, setCollapsedProjects] = React.useState<Set<string>>(new Set());
    // Track which host groups have offline sessions hidden (key: "projectPath|host")
    const [hiddenOfflineHosts, setHiddenOfflineHosts] = React.useState<Set<string>>(new Set());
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

    // Convert visibleData into sections for SectionList. Each worktree-group
    // becomes a section header; items before the first worktree-group go into a
    // preamble section with an invisible header.
    interface Section {
        header: SessionListViewItem & { selected?: boolean } | null;
        data: (SessionListViewItem & { selected?: boolean })[];
    }
    const sections: Section[] = React.useMemo(() => {
        if (!visibleData) return [];
        const result: Section[] = [];
        let current: Section = { header: null, data: [] };
        for (const item of visibleData) {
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
        if (!grouped) return result;
        // Grouped by project, each host group's chats fold to one row per
        // checkout. The project and host headers stay untouched: they are the
        // sidebar's existing multi-host hierarchy, and the floating tab strip
        // on the session screen is where the folded chats are reached.
        return result.map((section) => {
            const data: Section['data'] = [];
            let run: Section['data'] = [];
            const flush = () => {
                if (run.length === 0) return;
                if (run.some((item) => item.type === 'session' && isSessionArchived(item.session))) {
                    data.push(...run);
                } else {
                    data.push(...foldSidebarSessions(run as Array<Extract<SessionListViewItem, { type: 'session' }> & { selected?: boolean }>));
                }
                run = [];
            };
            for (const item of section.data) {
                if (item.type === 'session') {
                    run.push(item);
                } else {
                    flush();
                    data.push(item);
                }
            }
            flush();
            return { header: section.header, data };
        });
    }, [visibleData, grouped]);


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
    const keyExtractor = React.useCallback((item: SessionListViewItem & { selected?: boolean } | { __sectionHeader: SessionListViewItem & { selected?: boolean }; __key: string }, index: number) => {
        if ('__sectionHeader' in item) {
            return item.__key;
        }
        switch (item.type) {
            case 'header': return `header-${item.title}`;
            case 'active-sessions': return 'active-sessions';
            case 'project-group': return `project-group-${item.machine.id}-${item.displayPath}-${index}`;
            case 'host-group': return `host-group-${item.projectPath}-${item.host}-${index}`;
            case 'archive-header': return 'archive-header';
            case 'session': return `session-${item.session.id}`;
            default: return `item-${index}`;
        }
    }, []);

    const renderItem = React.useCallback(({ item, index }: { item: SessionListViewItem & { selected?: boolean } | { __sectionHeader: SessionListViewItem & { selected?: boolean }; __key: string }, index: number }) => {
        if ('__sectionHeader' in item) {
            return renderSectionHeader({ section: { header: item.__sectionHeader } });
        }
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

            case 'archive-header':
                return (
                    <View
                        testID="archive-header"
                        style={[
                            styles.archiveHeader,
                            carded && styles.archiveHeaderCarded,
                            hasSidebar && styles.archiveHeaderSidebar,
                        ]}
                    >
                        <View style={[styles.archiveRule, hasSidebar && styles.archiveRuleSidebar]} />
                        <View style={styles.archiveToggleLabelRow}>
                            <Ionicons
                                name="archive-outline"
                                size={12}
                                color={theme.colors.textSecondary}
                            />
                            <Text style={[styles.archiveToggleLabel, hasSidebar && styles.archiveToggleLabelSidebar]}>
                                {t('session.archived')}
                            </Text>
                        </View>
                        <View style={[styles.archiveRule, hasSidebar && styles.archiveRuleSidebar]} />
                    </View>
                );

            case 'session':
                return (
                    <SessionItem
                        session={item.session}
                        selected={item.selected}
                        carded={carded}
                        sidebar={hasSidebar}
                    />
                );

            default:
                return null;
        }
    }, [pathname, compactSessionView, grouped, collapsedProjects, hiddenOfflineHosts, hasSidebar, carded, theme.colors.textSecondary, renderSectionHeader]);


    const HeaderComponent = React.useCallback(() => {
        return (
            <UpdateBanner />
        );
    }, []);

    // Flatten the section groups into one row stream for FlatList. SectionList's list wrapper
    // builds a fresh renderItem closure every render, which defeats CellRenderer's bail-out for
    // unchanged rows; a FlatList with stable renderItem + stickyHeaderIndices lets unchanged
    // cells skip reconciliation when one background session updates.
    const sectionHeaderCacheRef = React.useRef(new WeakMap<object, { __sectionHeader: SessionListViewItem & { selected?: boolean }; __key: string }>());
    const flatItems = React.useMemo(() => {
        const items: Array<(SessionListViewItem & { selected?: boolean }) | { __sectionHeader: SessionListViewItem & { selected?: boolean }; __key: string }> = [];
        const stickyHeaderIndices: number[] = [];
        const headerCache = sectionHeaderCacheRef.current;
        // FlatList renders ListHeaderComponent as ScrollView child 0, so VirtualizedList expects
        // stickyHeaderIndices shifted by one. Raw data indices made the row *before* every section
        // header sticky instead of the header itself.
        const listHeaderOffset = 1;
        const headerOccurrences = new Map<string, number>();
        for (const section of sections) {
            if (grouped && section.header !== null) {
                const header = section.header;
                const base = header.type === 'worktree-group'
                    ? `section-header-${header.projectPath || header.branch || ''}`
                    : `section-header-${header.type}`;
                const occurrence = headerOccurrences.get(base) ?? 0;
                headerOccurrences.set(base, occurrence + 1);
                const key = `${base}-${occurrence}`;
                let wrapper = headerCache.get(header);
                if (!wrapper || wrapper.__key !== key) {
                    wrapper = { __sectionHeader: header, __key: key };
                    headerCache.set(header, wrapper);
                }
                stickyHeaderIndices.push(items.length + listHeaderOffset);
                items.push(wrapper);
            }
            for (const item of section.data) {
                // Flat grouping hides the project/host rows and headers; do not keep null cells
                // in the list as zero-height gaps.
                if (!grouped && (item.type === 'host-group' || item.type === 'project-group')) continue;
                items.push(item);
            }
        }
        return { items, stickyHeaderIndices };
    }, [sections, grouped, HeaderComponent]);

    // Footer removed - all sessions now shown inline

    /**
     * The list element, reused across re-renders that do not change it.
     *
     * This component re-renders for its other subscriptions too (machine presence, settings,
     * pathname), and each of those renders used to reconcile the whole list subtree — measured
     * at 100–140 ms per commit. Returning the same element lets React skip that subtree when the
     * data and handlers are unchanged.
     *
     * The window matches the chat list's seven viewports. The default (21 viewports) mounted
     * every one of the ~170 items — 15k of the app's 18k fibers — so each list update reconciled
     * the entire list even though a screen shows a dozen rows. A three-viewport window was too
     * small for variable-height rows: cells unmounted mid-scroll and left blank gaps, so seven is
     * the smallest buffer that still keeps the mounted set bounded without visible flicker.
     */
    const list = React.useMemo(() => (
        <FlatList
            testID="sessions-list"
            data={flatItems.items}
            renderItem={renderItem as any}
            keyExtractor={keyExtractor as any}
            extraData={undefined}
            contentContainerStyle={{ paddingBottom: safeArea.bottom + 128, maxWidth: layout.maxWidth }}
            ListHeaderComponent={HeaderComponent}
            stickyHeaderIndices={flatItems.stickyHeaderIndices}
            initialNumToRender={12}
            maxToRenderPerBatch={8}
            updateCellsBatchingPeriod={50}
            // A three-viewport window left less than one screen of cells above/below the
            // viewport. Variable-height rows and sticky headers then unmounted cells mid-scroll
            // and mounted blank replacements, which read as flicker and white gaps.
            windowSize={7}
            removeClippedSubviews={false}
            refreshControl={
                <RefreshControl refreshing={isRefreshing} onRefresh={handleRefresh} />
            }
            {...(Platform.OS === 'macos' ? ({ strictMode: true } as any) : {})}
        />
    ), [flatItems, renderItem, keyExtractor, HeaderComponent, isRefreshing, handleRefresh, safeArea.bottom]);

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
const SessionItem = React.memo(({ session, selected, carded, sidebar }: {
    session: Session;
    selected?: boolean;
    carded?: boolean;
    sidebar?: boolean;
}) => {
    const styles = stylesheet;
    const { theme } = useUnistyles();
    // The mark is asked here, from the machine, so a machine status update does not rebuild the list.
    const needsRestart = useSessionNeedsRestart(session);
    const sessionStatus = useSessionStatus(session);
    const unread = useSessionUnread(session.id);
    const working = sessionStatus.state === 'working';
    const sessionName = getSessionName(session);
    const isFetching = useSessionIsFetching(session.id);
    const sessionSubtitle = getSessionSubtitle(session);
    const archived = isSessionArchived(session);
    const navigateToSession = useNavigateToSession();
    const hasSidebar = useHasSidebar();

    const [archivingSession, performArchive] = useHappyAction(async () => {
        const machineId = session.metadata?.machineId;
        if (!machineId) {
            throw new HappyError(t('sessionInfo.failedToArchiveSession'), false);
        }
        const result = await sessionArchive(session.id, machineId);
        if (!result.success) {
            throw new HappyError(
                result.message
                    ?? (result.reason === 'unsupported'
                        ? t('sessionInfo.archiveUnsupported')
                        : t('sessionInfo.failedToArchiveSession')),
                false,
            );
        }
    });

    const [deletingSession, performDelete] = useHappyAction(async () => {
        const result = await sessionDelete(session.id);
        if (!result.success) {
            throw new HappyError(result.message || t('sessionInfo.failedToDeleteSession'), false);
        }
    });

    /**
     * A live session is archived first; deleting is only offered for a session that is already
     * archived. This keeps the destructive action behind the recoverable one, as the native
     * client does.
     */
    const [actionMenu, setActionMenu] = React.useState<{ anchor?: ContextActionAnchor } | null>(null);
    const handleLongPress = React.useCallback((event?: unknown) => {
        setActionMenu({ anchor: contextActionAnchor(event) });
    }, []);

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
            onPress={() => navigateToSession(session.id)}
            onLongPress={handleLongPress}
            delayLongPress={400}
            disabled={archivingSession || deletingSession}
        >
            <View style={[styles.avatarContainer, sidebar && styles.avatarContainerSidebar, archived && styles.archivedContent]}>
                <Avatar id={avatarId} size={carded ? 40 : sidebar ? 22 : 42} monochrome={!sessionStatus.isLive} flavor={session.metadata?.flavor} />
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
                    {archived && (
                        <View testID={`session-archived-${session.id}`} style={styles.archivedBadge}>
                            <Ionicons name="archive-outline" size={10} color={theme.colors.textSecondary} />
                            <Text style={styles.archivedBadgeText}>{t('session.archived')}</Text>
                        </View>
                    )}
                    {working ? (
                        <ShimmerText
                            style={[
                                styles.sessionTitle,
                                carded && styles.sessionTitleCarded,
                                sessionStatus.isLive ? styles.sessionTitleConnected : styles.sessionTitleDisconnected,
                                sidebar && styles.sessionTitleSidebar,
                            ]}
                            numberOfLines={1}
                        >
                            {sessionName}
                        </ShimmerText>
                    ) : (
                        <Text style={[
                            styles.sessionTitle,
                            carded && styles.sessionTitleCarded,
                            sessionStatus.isLive ? styles.sessionTitleConnected : styles.sessionTitleDisconnected,
                            sidebar && styles.sessionTitleSidebar,
                        ]} numberOfLines={1}>
                            {sessionName}
                        </Text>
                    )}
                    <SessionRowStatusIndicators session={session} needsRestart={needsRestart} />
                    <SessionRowDot
                        sessionId={session.id}
                        background={sessionStatus.state === 'background'}
                        unread={unread}
                    />
                    {isFetching && (
                        <ActivityIndicator size="small" style={styles.fetchingIndicator} />
                    )}
                    {!sidebar
                        && (!sessionStatus.isLive || sessionStatus.state === 'idle')
                        && sessionLastTurnEndAt(session) !== undefined && (
                        <Text style={styles.sessionTime}>
                            {formatMessageTime(sessionLastTurnEndAt(session)!, undefined, t('time.yesterday'))}
                        </Text>
                    )}
                </View>

                {/* Subtitle line */}
                {!sidebar && (
                    <Text style={styles.sessionSubtitle} numberOfLines={1}>
                        {sessionSubtitle}
                    </Text>
                )}

                {/* A resting, healthy session already says so through its avatar and
                    title; the status line is only for a state worth naming. */}
                {!sidebar && sessionStatus.shouldShowStatus
                    && !working
                    && sessionStatus.state !== 'background'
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
        sidebar && styles.sessionItemContainerSidebar,
        !carded && !sidebar && styles.sessionItemDivider,
    ];

    return (
        <View testID={`session-card-${session.id}`} style={containerStyles}>
            {itemContent}
            <SessionActionMenu
                visible={actionMenu !== null}
                anchor={actionMenu?.anchor}
                archived={archived}
                onArchive={performArchive}
                onDelete={performDelete}
                onClose={() => setActionMenu(null)}
            />
        </View>
    );
});
