import * as React from 'react';
import { ActivityIndicator, FlatList, Pressable, View } from 'react-native';
import { randomUUID } from 'expo-crypto';
import { Stack, useFocusEffect, useLocalSearchParams } from 'expo-router';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Ionicons } from '@expo/vector-icons';
import { MessageView } from '@/components/MessageView';
import { Text } from '@/components/StyledText';
import { layout } from '@/components/layout';
import { Typography } from '@/constants/Typography';
import { useSession, useSessionMessages } from '@/sync/storage';
import { sync } from '@/sync/sync';
import { createReducer, reducer, type ReducerState } from '@/sync/reducer/reducer';
import { asSubagentRootMessages } from '@/sync/subagentStream';
import type { NormalizedMessage } from '@/sync/typesRaw';
import type { Message } from '@/sync/typesMessage';
import type { LanSessionRead } from '@/sync/lan/sessionChannel';
import { useElapsedTime } from '@/hooks/useElapsedTime';
import { HappyHarnessChatList } from '@/components/happyHarness/HappyHarnessChatList';
import { HappyHarnessSubagentComposer } from '@/components/happyHarness/HappyHarnessSubagentComposer';
import { useHappyHarnessSubagentAgentApi } from '@/hooks/useHappyHarnessAgentApi';
import { useSubagentStreams } from '@/hooks/useSubagentStreams';
import {
    findSubagentPrompt,
    formatSubagentDuration,
    mergeSubagents,
    resolveSubagentModel,
    subagentElapsedMs,
    subagentStatusKey,
    type SubagentInfo,
} from '@/utils/subagents';
import { t } from '@/text';

type SubagentSource = 'loading' | 'daemon' | 'session' | 'empty' | 'unavailable';

/**
 * One sub-agent's own conversation, read-only.
 *
 * The transcript is a child conversation of the session, but it is reduced as its own root
 * stream: sub-agent envelopes carry a parent Task link that is never on this page, and leaving it
 * on makes the reducer buffer every entry as an orphan. `asSubagentRootMessages` clears that link
 * while keeping message uuids and tool call ids, so the same reducer the main chat uses draws the
 * child's text, thinking and tool rows.
 *
 * The daemon log is the canonical stream while the machine holds one; a server-only session (or a
 * daemon that restarted with a short log) falls back to the session channel's envelopes. The page
 * is deliberately read-only and never mounts a composer: there is no send, steering, permission
 * or draft path here. Follows slowly on a timer, like the stream it reads.
 */
