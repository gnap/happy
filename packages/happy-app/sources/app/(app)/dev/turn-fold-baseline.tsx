import * as React from 'react';
import { Text, View } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';
import { useLocalSearchParams } from 'expo-router';
import { ChatList } from '@/components/ChatList';
import { useDemoMessages } from '@/hooks/useDemoMessages';
import type { Message } from '@/sync/typesMessage';
import type { Session } from '@/sync/storageTypes';

/**
 * Turn-fold rendering acceptance baseline.
 *
 * The turns below are the session-envelope equivalent of the upstream
 * `AgentTurnsTests` fixtures:
 *
 * - `settled`: a finished turn with tool calls, intermediate assistant prose and
 *   a final answer (upstream `testAFinishedTurnFoldsItsStepsBehindItsAnswer`).
 * - `tool-only`: a finished turn with no answer; the upstream fold keeps its last
 *   step instead of leaving only the prompt (`testAToolOnlyTurnKeepsItsLastStepAndItsFailure`).
 * - `running`: a turn still in progress; nothing may fold (`testARunningTurnAndAPlainAnswerAreLeftAlone`).
 * - `plain`: an answer with no tool work; it has no trace control.
 * - `context-failure`: an error whose context overflow maps to "New chat".
 * - `switch-failure`: another composer model turns a retryable failure into
 *   "Switch to <model> and continue".
 * - `anchor`: a tall transcript for holding the tapped trace control's place
 *   while a turn opens and folds.
 * - `configuration`: durable mode-change notices before the answer.
 * - `question`: an answered request_user_input question alias stays unfolded.
 * - `shared-failure`: another device's failure resolution arrives in session metadata.
 * - `compaction`: a standalone manual compaction activity and its worked-for summary.
 *
 * A development page, not a product surface.
 */
const now = Date.now();

/**
 * Fixture timestamps are module-scoped, so a long native flow that reuses the loaded bundle
 * would eventually make a live turn look quiet and settled. Shift each fixture snapshot to the
 * moment the state is opened while preserving every duration.
 */
function shiftTimestamps(value: unknown, delta: number): unknown {
    if (Array.isArray(value)) {
        return value.map((item) => shiftTimestamps(item, delta));
    }
    if (value === null || typeof value !== 'object') {
        return value;
    }
    const shifted: Record<string, unknown> = {};
    for (const [key, entry] of Object.entries(value)) {
        if (
            typeof entry === 'number'
            && (key === 'createdAt' || key === 'startedAt' || key === 'completedAt' || key === 'at')
        ) {
            shifted[key] = entry + delta;
        } else {
            shifted[key] = shiftTimestamps(entry, delta);
        }
    }
    return shifted;
}

function tool(
    id: string,
    name: string,
    createdAt: number,
    input: Record<string, unknown>,
    state: 'running' | 'completed' = 'completed',
): Message {
    return {
        kind: 'tool-call',
        id,
        localId: null,
        createdAt,
        tool: {
            name,
            callId: id,
            state,
            input,
            createdAt,
            startedAt: createdAt,
            completedAt: state === 'running' ? null : createdAt + 300,
            description: null,
            result: state === 'running' ? undefined : 'ok',
        },
        children: [],
    };
}

/**
 * `Completed in 12s`: the ready row is five seconds old so the settled grace
 * window has passed by the time the page is read; its distance from the prompt
 * is the duration the status line formats.
 */
