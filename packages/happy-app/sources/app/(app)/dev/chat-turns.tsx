import * as React from 'react';
import { View } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';
import { useLocalSearchParams } from 'expo-router';
import { ChatList } from '@/components/ChatList';
import { useDemoMessages } from '@/hooks/useDemoMessages';
import type { Message } from '@/sync/typesMessage';
import type { Session } from '@/sync/storageTypes';

const now = Date.now();

/**
 * Two settled turns with tool calls, for the closing line and its trace
 * toggle. A development page, not a product surface.
 */
/** Ten more calls in the same turn, so the run exceeds its capped height. */
const turn2Tools: Message[] = Array.from({ length: 10 }, (_, index) => ({
    kind: 'tool-call' as const,
    id: `turn2-tool-extra-${index}`,
    localId: null,
    createdAt: now - 2_100 - index * 10,
    tool: {
        name: index % 2 === 0 ? 'Bash' : 'Read',
        state: 'completed' as const,
        input: index % 2 === 0 ? { command: `echo ${index}` } : { file_path: `/demo/${index}.ts` },
        createdAt: now - 2_100 - index * 10,
        startedAt: now - 2_100 - index * 10,
        completedAt: now - 2_050 - index * 10,
        description: null,
        result: '',
    },
    children: [],
}));

const settledMessages: Message[] = [
    {
        kind: 'agent-event', id: 'turn2-end', createdAt: now - 900,
        event: { type: 'ready' },
    },
    {
        kind: 'agent-text', id: 'turn2-final', localId: null, createdAt: now - 1_000,
        text: 'The second turn is finished.',
    },
    {
        kind: 'tool-call', id: 'turn2-tool', localId: null, createdAt: now - 2_000,
        tool: {
            name: 'Read', state: 'completed', input: { file_path: '/demo/second.ts' },
            createdAt: now - 2_000, startedAt: now - 2_000, completedAt: now - 1_500,
            description: null, result: 'contents',
        },
        children: [],
    },
    ...turn2Tools,
    {
        kind: 'user-text', id: 'turn2-steer', localId: null, createdAt: now - 2_900,
        text: 'Also check the tests.',
        meta: { steering: true },
    },
    {
        kind: 'agent-text', id: 'turn2-start', localId: null, createdAt: now - 3_200,
        text: 'Looking at the second file first.',
    },
    {
        kind: 'user-text', id: 'turn2-prompt', localId: null, createdAt: now - 4_000,
        text: 'Check the second file.',
    },
    {
        kind: 'agent-event', id: 'turn1-end', createdAt: now - 7_500,
        event: { type: 'ready' },
    },
    {
        kind: 'agent-text', id: 'turn1-final', localId: null, createdAt: now - 8_000,
        text: 'The first turn is finished.',
    },
    {
        kind: 'tool-call', id: 'turn1-tool', localId: null, createdAt: now - 9_000,
        tool: {
            name: 'Bash', state: 'completed', input: { command: 'ls /demo' },
            createdAt: now - 9_000, startedAt: now - 9_000, completedAt: now - 8_500,
            description: 'List demo files', result: 'first.ts\nsecond.ts',
        },
        children: [],
    },
    {
        kind: 'user-text', id: 'turn1-prompt', localId: null, createdAt: now - 10_000,
        text: 'List the demo files.',
    },
];

/** Codex's task-end between tool rounds: content follows it, so the turn is open. */
const midTurnMessages: Message[] = [
    {
        kind: 'tool-call', id: 'mid-turn-tool', localId: null, createdAt: now - 500,
        tool: {
            name: 'Bash', state: 'completed', input: { command: 'ls' },
            createdAt: now - 500, startedAt: now - 500, completedAt: now - 450,
            description: null, result: '',
        },
        children: [],
    },
    { kind: 'agent-event', id: 'mid-turn-end', createdAt: now - 1_000, event: { type: 'ready' } },
    { kind: 'agent-text', id: 'mid-turn-text', localId: null, createdAt: now - 1_500, text: 'Checking the next step.' },
    { kind: 'user-text', id: 'mid-turn-prompt', localId: null, createdAt: now - 2_000, text: 'Continue.' },
];

/**
 * A prompt sent after the previous turn ended was echoed as steered (with a new turn-start
 * and reply after it). It opened its own turn; the old classification hid it from the anchors
 * and put the first turn's Completed line between this bubble and the new Claude row.
 */
