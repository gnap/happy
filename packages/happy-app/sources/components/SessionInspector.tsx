import * as React from 'react';
import { ActivityIndicator, Platform, Pressable, ScrollView, View, useWindowDimensions } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useRouter } from 'expo-router';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Text } from '@/components/StyledText';
import { Typography } from '@/constants/Typography';
import { t } from '@/text';
import { useTitlebarInteractiveRect } from '@/hooks/useTitlebarInteractiveRect';
import { useSidebar } from '@/components/SidebarContext';
import { layout } from '@/components/layout';
import { SessionActivityRail } from '@/components/SessionActivityRail';
import { DiffText } from '@/components/diff/DiffText';
import { diffChangeState, diffStats } from '@/components/diff/annotateDiff';
import { DiffHeaderActions } from '@/components/diff/DiffHeaderActions';
import { sync } from '@/sync/sync';
import { useSessionGitStatus, useSessionProjectGitStatus } from '@/sync/storage';
import type { GitStatusFiles } from '@/sync/gitStatusFiles';
import type { AgentState, GitStatus, Session } from '@/sync/storageTypes';
import { getSessionName, useSessionStatus } from '@/utils/sessionUtils';
import { encodeFilePathParam } from '@/utils/filePathParam';
import { GOAL_STATUS_ICONS, type GoalStatus } from '@/utils/goalUtils';
import { loadFileIndex, type FileItem } from '@/sync/suggestionFile';
import { FileBrowser } from './files/FileBrowser';
import type { ActivityTask } from '@/utils/activityTasks';

export type SessionInspectorTab = 'activity' | 'session' | 'files' | 'diff';

type ActivityGoal = { condition: string; status: GoalStatus; reason?: string; iterations?: number };
type Cron = { schedule: string; recurring: boolean; nextFireAt?: number; prompt?: string };

export interface SessionInspectorProps {
    sessionId: string;
    session: Session;
    /** The wide-layout column's width. The drawer keeps its own width. */
    width?: number;
    /** Fill the drawer's height rather than the wide-layout row. */
    fillHeight?: boolean;
    topInset?: number;
    /** The window's bottom safe area; keeps the last activity rows above the home indicator. */
    bottomInset?: number;
    /** Which pane the inspector opens on. Production callers leave the default. */
    initialTab?: SessionInspectorTab;
    tasks?: ActivityTask[] | null;
    subagents?: AgentState['subagents'] | null;
    goal?: ActivityGoal | null;
    crons?: Record<string, Cron> | null;
    onOpenSubagent?: (id: string) => void;
    /**
     * Test-only data for a dev fixture page. When present, the Files and Diff panes use it
     * instead of asking the session's machine, so their layout and rendering are verifiable
     * without a paired daemon. Production callers never set it.
     */
    fixture?: {
        files?: GitStatusFiles | null;
        allFiles?: FileItem[] | null;
        diff?: string | null;
    };
}

const TABS: Array<{
    key: SessionInspectorTab;
    labelKey: 'inspector.activity' | 'inspector.session' | 'inspector.files' | 'inspector.diff';
    icon: keyof typeof Ionicons.glyphMap;
}> = [
    { key: 'activity', labelKey: 'inspector.activity', icon: 'pulse-outline' },
    { key: 'session', labelKey: 'inspector.session', icon: 'information-circle-outline' },
    { key: 'files', labelKey: 'inspector.files', icon: 'folder-outline' },
    { key: 'diff', labelKey: 'inspector.diff', icon: 'git-compare-outline' },
];

/**
 * The right-hand inspector: the activity rail and the session's own surfaces in one column.
 *
 * A wide window shows it as a real column with a tab strip, the same shape Mac uses. A portrait
 * phone has no room for a column; the same inspector lives in the swipe-over drawer, where the
 * tab strip is the way to move between the work, the session's details and its changes.
 */