const settledMessages: Message[] = [
    {
        kind: 'agent-event', id: 'baseline-ready', createdAt: now - 5_000,
        event: { type: 'ready' },
        meta: { turnReason: 'completed' },
        // 3.4k tokens: input + cache read + output, the turn-end rollup shape.
        usage: { input_tokens: 2_000, output_tokens: 400, cache_read_input_tokens: 1_000 },
    },
    {
        kind: 'agent-text', id: 'baseline-final', localId: null, createdAt: now - 6_000,
        text: 'The cache test passes now.',
    },
    tool('baseline-t3', 'Read', now - 8_000, { file_path: '/demo/CacheTests.swift' }),
    tool('baseline-t2', 'Edit', now - 9_500, {
        file_path: '/demo/Cache.swift',
        old_string: 'return nil',
        new_string: 'return cached',
    }),
    {
        kind: 'agent-text', id: 'baseline-inspect', localId: null, createdAt: now - 11_000,
        text: 'Looking at the cache first.',
    },
    tool('baseline-t1', 'Bash', now - 13_000, { command: 'npm test' }),
    {
        kind: 'user-text', id: 'baseline-user', localId: null, createdAt: now - 17_000,
        text: 'Fix the failing cache test.',
    },
];

/** No final answer: upstream keeps the last step visible, with its trace control. */
const toolOnlyMessages: Message[] = [
    {
        kind: 'agent-event', id: 'tool-only-ready', createdAt: now - 5_000,
        event: { type: 'ready' },
        meta: { turnReason: 'completed' },
        // 2.1k tokens for the tool-only turn's trace control.
        usage: { input_tokens: 2_000, output_tokens: 100 },
    },
    {
        kind: 'agent-event', id: 'tool-only-error', createdAt: now - 6_000,
        event: { type: 'message', message: 'Error: test runner crashed' },
    },
    tool('tool-only-read', 'Read', now - 6_500, { file_path: '/demo/Cache.swift' }),
    tool('tool-only-test', 'Bash', now - 7_000, { command: 'npm test' }),
    {
        kind: 'user-text', id: 'tool-only-user', localId: null, createdAt: now - 9_000,
        text: 'Run the checks.',
    },
];

/**
 * A live turn shows its work and has no fold: the earlier Bash+Read run has
 * ended and summarizes as one line, while the still-running Bash call is the
 * live section's latest (and only visible) call.
 */
const runningMessages: Message[] = [
    tool('running-live-read', 'Read', now - 800, { file_path: '/demo/Cache.swift' }, 'running'),
    tool('running-test', 'Bash', now - 1_000, { command: 'npm test' }, 'running'),
    {
        kind: 'agent-text', id: 'running-note', localId: null, createdAt: now - 1_500,
        text: 'Running the suite now.',
    },
    tool('running-read', 'Read', now - 2_000, { file_path: '/demo/Cache.swift' }),
    tool('running-bash', 'Bash', now - 2_500, { command: 'npm test' }),
    {
        kind: 'user-text', id: 'running-user', localId: null, createdAt: now - 3_000,
        text: 'Run the tests while I watch.',
    },
];

/** A live wait: the turn holds on the clock rather than doing ordinary tool work. */
const waitingMessages: Message[] = [
    tool('waiting-wait', 'wait', now - 800, { seconds: 30 }, 'running'),
    {
        kind: 'user-text', id: 'waiting-user', localId: null, createdAt: now - 3_000,
        text: 'Wait for the build.',
    },
];

/** A mixed ended run exercises the localized section kind names. */
const mixedSummaryMessages: Message[] = [
    tool('mixed-live-read', 'Read', now - 800, { file_path: '/demo/Cache.swift' }, 'running'),
    {
        kind: 'agent-text', id: 'mixed-note', localId: null, createdAt: now - 2_000,
        text: 'Checking the last file.',
    },
    tool('mixed-wait', 'wait_until', now - 5_500, { at: '2026-12-27T00:00:00Z' }),
    tool('mixed-typed', 'write_stdin', now - 6_000, { session_id: 7, chars: 'y\n' }),
    tool('mixed-fetched', 'WebFetch', now - 6_500, { url: 'https://example.com' }),
    tool('mixed-searched', 'WebSearch', now - 7_000, { query: 'swift tool verbs' }),
    {
        kind: 'user-text', id: 'mixed-user', localId: null, createdAt: now - 9_000,
        text: 'Check the docs.',
    },
];

