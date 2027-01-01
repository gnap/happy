import * as React from 'react';
import { ActivityIndicator, FlatList, Platform, Pressable, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useRouter } from 'expo-router';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { MessageView } from '@/components/MessageView';
import { TurnSummary } from '@/components/TurnSummary';
import { LiveTurnSummary } from '@/components/LiveTurnSummary';
import { TraceToggle } from '@/components/TraceToggle';
import { AgentTurnRow } from '@/components/AgentTurnRow';
import { HappyHarnessQuestionCard } from './HappyHarnessQuestionCard';
import { HappyHarnessToolRow } from './HappyHarnessToolRow';
import { HappyHarnessDelegatedRow } from './HappyHarnessDelegatedRow';
import { ChatFooter } from '@/components/ChatFooter';
import { ComposerInsetContext } from '@/components/ComposerInsetContext';
import { useHeaderHeight } from '@/utils/responsive';
import { Typography } from '@/constants/Typography';
import { t } from '@/text';
import { mergeAgentApiSubagents } from '@/utils/subagents';
import { sync } from '@/sync/sync';
import { log } from '@/log';
import {
    failureActionForMessage,
    failureSwitchTargetForSession,
    isFailureMessageText,
    newChatParams,
    retryFailedTurn,
    switchAndContinue,
    shareFailureResolution,
    type FailureActionContext,
} from '@/utils/failureActions';
import type { AgentState, Session } from '@/sync/storageTypes';
import type { AgentApiSessionState } from '@/sync/agentApi/store';
import type { AgentApiSessionController } from '@/sync/agentApi/controller';
import type { Message, UserTextMessage } from '@/sync/typesMessage';
import { toolActivityLivePhase } from '@/components/tools/toolActivity';
import {
    HappyHarnessOpaqueBlock,
    HappyHarnessPresentationCard,
} from './HappyHarnessPresentation';
import {
    buildHappyHarnessRows,
    liveHappyHarnessRun,
    type HappyHarnessRow,
    type HappyHarnessToolSectionRow,
} from './adapter';

/**
 * Happy Harness transcript v1.
 *
 * Consumes the official Agent API store (runs/messages/blocks) instead of the legacy session
 * reducer. The legacy ChatList remains the renderer for every other harness and as the fallback
 * when a daemon/relay does not serve `/v0`.
 */
