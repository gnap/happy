import * as React from 'react';
import { ActivityIndicator, Pressable, ScrollView, TextInput, View } from 'react-native';
import { Text } from '@/components/StyledText';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Typography } from '@/constants/Typography';
import {
    collectHappyAgentSources,
    fetchHappyAgentConversationBootstrap,
    fetchHappyAgentDesktopBootstrap,
    fetchHappyAgentMessages,
    getHappyAgentLocalStatus,
    isHappyAgentDirectAvailable,
    sendHappyAgentMessage,
    type HappyAgentAgent,
    type HappyAgentAgentSource,
    type HappyAgentConversationBootstrap,
    type HappyAgentDesktopBootstrap,
    type HappyAgentLocalStatus,
    type HappyAgentMessage,
    type HappyAgentMessageBlock,
    type HappyAgentMessagesPage,
} from '@/sync/happyAgentDirect';

/**
 * What Happy Agent's own `/v0` API offers, on the local installation.
 *
 * This page is the experience path, not the product's channel: it reads the daemon's desktop
 * bootstrap (projects, workspaces, bots, tasks and their agents), then one agent's conversation
 * bootstrap and message history. It is deliberately Tauri-only because the API lives on a Unix
 * socket; Rust owns the socket and token, and this page only names `/v0/...` paths.
 */