const lateSteerMessages: Message[] = [
    { kind: 'agent-text', id: 'late-steer-a2', localId: null, createdAt: now - 200, text: 'The second answer.' },
    {
        kind: 'agent-event', id: 'late-steer-start-2', createdAt: now - 300,
        event: { type: 'turn-start', turn: 'late-steer-turn-2' },
    },
    {
        kind: 'agent-event', id: 'late-steer-state-2', createdAt: now - 350,
        event: { type: 'prompt-state', prompt: 'late-steer-prompt-2', state: 'steered' },
    },
    {
        kind: 'user-text', id: 'late-steer-prompt-2', localId: 'late-steer-prompt-2', createdAt: now - 400,
        text: 'How is it going?',
        meta: { delivery: 'steer' },
    },
    { kind: 'agent-event', id: 'late-steer-ready-1', createdAt: now - 500, event: { type: 'ready' } },
    { kind: 'agent-text', id: 'late-steer-a1', localId: null, createdAt: now - 600, text: 'The first answer.' },
    {
        kind: 'agent-event', id: 'late-steer-start-1', createdAt: now - 650,
        event: { type: 'turn-start', turn: 'late-steer-turn-1' },
    },
    {
        kind: 'user-text', id: 'late-steer-prompt-1', localId: null, createdAt: now - 700,
        text: 'This opening prompt is deliberately long enough to wrap across several lines, so a bubble with no desktop width cap would stretch from the right edge all the way back to the assistant prose start instead of leaving the desktop left gutter clear between the two lanes.',
    },
];

/** A normal prompt whose stale send flag must not turn the turn into a steer. */
const staleSteerMessages: Message[] = [
    { kind: 'agent-event', id: 'stale-steer-end-2', createdAt: now - 100, event: { type: 'ready' } },
    { kind: 'agent-text', id: 'stale-steer-a2', localId: null, createdAt: now - 200, text: 'The second turn succeeded.' },
    {
        kind: 'user-text', id: 'stale-steer-u2', localId: null, createdAt: now - 300,
        text: 'Start the second turn.',
        meta: { steering: true },
    },
    { kind: 'agent-event', id: 'stale-steer-end-1', createdAt: now - 400, event: { type: 'ready' } },
    { kind: 'agent-text', id: 'stale-steer-a1', localId: null, createdAt: now - 500, text: 'The first turn succeeded.' },
    { kind: 'user-text', id: 'stale-steer-u1', localId: null, createdAt: now - 600, text: 'Start the first turn.' },
];

/** A prompt accepted while the first turn is still running, with no turn of its own. */
const queuedMessages: Message[] = [
    { kind: 'agent-event', id: 'queued-count', createdAt: now - 50, event: { type: 'queue', size: 2 } },
    { kind: 'agent-event', id: 'queued-state', createdAt: now - 150, event: { type: 'prompt-state', prompt: 'queued-prompt', state: 'queued' } },
    { kind: 'agent-text', id: 'queued-a1', localId: null, createdAt: now - 100, text: 'Working on the first turn.' },
    {
        kind: 'user-text', id: 'queued-prompt', localId: 'queued-prompt', createdAt: now - 200,
        text: 'Also check the tests.',
        meta: { delivery: 'pending' },
    },
    { kind: 'user-text', id: 'queued-turn-1', localId: null, createdAt: now - 300, text: 'Start the first turn.' },
];

/** The same queued prompt after its own turn starts from it. */
const promotedQueuedMessages: Message[] = [
    { kind: 'agent-event', id: 'promoted-end-2', createdAt: now - 100, event: { type: 'ready' } },
    { kind: 'agent-text', id: 'promoted-a2', localId: null, createdAt: now - 150, text: 'The queued prompt finished.' },
    {
        kind: 'agent-event', id: 'promoted-start-2', createdAt: now - 200,
        event: { type: 'turn-start', turn: 'turn-2', prompt: 'queued-prompt' },
    },
    {
        kind: 'user-text', id: 'queued-prompt', localId: 'queued-prompt', createdAt: now - 250,
        text: 'Also check the tests.',
        meta: { delivery: 'pending' },
    },
    { kind: 'agent-event', id: 'promoted-end-1', createdAt: now - 400, event: { type: 'ready' } },
    { kind: 'agent-text', id: 'promoted-a1', localId: null, createdAt: now - 450, text: 'The first turn finished.' },
    { kind: 'user-text', id: 'promoted-turn-1', localId: null, createdAt: now - 500, text: 'Start the first turn.' },
];

