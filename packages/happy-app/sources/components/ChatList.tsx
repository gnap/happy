import * as React from 'react';
import { useLocalSetting, useSessionMessages } from "@/sync/storage";
import { log } from "@/log";
import { ActivityIndicator, FlatList, Keyboard, NativeScrollEvent, NativeSyntheticEvent, Platform, Pressable, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useCallback, useEffect, useMemo, useRef } from 'react';
import { useHeaderHeight } from '@/utils/responsive';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { MessageView } from './MessageView';
import { TaskListView } from './TaskListView';
import { computeMessageClusters, ClusterOptions, type TaskClusterMessage } from './clusterTimeline';
import { ComposerInsetContext } from './ComposerInsetContext';
import { Metadata, Session } from '@/sync/storageTypes';
import { layout } from './layout';
import { ChatFooter } from './ChatFooter';
import { Message } from '@/sync/typesMessage';
import { sync } from '@/sync/sync';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { useSessionStatus } from '@/utils/sessionUtils';
import { useChatFrameProbe } from '@/hooks/useChatFrameProbe';
import { deriveTurnState } from '@/sync/turnState';
import { TurnSummary } from './TurnSummary';
import { LiveTurnSummary } from './LiveTurnSummary';
import { AgentTurnRow } from './AgentTurnRow';
import { TraceToggle } from './TraceToggle';
import { DisclosureAnchorContext, type DisclosureAnchor } from './disclosureAnchor';
import { usageTotalTokens } from '@/utils/tokenCount';
import { formatToolSectionDuration, toolSectionDurationMs, toolSectionKinds } from '@/utils/toolSectionSummary';
import { keepsClosedToolResult } from '@/utils/turnFoldPolicy';
import { toolActivityLivePhase, toolSectionVerbKey } from './tools/toolActivity';
import { t } from '@/text';
import { Typography } from '@/constants/Typography';
import { useRouter } from 'expo-router';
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

/** One row of the list: a message, a tool run, or a turn's closing line. */
/**
 * The native iOS trace control. It carries the same `View traces` / `Hide
 * traces` + tool count as the desktop identity row, but has no author header
 * of its own; it sits just above the turn's first visible agent row.
 */
type TraceRow = {
    kind: 'trace-toggle';
    id: string;
    createdAt: number;
    hidden: boolean;
    toolCount: number;
    onToggle: () => void;
};

/** Desktop's closing line; the new iOS closes its turns the same way. */
type TurnSummaryRow = {
    kind: 'turn-summary';
    id: string;
    createdAt: number;
    durationMs?: number;
    /** Why the turn ended, from the durable turn-end boundary. */
    reason?: string;
    /** The turn's final answer, for the leading copy button. */
    copyText?: string;
    steered: boolean;
    steeredAfterMs?: number;
};

/** The harness identity at the start of an injected turn. */
type AgentTurnRowNode = {
    kind: 'agent-turn';
    id: string;
    createdAt: number;
    flavor: string | null | undefined;
    /** Why an injected turn exists; the identity row marks it with the origin's icon. */
    origin?: string;
    traces?: { hidden: boolean; toolCount: number; totalTokens?: number; onToggle: () => void };
};

/**
 * A run of consecutive tool calls. Past a screen's worth of rows it scrolls
 * inside itself, so a long run never pushes the conversation out of view.
 */
type ToolRunRow = {
    kind: 'tool-run';
    id: string;
    createdAt: number;
    messages: Array<Extract<Message, { kind: 'tool-call' }>>;
    /** Only the running turn clips; history keeps its height so paging works. */
    clipped: boolean;
    /** A run in the open turn is live: it shows its latest call, not an ended summary. */
    live: boolean;
    /** False for an opened settled turn (and history without a turn anchor): every call is a row. */
    grouped: boolean;
};

type ChatRowNode = Message | TaskClusterMessage | TraceRow | TurnSummaryRow | ToolRunRow | AgentTurnRowNode;
type ChatRow = {
    node: ChatRowNode;
    /** The turn this row belongs to, when it is a reply; used to place the turn chrome. */
    turnId?: string;
};

const isIOS = Platform.OS === 'ios';

/** How many calls a capped run shows before folding the rest behind a control. */
const TOOL_RUN_VISIBLE = 8;

/**
 * How long the newest turn must be quiet before it may close. Codex ends a
 * model task between tool rounds, not the whole user turn, and the session's
 * thinking flag drops for that gap; a short settle window keeps those pauses
 * from drawing Completed in the middle of a running turn.
 */
const TURN_END_GRACE_MS = 2_500;

/** A `running` tool this quiet after the turn stops is a missed end, not work. */
const TURN_STALE_TOOL_MS = 30_000;

/** A turn-end followed only by late content settles after this long. */
const TURN_MARKER_STALE_MS = 60_000;

/**
 * The run's rows, in reading order: the data is newest first, so the newest
 * call ends at the bottom, where the reader is. A run longer than a screenful
 * clips to its newest calls and folds the rest behind one line — the
 * conversation itself still owns the vertical gesture, which a nested
 * scroll view inside the list would take away.
 */
const ToolRun = React.memo(function ToolRun(props: {
    messages: Array<Extract<Message, { kind: 'tool-call' }>>;
    metadata: Metadata | null;
    sessionId: string;
    clipped: boolean;
    live: boolean;
    grouped: boolean;
}) {
    const { theme } = useUnistyles();
    const [expanded, setExpanded] = React.useState(false);
    const ordered = React.useMemo(() => [...props.messages].reverse(), [props.messages]);
    /**
     * Structured grouped semantics:
     * - a live grouped run is its latest call, one line;
     * - an ended grouped run of more than one call is its summary, one line;
     * - an opened settled turn (and history without a turn anchor) is not
     *   grouped, so every call remains a row of its own.
     */
    const summary = React.useMemo(() => {
        if (!props.grouped || props.live || props.messages.length < 2) return null;
        const { kinds, rest } = toolSectionKinds(ordered.map((message) => message.tool.name));
        const kindLabel = (name: string) => {
            const key = toolSectionVerbKey(name);
            return key ? t(key) : name;
        };
        const parts = kinds.map(({ name, count }) => count > 1 ? `${kindLabel(name)} ${count}` : kindLabel(name));
        if (rest > 0) parts.push(t('session.toolSectionMore', { count: rest }));
        const duration = formatToolSectionDuration(toolSectionDurationMs(ordered.map((message) => ({
            createdAt: message.createdAt,
            startedAt: message.tool.startedAt,
            completedAt: message.tool.completedAt,
        }))));
        if (duration) parts.push(duration);
        return parts.length > 0 ? parts.join(' · ') : null;
    }, [ordered, props.grouped, props.live, props.messages.length]);
    const collapsedToLatest = props.grouped && props.live;
    const visible = summary !== null
        ? []
        : collapsedToLatest
            ? ordered.slice(-1)
            : props.clipped && !expanded ? ordered.slice(-TOOL_RUN_VISIBLE) : ordered;
    const earlier = summary !== null || collapsedToLatest ? 0 : ordered.length - visible.length;

    return (
        <View testID="tool-run">
            {summary !== null && (
                <View testID="tool-section-summary" style={styles.toolSectionSummary}>
                    <View style={styles.toolSectionSummaryIcon}>
                        <Ionicons name="flash-outline" size={13} color={theme.colors.textSecondary} />
                    </View>
                    <Text style={styles.toolSectionSummaryText} numberOfLines={1}>{summary}</Text>
                </View>
            )}
            {earlier > 0 ? (
                <Pressable
                    testID="tool-run-expand"
                    onPress={() => setExpanded(true)}
                    hitSlop={6}
                    style={styles.toolRunExpand}
                    accessibilityRole="button"
                >
                    <Text style={styles.toolRunExpandLabel}>
                        {t('session.earlierToolCalls', { count: earlier })}
                    </Text>
                </Pressable>
            ) : expanded && ordered.length > TOOL_RUN_VISIBLE ? (
                <Pressable
                    testID="tool-run-collapse"
                    onPress={() => setExpanded(false)}
                    hitSlop={6}
                    style={styles.toolRunExpand}
                    accessibilityRole="button"
                >
                    <Text style={styles.toolRunExpandLabel}>{t('session.showLess')}</Text>
                </Pressable>
            ) : null}
            {visible.map((message) => (
                <MessageView
                    key={message.id}
                    message={message}
                    metadata={props.metadata}
                    sessionId={props.sessionId}
                />
            ))}
        </View>
    );
});