export default React.memo(function AgentDirectScreen() {
    const { theme } = useUnistyles();
    const directAvailable = isHappyAgentDirectAvailable();
    const [localStatus, setLocalStatus] = React.useState<HappyAgentLocalStatus | null>(null);
    const [bootstrap, setBootstrap] = React.useState<HappyAgentDesktopBootstrap | null>(null);
    const [selectedAgentId, setSelectedAgentId] = React.useState<string | null>(null);
    const [conversation, setConversation] = React.useState<HappyAgentConversationBootstrap | null>(null);
    const [messages, setMessages] = React.useState<HappyAgentMessagesPage | null>(null);
    const [loading, setLoading] = React.useState(directAvailable);
    const [conversationLoading, setConversationLoading] = React.useState(false);
    const [error, setError] = React.useState<string | null>(null);
    const [conversationError, setConversationError] = React.useState<string | null>(null);
    const [showRaw, setShowRaw] = React.useState(false);
    const [draft, setDraft] = React.useState('');
    const [sending, setSending] = React.useState(false);
    const [sendNote, setSendNote] = React.useState<string | null>(null);

    const sources = React.useMemo(() => collectHappyAgentSources(bootstrap), [bootstrap]);
    const selectedSource = React.useMemo(
        () => sources.find((source) => source.agent.id === selectedAgentId) ?? null,
        [sources, selectedAgentId],
    );

    const load = React.useCallback(async () => {
        if (!directAvailable) return;
        setLoading(true);
        setError(null);
        try {
            const status = await getHappyAgentLocalStatus();
            setLocalStatus(status);
            if (!status.available) {
                setBootstrap(null);
                return;
            }
            setBootstrap(await fetchHappyAgentDesktopBootstrap());
        } catch (loadError) {
            setError(loadError instanceof Error ? loadError.message : String(loadError));
        } finally {
            setLoading(false);
        }
    }, [directAvailable]);

    React.useEffect(() => {
        void load();
    }, [load]);

    React.useEffect(() => {
        if (selectedAgentId && !sources.some((source) => source.agent.id === selectedAgentId)) {
            setSelectedAgentId(null);
            setConversation(null);
            setMessages(null);
        }
    }, [selectedAgentId, sources]);

    const selectAgent = React.useCallback(async (source: HappyAgentAgentSource) => {
        const switching = source.agent.id !== selectedAgentId;
        setSelectedAgentId(source.agent.id);
        if (switching) {
            setDraft('');
            setSendNote(null);
        }
        setConversation(null);
        setMessages(null);
        setConversationError(null);
        setConversationLoading(true);
        try {
            const [nextConversation, nextMessages] = await Promise.all([
                fetchHappyAgentConversationBootstrap(source.agent.id),
                fetchHappyAgentMessages(source.agent.id, { limit: 20, omitToolData: true }),
            ]);
            setConversation(nextConversation);
            setMessages(nextMessages);
        } catch (loadError) {
            setConversationError(loadError instanceof Error ? loadError.message : String(loadError));
        } finally {
            setConversationLoading(false);
        }
    }, [selectedAgentId]);

    const send = React.useCallback(async () => {
        const text = draft.trim();
        if (!text || !selectedSource || !conversation?.mode) {
            return;
        }
        setSending(true);
        setSendNote(null);
        try {
            const result = await sendHappyAgentMessage(selectedSource.agent.id, text, conversation.mode);
            setDraft('');
            setSendNote(`Accepted as ${result.message?.id ?? 'a message'} · ${result.cursor ? 'cursor received' : 'no cursor'}`);
            await selectAgent(selectedSource);
        } catch (sendError) {
            setSendNote(sendError instanceof Error ? sendError.message : String(sendError));
        } finally {
            setSending(false);
        }
    }, [draft, selectedSource, conversation?.mode, selectAgent]);

    const raw = React.useMemo(() => {
        if (!showRaw) return '';
        if (selectedAgentId) {
            return JSON.stringify({ conversation, messages }, null, 2);
        }
        return JSON.stringify({ localStatus, bootstrap }, null, 2);
    }, [showRaw, selectedAgentId, conversation, messages, localStatus, bootstrap]);

    return (
        <ScrollView
            style={styles.screen}
            contentContainerStyle={styles.content}
            testID="agent-direct-page"
        >
            <View style={styles.header}>
                <View style={{ flex: 1 }}>
                    <Text style={styles.title}>Happy Agent direct</Text>
                    <Text style={styles.subtitle}>Local /v0 · projects, agents and their runs</Text>
                </View>
                <Pressable
                    testID="agent-direct-refresh"
                    onPress={() => void load()}
                    style={({ pressed }) => [styles.headerButton, pressed && { opacity: 0.6 }]}
                >
                    <Ionicons name="refresh-outline" size={18} color={theme.colors.text} />
                </Pressable>
                <Pressable
                    testID="agent-direct-raw"
                    onPress={() => setShowRaw((value) => !value)}
                    style={({ pressed }) => [
                        styles.headerButton,
                        showRaw && { backgroundColor: theme.colors.surfacePressed },
                        pressed && { opacity: 0.6 },
                    ]}
                >
                    <Ionicons name="code-slash-outline" size={18} color={theme.colors.text} />
                </Pressable>
            </View>

            {!directAvailable && (
                <Card>
                    <Text style={styles.cardTitle}>Tauri desktop only</Text>
                    <Text style={styles.bodyText}>
                        The local Happy Agent API is HTTP over a Unix socket. Open this page in the Tauri
                        desktop app; the web build has no socket to reach.
                    </Text>
                </Card>
            )}

            {directAvailable && loading && (
                <View style={styles.loading}>
                    <ActivityIndicator color={theme.colors.textSecondary} />
                    <Text style={styles.subtitle}>Reading the local daemon…</Text>
                </View>
            )}

            {directAvailable && !loading && localStatus && (
                <Card>
                    <View style={styles.row}>
                        <View style={[styles.dot, {
                            backgroundColor: localStatus.available ? theme.colors.status.connected : theme.colors.status.disconnected,
                        }]} />
                        <Text style={styles.cardTitle}>
                            {localStatus.available ? 'Connected' : 'No local daemon'}
                        </Text>
                    </View>
                    <Text style={styles.metaText} selectable>socket: {localStatus.socketPath}</Text>
                    <Text style={styles.metaText}>token: {localStatus.tokenPresent ? 'present' : 'missing'}</Text>
                    {bootstrap?.health && (
                        <>
                            <Text style={styles.metaText}>
                                daemon {bootstrap.health.version?.daemon ?? '?'} · protocol {bootstrap.health.version?.protocol ?? '?'} · {bootstrap.health.status ?? '?'}
                            </Text>
                            <Text style={styles.metaText} selectable>instance: {bootstrap.health.instanceId ?? '?'}</Text>
                        </>
                    )}
                    {bootstrap && (
                        <Text style={styles.metaText}>
                            {bootstrap.projects?.length ?? 0} projects · {bootstrap.workspaces?.length ?? 0} workspaces · {sources.length} agents
                            {bootstrap.bots?.length ? ` · ${bootstrap.bots.length} bots` : ''}
                            {bootstrap.tasks?.length ? ` · ${bootstrap.tasks.length} tasks` : ''}
                        </Text>
                    )}
                </Card>
            )}

            {error && (
                <Card tone="error">
                    <Text style={styles.cardTitle}>The daemon did not answer</Text>
                    <Text style={styles.bodyText} selectable>{error}</Text>
                </Card>
            )}

            {showRaw ? (
                <Card>
                    <Text style={styles.cardTitle}>Raw response</Text>
                    <Text style={styles.rawText} selectable>{raw || 'Nothing loaded yet.'}</Text>
                </Card>
            ) : (
                <>
                    {bootstrap && sources.length > 0 && (
                        <Card>
                            <Text style={styles.sectionTitle}>Agents</Text>
                            {sources.map((source) => (
                                <AgentRow
                                    key={source.agent.id}
                                    source={source}
                                    selected={source.agent.id === selectedAgentId}
                                    onPress={() => void selectAgent(source)}
                                />
                            ))}
                        </Card>
                    )}

                    {bootstrap && sources.length === 0 && (
                        <Card>
                            <Text style={styles.bodyText}>The daemon has no projects, bots or tasks with an agent.</Text>
                        </Card>
                    )}

                    {selectedSource && (
                        <Card>
                            <Text style={styles.sectionTitle}>
                                {selectedSource.agent.title || selectedSource.agent.id}
                            </Text>
                            <Text style={styles.metaText} selectable>{selectedSource.agent.id}</Text>
                            {conversationLoading && (
                                <View style={styles.loadingInline}>
                                    <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                                    <Text style={styles.subtitle}>Loading conversation…</Text>
                                </View>
                            )}
                            {conversationError && (
                                <Text style={[styles.bodyText, { color: theme.colors.warningCritical }]} selectable>
                                    {conversationError}
                                </Text>
                            )}
                            {conversation && (
                                <>
                                    <Text style={styles.metaText}>
                                        mode: {conversation.mode?.providerId ?? '?'} / {conversation.mode?.modelId ?? '?'}
                                        {conversation.mode?.effort ? ` · ${conversation.mode.effort}` : ''}
                                        {conversation.mode?.permissionMode ? ` · ${conversation.mode.permissionMode}` : ''}
                                    </Text>
                                    <Text style={styles.metaText}>
                                        context: {formatTokens(conversation.context?.contextTokens)} / {formatTokens(conversation.context?.contextWindow)}
                                        {conversation.pending?.length ? ` · ${conversation.pending.length} pending` : ''}
                                    </Text>
                                    {selectedSource.agent.canSendMessages !== false && (
                                        <View style={styles.sendRow}>
                                            <TextInput
                                                testID="agent-direct-send-input"
                                                value={draft}
                                                onChangeText={setDraft}
                                                placeholder="Send through the local /v0 API…"
                                                placeholderTextColor={theme.colors.textSecondary}
                                                multiline
                                                style={styles.sendInput}
                                            />
                                            <Pressable
                                                testID="agent-direct-send"
                                                onPress={() => void send()}
                                                disabled={sending || draft.trim() === ''}
                                                style={({ pressed }) => [
                                                    styles.sendButton,
                                                    (sending || draft.trim() === '') && { opacity: 0.4 },
                                                    pressed && { opacity: 0.6 },
                                                ]}
                                            >
                                                {sending
                                                    ? <ActivityIndicator size="small" color={theme.colors.button.primary.tint} />
                                                    : <Ionicons name="arrow-up" size={18} color={theme.colors.button.primary.tint} />}
                                            </Pressable>
                                        </View>
                                    )}
                                    {sendNote && (
                                        <Text style={styles.metaText} selectable>{sendNote}</Text>
                                    )}
                                </>
                            )}
                        </Card>
                    )}

                    {selectedSource && messages && (
                        <Card>
                            <Text style={styles.sectionTitle}>Runs</Text>
                            {(messages.runs ?? []).map((run) => (
                                <View key={run.id} style={styles.run}>
                                    <Text style={styles.runTitle}>
                                        {run.status ?? 'run'} · {formatTime(run.startedAt)}
                                        {run.messages?.length ? ` · ${run.messages.length} messages` : ''}
                                    </Text>
                                    {(run.messages ?? []).map((message) => (
                                        <MessageView key={message.id} message={message} />
                                    ))}
                                </View>
                            ))}
                            {!messages.runs?.length && <Text style={styles.bodyText}>No accepted messages.</Text>}
                            {messages.hasMore && <Text style={styles.metaText}>Older runs are available with a cursor.</Text>}
                        </Card>
                    )}
                </>
            )}
        </ScrollView>
    );
});

