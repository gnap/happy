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
import { t } from '@/text';

/**
 * The sub-agents this session knows about.
 *
 * The list comes from the canonical records in `agentState.subagents`, joined with the daemon's
 * independent stream listing by the same id. A record with no stream is still a real sub-agent —
 * the provider ran it before per-agent streams existed, or the transcript has not been written —
 * so it is listed but cannot be opened.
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

    const rows = React.useMemo(() => {
        const live = session?.agentState?.subagents ?? [];
        const liveById = new Map(live.map((subagent) => [subagent.id, subagent]));
        const byId = new Map((streams ?? []).map((stream) => [stream.subagent, stream]));
        const merged = [
            ...live.map((subagent) => {
                const stream = byId.get(subagent.id);
                return {
                    id: subagent.id,
                    description: subagent.description,
                    agentType: subagent.agentType,
                    status: subagent.status,
                    taskCall: subagent.taskCall ?? stream?.taskCall,
                    entries: stream?.entries ?? 0,
                    hasStream: stream !== undefined,
                    at: subagent.startedAt,
                };
            }),
            ...(streams ?? [])
                .filter((stream) => !liveById.has(stream.subagent))
                .map((stream) => ({
                    id: stream.subagent,
                    description: stream.description ?? stream.taskCall ?? stream.subagent,
                    agentType: stream.agentType,
                    status: stream.status,
                    taskCall: stream.taskCall,
                    entries: stream.entries,
                    hasStream: true,
                    at: stream.firstAt,
                })),
        ];
        return merged.sort((a, b) => a.at - b.at || a.id.localeCompare(b.id));
    }, [session?.agentState?.subagents, streams]);

    return (
        <>
            <Stack.Screen options={{ title: t('session.subagents') }} />
            <ItemList style={{ flex: 1 }}>
                {!loaded ? (
                    <View style={{ paddingTop: 40, alignItems: 'center' }}>
                        <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                    </View>
                ) : rows.length > 0 ? (
                    rows.map((row) => {
                        const running = row.status === 'running';
                        return (
                            <Item
                                key={row.id}
                                title={row.description}
                                subtitle={row.agentType ?? row.taskCall ?? undefined}
                                detail={String(row.entries)}
                                icon={(
                                    <Ionicons
                                        name="git-branch-outline"
                                        size={29}
                                        color={running ? '#FF9500' : theme.colors.textSecondary}
                                    />
                                )}
                                disabled={!row.hasStream}
                                onPress={row.hasStream
                                    ? () => router.push(`/session/${sessionId}/agent/${row.id}`)
                                    : undefined}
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