export function SessionInspector({
    sessionId,
    session,
    width = layout.activityRailWidth,
    fillHeight = false,
    topInset = 0,
    bottomInset = 0,
    initialTab = 'activity',
    tasks,
    subagents,
    goal,
    crons,
    onOpenSubagent,
    fixture,
}: SessionInspectorProps) {
    const { theme } = useUnistyles();
    const router = useRouter();
    const projectGitStatus = useSessionProjectGitStatus(sessionId);
    const sessionGitStatus = useSessionGitStatus(sessionId);
    const changes = projectGitStatus || sessionGitStatus;
    const [tab, setTab] = React.useState<SessionInspectorTab>(initialTab);
    const [selectedPath, setSelectedPath] = React.useState<string | null>(null);

    React.useEffect(() => {
        setTab(initialTab);
        setSelectedPath(null);
    }, [sessionId, initialTab]);

    const openFile = React.useCallback((path: string) => {
        setSelectedPath(path);
        setTab('diff');
    }, []);

    const macCard = Platform.OS === 'macos' && !fillHeight;
    const sidebar = useSidebar();
    const window = useWindowDimensions();
    const tabsRef = React.useRef<View>(null);
    const publishTabsRect = useTitlebarInteractiveRect(
        macCard,
        tabsRef,
        `${window.width},${window.height},${sidebar?.isCollapsed ?? false},${sidebar?.width ?? 0},${width}`,
    );
    return (
        <View
            testID="session-inspector"
            style={[
                styles.root,
                fillHeight
                    ? styles.rootFill
                    : { width, flexBasis: width },
                macCard && styles.rootMacCard,
                topInset > 0 && !macCard ? { paddingTop: topInset } : null,
                bottomInset > 0 && !macCard ? { paddingBottom: bottomInset } : null,
            ]}
        >
            <View
                ref={tabsRef}
                testID="session-inspector-tabs"
                onLayout={publishTabsRect}
                style={[styles.tabs, macCard && styles.tabsMacCard]}
            >
                {TABS.map((entry) => {
                    const selected = entry.key === tab;
                    return (
                        <Pressable
                            key={entry.key}
                            testID={`inspector-tab-${entry.key}`}
                            accessibilityRole="tab"
                            accessibilityState={{ selected }}
                            accessibilityLabel={t(entry.labelKey)}
                            onPress={() => setTab(entry.key)}
                            style={[styles.tab, macCard && styles.tabMacCard, selected ? styles.tabSelected : null]}
                        >
                            <Ionicons
                                name={entry.icon}
                                size={16}
                                color={selected ? theme.colors.text : theme.colors.textSecondary}
                            />
                            <Text
                                numberOfLines={1}
                                style={[styles.tabLabel, macCard && styles.tabLabelMacCard, selected ? styles.tabLabelSelected : null]}
                            >
                                {t(entry.labelKey)}
                            </Text>
                        </Pressable>
                    );
                })}
            </View>

            <View style={styles.body}>
                {tab === 'activity' ? (
                    <SessionActivityRail
                        embedded
                        sessionId={sessionId}
                        width={width}
                        fillHeight={fillHeight}
                        topInset={0}
                        tasks={tasks}
                        subagents={subagents}
                        goal={goal}
                        crons={crons}
                        changes={changes}
                        onOpenSubagent={onOpenSubagent}
                        onOpenChanges={() => setTab('files')}
                    />
                ) : null}

                {tab === 'session' ? (
                    <SessionSummaryPanel
                        sessionId={sessionId}
                        session={session}
                        onOpenSettings={() => router.push(`/session/${sessionId}/info`)}
                    />
                ) : null}

                {tab === 'files' ? (
                    <FilesPanel
                        sessionId={sessionId}
                        changes={changes}
                        selectedPath={selectedPath}
                        onOpenFile={openFile}
                        onOpenFullFile={(path) => router.push(
                            `/session/${sessionId}/file?path=${encodeFilePathParam(path)}`,
                        )}
                        fixture={fixture}
                    />
                ) : null}

                {tab === 'diff' ? (
                    <DiffPanel
                        sessionId={sessionId}
                        path={selectedPath}
                        onOpenFull={(path) => router.push(
                            `/session/${sessionId}/file?path=${encodeFilePathParam(path)}`,
                        )}
                        fixture={fixture}
                    />
                ) : null}
            </View>
        </View>
    );
}