/** One user turn whose turn-start carries no prompt — the shape Claude emits for App messages. */
const singleTurnMessages: Message[] = [
    { kind: 'agent-event', id: 'single-end', createdAt: now - 1_900, event: { type: 'ready' } },
    { kind: 'agent-text', id: 'single-text', localId: null, createdAt: now - 2_000, text: 'Only one turn.' },
    {
        kind: 'agent-event', id: 'single-start', createdAt: now - 2_900,
        event: { type: 'turn-start', turn: 'normal-turn' },
    },
    { kind: 'user-text', id: 'single-prompt', localId: null, createdAt: now - 3_000, text: 'One prompt.' },
];

/**
 * A background task finishes and wakes the agent in a turn with no user prompt. That turn is a
 * boundary of its own: the user turn before it must still close, and the background turn gets its
 * own closing line instead of extending the user's.
 */
const promptlessTurnMessages: Message[] = [
    { kind: 'agent-event', id: 'background-end', createdAt: now - 10_000, event: { type: 'ready' } },
    { kind: 'agent-text', id: 'background-text', localId: null, createdAt: now - 10_100, text: 'The background task finished.' },
    {
        kind: 'agent-event', id: 'background-start', createdAt: now - 10_200,
        event: { type: 'turn-start', turn: 'background-turn', origin: 'cron' },
    },
    { kind: 'agent-event', id: 'user-end', createdAt: now - 20_000, event: { type: 'ready' } },
    { kind: 'agent-text', id: 'user-text', localId: null, createdAt: now - 20_100, text: 'The user turn finished.' },
    {
        kind: 'agent-event', id: 'user-start', createdAt: now - 20_150,
        event: { type: 'turn-start', turn: 'user-turn' },
    },
    { kind: 'user-text', id: 'user-prompt', localId: null, createdAt: now - 20_200, text: 'Start the user turn.' },
];

/** A turn steered at 5m, ending at 8m: the label must use the steer time, not the total. */
const steeredTimingMessages: Message[] = [
    { kind: 'agent-event', id: 'steer-timing-end', createdAt: now - 60_000, event: { type: 'ready' } },
    { kind: 'agent-text', id: 'steer-timing-a2', localId: null, createdAt: now - 61_000, text: 'Finished after the steer.' },
    {
        kind: 'user-text', id: 'steer-timing-prompt-2', localId: null, createdAt: now - 240_000,
        text: 'Please also check the tests.',
        meta: { delivery: 'steer' },
    },
    { kind: 'agent-text', id: 'steer-timing-a1', localId: null, createdAt: now - 241_000, text: 'Working on it.' },
    { kind: 'user-text', id: 'steer-timing-prompt-1', localId: null, createdAt: now - 540_000, text: 'Do the work.' },
];

/** A durable turn-end followed only by a tool row that never saw its end event. */
const staleEndMessages: Message[] = [
    { kind: 'agent-event', id: 'stale-end-ready', createdAt: now - 60_000, event: { type: 'ready' } },
    {
        kind: 'tool-call', id: 'stale-end-tool', localId: null, createdAt: now - 61_000,
        tool: {
            name: 'Bash', state: 'running', input: { command: 'npm test' },
            createdAt: now - 61_000, startedAt: now - 61_000, completedAt: null,
            description: 'Run the tests', result: undefined,
        },
        children: [],
    },
    { kind: 'user-text', id: 'stale-end-prompt', localId: null, createdAt: now - 62_000, text: 'Run the tests.' },
];

/** A long turn whose prompt is older than the loaded window. */
const orphanMessages: Message[] = [
    {
        kind: 'agent-event', id: 'orphan-end', createdAt: now - 1_000,
        event: { type: 'ready' },
    },
    ...Array.from({ length: 24 }, (_, index) => ({
        kind: 'tool-call' as const,
        id: `orphan-tool-${index}`,
        localId: null,
        createdAt: now - 2_000 - index * 10,
        tool: {
            name: 'Bash',
            state: 'completed' as const,
            input: { command: `echo orphan ${index}` },
            createdAt: now - 2_000 - index * 10,
            startedAt: now - 2_000 - index * 10,
            completedAt: now - 1_900 - index * 10,
            description: null,
            result: '',
        },
        children: [],
    })),
];

/**
 * A turn still running on the machine while this device was not watching: a promptless turn-start,
 * no durable end, and an old message. The presence flag is false (the App was on another
 * session), so this used to be drawn as Completed the moment the chat opened.
 */