function Card({ children, tone }: { children: React.ReactNode; tone?: 'error' }) {
    const { theme } = useUnistyles();
    return (
        <View style={[styles.card, tone === 'error' && { borderColor: theme.colors.warningCritical }]}>
            {children}
        </View>
    );
}

function AgentRow({ source, selected, onPress }: { source: HappyAgentAgentSource; selected: boolean; onPress: () => void }) {
    const { theme } = useUnistyles();
    const agent = source.agent;
    const place = source.project?.name
        ?? source.workspace?.name
        ?? (source.source === 'bot' ? 'bot' : source.source === 'task' ? 'task' : agent.workspaceId ?? '');
    return (
        <Pressable
            testID={`agent-direct-agent-${agent.id}`}
            onPress={onPress}
            style={({ pressed }) => [
                styles.agentRow,
                selected && { backgroundColor: theme.colors.surfacePressed },
                pressed && { opacity: 0.6 },
            ]}
        >
            <View style={[styles.dot, {
                backgroundColor: agent.status === 'idle'
                    ? theme.colors.status.connected
                    : theme.colors.status.connecting ?? theme.colors.warning,
            }]} />
            <View style={{ flex: 1 }}>
                <Text style={styles.agentTitle} numberOfLines={1}>
                    {agent.title || agent.id}
                </Text>
                <Text style={styles.metaText} numberOfLines={1}>
                    {place} · {agent.status ?? 'unknown'}
                    {agent.subagents?.running ? ` · ${agent.subagents.running} subagents` : ''}
                </Text>
            </View>
            {agent.canSendMessages === false && <Text style={styles.metaText}>read-only</Text>}
        </Pressable>
    );
}