function SessionSummaryPanel({
    sessionId,
    session,
    onOpenSettings,
}: {
    sessionId: string;
    session: Session;
    onOpenSettings: () => void;
}) {
    const { theme } = useUnistyles();
    const status = useSessionStatus(session);
    const metadata = session.metadata;
    const name = getSessionName(session);

    return (
        <ScrollView testID="inspector-session" contentContainerStyle={styles.panelContent} showsVerticalScrollIndicator={false}>
            <View style={styles.sessionHeading}>
                <View style={[styles.statusDot, { backgroundColor: status.statusDotColor }]} />
                <Text style={styles.sessionTitle} numberOfLines={2}>{name}</Text>
            </View>
            <Text style={[styles.statusText, { color: status.statusColor }]}>{status.statusText}</Text>

            {metadata?.path ? (
                <DetailRow icon="folder-outline" value={metadata.path} />
            ) : null}
            {metadata?.branchName ? (
                <DetailRow icon="git-branch-outline" value={metadata.branchName} />
            ) : null}
            {metadata?.host ? (
                <DetailRow icon="hardware-chip-outline" value={metadata.host} />
            ) : null}
            {metadata?.version ? (
                <DetailRow icon="pricetag-outline" value={metadata.version} />
            ) : null}
            {metadata?.flavor ? (
                <DetailRow icon="sparkles-outline" value={metadata.flavor} />
            ) : null}
            <DetailRow icon="finger-print-outline" value={sessionId} />

            <Pressable
                testID="inspector-open-session-settings"
                onPress={onOpenSettings}
                style={({ pressed }) => [styles.settingsButton, pressed ? { opacity: 0.7 } : null]}
            >
                <Ionicons name="settings-outline" size={15} color={theme.colors.textLink} />
                <Text style={[styles.settingsButtonText, { color: theme.colors.textLink }]}>
                    {t('session.sessionSettings')}
                </Text>
            </Pressable>
        </ScrollView>
    );
}

function DetailRow({ icon, value }: { icon: keyof typeof Ionicons.glyphMap; value: string }) {
    return (
        <View style={styles.detailRow}>
            <Ionicons name={icon} size={14} style={styles.detailIcon} />
            <Text style={styles.detailValue} numberOfLines={3}>{value}</Text>
        </View>
    );
}