/**
 * Turn chrome placement. The trace control rides the turn's first visible
 * agent-owned row: the oldest reply that survives folding (usually the first
 * assistant prose, or the first tool row once traces are open). Rows are
 * stored newest-first for the inverted list, so that row is the last matching
 * row in that array, and the chrome is inserted just after it.
 */
const isAgentOwnedRow = (node: ChatRowNode): boolean => {
    if (node.kind === 'agent-text') return !node.isThinking && node.text.trim().length > 0;
    return node.kind === 'tool-call' || node.kind === 'tool-run' || node.kind === 'task-cluster';
};

/** Tool calls a turn made: tool rows plus the calls collapsed into task cards. */
const countTurnTools = (replies: ChatRowNode[]): number =>
    replies.reduce((count, node) => {
        if (node.kind === 'tool-call') return count + 1;
        if (node.kind === 'task-cluster') {
            return count + Math.max(1, node.tasks.length + node.collapsedCount);
        }
        return count;
    }, 0);

const ListHeader = React.memo((props: { topExtra?: number }) => {
    const headerHeight = useHeaderHeight();
    const safeArea = useSafeAreaInsets();
    return <View style={{ flexDirection: 'row', alignItems: 'center', height: headerHeight + safeArea.top + 32 + (props.topExtra ?? 0) }} />;
});

const ListFooter = React.memo((props: { controlledByUser: boolean }) => {
    return <ChatFooter controlledByUser={props.controlledByUser} />;
});

/** Shown at the visual top of the inverted list while older messages are loading. */
const OlderMessagesLoader = React.memo(() => {
    const { theme } = useUnistyles();
    return (
        <View style={{ paddingVertical: 16, alignItems: 'center' }}>
            <ActivityIndicator size="small" color={theme.colors.textSecondary} />
        </View>
    );
});

/**
 * Prompts the harness has accepted but not yet turned into their own turn, in the order it
 * will take them. They stay ordinary message bubbles, styled as queued (no separate label or
 * count): the harness's own prompt-state is what decides when a send joins the queue and when
 * it starts, so the reader sees their words waiting rather than a detached summary.
 */
const QueuedPrompts = React.memo((props: {
    messages: Message[];
    metadata: Metadata | null;
    sessionId: string;
}) => {
    if (props.messages.length === 0) return null;
    return (
        <View style={styles.queuedPrompts} testID="queued-prompts">
            {props.messages.map((message) => message.kind === 'user-text' ? (
                <MessageView
                    key={message.id}
                    message={message}
                    metadata={props.metadata}
                    sessionId={props.sessionId}
                    queued
                />
            ) : null)}
        </View>
    );
});

/** Retry / Load more at the visual top when auto-paging stopped. */
const OlderPagingFooter = React.memo((props: { error: string | null; onPress: () => void }) => {
    return (
        <View style={styles.olderPaging}>
            <Pressable testID="older-paging" onPress={props.onPress} style={styles.olderPagingButton}>
                <Text style={styles.olderPagingLabel}>
                    {props.error ? t('common.retry') : t('session.loadOlder')}
                </Text>
            </Pressable>
        </View>
    );
});

/** Shown at the visual bottom of the inverted list while a fetchMessages call is in flight. */
const NewerMessagesLoader = React.memo(() => {
    const { theme } = useUnistyles();
    return (
        <View style={{ paddingBottom: 8, paddingTop: 4, alignItems: 'center' }}>
            <ActivityIndicator size="small" color={theme.colors.textSecondary} />
        </View>
    );
});

export const ChatList = React.memo((props: {
    session: Session;
    onScrollOffset?: (offset: number) => void;
    topExtra?: number;
    /** The composer's selected model; a failure card offers Switch when it differs. */
    modelMode?: { key: string; name: string } | null;
    /** Test/owner overrides for failure-card actions; defaults act on this session. */
    onFailureRetry?: (failure: FailureActionContext) => void | Promise<void>;
    onFailureSwitch?: (failure: FailureActionContext) => void | Promise<void>;
    onFailureNewChat?: (failure: FailureActionContext) => void | Promise<void>;
}) => {
    const { messages, hasOlderMessages, isLoadingOlder, isFetching, olderError, olderPaused } = useSessionMessages(props.session.id);
    // The durable session state can still say thinking while the machine is replacing the
    // process. The runtime status knows that period; a transcript must not draw a live turn from
    // the old process's flag while it is restarting.
    const status = useSessionStatus(props.session);
    const router = useRouter();
    const failureSwitchTarget = React.useMemo(
        () => failureSwitchTargetForSession({ metadata: props.session.metadata }, props.modelMode),
        [props.session.metadata, props.modelMode],
    );
    const resendFailurePrompt = React.useCallback(async (
        prompt: FailureActionContext['prompt'],
        resolution?: { messageId: string; action: 'retried' | 'switched'; model?: string },
    ) => {
        if (!prompt) return;
        // Legacy session protocol has no retryFailedTurn/switchAndContinue RPC: both actions send
        // the failed turn's opening prompt again, with its attachments, using the session's
        // current composer model. A switch therefore has to happen before the prompt is sent.
        // The CLI records the failure-card action into shared session metadata so other devices
        // show the same Retried / Switched resolution.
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
        if (props.onFailureRetry) {
            await props.onFailureRetry(failure);
            return;
        }
        const messageId = failure.resolutionId ?? failure.messageId;
        // Prefer the session's retry RPC (continues the failed turn without a second user
        // bubble); older machines fall back to resending the opening prompt.
        const retried = await retryFailedTurn(
            (sessionId, method, params) => sync.sessionRpc<unknown, unknown>(sessionId, method, params),
            props.session.id,
            messageId,
        );
        if (retried) return;
        await resendFailurePrompt(failure.prompt, { messageId, action: 'retried' });
    }, [props.onFailureRetry, props.session.id, resendFailurePrompt]);
    const switchFailure = React.useCallback(async (failure: FailureActionContext) => {
        if (props.onFailureSwitch) {
            await props.onFailureSwitch(failure);
            return;
        }
        const messageId = failure.resolutionId ?? failure.messageId;
        const target = failure.switchTarget;
        // Prefer the session's switch RPC: it changes the CLI's current model and continues the
        // original turn without another user bubble. Older machines fall back to resending the
        // prompt with the current composer model and a shared resolution hint.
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
    }, [props.onFailureSwitch, props.session.id, resendFailurePrompt]);
    const newChatFailure = React.useCallback(async (failure: FailureActionContext) => {
        if (props.onFailureNewChat) {
            await props.onFailureNewChat(failure);
            return;
        }
        const messageId = failure.resolutionId ?? failure.messageId;
        // New chat leaves this session, so the action never sends a prompt there. Tell the
        // session process directly so other devices see the card as Handled.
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
    }, [props.onFailureNewChat, props.session.id, props.session.metadata, router]);
    return (
        <ChatListInternal
            metadata={props.session.metadata}
            sessionId={props.session.id}
            messages={messages}
            hasOlderMessages={hasOlderMessages}
            isLoadingOlder={isLoadingOlder}
            isFetching={isFetching}
            olderError={olderError}
            olderPaused={olderPaused}
            tasks={props.session.tasks}
            controlledByUser={props.session.agentState?.controlledByUser || false}
            working={status.state === 'working'}
            onScrollOffset={props.onScrollOffset}
            topExtra={props.topExtra}
            onFailureRetry={retryFailure}
            onFailureSwitch={switchFailure}
            onFailureNewChat={newChatFailure}
            failureSwitchTarget={failureSwitchTarget}
        />
    );
});