export default React.memo(() => {
    const { id: sessionId, subagentId } = useLocalSearchParams<{ id: string; subagentId: string }>();
    const session = useSession(sessionId);
    const { messages: parentMessages } = useSessionMessages(sessionId);
    const {
        controller: subagentController,
        state: subagentAgentApi,
    } = useHappyHarnessSubagentAgentApi(
        sessionId,
        subagentId,
        !!session && session.metadata?.flavor === 'happy-agent',
    );
    const [subagentDraft, setSubagentDraft] = React.useState('');
    const [subagentSending, setSubagentSending] = React.useState(false);
    const [subagentSendError, setSubagentSendError] = React.useState<string | null>(null);
    const subagentCanCollaborate = subagentAgentApi?.availability === 'available'
        && subagentAgentApi.bootstrap !== null
        && subagentAgentApi.bootstrap.agent.canSendMessages === true
        && subagentController !== null;
    const subagentWorking = subagentAgentApi?.bootstrap?.agent.status === 'working'
        || subagentAgentApi?.runs.some((run) => run.status === 'running') === true;
    const sendSubagentDraft = React.useCallback(async () => {
        const text = subagentDraft.trim();
        if (!subagentController || !text || subagentSending) return;
        setSubagentSending(true);
        setSubagentSendError(null);
        const mode = subagentAgentApi?.bootstrap?.mode ?? null;
        const messageId = randomUUID();
        setSubagentDraft('');
        try {
            await subagentController.send({
                id: messageId,
                text,
                delivery: 'steer',
                ...(mode ? { mode } : {}),
            });
        } catch (error) {
            const failedBubble = subagentController.store.getState().pending.some((message) =>
                message.id === messageId
                && (message as { localSend?: { status?: string } }).localSend?.status === 'failed');
            if (!failedBubble) setSubagentDraft(text);
            setSubagentSendError(error instanceof Error ? error.message : String(error));
        } finally {
            setSubagentSending(false);
        }
    }, [subagentController, subagentDraft, subagentSending, subagentAgentApi?.bootstrap?.mode]);
    const abortSubagent = React.useCallback(async () => {
        if (!subagentController) return;
        try {
            await subagentController.abort();
        } catch (error) {
            setSubagentSendError(error instanceof Error ? error.message : String(error));
        }
    }, [subagentController]);
    const { theme } = useUnistyles();
    const insets = useSafeAreaInsets();
    const records = session?.agentState?.subagents;
    const streams = useSubagentStreams(sessionId, records);
    const info = React.useMemo(
        () => mergeSubagents(records, streams).find((row) => row.id === subagentId),
        [records, streams, subagentId],
    );
    // Older CLIs did not publish the launch prompt beside the sub-agent record, but the parent
    // session's tool call still carries it. Recover it from there before giving up on the header.
    const prompt = React.useMemo(
        () => info?.prompt ?? findSubagentPrompt(parentMessages, info?.taskCall),
        [info?.prompt, info?.taskCall, parentMessages],
    );
    const [messages, setMessages] = React.useState<Message[]>([]);
    const [source, setSource] = React.useState<SubagentSource>('loading');
    const sourceRef = React.useRef<SubagentSource>('loading');
    const [loadingOlder, setLoadingOlder] = React.useState(false);
    const [hasOlder, setHasOlder] = React.useState(false);
    const [reloadNonce, setReloadNonce] = React.useState(0);
    // This screen is the parent session's sub-agent stream, not a session of its own: keep the
    // parent's AgentWire SSE open while it is focused so live child entries stay on the new path.
    useFocusEffect(
        React.useCallback(() => {
            sync.retainAgentWireSession(sessionId);
            return () => sync.releaseAgentWireSession(sessionId);
        }, [sessionId]),
    );
    const reducerRef = React.useRef<ReducerState | null>(null);
    const byId = React.useRef(new Map<string, Message>());
    const olderRef = React.useRef<string | null>(null);
    /** Where the newest page ended, for the slow follow read while this screen is open. */
    const cursorRef = React.useRef<string | null>(null);
    const pollingRef = React.useRef(false);

    const setSourceBoth = React.useCallback((next: SubagentSource) => {
        sourceRef.current = next;
        setSource(next);
    }, []);

    const applyMessages = React.useCallback((incoming: readonly NormalizedMessage[]) => {
        reducerRef.current ??= createReducer();
        const result = reducer(reducerRef.current, asSubagentRootMessages(incoming), null);
        for (const message of result.messages) {
            byId.current.set(message.id, message);
        }
        // Newest first: the list is inverted, the same way the chat draws its window.
        setMessages([...byId.current.values()].sort((a, b) => b.createdAt - a.createdAt));
    }, []);

    const applyDaemonRead = React.useCallback((
        read: LanSessionRead,
        /** A follow page only adds newer entries; the older anchor belongs to the window. */
        updateOlder: boolean,
    ) => {
        applyMessages(read.messages);
        cursorRef.current = read.cursor;
        if (updateOlder) {
            olderRef.current = read.older;
            setHasOlder(read.hasOlder);
        }
    }, [applyMessages]);

    React.useEffect(() => {
        let cancelled = false;
        reducerRef.current = createReducer();
        byId.current.clear();
        olderRef.current = null;
        cursorRef.current = null;
        setMessages([]);
        setHasOlder(false);
        setLoadingOlder(false);
        setSourceBoth('loading');
        void (async () => {
            let result: Awaited<ReturnType<typeof sync.loadSubagentStream>>;
            try {
                result = await sync.loadSubagentStream(sessionId, subagentId);
            } catch {
                if (!cancelled) {
                    setSourceBoth('unavailable');
                }
                return;
            }
            if (cancelled) {
                return;
            }
            if (result.source === 'daemon') {
                applyDaemonRead(result.read, true);
                setSourceBoth('daemon');
            } else if (result.source === 'session') {
                applyMessages(result.messages);
                setSourceBoth('session');
            } else {
                setSourceBoth(result.source);
            }
        })();
        return () => {
            cancelled = true;
        };
    }, [sessionId, subagentId, applyDaemonRead, applyMessages, setSourceBoth, reloadNonce]);

    // Envelopes reach the App live over the server socket and the daemon log socket; append the
    // ones for this child as they arrive so an open agent chat does not wait for the slow poll.
    React.useEffect(() => sync.subscribeSubagentMessages(sessionId, subagentId, (message) => {
        if (sourceRef.current === 'loading' || sourceRef.current === 'empty' || sourceRef.current === 'unavailable') {
            setSourceBoth('session');
        }
        applyMessages([message]);
    }), [sessionId, subagentId, applyMessages, setSourceBoth]);

    const loadOlder = React.useCallback(async () => {
        if (sourceRef.current !== 'daemon' || !hasOlder || loadingOlder || olderRef.current === null) {
            return;
        }
        setLoadingOlder(true);
        try {
            const read = await sync.readSubagentPage(sessionId, subagentId, { kind: 'older', before: olderRef.current });
            if (read) {
                applyDaemonRead(read, true);
            }
        } finally {
            setLoadingOlder(false);
        }
    }, [applyDaemonRead, hasOlder, loadingOlder, sessionId, subagentId]);

    /**
     * A slow follow read while the screen is open.
     *
     * Deliberately not a socket: a sub-agent's timeliness is minutes, not milliseconds, and the
     * main conversation already pays for the live channel. One request every few seconds is
     * enough to keep a running stream from looking frozen, and it stops with the screen. A
     * session-channel read re-runs the source decision, so a machine that comes reachable later
     * takes over the daemon stream, and a retry recovers an unavailable or empty page on its own.
     */
    React.useEffect(() => {
        const tick = async () => {
            if (pollingRef.current) {
                return;
            }
            const current = sourceRef.current;
            if (current === 'loading') {
                return;
            }
            pollingRef.current = true;
            try {
                if (current === 'daemon') {
                    const cursor = cursorRef.current;
                    if (cursor === null) {
                        return;
                    }
                    const read = await sync.readSubagentPage(sessionId, subagentId, { kind: 'follow', cursor });
                    if (read) {
                        applyDaemonRead(read, false);
                    }
                    return;
                }
                // A session-channel transcript receives live envelopes through the subscription
                // above; refetching its whole recent page on a timer only burned CPU and bandwidth.
                if (current === 'session') {
                    return;
                }
                const result = await sync.loadSubagentStream(sessionId, subagentId);
                if (result.source === 'daemon') {
                    applyDaemonRead(result.read, true);
                    setSourceBoth('daemon');
                } else if (result.source === 'session') {
                    applyMessages(result.messages);
                    setSourceBoth('session');
                } else if (current === 'empty' || current === 'unavailable') {
                    setSourceBoth(result.source);
                }
            } catch {
                // The next tick is the retry; a failed poll says nothing about the stream.
            } finally {
                pollingRef.current = false;
            }
        };
        const timer = setInterval(() => { void tick(); }, 7000);
        return () => clearInterval(timer);
    }, [applyDaemonRead, applyMessages, sessionId, subagentId, setSourceBoth]);

    const retry = React.useCallback(() => {
        setReloadNonce((value) => value + 1);
    }, []);

    const title = info?.description ?? t('session.subagentStream');

    let content: React.ReactNode;
    const hasSubagentAgentApiMessages = subagentAgentApi?.availability === 'available'
        && subagentAgentApi.bootstrap !== null
        && subagentAgentApi.runs.some((run) => (run.messages?.length ?? 0) > 0);
    if (session && hasSubagentAgentApiMessages && subagentAgentApi) {
        content = (
            <HappyHarnessChatList
                session={session}
                state={subagentAgentApi}
                agentApiController={subagentController}
                subagentId={subagentId}
                hideTopSpacer
            />
        );
    } else if (messages.length > 0) {
        content = (
            <FlatList
                testID="subagent-transcript"
                style={stylesheet.list}
                data={messages.filter((message) => !(message.kind === 'agent-text' && !message.isThinking && message.text.length === 0))}
                inverted
                keyExtractor={(message) => message.id}
                renderItem={({ item }) => (
                    <View style={stylesheet.messageRow}>
                        <MessageView message={item} metadata={session?.metadata ?? null} sessionId={sessionId} />
                    </View>
                )}
                onEndReached={() => {
                    void loadOlder();
                }}
                onEndReachedThreshold={0.4}
                ListFooterComponent={loadingOlder ? (
                    <View style={stylesheet.olderLoader}>
                        <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                    </View>
                ) : null}
                initialNumToRender={8}
                maxToRenderPerBatch={8}
                updateCellsBatchingPeriod={100}
                windowSize={7}
            />
        );
    } else if (source === 'loading') {
        content = (
            <View testID="subagent-loading" style={stylesheet.centered}>
                <ActivityIndicator size="small" color={theme.colors.textSecondary} />
            </View>
        );
    } else if (source === 'unavailable') {
        content = (
            <View testID="subagent-unavailable" style={stylesheet.centered}>
                <Ionicons name="cloud-offline-outline" size={40} color={theme.colors.textSecondary} />
                <Text style={stylesheet.stateTitle}>{t('session.subagentUnavailableTitle')}</Text>
                <Text style={stylesheet.stateDescription}>{t('session.subagentUnavailableDescription')}</Text>
                <Pressable testID="subagent-retry" onPress={retry} hitSlop={8} style={stylesheet.retryButton}>
                    <Text style={stylesheet.retryLabel}>{t('common.retry')}</Text>
                </Pressable>
            </View>
        );
    } else {
        content = (
            <View testID="subagent-empty" style={stylesheet.centered}>
                <Ionicons name="document-text-outline" size={40} color={theme.colors.textSecondary} />
                <Text style={stylesheet.stateTitle}>{t('session.subagentEmptyTitle')}</Text>
                <Text style={stylesheet.stateDescription}>{t('session.subagentEmptyDescription')}</Text>
            </View>
        );
    }

    return (
        <>
            <Stack.Screen options={{ headerTitle: title, headerBackTitle: t('common.back') }} />
            <View testID="subagent-chat" style={stylesheet.root}>
                <SubagentMetaBand info={info} prompt={prompt} />
                <View style={stylesheet.body}>{content}</View>
                {subagentCanCollaborate ? (
                    <HappyHarnessSubagentComposer
                        value={subagentDraft}
                        onChangeText={setSubagentDraft}
                        onSend={() => { void sendSubagentDraft(); }}
                        onAbort={() => { void abortSubagent(); }}
                        sending={subagentSending}
                        working={subagentWorking}
                        error={subagentSendError}
                        bottomInset={insets.bottom}
                    />
                ) : (
                    <View
                        testID="subagent-read-only-note"
                        style={[stylesheet.readOnlyBar, { paddingBottom: Math.max(insets.bottom, 10) }]}
                    >
                        <Ionicons name="lock-closed-outline" size={13} color={theme.colors.textSecondary} />
                        <Text style={stylesheet.readOnlyText}>{t('session.subagentReadOnly')}</Text>
                    </View>
                )}
            </View>
        </>
    );
});