export const HappyHarnessChatList = React.memo((props: {
    session: Session;
    state: AgentApiSessionState;
    /** The composer's selected model; a failure card offers Switch when it differs. */
    modelMode?: { key: string; name: string } | null;
    /** The Agent API controller for this transcript; child screens pass their own. */
    agentApiController?: AgentApiSessionController | null;
    /** Read a child agent's transcript; tool detail routes carry this query parameter. */
    subagentId?: string;
    /** The sub-agent screen owns its header/meta band; do not reserve a stack header again. */
    hideTopSpacer?: boolean;
    onScrollOffset?: (offset: number) => void;
    topExtra?: number;
}) => {
    const { theme } = useUnistyles();
    const router = useRouter();
    const composerInset = React.useContext(ComposerInsetContext);
    const failureSwitchTarget = React.useMemo(() => {
        const selectedProviderId = props.state.bootstrap?.draft?.value?.providerId !== 'happy'
            ? props.state.bootstrap?.draft?.value?.providerId
            : props.state.bootstrap?.mode?.providerId !== 'happy'
                ? props.state.bootstrap?.mode?.providerId
                : undefined;
        const metadata = props.session.metadata
            ? {
                ...props.session.metadata,
                ...(selectedProviderId ? { currentModelProviderId: selectedProviderId } : {}),
            }
            : selectedProviderId
                ? { currentModelProviderId: selectedProviderId } as NonNullable<typeof props.session.metadata>
                : null;
        return failureSwitchTargetForSession({ metadata }, props.modelMode);
    }, [
        props.session.metadata,
        props.modelMode,
        props.state.bootstrap?.draft?.value?.providerId,
        props.state.bootstrap?.mode?.providerId,
    ]);
    const [shownTurns, setShownTurns] = React.useState<Set<string>>(() => new Set());
    const toggleRunTraces = React.useCallback((runId: string) => {
        setShownTurns((previous) => {
            const next = new Set(previous);
            if (next.has(runId)) next.delete(runId);
            else next.add(runId);
            return next;
        });
    }, []);
    const rows = React.useMemo(
        () => buildHappyHarnessRows(props.state, { shownRunIds: shownTurns }),
        [props.state, shownTurns],
    );
    const displaySubagents = React.useMemo(
        () => mergeAgentApiSubagents(props.session.agentState?.subagents, props.state.bootstrap?.subagents),
        [props.session.agentState?.subagents, props.state.bootstrap?.subagents],
    );
    const displayRows = React.useMemo(() => [...rows].reverse(), [rows]);
    const liveRun = React.useMemo(() => liveHappyHarnessRun(props.state), [props.state]);
    const pendingQuestions = React.useMemo(
        () => Object.values(props.state.questions).filter((question) => question.status === 'pending'),
        [props.state.questions],
    );
    const runningTools = React.useMemo(() => {
        const tools: Array<{ name: string; state: string }> = [];
        for (const message of liveRun?.messages ?? []) {
            const content = Array.isArray(message.content) ? message.content : [];
            for (const block of content) {
                if (block && block.type === 'tool_call' && block.status === 'running') {
                    tools.push({ name: block.name, state: 'running' });
                }
            }
        }
        return tools;
    }, [liveRun]);
    const livePhase = React.useMemo(() => toolActivityLivePhase(runningTools), [runningTools]);
    const hasFreshText = React.useMemo(() => {
        const messages = liveRun?.messages ?? [];
        for (let index = messages.length - 1; index >= 0; index -= 1) {
            const content = messages[index]!.content;
            if (!Array.isArray(content)) continue;
            for (let blockIndex = content.length - 1; blockIndex >= 0; blockIndex -= 1) {
                const block = content[blockIndex];
                if (block && (block.type === 'text' || block.type === 'reasoning')) {
                    return block.type === 'text' && block.text.trim().length > 0;
                }
            }
        }
        return false;
    }, [liveRun]);
    const liveLabel = pendingQuestions.length > 0 || livePhase === 'question'
        ? t('session.awaitingAnswer')
        : livePhase === 'wait'
            ? t('tools.activity.waiting')
            : livePhase === 'tools'
                ? t('session.callingTools')
                : hasFreshText
                    ? t('session.working')
                    : t('session.thinking');
    const olderController = props.agentApiController ?? sync.getAgentApiSession(props.session.id);
    const requestOlder = React.useCallback((force: boolean) => {
        if (!olderController || props.state.loadingOlder) return;
        if (!props.state.hasMore && !props.state.olderError) return;
        if (props.state.olderError && !force) return;
        void olderController.loadOlder();
    }, [olderController, props.state.loadingOlder, props.state.hasMore, props.state.olderError]);
    const handleEndReached = React.useCallback(() => {
        requestOlder(false);
    }, [requestOlder]);
    const messagesById = React.useMemo(() => {
        const map = new Map<string, Message>();
        for (const row of rows) {
            if (row.kind === 'message') map.set(row.message.id, row.message);
        }
        return map;
    }, [rows]);
    const getMessageById = React.useCallback((id: string) => messagesById.get(id) ?? null, [messagesById]);
    const flatListRef = React.useRef<FlatList<HappyHarnessRow>>(null);
    const followNewestRef = React.useRef(true);
    const [awayFromLatest, setAwayFromLatest] = React.useState(false);
    const scrollOffsetRef = React.useRef(0);
    const previousRowCountRef = React.useRef(displayRows.length);

    const handleScrollBeginDrag = React.useCallback(() => {
        followNewestRef.current = false;
    }, []);
    const handleScroll = React.useCallback((event: { nativeEvent: { contentOffset: { y: number } } }) => {
        const offset = event.nativeEvent.contentOffset.y;
        scrollOffsetRef.current = offset;
        const atBottom = offset <= 24;
        followNewestRef.current = atBottom;
        setAwayFromLatest((previous) => previous === !atBottom ? previous : !atBottom);
        props.onScrollOffset?.(offset);
    }, [props.onScrollOffset]);
    const resumeFollowIfAtBottom = React.useCallback((event: { nativeEvent: { contentOffset: { y: number } } }) => {
        if (event.nativeEvent.contentOffset.y <= 24) {
            followNewestRef.current = true;
            setAwayFromLatest(false);
        }
    }, []);
    const jumpToLatest = React.useCallback(() => {
        followNewestRef.current = true;
        setAwayFromLatest(false);
        flatListRef.current?.scrollToOffset({ offset: 0, animated: Platform.OS !== 'web' });
    }, []);

    React.useEffect(() => {
        const previous = previousRowCountRef.current;
        previousRowCountRef.current = displayRows.length;
        if (displayRows.length > previous && followNewestRef.current) {
            flatListRef.current?.scrollToOffset({ offset: 0, animated: false });
        }
    }, [displayRows.length]);

    const failurePrompts = React.useMemo(() => {
        const map = new Map<string, UserTextMessage | null>();
        let lastPrompt: UserTextMessage | null = null;
        for (const row of rows) {
            if (row.kind !== 'message') continue;
            if (row.message.kind === 'user-text') {
                lastPrompt = row.message;
                continue;
            }
            if (
                row.message.kind === 'agent-event'
                && row.message.event.type === 'message'
                && isFailureMessageText(row.message.event.message)
            ) {
                map.set(row.id, lastPrompt);
            }
        }
        return map;
    }, [rows]);

    const resendFailurePrompt = React.useCallback(async (
        prompt: FailureActionContext['prompt'],
        resolution?: { messageId: string; action: 'retried' | 'switched'; model?: string },
    ) => {
        if (!prompt) return;
        await sync.sendMessage(
            props.session.id,
            prompt.text,
            prompt.displayText,
            undefined,
            prompt.files && prompt.files.length > 0 ? prompt.files : undefined,
            resolution ? { failureResolution: resolution } : undefined,
        );
    }, [props.session.id]);

    const retryFailure = React.useCallback(async (failure: FailureActionContext) => {
        const messageId = failure.resolutionId ?? failure.messageId;
        const controller = props.agentApiController ?? sync.getAgentApiSession(props.session.id);
        if (controller && controller.store.getState().availability === 'available') {
            try {
                await controller.retryFailedTurn(messageId);
                return;
            } catch {
                // Fall back to the legacy session RPC: the action must still work if the new
                // endpoint refused a message id from an older daemon projection.
            }
        }
        const retried = await retryFailedTurn(
            (sessionId, method, params) => sync.sessionRpc<unknown, unknown>(sessionId, method, params),
            props.session.id,
            messageId,
        );
        if (retried) return;
        await resendFailurePrompt(failure.prompt, { messageId, action: 'retried' });
    }, [props.session.id, props.agentApiController, resendFailurePrompt]);

    const switchFailure = React.useCallback(async (failure: FailureActionContext) => {
        const messageId = failure.resolutionId ?? failure.messageId;
        const target = failure.switchTarget;
        const controller = props.agentApiController ?? sync.getAgentApiSession(props.session.id);
        if (target && controller && controller.store.getState().availability === 'available') {
            const state = controller.store.getState();
            const providerId = target.providerId
                ?? state.bootstrap?.draft?.value?.providerId
                ?? state.bootstrap?.mode?.providerId
                ?? 'happy';
            const mutationId = `switch:${messageId}:${providerId}:${target.code ?? target.modelId ?? target.label}`;
            try {
                await controller.switchAndContinue(
                    messageId,
                    providerId,
                    target.code ?? target.modelId ?? target.label,
                    target.label,
                    mutationId,
                );
                return;
            } catch {
                // Fall through to the legacy session RPC / prompt resend.
            }
        }
        if (target) {
            const switched = await switchAndContinue(
                (sessionId, method, params) => sync.sessionRpc<unknown, unknown>(sessionId, method, params),
                props.session.id,
                messageId,
                target,
            );
            if (switched) return;
        }
        const model = target?.label;
        await resendFailurePrompt(failure.prompt, {
            messageId,
            action: 'switched',
            ...(model ? { model } : {}),
        });
    }, [props.session.id, props.agentApiController, resendFailurePrompt]);

    const newChatFailure = React.useCallback(async (failure: FailureActionContext) => {
        const messageId = failure.resolutionId ?? failure.messageId;
        void shareFailureResolution(
            (sessionId, method, params) => sync.sessionRpc<unknown, unknown>(sessionId, method, params),
            props.session.id,
            { messageId, action: 'handled' },
        );
        const prompt = failure.prompt;
        router.push({
            pathname: '/new',
            params: newChatParams({
                prompt: prompt?.text ?? prompt?.displayText,
                machineId: props.session.metadata?.machineId,
                path: props.session.metadata?.path,
            }),
        });
    }, [props.session.id, props.session.metadata, router]);

    const retryPendingSend = React.useCallback((messageId: string) => {
        const controller = props.agentApiController ?? sync.getAgentApiSession(props.session.id);
        if (controller) {
            void controller.retrySend(messageId).catch((error) => {
                log.log(`Happy Harness retry failed: ${error instanceof Error ? error.message : String(error)}`);
            });
            return;
        }
        void sync.retryHappyHarnessSend(props.session.id, messageId);
    }, [props.agentApiController, props.session.id]);

    const keyExtractor = React.useCallback((row: HappyHarnessRow) => row.id, []);
    const renderItem = React.useCallback(({ item }: { item: HappyHarnessRow }) => {
        if (item.kind === 'turn-summary') {
            return (
                <TurnSummary
                    durationMs={item.durationMs}
                    reason={item.reason}
                    copyText={item.copyText}
                />
            );
        }
        if (item.kind === 'agent-turn') {
            return (
                <AgentTurnRow
                    flavor={props.session.metadata?.flavor}
                    createdAt={item.createdAt}
                    traces={item.traces
                        ? {
                            ...item.traces,
                            onToggle: () => toggleRunTraces(item.runId),
                        }
                        : undefined}
                />
            );
        }
        if (item.kind === 'trace-toggle') {
            return (
                <TraceToggle
                    hidden={item.hidden}
                    toolCount={item.toolCount}
                    totalTokens={item.totalTokens}
                    onToggle={() => toggleRunTraces(item.runId)}
                />
            );
        }
        if (item.kind === 'tool-section') {
            return (
                <HappyHarnessToolSection
                    row={item}
                    metadata={props.session.metadata}
                    subagents={displaySubagents}
                    sessionId={props.session.id}
                    subagentId={props.subagentId}
                />
            );
        }
        if (
            item.message.kind === 'agent-event'
            && item.message.event.type === 'message'
            && isFailureMessageText(item.message.event.message)
        ) {
            const prompt = failurePrompts.get(item.id) ?? null;
            const eventMarker = item.message.id.indexOf(':event:');
            const resolutionId = eventMarker > 0 ? item.message.id.slice(0, eventMarker) : item.message.id;
            const context: FailureActionContext = {
                sessionId: props.session.id,
                messageId: item.id,
                resolutionId,
                prompt,
                ...(failureSwitchTarget ? { switchTarget: failureSwitchTarget } : {}),
            };
            const actionKind = failureActionForMessage(
                item.message.event.message,
                item.message.event.failure,
                failureSwitchTarget,
            );
            return (
                <MessageView
                    message={item.message}
                    metadata={props.session.metadata}
                    sessionId={props.session.id}
                    failureResolutionId={resolutionId}
                    failureSwitchTarget={failureSwitchTarget}
                    failureAction={{
                        onRetry: actionKind === 'retry' ? () => retryFailure(context) : undefined,
                        onSwitch: actionKind === 'switch' ? () => switchFailure(context) : undefined,
                        onNewChat: actionKind === 'newChat' ? () => newChatFailure(context) : undefined,
                    }}
                />
            );
        }
        if (item.runId === 'pending') {
            const failed = item.sendStatus === 'failed';
            return (
                <View testID="happy-harness-pending-message">
                    <MessageView
                        message={item.message}
                        metadata={props.session.metadata}
                        sessionId={props.session.id}
                        getMessageById={getMessageById}
                        outboxStatus={failed ? 'failed' : 'sending'}
                        sendError={failed ? item.sendError : undefined}
                        onRetry={failed ? () => retryPendingSend(item.message.id) : undefined}
                    />
                </View>
            );
        }
        return (
            <MessageView
                message={item.message}
                metadata={props.session.metadata}
                sessionId={props.session.id}
                getMessageById={getMessageById}
            />
        );
    }, [
        props.session.metadata,
        props.session.agentState?.subagents,
        displaySubagents,
        props.session.id,
        getMessageById,
        toggleRunTraces,
        failurePrompts,
        failureSwitchTarget,
        retryFailure,
        switchFailure,
        newChatFailure,
        retryPendingSend,
    ]);

    const listHeader = React.useMemo(() => (
        <>
            {liveRun && (
                <LiveTurnSummary
                    startedAt={liveRun.startedAt ?? props.state.bootstrap?.agent.updatedAt ?? Date.now()}
                    label={liveLabel}
                />
            )}
            {pendingQuestions.map((question) => (
                <HappyHarnessQuestionCard
                    key={question.id}
                    question={question}
                    sessionId={props.session.id}
                    controller={props.agentApiController ?? sync.getAgentApiSession(props.session.id)}
                />
            ))}
            <ChatFooter controlledByUser={props.session.agentState?.controlledByUser || false} />
            <View style={{ height: composerInset }} />
        </>
    ), [liveRun, composerInset, props.session.agentState?.controlledByUser, props.state.bootstrap?.agent.updatedAt, pendingQuestions, props.session.id, props.agentApiController, liveLabel]);

    const listFooter = React.useMemo(() => {
        const older = props.state.loadingOlder ? (
            <View testID="happy-harness-older-loading" style={styles.olderLoading}>
                <ActivityIndicator size="small" color={theme.colors.textSecondary} />
            </View>
        ) : (props.state.hasMore || props.state.olderError) ? (
            <View style={styles.olderPaging}>
                <Pressable
                    testID="happy-harness-load-older"
                    onPress={() => requestOlder(true)}
                    accessibilityRole="button"
                    style={({ pressed }) => [styles.olderPagingButton, pressed && { opacity: 0.6 }]}
                >
                    <Text style={[styles.olderPagingLabel, { color: theme.colors.textSecondary }]}>
                        {props.state.olderError ? t('common.retry') : t('session.loadOlder')}
                    </Text>
                </Pressable>
            </View>
        ) : null;
        const spacer = props.hideTopSpacer
            ? <View style={{ height: props.topExtra ?? 0 }} />
            : <HappyHarnessListTop topExtra={props.topExtra} />;
        return <>{older}{spacer}</>;
    }, [
        props.state.loadingOlder,
        props.state.hasMore,
        props.state.olderError,
        props.hideTopSpacer,
        props.topExtra,
        requestOlder,
        theme.colors.textSecondary,
    ]);

    return (
        <View style={styles.root} testID="happy-harness-transcript">
            <FlatList<HappyHarnessRow>
                ref={flatListRef}
                testID="chat-list"
                data={displayRows}
                inverted={true}
                contentContainerStyle={(Platform.OS === 'web' || Platform.OS === 'macos') ? { paddingHorizontal: 14 } : undefined}
                keyExtractor={keyExtractor}
                keyboardShouldPersistTaps="handled"
                keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'none'}
                renderItem={renderItem}
                onEndReached={handleEndReached}
                onEndReachedThreshold={0.3}
                onScroll={handleScroll}
                onScrollBeginDrag={handleScrollBeginDrag}
                onScrollEndDrag={resumeFollowIfAtBottom}
                onMomentumScrollEnd={resumeFollowIfAtBottom}
                scrollEventThrottle={100}
                ListHeaderComponent={listHeader}
                ListFooterComponent={listFooter}
                initialNumToRender={8}
                maxToRenderPerBatch={8}
                updateCellsBatchingPeriod={100}
                windowSize={7}
            />
            {awayFromLatest && displayRows.length > 0 ? (
                <View pointerEvents="box-none" style={[styles.jumpLayer, { paddingBottom: composerInset + 12 }]}>
                    <Pressable
                        testID="jump-latest"
                        accessibilityRole="button"
                        accessibilityLabel={t('session.jumpToLatest')}
                        onPress={jumpToLatest}
                        style={({ pressed }) => [styles.jumpButton, pressed && styles.jumpButtonPressed, { backgroundColor: theme.colors.surfaceHighest }]}
                    >
                        <Ionicons name="arrow-down" size={18} color={theme.colors.text} />
                    </Pressable>
                </View>
            ) : null}
        </View>
    );
});