const backgroundRunningMessages: Message[] = [
    {
        kind: 'tool-call', id: 'background-running-tool', localId: null, createdAt: now - 120_000,
        tool: {
            name: 'Bash', state: 'running', input: { command: 'npm test' },
            createdAt: now - 120_000, startedAt: now - 120_000, completedAt: null,
            description: 'Run the tests', result: undefined,
        },
        children: [],
    },
    {
        kind: 'agent-event', id: 'background-running-start', createdAt: now - 125_000,
        event: { type: 'turn-start', turn: 'background-running-turn' },
    },
    { kind: 'user-text', id: 'background-running-prompt', localId: null, createdAt: now - 126_000, text: 'Run the tests.' },
];

/** The live variant: a turn still running, so it closes with the live line. */
const liveMessages: Message[] = [
    {
        kind: 'tool-call', id: 'turn3-tool', localId: null, createdAt: now - 60_000,
        tool: {
            name: 'Bash', state: 'running', input: { command: 'npm test' },
            createdAt: now - 60_000, startedAt: now - 60_000, completedAt: null,
            description: 'Run the tests', result: undefined,
        },
        children: [],
    },
    {
        kind: 'user-text', id: 'turn3-prompt', localId: null, createdAt: now - 61_000,
        text: 'Run the tests while I watch.',
    },
    ...settledMessages,
];

export default React.memo(function ChatTurnsDemo() {
    const { theme } = useUnistyles();
    const { live, stale, orphan, midturn, running, 'stale-steer': staleSteer, 'late-steer': lateSteer, queued, 'queued-promoted': queuedPromoted, 'promptless-turn': promptlessTurn, 'single-turn': singleTurn, background, 'stale-end': staleEnd, 'settled-thinking': settledThinking, 'steered-timing': steeredTiming } = useLocalSearchParams<{ live?: string; stale?: string; orphan?: string; midturn?: string; running?: string; 'stale-steer'?: string; queued?: string; 'queued-promoted'?: string; 'promptless-turn'?: string; 'single-turn'?: string; background?: string; 'stale-end'?: string; 'settled-thinking'?: string; 'steered-timing'?: string; 'late-steer'?: string }>();
    const isLive = live === '1';
    const isQueued = queued === '1';
    // `stale=1` ends the live turn's session while a tool row is still marked
    // running, the missed-end-event case the closing line must survive.
    const hasRunningTurn = isLive || stale === '1';
    const hasSettledThinking = settledThinking === '1';
    const messages = React.useMemo(
        () => (lateSteer === '1'
            ? lateSteerMessages
            : steeredTiming === '1'
            ? steeredTimingMessages
            : hasSettledThinking
            ? staleEndMessages
            : staleEnd === '1'
            ? staleEndMessages
            : singleTurn === '1'
            ? singleTurnMessages
            : promptlessTurn === '1'
            ? promptlessTurnMessages
            : queuedPromoted === '1'
            ? promotedQueuedMessages
            : isQueued
            ? queuedMessages
            : staleSteer === '1'
            ? staleSteerMessages
            : orphan === '1'
                ? orphanMessages
                : midturn === '1'
                    ? midTurnMessages
                    : running === '1'
                        ? backgroundRunningMessages
                        : hasRunningTurn ? liveMessages : settledMessages),
        [lateSteer, steeredTiming, staleEnd, singleTurn, promptlessTurn, staleSteer, orphan, midturn, running, hasRunningTurn, hasSettledThinking, isQueued, queuedPromoted],
    );
    const sessionId = useDemoMessages(messages);

    const session = React.useMemo<Session>(() => ({
        id: sessionId,
        seq: messages.length,
        createdAt: now - 10_000,
        updatedAt: now,
        active: true,
        activeAt: now,
        metadata: { path: '/demo', host: 'demo', flavor: 'claude' } as Session['metadata'],
        metadataVersion: 0,
        agentState: background === '1'
            ? {
                backgroundTasks: [{
                    id: 'background-task',
                    type: 'shell',
                    status: 'running',
                    description: 'npm test',
                    startedAt: now,
                }],
            } as Session['agentState']
            : null,
        agentStateVersion: 0,
        thinking: isLive || isQueued || hasSettledThinking,
        thinkingAt: (isLive || isQueued || hasSettledThinking) ? now : 0,
        presence: 'online',
    }), [sessionId, isLive, isQueued, background, hasSettledThinking]);

    return (
        <View style={{ flex: 1, backgroundColor: theme.colors.surface }}>
            <ChatList session={session} />
        </View>
    );
});