const ChatListInternal = React.memo((props: {
    metadata: Metadata | null,
    sessionId: string,
    messages: Message[],
    hasOlderMessages: boolean,
    isLoadingOlder: boolean,
    isFetching: boolean,
    olderError: string | null,
    olderPaused: boolean,
    tasks: Session['tasks'],
    controlledByUser: boolean,
    working: boolean,
    onScrollOffset?: (offset: number) => void,
    topExtra?: number,
    onFailureRetry?: (failure: FailureActionContext) => void | Promise<void>,
    onFailureSwitch?: (failure: FailureActionContext) => void | Promise<void>,
    onFailureNewChat?: (failure: FailureActionContext) => void | Promise<void>,
    failureSwitchTarget?: ReturnType<typeof failureSwitchTargetForSession>,
}) => {
    useChatFrameProbe(props.sessionId);
    const groupToolCalls = useLocalSetting('groupToolCalls');
    const { theme } = useUnistyles();
    const composerInset = React.useContext(ComposerInsetContext);
    const flatListRef = useRef<FlatList<ChatRow>>(null);
    /** The last reported scroll offset, used to hold a disclosure in place. */
    const scrollOffsetRef = useRef(0);
    const pendingDisclosureAnchorRef = useRef<{ node: unknown; top: number } | null>(null);
    /**
     * Settled turns whose traces the reader chose to show. Settled turns hide
     * their tool rows by default, as desktop does; this set is the exception.
     * It is view state: leaving the conversation forgets it.
     */
    const [shownTurns, setShownTurns] = React.useState<Set<string>>(() => new Set());
    /** Re-evaluate a quiet newest turn once its settle window has passed. */
    const [settleTick, setSettleTick] = React.useState(0);
    React.useEffect(() => {
        const newest = props.messages[0];
        if (!newest) return;
        const wait = TURN_END_GRACE_MS - (Date.now() - newest.createdAt);
        if (wait <= 0) return;
        const timer = setTimeout(() => setSettleTick((tick) => tick + 1), wait + 50);
        return () => clearTimeout(timer);
    }, [props.messages[0]?.id, props.messages[0]?.createdAt]);
    /**
     * Whether the conversation follows new messages.
     *
     * Staying at the newest row is only desirable while the reader is actually at the bottom.
     * A running turn appends a tool row every few seconds; scrolling up to read them used to be
     * undone by the next append, because "near the bottom" was a distance rather than a choice.
     * The reader now takes over the moment they drag, and gets the follow back by returning to
     * the bottom (release or momentum end within a few points of it).
     */
    const followNewestRef = useRef(true);
    const [awayFromLatest, setAwayFromLatest] = React.useState(false);
    const holdDisclosurePlace = React.useCallback<DisclosureAnchor>((node, top) => {
        pendingDisclosureAnchorRef.current = { node, top };
        // A disclosure the reader opened or folded is their place in the
        // transcript, not a request to follow the newest row again.
        followNewestRef.current = false;
    }, []);
    const prevMessagesLengthRef = useRef(props.messages.length);
    /**
     * Whether the keyboard is up. A new message triggers a scroll to the newest row; doing that
     * while a third-party keyboard (or its voice input) owns the screen fights it for the gesture
     * and can dismiss it. The list follows the conversation again once the keyboard is gone.
     */
    const keyboardVisible = useRef(false);
    React.useEffect(() => {
        const show = Keyboard.addListener('keyboardWillShow', () => { keyboardVisible.current = true; });
        const hide = Keyboard.addListener('keyboardWillHide', () => { keyboardVisible.current = false; });
        return () => { show.remove(); hide.remove(); };
    }, []);

    const clusterOptions: ClusterOptions | undefined = useMemo(() => {
        if (!props.tasks || props.tasks.length === 0) return undefined;
        const m = new Map<string, string>();
        for (const t of props.tasks) {
            if (t.content) m.set(t.id, t.content);
        }
        return m.size > 0 ? { taskContentMap: m } : undefined;
    }, [props.tasks]);

    /**
     * Rows newest first: the messages, the tool rows the reader folded away,
     * and one closing line per settled turn. A turn runs from its prompt to
     * the message just before the next prompt; its summary sits where that
     * turn's newest reply did, which is how history keeps one per turn rather
     * than deriving only the latest from the list header.
     */
    const view = useMemo<{
        rows: ChatRow[];
        liveTurn: { startedAt: number; label: string } | null;
        queuedPromptIds: Set<string>;
        queuedPrompts: Message[];
        failurePrompts: Map<string, Extract<Message, { kind: 'user-text' }> | null>;
    }>(() => {
        const clustered = computeMessageClusters(props.messages, clusterOptions);

        const isReadyNode = (node: ChatRowNode): boolean =>
            node.kind === 'agent-event' && node.event.type === 'ready';
        /** A delegated-agent spawn is a conversation entry, not a trace row to fold away. */
        const isDelegatedAgentSpawn = (node: ChatRowNode): boolean =>
            node.kind === 'tool-call' && node.tool?.name === 'create_agent';
        const rawUserIndices = clustered
            .map((node, index) => (node.kind === 'user-text' ? index : -1))
            .filter((index) => index >= 0);
        /**
         * The protocol now says what the send-time flag could only guess: a prompt is `steer`
         * when the harness injected it into the running turn, and `pending`/`queue` until a
         * turn-start names it as the next turn's opener. The old `steering` flag remains for
         * older producers, but is only trusted while a turn is actually open.
         */
        const hasReadyMarkers = clustered.some(isReadyNode);
        // The classification lives with the message log, not in this component: the same
        // prompt-state/turn-start events are what every device and every cache restore sees.
        const turnState = deriveTurnState(props.messages);
        const steeringIds = new Set<string>();
        const pendingIds = new Set<string>();
        const classifyUser = (node: Extract<ChatRowNode, { kind: 'user-text' }>, turnOpen: boolean) =>
            turnState.dispositionFor(node, turnOpen);
        if (hasReadyMarkers) {
            let turnOpen = false;
            for (let i = clustered.length - 1; i >= 0; i--) {
                const node = clustered[i];
                if (isReadyNode(node)) {
                    turnOpen = false;
                    continue;
                }
                if (node.kind !== 'user-text') continue;
                const role = classifyUser(node, turnOpen);
                if (role === 'steer') {
                    steeringIds.add(node.id);
                    continue;
                }
                if (role === 'pending') {
                    pendingIds.add(node.id);
                    continue;
                }
                turnOpen = true;
            }
        } else {
            // Without a durable ready boundary there is no proof any turn has closed, so a
            // steered prompt is trusted as an injection into the open transcript.
            for (const index of rawUserIndices) {
                const node = clustered[index];
                if (node.kind !== 'user-text') continue;
                const role = classifyUser(node, true);
                if (role === 'steer') steeringIds.add(node.id);
                if (role === 'pending') pendingIds.add(node.id);
            }
        }
        /** Waiting prompts, oldest first: the order the agent will take them. */
        const queuedPrompts = clustered
            .filter((node): node is Extract<ChatRowNode, { kind: 'user-text' }> =>
                node.kind === 'user-text' && pendingIds.has(node.id))
            .reverse();
        /** Prompts that open a turn, newest first. Queued and steered prompts do not. */
        const userIndices = rawUserIndices.filter((index) => {
            const node = clustered[index];
            return node.kind === 'user-text'
                && !steeringIds.has(node.id)
                && !pendingIds.has(node.id);
        });

        const promptIndexById = new Map<string, number>();
        for (const index of rawUserIndices) {
            const node = clustered[index];
            if (node.kind !== 'user-text') continue;
            promptIndexById.set(node.id, index);
            if (node.localId) promptIndexById.set(node.localId, index);
        }
        const turnStartIndices = clustered
            .map((node, index) => (node.kind === 'agent-event' && node.event.type === 'turn-start' ? index : -1))
            .filter((index) => index >= 0);
        /**
         * A promptless turn-start can be a real turn the user did not type — a tool round, a cron
         * continuation, a background-task wake-up. It is drawn separately, but only when no user
         * prompt owns it: a normal App message often has a turn-start without `prompt`, and that
         * start belongs to the message. The nearest older prompt owns the start when no other
         * turn-start sits between them; a later internal start has the original one in between.
         * Oldest first, so the original start claims its prompt before a later round.
         */
        const claimedUserIndices = new Set<number>();
        const independentTurnStarts: number[] = [];
        for (const turnStartIndex of [...turnStartIndices].sort((a, b) => b - a)) {
            const node = clustered[turnStartIndex];
            const prompt = node.kind === 'agent-event' && node.event.type === 'turn-start'
                ? node.event.prompt
                : undefined;
            let opener = prompt !== undefined ? promptIndexById.get(prompt) : undefined;
            if (opener === undefined) {
                opener = userIndices.find((userIndex) =>
                    userIndex > turnStartIndex
                    && !turnStartIndices.some((other) => other > turnStartIndex && other < userIndex));
            }
            if (opener !== undefined && !claimedUserIndices.has(opener)) {
                claimedUserIndices.add(opener);
                continue;
            }
            independentTurnStarts.push(turnStartIndex);
        }
        const anchorIndices = [...userIndices, ...independentTurnStarts].sort((a, b) => a - b);
        /**
         * A loaded window can start mid-turn: older tool entries have no prompt
         * anchor above them because the prompt fell outside the page. Give that
         * tail a synthetic anchor at the end so its turn-end marker still folds
         * and reports the work, with the last step standing when no answer was
         * loaded. It is intentionally not a user prompt: no bubble is drawn.
         */
        const ORPHAN_TURN_ID = 'orphan-turn';
        if (clustered.length > 0 && (anchorIndices.length === 0 || anchorIndices[anchorIndices.length - 1] < clustered.length - 1)) {
            anchorIndices.push(clustered.length);
        }
        /** The origin a turn's identity row marks: an injected start, or a peer/cron user turn. */
        const anchorOriginOf = (node: ChatRowNode | undefined): string | undefined => {
            if (!node) return undefined;
            if (node.kind === 'agent-event' && node.event.type === 'turn-start') {
                return node.event.origin;
            }
            if (node.kind === 'user-text') {
                return node.meta?.origin === 'auto-continuation' ? 'cron' : node.meta?.origin;
            }
            return undefined;
        };
        const anchorKeyOf = (node: ChatRowNode | undefined, index: number): string => {
            if (!node || index === clustered.length) return ORPHAN_TURN_ID;
            if (node.kind === 'user-text') return node.id;
            if (node.kind === 'agent-event' && node.event.type === 'turn-start') {
                return node.event.turn || node.id;
            }
            return `anchor-${index}`;
        };
        const turnForIndex = (index: number): { id: string } | undefined => {
            const owner = anchorIndices.find((anchorIndex) => anchorIndex >= index);
            if (owner === undefined) return undefined;
            return { id: anchorKeyOf(clustered[owner], owner) };
        };

        const settledTurnIds = new Set<string>();
        const toggleTraces = (userId: string) => {
            setShownTurns((previous) => {
                const next = new Set(previous);
                if (next.has(userId)) {
                    next.delete(userId);
                } else {
                    next.add(userId);
                }
                return next;
            });
        };

        const summariesBefore = new Map<number, TurnSummaryRow>();
        const hiddenWorkIds = new Set<string>();
        /**
         * The identity row and/or trace control each turn carries, inserted
         * after the rows are built so it can ride the first visible agent row
         * (see the insertion pass below).
         */
        type TurnChrome = {
            anchorIndex: number;
            anchorId: string;
            header?: AgentTurnRowNode;
            trace?: TraceRow;
            /** iOS closed: place the trace directly above the final answer/last step anchor. */
            traceAfterId?: string;
        };
        const chromeByTurn = new Map<string, TurnChrome>();
        const failurePrompts = new Map<string, Extract<Message, { kind: 'user-text' }> | null>();
        /**
         * A finished turn with work but no final answer keeps its last step
         * standing for it (the upstream fold's last-step anchor). Earlier
         * tools still fold; the retained step is excluded from the fold.
         */
        const retainedStepByTurn = new Map<string, string>();
        for (const anchorIndex of anchorIndices) {
            const anchor = clustered[anchorIndex];
            const isOrphanAnchor = anchorIndex === clustered.length;
            const isUserAnchor = anchor?.kind === 'user-text';
            const isTurnStartAnchor = anchor?.kind === 'agent-event' && anchor.event.type === 'turn-start';
            if (!isOrphanAnchor && !isUserAnchor && !isTurnStartAnchor) continue;
            const newerAnchorIndex = anchorIndices.filter((index) => index < anchorIndex).pop();
            const start = newerAnchorIndex === undefined ? 0 : newerAnchorIndex + 1;
            if (start > anchorIndex - 1) continue; // the turn has no reply yet
            const replies = clustered.slice(start, anchorIndex);
            for (const reply of replies) {
                if (reply.kind === 'agent-event'
                    && reply.event.type === 'message'
                    && isFailureMessageText(reply.event.message)) {
                    failurePrompts.set(reply.id, isUserAnchor && anchor?.kind === 'user-text' ? anchor : null);
                }
            }
            const newestReply = replies[0];
            // Only a turn-end that is still the newest message closes the
            // turn. Codex ends a model task between tool rounds; a later tool
            // message means the user's turn is still running, and finding any
            // earlier marker here was what drew Completed mid-turn.
            const end = newestReply !== undefined && isReadyNode(newestReply)
                ? newestReply
                : undefined;
            const sawMarker = replies.some(isReadyNode);
            const runningTool = replies.some(
                (node) => node.kind === 'tool-call' && node.tool?.state === 'running',
            );
            const pendingApproval = replies.some(
                (node) => node.kind === 'tool-call' && node.tool?.permission?.status === 'pending',
            );
            const quietFor = newestReply === undefined
                ? Number.POSITIVE_INFINITY
                : Date.now() - newestReply.createdAt;
            /**
             * A turn the protocol has named (a turn-start for this prompt, or a turn-start
             * anchor) is open until a durable turn-end arrives. The quiet/thinking fallback is
             * for producers that never wrote markers; applying it to a named turn made a
             * background turn look Completed the moment its chat was opened — the App's presence
             * flag for a session it was not watching is false, and a long model/tool silence is
             * routine. While the owner is online, marker absence is "still running", not "done".
             */
            // Claude emits a promptless turn-start for an App message; it still owns the nearest
            // user prompt. Without this, a normal turn had no protocol id here and fell through
            // to the quiet/thinking fallback — the false Completed this fixes.
            const ownTurnStart = replies.find((node) =>
                node.kind === 'agent-event'
                && node.event.type === 'turn-start'
                && (node.event.prompt === undefined
                    || (isUserAnchor && anchor?.kind === 'user-text'
                        && (node.event.prompt === anchor.id || node.event.prompt === anchor.localId))));
            const turnId = isUserAnchor && anchor?.kind === 'user-text'
                ? (anchor.meta?.turn
                    ?? (anchor.localId ? turnState.turnByPrompt.get(anchor.localId) : undefined)
                    ?? turnState.turnByPrompt.get(anchor.id)
                    ?? (ownTurnStart?.kind === 'agent-event' && ownTurnStart.event.type === 'turn-start'
                        ? ownTurnStart.event.turn
                        : undefined))
                : (isTurnStartAnchor && anchor?.kind === 'agent-event' && anchor.event.type === 'turn-start'
                    ? anchor.event.turn
                    : undefined);
            const protocolOpen = turnId !== undefined
                && end === undefined
                && !sawMarker
                && !turnState.turnEndReasons.has(turnId);
            // A newest turn-end settles even if the thinking flag lags; with
            // no marker, the turn must be quiet, idle and not waiting on a
            // permission before it can close. Background work is deliberately
            // not part of this: it is not this turn. Its completion notification
            // opens its own turn, so holding this one open would move the
            // closing line every time a task finishes.
            const settled = !pendingApproval
                && (newerAnchorIndex !== undefined
                || (protocolOpen
                    // A protocol-opened turn is closed only by its durable end. The quiet
                    // fallback below exists for producers that wrote no markers; applying it here
                    // was the false Completed. Presence is not a substitute: a session this
                    // device was not watching has no fresh flag either.
                    ? false
                    : (!pendingApproval
                        && (end !== undefined
                        // A durable turn-end can arrive between a model task and the tool it
                        // asked for (Codex does this). It is not the user's turn ending while a
                        // tool is still running or the agent is still thinking — otherwise the
                        // conversation says Completed as the tool output is still coming.
                        // A durable end closes the turn, period. A tool row still running
                        // belongs to background activity (the rail and its icons), not to this
                        // turn; waiting for it is what left a finished turn on "Calling tools".
                        ? quietFor >= TURN_END_GRACE_MS
                        : sawMarker
                            // A task-end with content after it is Codex still
                            // between tool rounds; only a long silent tail or
                            // a real newest turn-end closes the user turn.
                            ? quietFor >= TURN_MARKER_STALE_MS
                                && !props.working
                                && !runningTool
                            // No durable end in this turn's replies. Do not infer completion
                            // from a short lull between tool rounds; only a long silence can
                            // close it, and a real turn-end never waits for this branch.
                            : quietFor >= TURN_MARKER_STALE_MS
                                && !props.working
                                && (!runningTool || quietFor >= TURN_STALE_TOOL_MS)))));
            const anchorId = anchorKeyOf(anchor, anchorIndex);
            if (settled) {
                settledTurnIds.add(anchorId);
            }
            const origin = anchorOriginOf(anchor);
            /** The first prompt injected into this turn; its time is when steering happened. */
            const steeredPrompt = replies
                .filter((node): node is Extract<ChatRowNode, { kind: 'user-text' }> =>
                    node.kind === 'user-text'
                    && (node.meta?.delivery === 'steer'
                        || node.meta?.steering === true
                        || steeringIds.has(node.id)))
                .reduce<Extract<ChatRowNode, { kind: 'user-text' }> | null>(
                    (first, node) => first === null || node.createdAt < first.createdAt ? node : first,
                    null,
                );
            const steered = isUserAnchor && anchor?.kind === 'user-text' && (steeredPrompt !== null || (() => {
                const turn = anchor.meta?.turn
                    ?? turnState.turnByPrompt.get(anchor.localId ?? '')
                    ?? turnState.turnByPrompt.get(anchor.id);
                return turn !== undefined && turnState.turnEndReasons.get(turn) === 'steering';
            })());
            const toolWork = replies.some(
                (node) => node.kind === 'tool-call' || node.kind === 'task-cluster',
            );
            const toolCount = countTurnTools(replies);
            const visibleAgentTexts = replies.filter((node): node is Extract<ChatRowNode, { kind: 'agent-text' }> =>
                node.kind === 'agent-text' && !node.isThinking && node.text.trim().length > 0);
            const finalText = visibleAgentTexts[0];
            /**
             * The official clients differ here on purpose: iOS folds
             * intermediate assistant prose behind the turn's trace control,
             * while Desktop keeps every reply the agent wrote. Our iOS lane
             * follows iOS; Web/Desktop follow Desktop.
             */
            const foldsIntermediateAgentText = isIOS && visibleAgentTexts.length > 1;
            const hasTraces = toolWork || foldsIntermediateAgentText;
            if (settled && hasTraces && finalText === undefined) {
                // replies are newest-first: the first tool/task node is the
                // turn's last step, which stands in for the missing answer.
                const lastStep = replies.find((node) =>
                    node.kind === 'tool-call' || node.kind === 'task-cluster');
                if (lastStep) retainedStepByTurn.set(anchorId, lastStep.id);
            }
            const traces = settled && hasTraces
                ? { hidden: !shownTurns.has(anchorId), toolCount, onToggle: () => toggleTraces(anchorId) }
                : undefined;
            /**
             * Turn-end usage rollup for the trace control's token stat. The
             * ready event carries it; prefer the boundary named for this turn,
             * then fall back to any ready row that reported usage.
             */
            const readyWithUsage = replies.find((node) =>
                node.kind === 'agent-event'
                && node.event.type === 'ready'
                && node.usage !== undefined
                && (turnId === undefined || node.meta?.turn === turnId))
                ?? replies.find((node) =>
                    node.kind === 'agent-event'
                    && node.event.type === 'ready'
                    && node.usage !== undefined);
            const totalTokens = readyWithUsage?.kind === 'agent-event'
                ? usageTotalTokens(readyWithUsage.usage)
                : 0;
            const desktopTraces = traces && totalTokens > 0
                ? { ...traces, totalTokens }
                : traces;
            const anchorCreatedAt = anchor?.createdAt ?? newestReply?.createdAt ?? Date.now();
            let header: AgentTurnRowNode | undefined;
            let trace: TraceRow | undefined;
            if (!isIOS) {
                // Desktop draws the harness identity and trace control on the
                // first visible agent row, not on a separate turn-start line.
                header = {
                    kind: 'agent-turn',
                    id: `agent-turn-${anchorId}`,
                    createdAt: anchorCreatedAt,
                    flavor: props.metadata?.flavor,
                    ...(origin ? { origin } : {}),
                    traces: desktopTraces,
                };
            } else if (origin) {
                // An injected turn keeps its origin line; the native design
                // draws no author row for a normal prompt.
                header = {
                    kind: 'agent-turn',
                    id: `agent-turn-${anchorId}`,
                    createdAt: anchorCreatedAt,
                    flavor: props.metadata?.flavor,
                    origin,
                    traces,
                };
            } else if (traces) {
                trace = {
                    kind: 'trace-toggle',
                    id: `trace-${anchorId}`,
                    createdAt: anchorCreatedAt,
                    ...traces,
                };
            }
            if (header || trace) {
                const traceAfterId = isIOS && trace?.hidden
                    ? (finalText?.id ?? retainedStepByTurn.get(anchorId))
                    : undefined;
                chromeByTurn.set(anchorId, {
                    anchorIndex,
                    anchorId,
                    ...(header ? { header } : {}),
                    ...(trace ? { trace } : {}),
                    ...(trace && traceAfterId ? { traceAfterId } : {}),
                });
            }
            if (!settled) continue;

            // The turn's own end boundary, not whatever ready arrived last: a later session
            // start writes a promptless ready whose time is unrelated to this turn, and using
            // it stretched an aborted turn's duration by minutes.
            const turnEndMarker = replies.find((node) =>
                node.kind === 'agent-event'
                && node.event.type === 'ready'
                && node.meta?.turnReason !== undefined
                && (turnId === undefined || node.meta?.turn === turnId))
                ?? replies.find((node) =>
                    node.kind === 'agent-event'
                    && node.event.type === 'ready'
                    && node.meta?.turnReason !== undefined);
            const settledAt = turnEndMarker?.createdAt ?? newestReply.createdAt;
            const reason = turnEndMarker?.kind === 'agent-event'
                ? turnEndMarker.meta?.turnReason
                : (turnId !== undefined ? turnState.turnEndReasons.get(turnId) : undefined);
            summariesBefore.set(start, {
                kind: 'turn-summary',
                id: `turn-summary-${anchorId}`,
                createdAt: anchorCreatedAt,
                ...(anchor ? { durationMs: Math.max(0, settledAt - anchor.createdAt) } : {}),
                ...(reason !== undefined ? { reason } : {}),
                ...(finalText !== undefined ? { copyText: finalText.text } : {}),
                steered,
                ...(steered && steeredPrompt !== null && anchor
                    ? { steeredAfterMs: Math.max(0, steeredPrompt.createdAt - anchor.createdAt) }
                    : {}),
            });

            if (!isIOS) continue;

            // iOS folds the turn's ephemeral work behind its trace control:
            // tool calls, task clusters and intermediate assistant prose
            // (all replies but the final answer). Desktop keeps the prose;
            // the iOS branch is the only one that reaches this pass.
            // File edits fold with that work too: this matches Desktop and
            // iOS's default grouped tool calls (only an ungrouped iOS mode
            // would leave a file_diff result standing on its own).
            const hidden: number[] = [];
            const retainedStepId = retainedStepByTurn.get(anchorId);
            for (let offset = 0; offset < replies.length; offset++) {
                const node = replies[offset];
                if (node.kind === 'agent-text') {
                    if (node.id !== finalText?.id) {
                        hidden.push(start + offset);
                    }
                    continue;
                }
                if (node.kind !== 'tool-call' && node.kind !== 'task-cluster') {
                    continue;
                }
                // The last step stays visible when the turn has no answer.
                if (node.id === retainedStepId) {
                    continue;
                }
                // Ungrouped iOS follows `tool.isResult`: file_diff/result steps (our
                // file-edit tools) stay standing after the turn folds. Grouped mode folds
                // them with their section, and Desktop keeps folding them as work.
                if (!groupToolCalls
                    && node.kind === 'tool-call'
                    && keepsClosedToolResult(node.tool.name)) {
                    continue;
                }
                // A question is asking, not reporting: it stays visible.
                // A question or a pending approval is asking, not reporting: it stays visible.
                if (node.kind === 'tool-call'
                    && (node.tool?.name === 'AskUserQuestion'
                        || node.tool?.name === 'request_user_input'
                        || node.tool?.name === 'ask_user_question'
                        || node.tool?.name === 'create_agent'
                        || node.tool?.permission?.status === 'pending')) {
                    continue;
                }
                hidden.push(start + offset);
            }
            if (hidden.length === 0) continue;
            for (const index of hidden) {
                const node = clustered[index];
                if (node) hiddenWorkIds.add(node.id);
            }
        }

        const ordered: ChatRow[] = [];
        const clippedToolIds = new Set<string>();
        clustered.forEach((node, index) => {
            // A turn's closing line sits below its newest reply; in the
            // newest-first array that means pushing it just before that reply.
            const summary = summariesBefore.get(index);
            if (summary) {
                ordered.push({ node: summary });
            }
            // The turn-end row is a boundary, not content. A reset streaming
            // message that has not received replacement text yet draws nothing.
            if (isReadyNode(node)) {
                return;
            }
            if (node.kind === 'agent-text' && !node.isThinking && node.text.length === 0) {
                return;
            }
            const turn = turnForIndex(index);
            const folded = turn !== undefined
                && settledTurnIds.has(turn.id)
                && !shownTurns.has(turn.id)
                && node.id !== retainedStepByTurn.get(turn.id)
                && !(node.kind === 'tool-call' && node.tool?.permission?.status === 'pending')
                && !isDelegatedAgentSpawn(node)
                && (isIOS ? hiddenWorkIds.has(node.id) : (node.kind === 'tool-call' || node.kind === 'task-cluster'));
            if (folded) {
                return;
            }
            if (node.kind === 'tool-call' && turn && !settledTurnIds.has(turn.id)) {
                clippedToolIds.add(node.id);
            }
            ordered.push({ node, ...(turn ? { turnId: turn.id } : {}) });
        });

        // Consecutive tool calls become one capped, internally scrolling run
        // unless the reader turned grouping off.
        const out: ChatRow[] = [];
        let run: ChatRow[] = [];
        /** Turns that already have a newer agent-owned row in the newest-first walk. */
        const newerAgentRowsByTurn = new Set<string>();
        const flush = () => {
            if (run.length === 0) return;
            if (run.length === 1) {
                out.push(run[0]);
            } else {
                const messages = run.map((row) =>
                    row.node as Extract<Message, { kind: 'tool-call' }>);
                const runTurnId = run[0].turnId;
                const grouped = runTurnId !== undefined
                    && !(settledTurnIds.has(runTurnId) && shownTurns.has(runTurnId));
                const hasRunningTool = messages.some((message) => message.tool.state === 'running');
                const live = grouped
                    && runTurnId !== undefined
                    && !settledTurnIds.has(runTurnId)
                    && (hasRunningTool || !newerAgentRowsByTurn.has(runTurnId));
                out.push({
                    node: {
                        kind: 'tool-run',
                        id: `tool-run-${messages[messages.length - 1].id}`,
                        createdAt: messages[0].createdAt,
                        messages,
                        clipped: messages.some((message) => clippedToolIds.has(message.id)),
                        live,
                        grouped,
                    },
                    turnId: runTurnId,
                });
            }
            run = [];
        };
        for (const row of ordered) {
            if (groupToolCalls && row.node.kind === 'tool-call') {
                run.push(row);
                continue;
            }
            flush();
            out.push(row);
            if (row.turnId && isAgentOwnedRow(row.node)) {
                newerAgentRowsByTurn.add(row.turnId);
            }
        }
        flush();

        let liveTurn: { startedAt: number; label: string } | null = null;
        const promptIndex = anchorIndices[0];
        const prompt = promptIndex === undefined ? undefined : clustered[promptIndex];
        if (prompt
            && (prompt.kind === 'user-text'
                || (prompt.kind === 'agent-event' && prompt.event.type === 'turn-start'))
            && !settledTurnIds.has(anchorKeyOf(prompt, promptIndex))) {
            const replies = clustered.slice(0, promptIndex);
            const runningTools = replies.flatMap((message) =>
                message.kind === 'tool-call' && message.tool?.state === 'running'
                    ? [{ name: message.tool.name, state: message.tool.state }]
                    : []);
            const runningTool = runningTools.length > 0;
            const livePhase = toolActivityLivePhase(runningTools);
            // The newest output decides what the model is doing: streamed text means it is
            // producing text; a completed tool call (or a thinking block) means the next step is
            // still being thought out. Earlier text in the same turn does not pin "Working" over
            // a later tool round or the next reasoning step.
            const newestOutput = replies.find((message) =>
                message.kind === 'tool-call' || message.kind === 'agent-text');
            liveTurn = {
                startedAt: prompt.createdAt,
                label: livePhase === 'question'
                    ? t('session.awaitingAnswer')
                    : livePhase === 'wait'
                        ? t('tools.activity.waiting')
                        : runningTool
                            ? t('session.callingTools')
                            : newestOutput?.kind === 'agent-text' && !newestOutput.isThinking
                                ? t('session.working')
                                : t('session.thinking'),
            };
        }

        const visibleRows = out.filter((row) =>
            !(row.node.kind === 'user-text' && pendingIds.has(row.node.id)));

        // The trace control and author identity ride the turn's first visible
        // agent-owned row. Rows are newest-first, so that row is the last
        // matching one in the array; placing chrome just after it puts the
        // chrome visually above it in the inverted list. If the turn has no
        // visible agent row (a folded tool-only turn), keep the chrome after
        // its anchor so the control remains reachable.
        const rowsWithChrome = [...visibleRows];
        for (const chrome of chromeByTurn.values()) {
            let targetIndex = -1;
            if (chrome.traceAfterId) {
                targetIndex = rowsWithChrome.findIndex((row) => row.node.id === chrome.traceAfterId);
            }
            if (targetIndex < 0) {
                for (let i = rowsWithChrome.length - 1; i >= 0; i--) {
                    const row = rowsWithChrome[i];
                    if (row.turnId === chrome.anchorId && isAgentOwnedRow(row.node)) {
                        targetIndex = i;
                        break;
                    }
                }
            }
            let insertAt = targetIndex >= 0 ? targetIndex + 1 : -1;
            if (insertAt < 0) {
                for (let i = rowsWithChrome.length - 1; i >= 0; i--) {
                    if (rowsWithChrome[i].turnId === chrome.anchorId) {
                        insertAt = i;
                        break;
                    }
                }
            }
            if (insertAt < 0) insertAt = rowsWithChrome.length;
            if (chrome.trace) {
                rowsWithChrome.splice(insertAt, 0, { node: chrome.trace });
                insertAt += 1;
            }
            if (chrome.header) {
                rowsWithChrome.splice(insertAt, 0, { node: chrome.header });
            }
        }

        // The prompt-state events name which sends are still waiting; a bare queue depth with
        // no matching message is not enough to draw a queued bubble of its own.
        return { rows: rowsWithChrome, liveTurn, queuedPromptIds: pendingIds, queuedPrompts, failurePrompts };
    }, [props.messages, clusterOptions, props.working, shownTurns, settleTick, groupToolCalls]);
    const rows = view.rows;
    const liveTurn = view.liveTurn;

    // Opening or folding traces changes the height of rows around the control
    // the reader tapped. Keep that control at the same screen position by
    // adjusting the inverted list offset once the new rows have laid out.
    // List cells settle a few frames after the state change, especially when
    // folding shrinks content back under the scroll offset, so watch until the
    // anchored row actually moves (or a bounded window passes).
    React.useEffect(() => {
        const pending = pendingDisclosureAnchorRef.current;
        if (!pending) return;
        let cancelled = false;
        let frame = 0;
        let attempts = 0;
        let corrections = 0;
        const expire = setTimeout(() => {
            if (pendingDisclosureAnchorRef.current === pending) {
                pendingDisclosureAnchorRef.current = null;
            }
        }, 1_200);
        const measure = () => {
            if (cancelled || pendingDisclosureAnchorRef.current !== pending) return;
            const node = pending.node as {
                measureInWindow?: (callback: (x: number, y: number, width: number, height: number) => void) => void;
                isConnected?: boolean;
            } | null;
            if (!node || typeof node.measureInWindow !== 'function'
                || (typeof node.isConnected === 'boolean' && !node.isConnected)) {
                pendingDisclosureAnchorRef.current = null;
                return;
            }
            node.measureInWindow((_x, y) => {
                if (cancelled || pendingDisclosureAnchorRef.current !== pending) return;
                if (!Number.isFinite(y)) {
                    pendingDisclosureAnchorRef.current = null;
                    return;
                }
                const delta = y - pending.top;
                if (Math.abs(delta) >= 0.5) {
                    if (corrections >= 4) {
                        pendingDisclosureAnchorRef.current = null;
                        return;
                    }
                    corrections += 1;
                    attempts = 0;
                    // Read the offset after the height change: the list may have
                    // clamped it when shrinking before this frame. In an inverted
                    // list increasing offset moves content down, so subtracting
                    // the measured move restores the anchored row. Re-measure
                    // after adjusting because cell heights can settle in stages.
                    const nextOffset = Math.max(0, scrollOffsetRef.current - delta);
                    scrollOffsetRef.current = nextOffset;
                    flatListRef.current?.scrollToOffset({ offset: nextOffset, animated: false });
                    frame = requestAnimationFrame(() => {
                        frame = requestAnimationFrame(measure);
                    });
                    return;
                }
                if (++attempts >= 30) {
                    pendingDisclosureAnchorRef.current = null;
                    return;
                }
                frame = requestAnimationFrame(measure);
            });
        };
        frame = requestAnimationFrame(measure);
        return () => {
            cancelled = true;
            clearTimeout(expire);
            cancelAnimationFrame(frame);
        };
    }, [rows]);

    const keyExtractor = useCallback((row: ChatRow) => row.node.id, []);
    const renderItem = useCallback(({ item: row }: { item: ChatRow }) => {
        const item = row.node;
        if (item.kind === 'turn-summary') {
            return (
                <TurnSummary durationMs={item.durationMs} steered={item.steered} steeredAfterMs={item.steeredAfterMs} reason={item.reason} copyText={item.copyText} />
            );
        }
        if (item.kind === 'trace-toggle') {
            return (
                <TraceToggle hidden={item.hidden} toolCount={item.toolCount} onToggle={item.onToggle} />
            );
        }
        if (item.kind === 'tool-run') {
            return (
                <ToolRun
                    messages={item.messages}
                    metadata={props.metadata}
                    sessionId={props.sessionId}
                    clipped={item.clipped}
                    live={item.live}
                    grouped={item.grouped}
                />
            );
        }
        if (item.kind === 'agent-turn') {
            return <AgentTurnRow flavor={item.flavor} createdAt={item.createdAt} origin={item.origin} traces={item.traces} />;
        }
        if (item.kind === 'task-cluster') {
            return (
                <View style={{ flexDirection: 'row', justifyContent: 'center' }}>
                    <View style={{ flexDirection: 'column', flexGrow: 1, flexBasis: 0, maxWidth: layout.maxWidth }}>
                        <View style={{ marginHorizontal: 8, marginBottom: 12 }}>
                            <TaskListView tasks={item.tasks} />
                        </View>
                    </View>
                </View>
            );
        }
        if (item.kind === 'agent-event'
            && item.event.type === 'message'
            && isFailureMessageText(item.event.message)) {
            const prompt = view.failurePrompts.get(item.id) ?? null;
            const switchTarget = props.failureSwitchTarget ?? null;
            const resolutionId = item.realId ?? item.id;
            const context: FailureActionContext = {
                sessionId: props.sessionId,
                messageId: item.id,
                resolutionId,
                prompt,
                ...(switchTarget ? { switchTarget } : {}),
            };
            // Typed failure metadata decides New chat vs Switch vs Retry. Switch
            // and Retry both need the turn's opening prompt, while New chat can
            // always open a fresh session.
            const actionKind = failureActionForMessage(item.event.message, item.event.failure, switchTarget);
            return (
                <MessageView
                    message={item}
                    metadata={props.metadata}
                    sessionId={props.sessionId}
                    failureResolutionId={resolutionId}
                    failureSwitchTarget={switchTarget}
                    failureAction={{
                        onRetry: actionKind === 'retry' && props.onFailureRetry
                            ? () => props.onFailureRetry!(context)
                            : undefined,
                        onSwitch: actionKind === 'switch' && props.onFailureSwitch
                            ? () => props.onFailureSwitch!(context)
                            : undefined,
                        onNewChat: actionKind === 'newChat' && props.onFailureNewChat
                            ? () => props.onFailureNewChat!(context)
                            : undefined,
                    }}
                />
            );
        }
        return <MessageView message={item} metadata={props.metadata} sessionId={props.sessionId} />;
    }, [props.metadata, props.sessionId, props.onFailureRetry, props.onFailureSwitch, props.onFailureNewChat, props.failureSwitchTarget, view.queuedPromptIds, view.failurePrompts]);

    const handleEndReached = useCallback(() => {
        if (props.hasOlderMessages && !props.isLoadingOlder && !props.olderPaused) {
            sync.fetchOlderMessages(props.sessionId);
        }
    }, [props.hasOlderMessages, props.isLoadingOlder, props.olderPaused, props.sessionId]);

    const handleLoadOlder = useCallback(() => {
        if (props.hasOlderMessages && !props.isLoadingOlder) {
            sync.fetchOlderMessages(props.sessionId, { force: true });
        }
    }, [props.hasOlderMessages, props.isLoadingOlder, props.sessionId]);

    // On macOS a short loaded window cannot scroll, so `onEndReached` never fires and
    // the transcript sits half empty until someone finds the Load older button. Pull
    // one older page when the content underfills the viewport, guarded by the exact
    // (message count, content height) that triggered it so an empty or failing page
    // cannot bounce the list through repeated renders.
    const [listMeasure, setListMeasure] = React.useState({ viewport: 0, content: 0 });
    const shortWindowAttemptRef = useRef<string | null>(null);
    useEffect(() => {
        if (Platform.OS !== 'macos') return;
        if (!props.hasOlderMessages || props.isLoadingOlder || props.olderPaused || props.olderError) {
            return;
        }
        if (listMeasure.viewport <= 0 || listMeasure.content <= 0) return;
        if (listMeasure.content > listMeasure.viewport + 48) return;
        const attempt = `${props.sessionId}:${props.messages.length}:${listMeasure.content}`;
        if (shortWindowAttemptRef.current === attempt) return;
        shortWindowAttemptRef.current = attempt;
        sync.fetchOlderMessages(props.sessionId);
    }, [
        props.hasOlderMessages,
        props.isLoadingOlder,
        props.olderPaused,
        props.olderError,
        props.messages.length,
        props.sessionId,
        listMeasure.viewport,
        listMeasure.content,
    ]);

    /**
     * How long the time stays out after the pull settles.
     *
     * Long enough to read a clock, short enough that it is gone by the time the reader is reading
     * the conversation again — the label is a peek, not a resident.
     */
    // In an inverted list offset 0 is the visual bottom. These few points are the whole
    // "at the bottom" band used to hand the follow back; anything looser keeps following
    // while the reader is reading the last screenful of a running turn.
    const BOTTOM_FOLLOW_SLOP = 24;
    // A drag takes the list over at once, before the first scroll event settles. Any scroll that
    // leaves the bottom band keeps it taken over — including a programmatic position change,
    // which is what cache hydration uses to reveal older rows.
    const handleScrollBeginDrag = useCallback(() => {
        followNewestRef.current = false;
        pendingDisclosureAnchorRef.current = null;
    }, []);
    const handleScroll = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
        const offset = event.nativeEvent.contentOffset.y;
        scrollOffsetRef.current = offset;
        const atBottom = offset <= BOTTOM_FOLLOW_SLOP;
        followNewestRef.current = atBottom;
        setAwayFromLatest((previous) => previous === !atBottom ? previous : !atBottom);
        props.onScrollOffset?.(offset);
    }, [props.onScrollOffset]);
    const resumeFollowIfAtBottom = useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
        if (event.nativeEvent.contentOffset.y <= BOTTOM_FOLLOW_SLOP) {
            followNewestRef.current = true;
            setAwayFromLatest(false);
        }
    }, []);
    const jumpToLatest = useCallback(() => {
        followNewestRef.current = true;
        setAwayFromLatest(false);
        flatListRef.current?.scrollToOffset({ offset: 0, animated: Platform.OS !== 'web' });
    }, []);

    // Follow new messages only while the reader has not taken the list over. Appends during a
    // running turn are frequent; an animated scroll on each one is what made them look like the
    // page was jumping. With the follow already at the bottom the offset needs no animation.
    useEffect(() => {
        const prev = prevMessagesLengthRef.current;
        const curr = props.messages.length;
        prevMessagesLengthRef.current = curr;
        if (curr > prev && followNewestRef.current && !keyboardVisible.current) {
            flatListRef.current?.scrollToOffset({ offset: 0, animated: false });
        }
    }, [rows]);



    // In an inverted FlatList:
    //   ListHeaderComponent → visual bottom (below newest message, above input)
    //   ListFooterComponent → visual top (above oldest message)
    // Memoize to prevent FlatList remounting the header on every render, which
    // would disrupt scroll position tracking.
    const listHeader = useMemo(() => (
        <>
            {props.isFetching && <NewerMessagesLoader />}
            {liveTurn && (
                <LiveTurnSummary startedAt={liveTurn.startedAt} label={liveTurn.label} />
            )}
            <QueuedPrompts
                messages={view.queuedPrompts}
                metadata={props.metadata}
                sessionId={props.sessionId}
            />
            <ListFooter controlledByUser={props.controlledByUser} />
            {/* The input floats over the end of the transcript; reserve its
                height so the newest row can rest above it. */}
            <View style={{ height: composerInset }} />
        </>
    ), [props.isFetching, props.controlledByUser, liveTurn, view.queuedPrompts, props.metadata, props.sessionId, composerInset]);

    const listFooter = useMemo(() => (
        props.isLoadingOlder
            ? <><OlderMessagesLoader /><ListHeader topExtra={props.topExtra} /></>
            // `hasOlderMessages` is the gate, not a pause: a conversation whose loaded page fits
            // the viewport has nothing to scroll, so `onEndReached` never fires and the history
            // behind it is unreachable without a control. The button is the visual top of the
            // inverted list, where older messages would appear.
            : (props.hasOlderMessages || props.olderError || props.olderPaused)
                ? <><OlderPagingFooter error={props.olderError} onPress={handleLoadOlder} /><ListHeader topExtra={props.topExtra} /></>
                : <ListHeader topExtra={props.topExtra} />
    ), [props.hasOlderMessages, props.isLoadingOlder, props.olderError, props.olderPaused, props.topExtra, handleLoadOlder]);

    return (
        <View style={styles.root}>
            <DisclosureAnchorContext.Provider value={holdDisclosurePlace}>
            <FlatList<ChatRow>
            ref={flatListRef}
            testID="chat-list"
            data={rows}
            inverted={true}
            // Desktop's transcript keeps 14px of the column edge outside its 16px row padding;
            // new iOS uses its own tighter native gutter.
            contentContainerStyle={(Platform.OS === 'web' || Platform.OS === 'macos') ? { paddingHorizontal: 14 } : undefined}
            keyExtractor={keyExtractor}
            // No maintainVisibleContentPosition here, deliberately. On an inverted list it defeats
            // windowing: it made the list mount far more cells than `windowSize` allows, and
            // opening a session spent ~1.3s building that extra window. An inverted list already
            // stays anchored at the newest message, and the effect below re-pins it explicitly,
            // so it was buying nothing.
            //
            // Measured on device when opening a ~2000 message session — cells actually mounted
            // fell from ~60 to 24 and the fill burst from ~1277ms to ~270ms.
            keyboardShouldPersistTaps="handled"
            keyboardDismissMode={Platform.OS === 'ios' ? 'interactive' : 'none'}
            renderItem={renderItem}
            onEndReached={handleEndReached}
            onEndReachedThreshold={0.3}
            onLayout={(event) => {
                const viewport = Math.round(event.nativeEvent.layout.height);
                setListMeasure((previous) => previous.viewport === viewport ? previous : { ...previous, viewport });
            }}
            onContentSizeChange={(_width, height) => {
                const content = Math.round(height);
                setListMeasure((previous) => previous.content === content ? previous : { ...previous, content });
            }}
            onScroll={handleScroll}
            onScrollBeginDrag={handleScrollBeginDrag}
            onScrollEndDrag={resumeFollowIfAtBottom}
            onMomentumScrollEnd={resumeFollowIfAtBottom}
            scrollEventThrottle={100}
            ListHeaderComponent={listHeader}
            ListFooterComponent={listFooter}
            // A busy session is thousands of messages and nothing here had ever been tuned, so
            // FlatList's defaults applied: 10 to start, 10 per batch, and a 21-viewport window —
            // neither the mount nor the per-batch reconcile proportional to what is on screen.
            // These bound it to roughly the visible area. (The cells themselves turned out to be
            // cheap to render — markdown parse and syntax tokenize measure ~0ms — so the cost was
            // the window's size, not any one cell.)
            initialNumToRender={8}
            maxToRenderPerBatch={8}
            // Mounting a cell is a Fabric subtree (message, markdown, meta row). Batching the
            // mounts over 100ms rather than 50 halves the number of list commits a fast scroll
            // produces. Measured on the 2,000-message Hermes lane: completeRoot 713→529/646ms,
            // createTask 470→409/418ms, frame p95 unchanged at 16.8–17.0ms.
            updateCellsBatchingPeriod={100}
            windowSize={7}
            />
            </DisclosureAnchorContext.Provider>
            {awayFromLatest && props.messages.length > 0 ? (
                <View pointerEvents="box-none" style={[styles.jumpLayer, { paddingBottom: composerInset + 12 }]}>
                    <Pressable
                        testID="jump-latest"
                        accessibilityRole="button"
                        accessibilityLabel={t('session.jumpToLatest')}
                        onPress={jumpToLatest}
                        style={({ pressed }) => [styles.jumpButton, pressed && styles.jumpButtonPressed]}
                    >
                        <Ionicons name="arrow-down-outline" size={16} color={theme.colors.text} />
                    </Pressable>
                </View>
            ) : null}
        </View>
    )
});

