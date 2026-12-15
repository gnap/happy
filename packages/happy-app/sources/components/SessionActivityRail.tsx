import * as React from 'react';
import { Pressable, ScrollView, View } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Ionicons } from '@expo/vector-icons';
import { Text } from '@/components/StyledText';
import { Typography } from '@/constants/Typography';
import { t } from '@/text';
import { layout } from '@/components/layout';
import { GOAL_STATUS_ICONS, type GoalStatus } from '@/utils/goalUtils';
import {
    activityTaskText,
    groupActivityTasks,
    isLiveActivityTask,
    canonicalActivityType,
    rigActivityTasks,
    type ActivityTask,
} from '@/utils/activityTasks';
import {
    formatSubagentDuration,
    mergeSubagents,
    subagentElapsedMs,
    subagentStatusKey,
    type SubagentInfo,
} from '@/utils/subagents';
import type { AgentState, GitStatus, RigActivity } from '@/sync/storageTypes';
import { useCountdown, formatCountdown } from '@/hooks/useCountdown';
import { useElapsedTime } from '@/hooks/useElapsedTime';
import { useSubagentStreams } from '@/hooks/useSubagentStreams';

type ActivityGoal = { condition: string; status: GoalStatus; reason?: string; iterations?: number };

type Cron = { schedule: string; recurring: boolean; nextFireAt?: number; prompt?: string };

/**
 * The activity rail, shown beside the conversation when the window is wide and landscape.
 *
 * The composer's icon bubbles are the same information, but they are a constrained-width answer:
 * a count, and a popover that covers the conversation. When there is room, the work stays visible
 * instead of being one gesture away — background commands, sub-agents and the goal each get a
 * section, and the conversation keeps its full height.
 *
 * Portrait and width-constrained layouts keep the bubbles; this component is not rendered there.
 */