/** Nothing to fold: plain prose has no trace control. */
const plainMessages: Message[] = [
    {
        kind: 'agent-event', id: 'plain-ready', createdAt: now - 5_000,
        event: { type: 'ready' },
        meta: { turnReason: 'completed' },
    },
    {
        kind: 'agent-text', id: 'plain-answer', localId: null, createdAt: now - 7_000,
        text: 'Everything is already green.',
    },
    {
        kind: 'user-text', id: 'plain-user', localId: null, createdAt: now - 9_000,
        text: 'Is CI green?',
    },
];

/** Context overflow: the failure card offers New chat instead of Retry. */
const contextFailureMessages: Message[] = [
    {
        kind: 'agent-event', id: 'context-ready', createdAt: now - 5_000,
        event: { type: 'ready' },
        meta: { turnReason: 'completed' },
    },
    {
        kind: 'agent-event', id: 'context-error', createdAt: now - 6_000,
        event: {
            type: 'message',
            message: 'Error: This conversation is too long for deepseek-v4-pro, even after a reset.',
        },
    },
    {
        kind: 'user-text', id: 'context-user', localId: null, createdAt: now - 9_000,
        text: 'Rewrite the entire repository.',
    },
];

/** Typed failure with the composer on another model: Switch replaces Retry. */
const switchFailureMessages: Message[] = [
    {
        kind: 'agent-event', id: 'switch-ready', createdAt: now - 5_000,
        event: { type: 'ready' },
        meta: { turnReason: 'error' },
    },
    {
        kind: 'agent-event', id: 'switch-error', createdAt: now - 6_000,
        event: {
            type: 'message',
            message: 'Error: Codex usage limit reached.',
            failure: {
                kind: 'usage_limit',
                retryable: true,
                providerId: 'happy',
                modelId: 'gpt-6.2-sol',
            },
        },
    },
    {
        kind: 'user-text', id: 'switch-user', localId: null, createdAt: now - 9_000,
        text: 'Continue the migration.',
    },
];

/** Enough settled turns to scroll, for trace-toggle scroll anchoring. */
const anchorMessages: Message[] = Array.from({ length: 8 }, (_, turn) => {
    const base = now - turn * 30_000;
    return [
        {
            kind: 'agent-event' as const, id: `anchor-ready-${turn}`, createdAt: base,
            event: { type: 'ready' as const }, meta: { turnReason: 'completed' as const },
        },
        {
            kind: 'agent-text' as const, id: `anchor-final-${turn}`, localId: null, createdAt: base - 1_000,
            text: `Turn ${turn + 1} is finished.`,
        },
        tool(`anchor-${turn}-t3`, 'Read', base - 2_000, { file_path: `/demo/file-${turn}.ts` }),
        tool(`anchor-${turn}-t2`, 'Read', base - 2_500, { file_path: `/demo/cache-${turn}.ts` }),
        tool(`anchor-${turn}-t1`, 'Bash', base - 3_000, { command: `npm test -- turn ${turn}` }),
        {
            kind: 'user-text' as const, id: `anchor-user-${turn}`, localId: null, createdAt: base - 4_000,
            text: `Check turn ${turn + 1}.`,
        },
    ];
}).flat();

/** Mode-change notices, as the CLI emits before a turn starts under new settings. */
const configurationMessages: Message[] = [
    {
        kind: 'agent-event', id: 'configuration-ready', createdAt: now - 5_000,
        event: { type: 'ready' }, meta: { turnReason: 'completed' },
    },
    {
        kind: 'agent-text', id: 'configuration-final', localId: null, createdAt: now - 6_000,
        text: 'Switched modes.',
    },
    {
        kind: 'agent-event', id: 'configuration-event', createdAt: now - 6_500,
        event: {
            type: 'configuration',
            changes: [
                { field: 'model', before: 'Sonnet', after: 'Opus' },
                { field: 'effort', before: 'Medium', after: 'High' },
                { field: 'permissions', before: 'default', after: 'bypassPermissions' },
                { field: 'profile', before: 'anthropic', after: 'deepseek' },
            ],
        },
    },
    {
        kind: 'user-text', id: 'configuration-user', localId: null, createdAt: now - 9_000,
        text: 'Use Opus for this one.',
    },
];