const styles = StyleSheet.create((theme) => ({
    root: {
        flex: 1,
    },
    jumpLayer: {
        position: 'absolute',
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        alignItems: 'center',
        justifyContent: 'flex-end',
    },
    jumpButton: {
        width: 32,
        height: 32,
        borderRadius: 16,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: theme.colors.surfaceHigh,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.divider,
        shadowColor: '#000',
        shadowOffset: { width: 0, height: 2 },
        shadowOpacity: 0.14,
        shadowRadius: 8,
        elevation: 4,
    },
    jumpButtonPressed: {
        opacity: 0.6,
    },
    olderPaging: {
        alignItems: 'center',
        paddingVertical: 12,
    },
    olderPagingButton: {
        paddingHorizontal: 14,
        paddingVertical: 8,
    },
    olderPagingLabel: {
        fontSize: 13,
        lineHeight: 18,
        color: theme.colors.textLink,
        ...Typography.ui('medium'),
    },
    queuedPrompts: {
        marginTop: 8,
        marginBottom: 4,
    },
    toolSectionSummary: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 10,
        minHeight: 28,
        paddingVertical: 4,
        marginLeft: 16,
        marginRight: (Platform.OS === 'web' || Platform.OS === 'macos') ? 50 : 16,
    },
    toolSectionSummaryIcon: {
        width: 20,
        height: 20,
        alignItems: 'center',
        justifyContent: 'center',
    },
    toolSectionSummaryText: {
        flex: 1,
        fontSize: 14,
        lineHeight: 20,
        color: theme.colors.textSecondary,
        ...Typography.ui('regular'),
    },
    toolRunExpand: {
        marginLeft: 16,
        marginRight: (Platform.OS === 'web' || Platform.OS === 'macos') ? 50 : 16,
        paddingVertical: 2,
    },
    toolRunExpandLabel: {
        fontSize: 13,
        lineHeight: 18,
        color: theme.colors.textSecondary,
        ...Typography.ui('medium'),
    },
}));