function SubagentMetaBand({ info, prompt }: { info: SubagentInfo | undefined; prompt?: string }) {
    const { theme } = useUnistyles();
    const [promptExpanded, setPromptExpanded] = React.useState(false);
    const runningStartedAt = info?.status === 'running' ? info.startedAt ?? null : null;
    const runningSeconds = useElapsedTime(runningStartedAt);
    if (!info) {
        return null;
    }
    const elapsedMs = runningStartedAt !== null
        ? Math.max(0, runningSeconds * 1000)
        : subagentElapsedMs(info, Date.now());
    const statusKey = subagentStatusKey(info.status);
    const model = resolveSubagentModel(info);
    const identityPrefix = info.agentType ? (model.label ? `${info.agentType} · ` : info.agentType) : '';
    const hasIdentity = Boolean(info.agentType || model.label);
    const fallbackColor = model.fallback ? theme.colors.box.warning.text : undefined;
    const meta = [
        statusKey ? t(statusKey) : info.status,
        elapsedMs !== undefined ? formatSubagentDuration(elapsedMs) : undefined,
        info.entries && info.entries > 0
            ? t('session.subagentEntryCount', { count: info.entries })
            : undefined,
    ].filter(Boolean).join(' · ');
    if (!hasIdentity && !meta && !prompt) {
        return null;
    }
    return (
        <View testID="subagent-meta" style={stylesheet.metaBand}>
            <View style={stylesheet.metaInner}>
                <Ionicons
                    name="git-branch-outline"
                    size={16}
                    color={info.status === 'running' ? '#FF9500' : theme.colors.textSecondary}
                    style={stylesheet.metaGlyph}
                />
                <View style={stylesheet.metaBody}>
                    {hasIdentity ? (
                        <Text testID="subagent-meta-identity" style={stylesheet.metaPrimary} numberOfLines={1}>
                            {identityPrefix}
                            {model.label ? (
                                <Text
                                    testID="subagent-meta-model"
                                    style={fallbackColor ? { color: fallbackColor } : undefined}
                                >
                                    {model.label}
                                </Text>
                            ) : null}
                        </Text>
                    ) : null}
                    {model.fallback ? (
                        <View testID="subagent-model-fallback" style={stylesheet.metaFallbackRow}>
                            <Ionicons
                                name="warning-outline"
                                size={12}
                                color={theme.colors.box.warning.text}
                            />
                            <Text style={stylesheet.metaFallback} numberOfLines={1}>
                                {t('session.subagentModelFallback', model.fallback)}
                            </Text>
                        </View>
                    ) : null}
                    {meta ? (
                        <Text testID="subagent-meta-status" style={stylesheet.metaSecondary} numberOfLines={1}>
                            {meta}
                        </Text>
                    ) : null}
                    {prompt ? (
                        <Pressable
                            testID="subagent-prompt-toggle"
                            onPress={() => setPromptExpanded((value) => !value)}
                            style={stylesheet.metaPrompt}
                        >
                            <View style={stylesheet.metaPromptHeader}>
                                <Text style={stylesheet.metaPromptLabel}>{t('tools.agentView.prompt')}</Text>
                                <Ionicons
                                    name={promptExpanded ? 'chevron-up' : 'chevron-down'}
                                    size={13}
                                    color={theme.colors.textSecondary}
                                />
                            </View>
                            <Text
                                testID="subagent-prompt"
                                selectable
                                numberOfLines={promptExpanded ? undefined : 3}
                                style={stylesheet.metaPromptText}
                            >
                                {prompt}
                            </Text>
                        </Pressable>
                    ) : null}
                </View>
            </View>
        </View>
    );
}