function FilesPanel({
    sessionId,
    changes,
    selectedPath,
    onOpenFile,
    onOpenFullFile,
    fixture,
}: {
    sessionId: string;
    changes?: GitStatus | null;
    selectedPath: string | null;
    onOpenFile: (path: string) => void;
    /** All-files scope opens the viewer; Changes scope opens the diff in the next tab. */
    onOpenFullFile: (path: string) => void;
    fixture?: SessionInspectorProps['fixture'];
}) {
    const usingFixture = fixture !== undefined;
    const [files, setFiles] = React.useState<GitStatusFiles | null>(fixture?.files ?? null);
    const [items, setItems] = React.useState<FileItem[] | null>(fixture?.allFiles ?? null);
    const [loadingChanges, setLoadingChanges] = React.useState(!usingFixture);
    const [loadingAll, setLoadingAll] = React.useState(!usingFixture);
    const lastUpdatedAt = changes?.lastUpdatedAt ?? 0;

    React.useEffect(() => {
        if (usingFixture) {
            setFiles(fixture?.files ?? null);
            setItems(fixture?.allFiles ?? null);
            setLoadingChanges(false);
            setLoadingAll(false);
            return;
        }
        let cancelled = false;
        setLoadingChanges(true);
        void sync.getGitStatusFiles(sessionId)
            .then((result) => {
                if (!cancelled) setFiles(result);
            })
            .catch(() => {
                if (!cancelled) setFiles(null);
            })
            .finally(() => {
                if (!cancelled) setLoadingChanges(false);
            });
        setLoadingAll(true);
        void loadFileIndex(sessionId)
            .then((result) => {
                if (!cancelled) setItems(result);
            })
            .catch(() => {
                if (!cancelled) setItems(null);
            })
            .finally(() => {
                if (!cancelled) setLoadingAll(false);
            });
        return () => { cancelled = true; };
    }, [usingFixture, sessionId, lastUpdatedAt, fixture?.files, fixture?.allFiles]);

    return (
        <FileBrowser
            testID="inspector-files"
            items={items}
            changes={files}
            loading={loadingChanges || loadingAll}
            selectedPath={selectedPath}
            onOpenFile={(path, scope) => {
                if (scope === 'changed') {
                    onOpenFile(path);
                } else {
                    onOpenFullFile(path);
                }
            }}
        />
    );
}

function DiffPanel({
    sessionId,
    path,
    onOpenFull,
    fixture,
}: {
    sessionId: string;
    path: string | null;
    onOpenFull: (path: string) => void;
    fixture?: SessionInspectorProps['fixture'];
}) {
    const { theme } = useUnistyles();
    const usingFixture = fixture !== undefined;
    const [diff, setDiff] = React.useState<string | null>(fixture?.diff ?? null);
    const [loading, setLoading] = React.useState(!usingFixture);
    /** The same wrap switch the full file screen has; the diff uses it too. */
    const [wrapLines, setWrapLines] = React.useState(false);
    const stats = React.useMemo(
        () => diffStats(diff ?? ''),
        [diff],
    );
    const changeState = React.useMemo(
        () => (diff ? diffChangeState(diff) : null),
        [diff],
    );

    React.useEffect(() => {
        if (usingFixture) {
            setDiff(fixture?.diff ?? null);
            setLoading(false);
            return;
        }
        let cancelled = false;
        if (!path) {
            setDiff(null);
            setLoading(false);
            return;
        }
        setLoading(true);
        void sync.getFileDiff(sessionId, path)
            .then((result) => {
                if (!cancelled) setDiff(result);
            })
            .catch(() => {
                if (!cancelled) setDiff(null);
            })
            .finally(() => {
                if (!cancelled) setLoading(false);
            });
        return () => { cancelled = true; };
    }, [usingFixture, sessionId, path, fixture?.diff]);

    if (!path) {
        return (
            <View testID="inspector-diff" style={styles.diffEmpty}>
                <Ionicons name="git-compare-outline" size={22} color={theme.colors.textSecondary} />
                <Text style={styles.emptyText}>{t('inspector.selectFile')}</Text>
            </View>
        );
    }

    const fileName = path.split('/').pop() || path;
    return (
        <View testID="inspector-diff" style={styles.diffPanel}>
            <View style={styles.diffHeader}>
                <Text style={styles.diffTitle} numberOfLines={1}>{fileName}</Text>
                <DiffHeaderActions
                    prefix="inspector-diff"
                    changeState={changeState}
                    stats={stats}
                    wrapLines={wrapLines}
                    onToggleWrap={() => setWrapLines((value) => !value)}
                    onToggleExpand={() => onOpenFull(path)}
                />
            </View>
            {loading ? (
                <ActivityIndicator size="small" style={styles.panelLoading} color={theme.colors.textSecondary} />
            ) : diff ? (
                wrapLines ? (
                    <ScrollView style={styles.diffScroll} contentContainerStyle={{ paddingBottom: 24 }}>
                        <DiffText diffContent={diff} wrapLines />
                    </ScrollView>
                ) : (
                    <ScrollView style={styles.diffScroll} contentContainerStyle={{ paddingBottom: 24 }}>
                        <ScrollView horizontal showsHorizontalScrollIndicator={false}>
                            <DiffText diffContent={diff} />
                        </ScrollView>
                    </ScrollView>
                )
            ) : (
                <Text style={styles.emptyText}>{t('files.noChanges')}</Text>
            )}
        </View>
    );
}