export const SessionActivityRail = React.memo(function SessionActivityRail({
    sessionId,
    tasks,
    subagents,
    goal,
    crons,
    rigActivity,
    changes,
    onOpenSubagent,
    onOpenChanges,
    topInset = 0,
    fillHeight = false,
    width = layout.activityRailWidth,
    embedded = false,
}: {
    /** When present, asks the machine for per-stream metadata alongside the canonical records. */
    sessionId?: string;
    tasks?: ActivityTask[] | null;
    subagents?: AgentState['subagents'] | null;
    /** Happy Agent activity counts, when the session publishes them. */
    rigActivity?: RigActivity | null;
    goal?: ActivityGoal | null;
    crons?: Record<string, Cron> | null;
    /** The session's current working tree, if it has one worth showing. */
    changes?: GitStatus | null;
    onOpenSubagent?: (id: string) => void;
    onOpenChanges?: () => void;
    /** The window's top safe area; the rail spans the full height, beside the header. */
    topInset?: number;
    /** Fill the drawer's height instead of the fixed row height (the iOS swipe-over panel). */
    fillHeight?: boolean;
    /** The reader's width in the wide layout; the drawer keeps its own width. */
    width?: number;
    /** Render as one pane of the inspector: no width of its own, no border or background. */
    embedded?: boolean;
}) {
    const styles = stylesheet;
    const { theme } = useUnistyles();
    const now = Date.now();
    const rigTasks = rigActivityTasks(rigActivity, {
        agents: t('session.activityAgents'),
        workflows: t('session.activityWorkflows'),
        processes: t('session.activityProcesses'),
        tasks: t('session.activityTasks'),
    });
    const liveTasks = [
        ...(tasks ?? []).filter((task) => isLiveActivityTask(task, now)),
        ...rigTasks.filter((task) => canonicalActivityType(task.type) !== 'subagent'),
    ];
    const groups = groupActivityTasks(liveTasks);
    const subagentStreams = useSubagentStreams(sessionId, subagents);
    const subagentRows = React.useMemo(
        () => mergeSubagents(subagents, subagentStreams),
        [subagents, subagentStreams],
    );
    const rigSubagentTasks = rigTasks.filter((task) => canonicalActivityType(task.type) === 'subagent');
    const cronList = Object.values(crons ?? {});
    const changedFiles = changes
        ? changes.modifiedCount + changes.untrackedCount + changes.stagedCount
        : 0;
    const hasChanges = Boolean(
        changes
        && changes.lastUpdatedAt > 0
        && (changedFiles > 0 || changes.linesAdded > 0 || changes.linesRemoved > 0)
    );
    const empty = groups.length === 0
        && subagentRows.length === 0
        && rigSubagentTasks.length === 0
        && !goal
        && cronList.length === 0
        && !hasChanges;

    return (
        <ScrollView
            testID="session-activity-rail"
            style={[
                embedded ? styles.railEmbedded : styles.rail,
                embedded ? null : { width, flexBasis: width },
                fillHeight ? styles.railFill : null,
            ]}
            contentContainerStyle={[styles.content, !embedded && topInset > 0 ? { paddingTop: 16 + topInset } : null]}
            showsVerticalScrollIndicator={false}
        >
            {hasChanges && changes ? (
                <Section label={t('session.activityChanges')}>
                    <ChangesRow changes={changes} onPress={onOpenChanges} />
                </Section>
            ) : null}

            {/* Stable sections first: a goal outlives the work around it, so putting it at the top
                keeps it from being pushed down (and back up) every time a task starts or ends. */}
            {goal ? (
                <Section label={t('session.activityGoals')}>
                    <GoalRow goal={goal} />
                </Section>
            ) : null}

            {cronList.length > 0 ? (
                <Section label={t('session.activityScheduled')}>
                    {cronList.map((cron, index) => (
                        <CronRow key={`${cron.schedule}:${index}`} cron={cron} />
                    ))}
                </Section>
            ) : null}

            {groups.length > 0 ? (
                <Section label={t('session.backgroundTasks')}>
                    {groups.map((group) => (
                        <View key={group.type} style={styles.group}>
                            <Text style={styles.groupLabel}>{groupLabel(group.type)}</Text>
                            {group.tasks.map((task) => (
                                <TaskRow key={task.id} task={task} />
                            ))}
                        </View>
                    ))}
                </Section>
            ) : null}

            {subagentRows.length > 0 || rigSubagentTasks.length > 0 ? (
                <Section label={t('session.subagents')}>
                    {subagentRows.map((info) => (
                        <SubagentInfoRow
                            key={info.id}
                            info={info}
                            onPress={onOpenSubagent ? () => onOpenSubagent(info.id) : undefined}
                        />
                    ))}
                    {rigSubagentTasks.map((task) => (
                        <SubagentRow key={task.id} task={task} />
                    ))}
                </Section>
            ) : null}

            {empty ? (
                <View style={styles.empty}>
                    <Ionicons name="sparkles-outline" size={18} color={theme.colors.textSecondary} />
                    <Text style={styles.emptyText}>{t('session.activityEmpty')}</Text>
                </View>
            ) : null}
        </ScrollView>
    );
});

function Section({ label, children }: { label: string; children: React.ReactNode }) {
    return (
        <View style={stylesheet.section}>
            <Text style={stylesheet.sectionLabel}>{label}</Text>
            {children}
        </View>
    );
}

function ChangesRow({ changes, onPress }: { changes: GitStatus; onPress?: () => void }) {
    const { theme } = useUnistyles();
    const added = changes.linesAdded;
    const removed = changes.linesRemoved;
    const body = (
        <>
            <Ionicons name="git-branch-outline" size={15} color={theme.colors.textSecondary} />
            <View style={stylesheet.rowBody}>
                <Text style={stylesheet.rowTitle} numberOfLines={1}>
                    {changes.branch || t('session.activityChanges')}
                </Text>
                {added > 0 || removed > 0 ? (
                    <View style={stylesheet.changeStats}>
                        {added > 0 ? (
                            <Text style={[stylesheet.rowDetail, { color: theme.colors.gitAddedText }]}>
                                +{added}
                            </Text>
                        ) : null}
                        {removed > 0 ? (
                            <Text style={[stylesheet.rowDetail, { color: theme.colors.gitRemovedText }]}>
                                -{removed}
                            </Text>
                        ) : null}
                    </View>
                ) : (
                    <Text style={stylesheet.rowDetail} numberOfLines={1}>
                        {t('files.summary', {
                            staged: changes.stagedCount,
                            unstaged: changes.modifiedCount + changes.untrackedCount,
                        })}
                    </Text>
                )}
            </View>
            {onPress ? <Ionicons name="chevron-forward" size={13} color={theme.colors.textSecondary} /> : null}
        </>
    );
    if (!onPress) {
        return <View style={stylesheet.row}>{body}</View>;
    }
    return (
        <Pressable testID="session-activity-changes" onPress={onPress} style={stylesheet.row} hitSlop={4}>
            {body}
        </Pressable>
    );
}