/** AgentWire's request_user_input alias renders the question card and never folds away. */
const questionMessages: Message[] = [
    {
        kind: 'agent-event', id: 'question-ready', createdAt: now - 5_000,
        event: { type: 'ready' }, meta: { turnReason: 'completed' },
    },
    {
        kind: 'tool-call', id: 'question-tool', localId: null, createdAt: now - 6_000,
        tool: {
            name: 'request_user_input',
            callId: 'question-request-user-input',
            state: 'completed',
            input: {
                input: {
                    questions: [{
                        question: 'Pick a deployment',
                        header: 'Deploy',
                        options: [
                            { label: 'Canary', description: 'Roll out to one machine first' },
                            { label: 'Stable', description: 'Roll out everywhere' },
                        ],
                        multiSelect: false,
                    }],
                },
            },
            createdAt: now - 6_000,
            startedAt: now - 5_900,
            completedAt: now - 5_000,
            description: null,
            result: { answers: { 'Pick a deployment': 'Canary' } },
        },
        children: [],
    },
    {
        kind: 'user-text', id: 'question-user', localId: null, createdAt: now - 9_000,
        text: 'Which rollout?',
    },
];

/** A standalone manual compaction: one activity row updated by status, then a worked-for line. */
const compactionMessages: Message[] = [
    {
        kind: 'agent-event', id: 'compaction-ready', createdAt: now - 5_000,
        event: { type: 'ready' }, meta: { turn: 'compaction-turn', turnReason: 'compaction' },
    },
    {
        kind: 'agent-event', id: 'compaction-event', createdAt: now - 6_000,
        event: {
            type: 'compaction',
            compactionId: 'compaction-demo-1',
            status: 'completed',
            trigger: 'manual',
            tokensBefore: 249_234,
            tokensAfter: 5_330,
            startedAt: now - 32_000,
            completedAt: now - 5_000,
        },
    },
    {
        kind: 'agent-event', id: 'compaction-turn-start', createdAt: now - 32_000,
        event: { type: 'turn-start', turn: 'compaction-turn' },
    },
];

/** A failure settled by another device, carried in the session's shared metadata. */
const sharedFailureMessages: Message[] = [
    {
        kind: 'agent-event', id: 'shared-failure-ready', createdAt: now - 5_000,
        event: { type: 'ready' }, meta: { turnReason: 'error' },
    },
    {
        kind: 'agent-event', id: 'shared-failure-error', createdAt: now - 6_000,
        event: {
            type: 'message',
            message: 'Error: Codex usage limit reached.',
            failure: { kind: 'usage_limit', retryable: true, providerId: 'happy', modelId: 'gpt-6.2-sol' },
        },
    },
    {
        kind: 'user-text', id: 'shared-failure-user', localId: null, createdAt: now - 9_000,
        text: 'Continue the migration.',
    },
];

/** A failure whose opening prompt is outside the loaded window: the session RPC can still retry it. */
const outsideFailureMessages: Message[] = [
    {
        kind: 'agent-event', id: 'outside-failure-ready', createdAt: now - 5_000,
        event: { type: 'ready' },
        meta: { turnReason: 'error' },
    },
    {
        kind: 'agent-event', id: 'outside-failure-error', createdAt: now - 6_000,
        event: {
            type: 'message',
            message: 'Error: Codex usage limit reached.',
            failure: { kind: 'usage_limit', retryable: true, providerId: 'happy', modelId: 'gpt-6.2-sol' },
        },
    },
];