const styles = StyleSheet.create((theme) => ({
    root: {
        flexGrow: 0,
        flexShrink: 0,
        borderLeftWidth: StyleSheet.hairlineWidth,
        borderLeftColor: theme.colors.divider,
        backgroundColor: theme.colors.surfaceHigh,
    },
    rootFill: {
        flexGrow: 1,
        flexShrink: 1,
        width: '100%',
    },
    rootMacCard: {
        borderLeftWidth: 0,
        backgroundColor: 'transparent',
    },
    tabs: {
        flexDirection: 'row',
        alignItems: 'stretch',
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: theme.colors.divider,
    },
    tabsMacCard: {
        height: 40,
    },
    tab: {
        flex: 1,
        alignItems: 'center',
        justifyContent: 'center',
        gap: 1,
        paddingVertical: 6,
        borderBottomWidth: 2,
        borderBottomColor: 'transparent',
    },
    tabMacCard: {
        flex: 0,
        flexDirection: 'row',
        gap: 5,
        paddingVertical: 0,
        paddingHorizontal: 7,
    },
    tabSelected: {
        borderBottomColor: theme.colors.text,
    },
    tabLabel: {
        fontSize: 10,
        lineHeight: 13,
        color: theme.colors.textSecondary,
        ...Typography.ui('medium'),
    },
    tabLabelMacCard: {
        fontSize: 13,
        lineHeight: 18,
    },
    tabLabelSelected: {
        color: theme.colors.text,
    },
    body: {
        flex: 1,
        minHeight: 0,
    },
    panelContent: {
        paddingHorizontal: 14,
        paddingTop: 14,
        paddingBottom: 24,
        gap: 8,
    },
    panelLoading: {
        marginTop: 16,
        alignSelf: 'center',
    },
    sessionHeading: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
    },
    statusDot: {
        width: 8,
        height: 8,
        borderRadius: 4,
    },
    sessionTitle: {
        flex: 1,
        fontSize: 14,
        lineHeight: 19,
        color: theme.colors.text,
        ...Typography.ui('semiBold'),
    },
    statusText: {
        fontSize: 12,
        lineHeight: 16,
        ...Typography.ui('medium'),
    },
    detailRow: {
        flexDirection: 'row',
        alignItems: 'flex-start',
        gap: 8,
        paddingVertical: 3,
    },
    detailIcon: {
        color: theme.colors.textSecondary,
        marginTop: 2,
    },
    detailValue: {
        flex: 1,
        fontSize: 12,
        lineHeight: 17,
        color: theme.colors.text,
        ...Typography.ui('regular'),
    },
    settingsButton: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        marginTop: 8,
        paddingVertical: 6,
    },
    settingsButtonText: {
        fontSize: 13,
        ...Typography.ui('medium'),
    },
    emptyText: {
        fontSize: 13,
        lineHeight: 18,
        color: theme.colors.textSecondary,
        textAlign: 'center',
        paddingTop: 24,
        paddingHorizontal: 10,
        ...Typography.ui('regular'),
    },
    diffPanel: {
        flex: 1,
    },
    diffHeader: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        paddingHorizontal: 14,
        paddingVertical: 8,
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: theme.colors.divider,
    },
    diffTitle: {
        flex: 1,
        fontSize: 12,
        color: theme.colors.text,
        ...Typography.ui('medium'),
    },
    diffScroll: {
        flex: 1,
    },
    diffEmpty: {
        flex: 1,
        alignItems: 'center',
    },
}));