function MessageView({ message }: { message: HappyAgentMessage }) {
    const { theme } = useUnistyles();
    const blocks = message.content ?? [];
    return (
        <View style={[styles.message, {
            backgroundColor: message.role === 'user' ? theme.colors.surfaceHigh : 'transparent',
        }]}>
            <Text style={styles.messageRole}>
                {message.role} · {formatTime(message.createdAt)}
            </Text>
            {blocks.map((block, index) => (
                <MessageBlockView key={`${message.id}-${index}`} block={block} />
            ))}
        </View>
    );
}

function MessageBlockView({ block }: { block: HappyAgentMessageBlock }) {
    const { theme } = useUnistyles();
    if (block.type === 'text') {
        return <Text style={styles.bodyText} selectable>{block.text ?? ''}</Text>;
    }
    if (block.type === 'reasoning') {
        return <Text style={[styles.bodyText, styles.reasoningText]} selectable>{block.text ?? ''}</Text>;
    }
    if (block.type === 'tool_call') {
        const presentation = block.presentation as Record<string, unknown> | undefined;
        const detail = typeof presentation?.command === 'string'
            ? presentation.command
            : typeof presentation?.type === 'string'
                ? presentation.type
                : '';
        return (
            <Text style={styles.toolText} numberOfLines={4}>
                ▸ {block.name ?? 'tool'} · {block.status ?? '?'}{detail ? ` — ${detail}` : ''}
            </Text>
        );
    }
    return (
        <Text style={[styles.metaText, { color: theme.colors.textSecondary }]}>
            [{block.type}]
        </Text>
    );
}