const stylesheet = StyleSheet.create((theme) => ({
    root: {
        flex: 1,
        backgroundColor: theme.colors.surface,
    },
    body: {
        flex: 1,
    },
    list: {
        flex: 1,
    },
    messageRow: {
        width: '100%',
        maxWidth: layout.maxWidth,
        alignSelf: 'center',
    },
    metaBand: {
        alignItems: 'center',
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: theme.colors.divider,
    },
    metaInner: {
        width: '100%',
        maxWidth: layout.maxWidth,
        flexDirection: 'row',
        alignItems: 'flex-start',
        gap: 8,
        paddingHorizontal: 16,
        paddingTop: 10,
        paddingBottom: 10,
    },
    metaGlyph: {
        marginTop: 2,
    },
    metaBody: {
        flex: 1,
        minWidth: 0,
        gap: 2,
    },
    metaPrimary: {
        fontSize: 14,
        lineHeight: 19,
        color: theme.colors.text,
        ...Typography.ui('medium'),
    },
    metaSecondary: {
        fontSize: 12,
        lineHeight: 16,
        color: theme.colors.textSecondary,
        ...Typography.ui('regular'),
    },
    metaFallbackRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
    },
    metaFallback: {
        flex: 1,
        minWidth: 0,
        fontSize: 12,
        lineHeight: 16,
        color: theme.colors.box.warning.text,
        ...Typography.ui('medium'),
    },
    metaPrompt: {
        marginTop: 6,
        paddingTop: 6,
        borderTopWidth: StyleSheet.hairlineWidth,
        borderTopColor: theme.colors.divider,
    },
    metaPromptHeader: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        marginBottom: 2,
    },
    metaPromptLabel: {
        fontSize: 11,
        lineHeight: 15,
        letterSpacing: 0.4,
        textTransform: 'uppercase',
        color: theme.colors.textSecondary,
        ...Typography.ui('medium'),
    },
    metaPromptText: {
        fontSize: 13,
        lineHeight: 18,
        color: theme.colors.text,
        ...Typography.ui('regular'),
    },
    centered: {
        flex: 1,
        alignItems: 'center',
        justifyContent: 'center',
        paddingHorizontal: 32,
        gap: 10,
    },
    stateTitle: {
        fontSize: 17,
        lineHeight: 22,
        textAlign: 'center',
        color: theme.colors.text,
        ...Typography.ui('semiBold'),
    },
    stateDescription: {
        fontSize: 14,
        lineHeight: 20,
        textAlign: 'center',
        color: theme.colors.textSecondary,
        ...Typography.ui('regular'),
    },
    retryButton: {
        marginTop: 6,
        paddingHorizontal: 16,
        paddingVertical: 8,
        borderRadius: 10,
        backgroundColor: theme.colors.surfaceHigh,
    },
    retryLabel: {
        fontSize: 15,
        lineHeight: 20,
        color: theme.colors.text,
        ...Typography.ui('medium'),
    },
    olderLoader: {
        paddingVertical: 16,
        alignItems: 'center',
    },
    readOnlyBar: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 6,
        paddingHorizontal: 16,
        paddingTop: 10,
        borderTopWidth: StyleSheet.hairlineWidth,
        borderTopColor: theme.colors.divider,
        backgroundColor: theme.colors.surfaceHigh,
    },
    readOnlyText: {
        fontSize: 13,
        lineHeight: 18,
        textAlign: 'center',
        color: theme.colors.textSecondary,
        ...Typography.ui('medium'),
    },
}));