export default React.memo(function TurnFoldBaselineDemo() {
    const { theme } = useUnistyles();
    const { state } = useLocalSearchParams<{ state?: string }>();
    const [lastFailureAction, setLastFailureAction] = React.useState<string | null>(null);
    const fixtureNow = React.useMemo(() => Date.now(), [state]);
    const messages = React.useMemo(() => {
        const selected = state === 'tool-only'
            ? toolOnlyMessages
            : state === 'running'
                ? runningMessages
                : state === 'waiting'
                    ? waitingMessages
                    : state === 'mixed-summary'
                        ? mixedSummaryMessages
                        : state === 'plain'
                    ? plainMessages
                    : state === 'context-failure'
                        ? contextFailureMessages
                        : state === 'switch-failure'
                            ? switchFailureMessages
                            : state === 'anchor'
                                ? anchorMessages
                                : state === 'configuration'
                                    ? configurationMessages
                                    : state === 'question'
                                        ? questionMessages
                                        : state === 'shared-failure'
                                            ? sharedFailureMessages
                                            : state === 'compaction'
                                                ? compactionMessages
                                                : state === 'outside-failure'
                                                    ? outsideFailureMessages
                                                    : settledMessages;
        const delta = fixtureNow - now;
        return delta === 0 ? selected : shiftTimestamps(selected, delta) as Message[];
    }, [state, fixtureNow]);
    // Persisted failure actions are keyed by session id. Give every fixture mount a fresh
    // session so a prior run's Retried/Handled state cannot leak into the next acceptance run.
    const [fixtureSessionId] = React.useState(
        () => `turn-fold-baseline-${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`,
    );
    const sessionId = useDemoMessages(messages, fixtureSessionId);
    const running = state === 'running' || state === 'waiting' || state === 'mixed-summary';

    const session = React.useMemo<Session>(() => ({
        id: sessionId,
        seq: messages.length,
        createdAt: fixtureNow - 20_000,
        updatedAt: fixtureNow,
        active: true,
        activeAt: fixtureNow,
        metadata: (state === 'switch-failure'
            ? {
                path: '/demo',
                host: 'demo',
                flavor: 'happy-agent',
                currentModelCode: 'sol',
                sessionModel: 'gpt-6.2-sol',
                currentModelProviderId: 'happy',
            }
            : state === 'configuration'
                ? { path: '/demo', host: 'demo', flavor: 'happy-agent' }
                : state === 'question' || state === 'compaction'
                    ? { path: '/demo', host: 'demo', flavor: 'happy-agent' }
                    : state === 'shared-failure'
                        ? {
                            path: '/demo',
                            host: 'demo',
                            flavor: 'happy-agent',
                            currentModelCode: 'sol',
                            sessionModel: 'gpt-6.2-sol',
                            failureResolutions: {
                                'shared-failure-error': { action: 'switched', model: 'Astra', at: fixtureNow },
                            },
                        }
                        : { path: '/demo', host: 'demo', flavor: 'claude' }) as Session['metadata'],
        metadataVersion: 0,
        agentState: null,
        agentStateVersion: 0,
        thinking: running,
        thinkingAt: running ? fixtureNow : 0,
        presence: 'online',
    }), [sessionId, messages.length, running, state, fixtureNow]);

    return (
        <View style={{ flex: 1, backgroundColor: theme.colors.surface }}>
            <ChatList
                session={session}
                modelMode={state === 'switch-failure' ? { key: 'astra', name: 'Astra' } : null}
                onFailureRetry={(failure) => setLastFailureAction(
                    `retry:${failure.messageId}:${failure.prompt?.text ?? ''}`,
                )}
                onFailureSwitch={(failure) => setLastFailureAction(
                    `switch:${failure.messageId}:${failure.prompt?.text ?? ''}:${failure.switchTarget?.label ?? ''}`,
                )}
                onFailureNewChat={(failure) => setLastFailureAction(
                    `newChat:${failure.messageId}:${failure.prompt?.text ?? ''}`,
                )}
            />
            {lastFailureAction !== null && (
                <Text
                    testID="turn-fold-baseline-last-action"
                    style={{ position: 'absolute', width: 1, height: 1, opacity: 0 }}
                >
                    {lastFailureAction}
                </Text>
            )}
        </View>
    );
});
