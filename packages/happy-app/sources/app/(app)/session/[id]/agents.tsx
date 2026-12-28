import * as React from 'react';
import { ActivityIndicator, Pressable, StyleSheet as RNStyleSheet, View } from 'react-native';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import { useUnistyles } from 'react-native-unistyles';
import { Ionicons } from '@expo/vector-icons';
import { Item } from '@/components/Item';
import { ItemList } from '@/components/ItemList';
import { Text } from '@/components/StyledText';
import { Typography } from '@/constants/Typography';
import { sync } from '@/sync/sync';
import { useSession } from '@/sync/storage';
import type { LanSubagentSummary } from '@/sync/lan/types';
import { groupSubagentsByActivity, mergeSubagents, resolveSubagentModel, subagentStatusKey, type SubagentInfo } from '@/utils/subagents';
import { t } from '@/text';

/**
 * The sub-agents this session knows about.
 *
 * The list joins the canonical records in `agentState.subagents` with the daemon's independent
 * stream listing by the same id. A record with no daemon stream is still a real sub-agent, and
 * still opens: the chat page falls back to the session channel's envelopes and says when there is
 * no transcript rather than leaving the row dead.
 */
export default React.memo(() => {
    const { id: sessionId } = useLocalSearchParams<{ id: string }>();
    const session = useSession(sessionId!);
    const router = useRouter();
    const { theme } = useUnistyles();
    const [streams, setStreams] = React.useState<LanSubagentSummary[] | null>(null);
    const [loaded, setLoaded] = React.useState(false);
    const [showFinished, setShowFinished] = React.useState(false);

    React.useEffect(() => {
        let cancelled = false;
        setLoaded(false);
        void (async () => {
            const answer = await sync.listSessionSubagents(sessionId);
            if (cancelled) {
                return;
            }
            setStreams(answer ?? []);
            setLoaded(true);
        })();
        return () => {
            cancelled = true;
        };
    }, [sessionId]);

    const rows = React.useMemo(() => mergeSubagents(
        session?.agentState?.subagents,
        streams,
    ), [session?.agentState?.subagents, streams]);
    const groups = React.useMemo(() => groupSubagentsByActivity(rows), [rows]);

    const renderRow = (row: SubagentInfo, active = false) => {
        const running = active || row.status === 'running';
        const statusKey = subagentStatusKey(row.status);
        const model = resolveSubagentModel(row);
        const identity = [
            row.agentType,
            model.label,
            model.fallback ? t('session.subagentModelFallbackShort') : undefined,
        ].filter(Boolean).join(' · ');
        const subtitle = identity || row.taskCall || undefined;
        const detail = row.entries !== undefined && row.entries > 0
            ? String(row.entries)
            : statusKey ? t(statusKey) : undefined;
        return (
            <Item
                key={row.id}
                testID={`agent-row-${row.id}`}
                title={row.description ?? t('session.subagentStream')}
                subtitle={subtitle}
                subtitleStyle={model.fallback ? { color: theme.colors.box.warning.text } : undefined}
                detail={detail}
                titleStyle={active ? styles.activeTitle : undefined}
                icon={(
                    <Ionicons
                        name="git-branch-outline"
                        size={29}
                        color={running ? '#FF9500' : theme.colors.textSecondary}
                    />
                )}
                onPress={() => router.push(`/session/${sessionId}/agent/${row.id}`)}
            />
        );
    };

    return (
        <>
            <Stack.Screen options={{ title: t('session.subagents') }} />
            <ItemList testID="agents-list" style={{ flex: 1 }}>
                {!loaded ? (
                    <View style={{ paddingTop: 40, alignItems: 'center' }}>
                        <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                    </View>
                ) : rows.length > 0 ? (
                    <>
                        {groups.active.length > 0 ? (
                            <>
                                <Text style={[styles.sectionLabel, { color: theme.colors.textSecondary }]}>
                                    {t('session.subagentStatusRunning')} · {groups.active.length}
                                </Text>
                                {groups.active.map((row) => renderRow(row, true))}
                            </>
                        ) : null}
                        {groups.waiting.length > 0 ? (
                            <>
                                <Text style={[styles.sectionLabel, { color: theme.colors.textSecondary }]}>
                                    {t('session.subagentsWaiting')} · {groups.waiting.length}
                                </Text>
                                {groups.waiting.map((row) => renderRow(row))}
                            </>
                        ) : null}
                        {groups.finished.length > 0 ? (
                            <>
                                <Pressable
                                    testID="agents-finished-toggle"
                                    accessibilityRole="button"
                                    accessibilityState={{ expanded: showFinished }}
                                    onPress={() => setShowFinished((shown) => !shown)}
                                    style={({ pressed }) => [styles.finishedToggle, { opacity: pressed ? 0.6 : 1 }]}
                                >
                                    <Ionicons
                                        name={showFinished ? 'chevron-down' : 'chevron-forward'}
                                        size={16}
                                        color={theme.colors.textSecondary}
                                    />
                                    <Text style={[styles.sectionLabel, { color: theme.colors.textSecondary }]}>
                                        {t('session.subagentsFinished')} · {groups.finished.length}
                                    </Text>
                                </Pressable>
                                {showFinished ? groups.finished.map((row) => renderRow(row)) : null}
                            </>
                        ) : null}
                    </>
                ) : (
                    <Item
                        title={t('session.noSubagents')}
                        subtitle={session?.metadata?.path}
                        icon={<Ionicons name="git-branch-outline" size={29} color={theme.colors.textSecondary} />}
                        disabled
                    />
                )}
            </ItemList>
        </>
    );
});

const styles = RNStyleSheet.create({
    sectionLabel: {
        paddingHorizontal: 16,
        paddingTop: 16,
        paddingBottom: 6,
        fontSize: 12,
        letterSpacing: 0.4,
        textTransform: 'uppercase',
        ...Typography.default('semiBold'),
    },
    activeTitle: {
        ...Typography.default('semiBold'),
        fontWeight: '600',
    },
    finishedToggle: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        paddingHorizontal: 16,
        paddingVertical: 14,
    },
});