/**
 * One real sub-agent: canonical record and/or machine stream, with its status and timing.
 *
 * Openable whenever its parent session supplies an opener — the chat page answers with either the
 * daemon log or the session-channel fallback, so a canonical row without a local stream is still
 * a real conversation. A synthetic rig task stays a plain row (see `SubagentRow`).
 */
function SubagentInfoRow({ info, onPress }: { info: SubagentInfo; onPress?: () => void }) {
    const { theme } = useUnistyles();
    const runningStartedAt = info.status === 'running' ? info.startedAt ?? null : null;
    const runningSeconds = useElapsedTime(runningStartedAt);
    const elapsedMs = info.status === 'running'
        ? (runningStartedAt !== null ? runningSeconds * 1000 : undefined)
        : subagentElapsedMs(info, Date.now());
    const statusKey = subagentStatusKey(info.status);
    const identity = [info.agentType, info.model].filter(Boolean).join(' · ');
    const meta = [
        statusKey ? t(statusKey) : undefined,
        elapsedMs !== undefined ? formatSubagentDuration(elapsedMs) : undefined,
        info.entries && info.entries > 0
            ? t('session.subagentEntryCount', { count: info.entries })
            : undefined,
    ].filter(Boolean).join(' · ');
    const running = info.status === 'running';
    const body = (
        <>
            <Ionicons
                name="git-branch-outline"
                size={15}
                color={running ? '#FF9500' : theme.colors.textSecondary}
                style={stylesheet.subagentGlyph}
            />
            <View style={stylesheet.rowBody}>
                <Text style={stylesheet.rowTitle} numberOfLines={2}>
                    {info.description ?? t('session.subagentStream')}
                </Text>
                {identity ? <Text style={stylesheet.rowDetail} numberOfLines={1}>{identity}</Text> : null}
                {meta ? <Text testID={`session-activity-subagent-meta-${info.id}`} style={stylesheet.rowDetail} numberOfLines={1}>{meta}</Text> : null}
            </View>
            {onPress ? <Ionicons name="chevron-forward" size={13} color={theme.colors.textSecondary} /> : null}
        </>
    );
    if (!onPress) {
        return <View testID={`session-activity-subagent-${info.id}`} style={stylesheet.row}>{body}</View>;
    }
    return (
        <Pressable
            testID={`session-activity-subagent-${info.id}`}
            onPress={onPress}
            style={stylesheet.row}
            hitSlop={4}
        >
            {body}
        </Pressable>
    );
}

function SubagentRow({ task }: { task: ActivityTask }) {
    const { theme } = useUnistyles();
    return (
        <View style={stylesheet.row}>
            <View style={[stylesheet.dot, { backgroundColor: '#FF9500' }]} />
            <View style={stylesheet.rowBody}>
                <Text style={stylesheet.rowTitle} numberOfLines={2}>{task.description}</Text>
                {task.agentType ? <Text style={stylesheet.rowDetail} numberOfLines={1}>{task.agentType}</Text> : null}
            </View>
        </View>
    );
}

function TaskRow({ task }: { task: ActivityTask }) {
    const { theme } = useUnistyles();
    const { title, detail } = activityTaskText(task);
    const remaining = useCountdown(task.deadlineAt);
    return (
        <View style={stylesheet.row}>
            <View style={[stylesheet.dot, { backgroundColor: task.status === 'running' ? '#FF9500' : theme.colors.textSecondary }]} />
            <View style={stylesheet.rowBody}>
                <Text style={stylesheet.rowTitle} numberOfLines={2}>{title}</Text>
                {detail ? <Text style={stylesheet.rowDetail} numberOfLines={2}>{detail}</Text> : null}
                {remaining !== null && remaining > 0 ? (
                    <Text style={stylesheet.rowDetail}>
                        {t('tools.countdown.in', { time: formatCountdown(remaining) })}
                    </Text>
                ) : null}
            </View>
        </View>
    );
}