const HappyHarnessListTop = React.memo((props: { topExtra?: number }) => {
    const headerHeight = useHeaderHeight();
    const safeArea = useSafeAreaInsets();
    return <View style={{ flexDirection: 'row', alignItems: 'center', height: headerHeight + safeArea.top + 32 + (props.topExtra ?? 0) }} />;
});

const HappyHarnessToolSection = React.memo((props: {
    row: HappyHarnessToolSectionRow;
    metadata: Session['metadata'];
    subagents?: AgentState['subagents'];
    sessionId: string;
    subagentId?: string;
}) => {
    const router = useRouter();
    const openTool = React.useCallback((message: HappyHarnessToolSectionRow['messages'][number]) => {
        const presentation = message.presentation as Record<string, unknown> | undefined;
        if (presentation?.type === 'agent_spawn' && typeof presentation.agentId === 'string' && presentation.agentId.length > 0) {
            router.push(`/session/${props.sessionId}/agent/${presentation.agentId}`);
            return;
        }
        router.push(`/session/${props.sessionId}/message/${message.id}${props.subagentId ? `?subagent=${encodeURIComponent(props.subagentId)}` : ''}`);
    }, [props.sessionId, props.subagentId, router]);
    const renderTool = (message: HappyHarnessToolSectionRow['messages'][number]) => {
        if (message.opaqueBlock) return <HappyHarnessOpaqueBlock message={message} />;
        const presentationType = message.presentation?.type;
        const presentation = message.presentation as Record<string, unknown> | undefined;
        if (presentationType === 'agent_spawn' || message.tool.name.toLowerCase() === 'create_agent') {
            const agentId = typeof presentation?.agentId === 'string' ? presentation.agentId : undefined;
            const row = (
                <HappyHarnessDelegatedRow
                    message={message}
                    info={agentId ? (props.subagents ?? []).find((item) => item.id === agentId) : undefined}
                    onPress={() => openTool(message)}
                />
            );
            return presentationType === 'agent_spawn'
                ? <View testID={`happy-harness-presentation-${presentationType}`}>{row}</View>
                : row;
        }
        if (presentationType === 'media'
            || presentationType === 'gen_ui'
            || presentationType === 'artifact'
            || presentationType === 'page'
            || presentationType === 'user_input') {
            return (
                <HappyHarnessPresentationCard
                    message={message}
                    onPress={() => openTool(message)}
                    sessionId={props.sessionId}
                    subagentId={props.subagentId}
                />
            );
        }
        const row = message.tool.name === 'file'
            ? <MessageView message={message} metadata={props.metadata} sessionId={props.sessionId} />
            : (
                <HappyHarnessToolRow
                    message={message}
                    sessionId={props.sessionId}
                    subagentId={props.subagentId}
                />
            );
        return presentationType
            ? <View testID={`happy-harness-presentation-${presentationType}`}>{row}</View>
            : row;
    };
    return (
        <View testID="happy-harness-tool-section">
            {props.row.messages.map((message) => (
                <React.Fragment key={message.id}>
                    {renderTool(message)}
                </React.Fragment>
            ))}
        </View>
    );
});

const styles = StyleSheet.create((theme) => ({
    root: {
        flex: 1,
        position: 'relative',
    },
    olderLoading: {
        paddingVertical: 16,
        alignItems: 'center',
    },
    olderPaging: {
        paddingVertical: 12,
        alignItems: 'center',
    },
    olderPagingButton: {
        paddingHorizontal: 14,
        paddingVertical: 8,
        borderRadius: 8,
    },
    olderPagingLabel: {
        fontSize: 13,
        lineHeight: 18,
        ...Typography.ui('medium'),
    },
    jumpLayer: {
        position: 'absolute',
        right: 16,
        bottom: 0,
        alignItems: 'center',
        justifyContent: 'flex-end',
    },
    jumpButton: {
        width: 36,
        height: 36,
        borderRadius: 18,
        alignItems: 'center',
        justifyContent: 'center',
    },
    jumpButtonPressed: {
        opacity: 0.7,
    },
}));
