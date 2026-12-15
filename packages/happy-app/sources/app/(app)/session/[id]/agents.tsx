import * as React from 'react';
import { ActivityIndicator, View } from 'react-native';
import { Stack, useLocalSearchParams, useRouter } from 'expo-router';
import { useUnistyles } from 'react-native-unistyles';
import { Ionicons } from '@expo/vector-icons';
import { Item } from '@/components/Item';
import { ItemList } from '@/components/ItemList';
import { sync } from '@/sync/sync';
import { useSession } from '@/sync/storage';
import type { LanSubagentSummary } from '@/sync/lan/types';
import { mergeSubagents, subagentStatusKey } from '@/utils/subagents';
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

    return (
        <>
            <Stack.Screen options={{ title: t('session.subagents') }} />
            <ItemList testID="agents-list" style={{ flex: 1 }}>
                {!loaded ? (
                    <View style={{ paddingTop: 40, alignItems: 'center' }}>
                        <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                    </View>
                ) : rows.length > 0 ? (
                    rows.map((row) => {
                        const running = row.status === 'running';
                        const statusKey = subagentStatusKey(row.status);
                        const identity = [row.agentType, row.model].filter(Boolean).join(' · ');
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
                                detail={detail}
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
                    })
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