function GoalRow({ goal }: { goal: ActivityGoal }) {
    const status = GOAL_STATUS_ICONS[goal.status];
    return (
        <View style={stylesheet.row}>
            <Ionicons name={status.icon} size={15} color={status.color} />
            <View style={stylesheet.rowBody}>
                <Text style={stylesheet.rowTitle} numberOfLines={3}>{goal.condition}</Text>
                {goal.reason ? <Text style={stylesheet.rowDetail} numberOfLines={2}>{goal.reason}</Text> : null}
            </View>
        </View>
    );
}

function CronRow({ cron }: { cron: Cron }) {
    const { theme } = useUnistyles();
    const remaining = useCountdown(cron.nextFireAt);
    return (
        <View style={stylesheet.row}>
            <Ionicons name="time-outline" size={15} color={theme.colors.textSecondary} />
            <View style={stylesheet.rowBody}>
                <Text style={stylesheet.rowTitle} numberOfLines={2}>{cron.prompt?.trim() || cron.schedule}</Text>
                <Text style={stylesheet.rowDetail} numberOfLines={1}>{cron.schedule}</Text>
                {remaining !== null && remaining > 0 ? (
                    <Text style={stylesheet.rowDetail}>
                        {t('tools.countdown.in', { time: formatCountdown(remaining) })}
                    </Text>
                ) : null}
            </View>
        </View>
    );
}

function groupLabel(type: string): string {
    switch (type) {
        case 'monitor': return t('session.activityMonitors');
        case 'shell': return t('session.activityShell');
        case 'workflow': return t('session.activityWorkflows');
        case 'process': return t('session.activityProcesses');
        case 'task': return t('session.activityTasks');
        case 'wakeup': return t('session.activityWakeups');
        default: return type;
    }
}

const stylesheet = StyleSheet.create((theme) => ({
    rail: {
        width: layout.activityRailWidth,
        // React Native's ScrollView base style is `flexGrow: 1`; a width alone is not a cap in a
        // row, and the rail would take every spare pixel. Fix the flex basis to its stated width.
        flexGrow: 0,
        flexShrink: 0,
        flexBasis: layout.activityRailWidth,
        borderLeftWidth: StyleSheet.hairlineWidth,
        borderLeftColor: theme.colors.divider,
        backgroundColor: theme.colors.surfaceHigh,
    },
    railEmbedded: {
        flexGrow: 1,
        flexShrink: 1,
        backgroundColor: 'transparent',
    },
    railFill: {
        flexGrow: 1,
    },
    content: {
        paddingHorizontal: 14,
        paddingTop: 16,
        paddingBottom: 24,
        gap: 18,
    },
    section: {
        gap: 8,
    },
    sectionLabel: {
        fontSize: 12,
        color: theme.colors.textSecondary,
        textTransform: 'uppercase',
        letterSpacing: 0.4,
        ...Typography.default('semiBold'),
    },
    group: {
        gap: 6,
    },
    groupLabel: {
        fontSize: 12,
        color: theme.colors.textSecondary,
        marginTop: 2,
        ...Typography.default(),
    },
    row: {
        flexDirection: 'row',
        alignItems: 'flex-start',
        gap: 8,
        paddingVertical: 4,
    },
    rowBody: {
        flex: 1,
        minWidth: 0,
        gap: 2,
    },
    rowTitle: {
        fontSize: 14,
        lineHeight: 19,
        color: theme.colors.text,
        ...Typography.default(),
    },
    rowDetail: {
        fontSize: 12,
        lineHeight: 16,
        color: theme.colors.textSecondary,
        ...Typography.default('semiBold'),
    },
    changeStats: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
    },
    empty: {
        alignItems: 'center',
        gap: 8,
        paddingTop: 32,
        paddingHorizontal: 16,
    },
    emptyText: {
        fontSize: 13,
        color: theme.colors.textSecondary,
        textAlign: 'center',
        ...Typography.default(),
    },
    dot: {
        width: 7,
        height: 7,
        borderRadius: 4,
        marginTop: 6,
    },
    subagentGlyph: {
        marginTop: 2,
    },
}));