function formatTokens(value: number | undefined): string {
    if (value === undefined || !Number.isFinite(value)) return '?';
    return value >= 1000 ? `${(value / 1000).toFixed(value >= 100_000 ? 0 : 1)}k` : String(value);
}

function formatTime(value: number | undefined): string {
    if (!value) return '·';
    const date = new Date(value);
    return `${String(date.getHours()).padStart(2, '0')}:${String(date.getMinutes()).padStart(2, '0')}`;
}

const styles = StyleSheet.create((theme) => ({
    screen: {
        flex: 1,
        backgroundColor: theme.colors.surface,
    },
    content: {
        padding: 16,
        gap: 12,
        maxWidth: 900,
        width: '100%',
        alignSelf: 'center',
    },
    header: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
    },
    headerButton: {
        width: 34,
        height: 34,
        borderRadius: 17,
        alignItems: 'center',
        justifyContent: 'center',
    },
    title: {
        fontSize: 20,
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    subtitle: {
        fontSize: 12,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    card: {
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.divider,
        borderRadius: 12,
        padding: 12,
        gap: 6,
    },
    cardTitle: {
        fontSize: 14,
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    sectionTitle: {
        fontSize: 13,
        color: theme.colors.textSecondary,
        textTransform: 'uppercase',
        letterSpacing: 0.5,
        ...Typography.default('semiBold'),
    },
    row: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
    },
    dot: {
        width: 8,
        height: 8,
        borderRadius: 4,
    },
    bodyText: {
        fontSize: 13,
        lineHeight: 18,
        color: theme.colors.text,
        ...Typography.default(),
    },
    metaText: {
        fontSize: 11,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    rawText: {
        fontSize: 10,
        lineHeight: 14,
        color: theme.colors.text,
        fontFamily: 'monospace',
    },
    loading: {
        paddingVertical: 32,
        alignItems: 'center',
        gap: 8,
    },
    loadingInline: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        paddingVertical: 8,
    },
    agentRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 10,
        paddingVertical: 8,
        paddingHorizontal: 8,
        borderRadius: 8,
    },
    agentTitle: {
        fontSize: 13,
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    run: {
        borderTopWidth: StyleSheet.hairlineWidth,
        borderTopColor: theme.colors.divider,
        paddingTop: 8,
        gap: 6,
    },
    runTitle: {
        fontSize: 10,
        color: theme.colors.textSecondary,
        textTransform: 'uppercase',
        letterSpacing: 0.4,
        ...Typography.default('semiBold'),
    },
    message: {
        padding: 8,
        borderRadius: 8,
        gap: 4,
    },
    messageRole: {
        fontSize: 10,
        color: theme.colors.textSecondary,
        ...Typography.default('semiBold'),
    },
    reasoningText: {
        color: theme.colors.textSecondary,
        fontStyle: 'italic',
    },
    toolText: {
        fontSize: 11,
        lineHeight: 15,
        color: theme.colors.textSecondary,
        fontFamily: 'monospace',
    },
    sendRow: {
        flexDirection: 'row',
        alignItems: 'flex-end',
        gap: 8,
        marginTop: 6,
    },
    sendInput: {
        flex: 1,
        minHeight: 38,
        maxHeight: 120,
        borderRadius: 10,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.divider,
        paddingHorizontal: 10,
        paddingVertical: 8,
        color: theme.colors.text,
        fontSize: 13,
        ...Typography.default(),
    },
    sendButton: {
        width: 36,
        height: 36,
        borderRadius: 18,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: theme.colors.button.primary.background,
    },
}));
