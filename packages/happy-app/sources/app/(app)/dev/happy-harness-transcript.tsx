import * as React from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useUnistyles } from 'react-native-unistyles';
import { HappyHarnessChatList } from '@/components/happyHarness/HappyHarnessChatList';
import { HappyHarnessPresentationDetail } from '@/components/happyHarness/HappyHarnessPresentation';
import type { HappyHarnessToolCallMessage } from '@/components/happyHarness/adapter';
import type { AgentApiSessionState } from '@/sync/agentApi/store';
import type { Session } from '@/sync/storageTypes';

/**
 * Static Agent API fixture for the Happy Harness transcript v1.
 *
 * Shows one settled run (reasoning, two grouped tools and a final answer), a live run with a
 * running tool, and the live turn line. A development page, not a product surface.
 */
const now = Date.now();

const mode = {
    providerId: 'happy',
    modelId: 'deepseek-flash',
    effort: 'medium',
    serviceTier: null,
    permissionMode: 'auto' as const,
};

const state: AgentApiSessionState = {
    sessionId: 'happy-harness-fixture',
    availability: 'available',
    bootstrap: {
        agent: {
            id: 'happy-harness-fixture',
            workspaceId: '/demo',
            status: 'working',
            title: 'Happy Harness transcript',
            canSendMessages: true,
            updatedAt: now - 1_500,
        },
        mode,
        draft: null,
        pending: [],
        subagents: [],
        context: null,
        slashCommands: [],
        cursor: '5',
    },
    pending: [],
    runs: [
        {
            id: 'turn:t1',
            status: 'completed',
            startedAt: now - 9_000,
            endedAt: now - 4_000,
            messages: [
                {
                    id: 'fixture-user-1',
                    role: 'user',
                    createdAt: now - 9_000,
                    metadata: {},
                    content: [{ type: 'text', text: 'Read the demo file and summarize it.' }],
                    status: 'accepted',
                    delivery: 'queue',
                    mode: null,
                    runId: 'turn:t1',
                },
                {
                    id: 'turn:turn:t1:assistant',
                    role: 'agent',
                    createdAt: now - 8_000,
                    metadata: {},
                    content: [
                        { type: 'reasoning', text: 'Let me inspect the file first.' },
                        { type: 'text', text: 'Reading the file now.' },
                        {
                            type: 'tool_call',
                            id: 'call-1',
                            name: 'read_file',
                            status: 'completed',
                            arguments: { file_path: '/demo/first.ts' },
                            result: 'export const demo = 1;\n',
                        },
                        {
                            type: 'tool_call',
                            id: 'call-2',
                            name: 'bash',
                            status: 'completed',
                            arguments: { command: 'npm test' },
                            result: '2 tests passed',
                        },
                        { type: 'text', text: '**Done.** The demo file exports `demo = 1` and the tests pass.' },
                    ],
                    runId: 'turn:t1',
                },
            ],
        },
        {
            id: 'turn:t2',
            status: 'running',
            startedAt: now - 1_500,
            messages: [
                {
                    id: 'fixture-user-2',
                    role: 'user',
                    createdAt: now - 1_500,
                    metadata: {},
                    content: [{ type: 'text', text: 'Now check the second file.' }],
                    status: 'accepted',
                    delivery: 'queue',
                    mode: null,
                    runId: 'turn:t2',
                },
                {
                    id: 'turn:turn:t2:assistant',
                    role: 'agent',
                    createdAt: now - 1_200,
                    metadata: {},
                    content: [
                        { type: 'text', text: 'Checking the second file.' },
                        {
                            type: 'tool_call',
                            id: 'call-3',
                            name: 'read_file',
                            status: 'running',
                            arguments: { file_path: '/demo/second.ts' },
                        },
                    ],
                    runId: 'turn:t2',
                },
            ],
        },
    ],
    questions: {},
    loading: false,
    error: null,
    lastCursor: '5',
    lastSyncedAt: now,
    messageEventSeq: {},
    hasMore: false,
    loadingOlder: false,
    olderError: null,
};

const presentationTypes = [
    {
        id: 'call-exploration', name: 'explore',
        presentation: {
            type: 'exploration',
            operations: [
                { kind: 'list', target: 'src' },
                { kind: 'read', name: 'projection.ts' },
                { kind: 'search', command: 'rg reviewer', query: 'reviewer', path: 'src' },
            ],
        },
    },
    {
        id: 'call-exec', name: 'exec_command',
        presentation: { type: 'exec_command', command: 'pnpm test', output: 'ok', terminalId: null },
    },
    {
        id: 'call-bg-terminal', name: 'write_stdin',
        presentation: { type: 'background_terminal_interaction', command: 'pnpm dev', input: 'q\n', terminalId: 'terminal000000000000000001' },
    },
    {
        id: 'call-diff', name: 'apply_patch',
        presentation: {
            type: 'file_diff',
            files: [{
                path: 'src/a.ts', kind: 'update', added: 1, deleted: 1, language: 'typescript',
                hunks: [{
                    oldStart: 1, newStart: 1,
                    lines: [
                        { kind: 'context', text: 'const a = 1;' },
                        { kind: 'delete', text: 'a.answers[id]' },
                        { kind: 'add', text: '(a.answers ?? {})[id]' },
                    ],
                }],
            }],
        },
    },
    {
        id: 'call-search', name: 'web_search',
        presentation: {
            type: 'search', query: 'typebox value check', target: 'web',
            sources: [{ title: 'TypeBox', url: 'https://github.com/sinclairzx81/typebox' }],
        },
    },
    {
        id: 'call-spawn', name: 'create_agent',
        presentation: {
            type: 'agent_spawn',
            model: { modelId: 'claude-sonnet-4-5', providerId: 'claude_work', name: 'Claude Sonnet 4.5' },
            agentId: 'agentchild0000000000000001',
        },
    },
    {
        id: 'call-media', name: 'present_files',
        presentation: {
            type: 'media',
            items: [
                {
                    kind: 'image', name: 'shot.png', mimeType: 'image/png', size: 70, width: 1, height: 1,
                    thumbhash: '1QcSHQRnh493V4dIh4eXh1h4kJUI',
                    data: 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=',
                },
                { kind: 'video', name: 'demo.mp4', mimeType: 'video/mp4', size: 4096, width: 1280, height: 720, durationMs: 3000 },
                {
                    kind: 'audio', name: 'chime.wav', mimeType: 'audio/wav', size: 124, durationMs: 1200,
                    data: 'UklGRnQAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YVAAAACAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgICAgA==',
                },
            ],
            layout: { type: 'columns', columns: 2 },
        },
    },
    {
        id: 'call-genui', name: 'gen_ui',
        presentation: {
            type: 'gen_ui',
            document: {
                genuiRender: 1, compiler: 'genui@1', root: 'root',
                elements: {
                    root: { type: 'box', props: { direction: 'column', role: 'card', gap: 'related' }, children: ['title', 'row', 'note', 'stats', 'code', 'bar', 'plot', 'spark'] },
                    title: { type: 'text', props: { spans: [{ text: 'Hello' }], role: 'title' } },
                    row: { type: 'box', props: { direction: 'row', role: 'actions', gap: 'tight', equal: true }, children: ['pill', 'button'] },
                    pill: { type: 'pill', props: { text: 'Live', tone: 'success', icon: 'check' } },
                    button: { type: 'button', props: { label: 'Continue', variant: 'primary', icon: 'arrow-right', action: { type: 'message', text: 'Continue' } } },
                    note: { type: 'text', props: { spans: [{ text: 'Compiled ' }, { text: 'Gen UI', code: true }], role: 'body' } },
                    stats: {
                        type: 'grid',
                        props: {
                            columns: [{ width: 'fill', align: 'start' }, { width: 'auto', align: 'end' }],
                            density: 'pairs',
                            divide: true,
                            header: true,
                        },
                        children: ['statLabel', 'statValue', 'runsLabel', 'runsValue'],
                    },
                    statLabel: { type: 'text', props: { spans: [{ text: 'Status' }], role: 'label' } },
                    statValue: { type: 'text', props: { spans: [{ text: 'Ready' }], role: 'value', tone: 'success' } },
                    runsLabel: { type: 'text', props: { spans: [{ text: 'Runs' }], role: 'label' } },
                    runsValue: { type: 'text', props: { spans: [{ text: '3' }], role: 'number' } },
                    code: { type: 'code', props: { title: 'demo.ts', language: 'ts', text: 'const ok = true;' } },
                    bar: { type: 'bar', props: { value: 0.72, tone: 'accent' } },
                    plot: {
                        type: 'plot',
                        props: {
                            kind: 'bar',
                            x: ['Mon', 'Tue', 'Wed'],
                            y: { min: 0, max: 10, ticks: [{ value: 0, label: '0' }, { value: 5, label: '5' }, { value: 10, label: '10' }] },
                            series: [{ name: 'Runs', values: [3, 7, 5], color: 1 }],
                            stacked: false,
                            summary: 'Runs by day',
                            legend: [{ label: 'Runs', color: 1 }],
                        },
                    },
                    spark: { type: 'spark', props: { values: [1, 3, 2, 5, 4], tone: 'success' } },
                },
            },
        },
    },
    {
        id: 'call-artifact', name: 'create_artifact',
        presentation: {
            type: 'artifact', artifactId: 'artifact000000000000000001', version: 2,
            artifactType: 'markdown', title: 'Review notes', shows: 'latest',
        },
    },
    {
        id: 'call-page', name: 'show_page',
        presentation: { type: 'page', url: 'http://localhost:5173/', title: 'Dev server', display: null },
    },
    {
        id: 'call-user-input', name: 'request_user_input',
        presentation: {
            type: 'user_input',
            questions: [{
                id: 'reviewer', header: 'Reviewer', question: 'Who should review this change?', multiSelect: false,
                options: [{ label: 'Steve', description: 'Owns the desktop app' }, { label: 'Kirill', description: '' }],
            }],
            answers: { reviewer: ['Steve'] },
        },
    },
];

const presentationsState: AgentApiSessionState = {
    ...state,
    sessionId: 'happy-harness-presentations',
    bootstrap: {
        ...state.bootstrap!,
        agent: { ...state.bootstrap!.agent, id: 'happy-harness-presentations', status: 'idle' },
    },
    runs: [{
        id: 'turn:presentations',
        status: 'completed',
        startedAt: now - 12_000,
        endedAt: now - 6_000,
        usage: { input_tokens: 900, output_tokens: 120, cache_read_input_tokens: 400 },
        costUsd: 0.004,
        messages: [
            {
                id: 'fixture-presentations-user',
                role: 'user',
                createdAt: now - 12_000,
                metadata: {},
                content: [{ type: 'text', text: 'Show every typed presentation.' }],
                status: 'accepted',
                delivery: 'queue',
                mode: null,
                runId: 'turn:presentations',
            },
            {
                id: 'turn:presentations-assistant',
                role: 'agent',
                createdAt: now - 11_000,
                metadata: {},
                content: [
                    ...presentationTypes.map((item) => ({
                        type: 'tool_call' as const,
                        id: item.id,
                        name: item.name,
                        status: 'completed' as const,
                        arguments: {},
                        result: {},
                        presentation: item.presentation,
                    })),
                    { type: 'ui' as const, document: { anything: true } },
                    { type: 'action' as const, action: 'approve' },
                    { type: 'quick_replies' as const, options: ['Yes', 'No'] },
                    { type: 'text', text: 'All typed presentations rendered.' },
                ],
                runId: 'turn:presentations',
            },
        ],
    }],
};

const pendingState: AgentApiSessionState = {
    ...state,
    sessionId: 'happy-harness-pending',
    bootstrap: {
        ...state.bootstrap!,
        agent: { ...state.bootstrap!.agent, id: 'happy-harness-pending', status: 'working' },
    },
    runs: [],
    pending: [{
        id: 'fixture-pending-user',
        role: 'user',
        createdAt: now - 500,
        metadata: {},
        content: [
            { type: 'text', text: 'Sending a file now.' },
            { type: 'file', attachment: 'notes.pdf', name: 'notes.pdf', mimeType: 'application/pdf', size: 3, data: 'JWx2' },
        ],
        status: 'pending',
        delivery: 'queue',
        mode: null,
        runId: null,
        profile: null,
    }],
};

const failedPendingState: AgentApiSessionState = {
    ...pendingState,
    sessionId: 'happy-harness-failed-pending',
    bootstrap: {
        ...pendingState.bootstrap!,
        agent: { ...pendingState.bootstrap!.agent, id: 'happy-harness-failed-pending', status: 'idle' },
    },
    pending: [{
        id: 'fixture-failed-user',
        role: 'user',
        createdAt: now - 500,
        metadata: {},
        content: [{ type: 'text', text: 'This message could not leave the machine.' }],
        status: 'pending',
        delivery: 'steer',
        mode: null,
        runId: null,
        profile: null,
        localSend: { status: 'failed', error: 'No connection to the session' },
    } as AgentApiSessionState['pending'][number]],
};

const failureState: AgentApiSessionState = {
    ...state,
    sessionId: 'happy-harness-failure',
    bootstrap: {
        ...state.bootstrap!,
        agent: { ...state.bootstrap!.agent, id: 'happy-harness-failure', status: 'idle' },
    },
    runs: [{
        id: 'turn:failure',
        status: 'failed',
        startedAt: now - 5_000,
        endedAt: now - 3_000,
        messages: [
            {
                id: 'fixture-failure-user',
                role: 'user',
                createdAt: now - 5_000,
                metadata: {},
                content: [{ type: 'text', text: 'Run the report.' }],
                status: 'accepted',
                delivery: 'queue',
                mode: null,
                runId: 'turn:failure',
            },
            {
                id: 'fixture-failure',
                role: 'service',
                createdAt: now - 4_000,
                metadata: {},
                content: [{ type: 'text', text: 'Error: The model request failed.' }],
                failure: { kind: 'usage_limit', message: 'Error: The model request failed.', provider: { id: 'happy' } },
                runId: 'turn:failure',
            },
        ],
    }],
};

const questionState: AgentApiSessionState = {
    ...state,
    sessionId: 'happy-harness-question',
    bootstrap: {
        ...state.bootstrap!,
        agent: {
            ...state.bootstrap!.agent,
            id: 'happy-harness-question',
            status: 'working',
            pendingQuestionId: 'q1',
        },
    },
    runs: [{
        id: 'turn:question',
        status: 'running',
        startedAt: now - 3_000,
        messages: [
            {
                id: 'fixture-question-user',
                role: 'user',
                createdAt: now - 3_000,
                metadata: {},
                content: [{ type: 'text', text: 'Pick a reviewer for this change.' }],
                status: 'accepted',
                delivery: 'queue',
                mode: null,
                runId: 'turn:question',
            },
            {
                id: 'fixture-question-agent',
                role: 'agent',
                createdAt: now - 2_500,
                metadata: {},
                content: [{ type: 'text', text: 'I need your decision before continuing.' }],
                runId: 'turn:question',
            },
        ],
    }],
    questions: {
        q1: {
            id: 'q1',
            agentId: 'happy-harness-question',
            runId: 'turn:question',
            status: 'pending',
            context: 'Choose one reviewer for the cache change.',
            questions: [{
                id: 'reviewer',
                header: 'Reviewer',
                question: 'Who should review this change?',
                multiSelect: false,
                options: [
                    { label: 'Steve', description: 'Owns the desktop app' },
                    { label: 'Kirill', description: '' },
                ],
            }],
            answers: null,
        },
    },
};

const permissionState: AgentApiSessionState = {
    ...questionState,
    sessionId: 'happy-harness-permission',
    bootstrap: {
        ...questionState.bootstrap!,
        agent: { ...questionState.bootstrap!.agent, id: 'happy-harness-permission', pendingQuestionId: 'permission-call' },
    },
    questions: {
        'permission-call': {
            id: 'permission-call',
            agentId: 'happy-harness-permission',
            runId: 'turn:question',
            status: 'pending',
            permission: { toolName: 'bash', input: { command: 'npm test' } },
            questions: [{
                id: 'permission',
                header: 'bash',
                question: 'npm test',
                multiSelect: false,
                options: [
                    { label: 'Allow' },
                    { label: 'Allow for session' },
                    { label: 'Deny' },
                ],
            }],
            answers: null,
        },
    },
};

const presentationSubagents = [{
    id: 'agentchild0000000000000001',
    taskCall: 'call-spawn',
    agentType: 'Claude Code',
    description: 'Review the diff',
    status: 'completed' as const,
    startedAt: now - 11_000,
    updatedAt: now - 7_000,
    prompt: 'Review the diff',
    startModel: 'claude-opus-5-5',
    model: 'claude-opus-4-8',
}];

const session: Session = {
    id: 'happy-harness-fixture',
    seq: 5,
    createdAt: now - 10_000,
    updatedAt: now,
    active: true,
    activeAt: now,
    metadata: { path: '/demo', host: 'demo', flavor: 'happy-agent' } as Session['metadata'],
    metadataVersion: 0,
    agentState: null,
    agentStateVersion: 0,
    thinking: true,
    thinkingAt: now - 1_500,
    presence: 'online',
};

export default React.memo(function HappyHarnessTranscriptFixture() {
    const { theme } = useUnistyles();
    const router = useRouter();
    const { presentations, failure, question, permission, pending, failed, detail } = useLocalSearchParams<{
        presentations?: string;
        failure?: string;
        question?: string;
        permission?: string;
        pending?: string;
        failed?: string;
        detail?: string;
    }>();
    const fixtureState = presentations === '1'
        ? presentationsState
        : failure === '1'
            ? failureState
            : question === '1'
                ? questionState
                : permission === '1'
                    ? permissionState
                    : failed === '1'
                        ? failedPendingState
                        : pending === '1'
                            ? pendingState
                            : state;
    const fixtureSession = presentations === '1'
        ? {
            ...session,
            id: 'happy-harness-presentations',
            seq: 2,
            thinking: false,
            thinkingAt: 0,
            agentState: { subagents: presentationSubagents },
            metadata: { ...session.metadata, flavor: 'happy-agent' } as Session['metadata'],
        }
        : failure === '1'
            ? {
                ...session,
                id: 'happy-harness-failure',
                seq: 2,
                thinking: false,
                thinkingAt: 0,
                metadata: { ...session.metadata, flavor: 'happy-agent' } as Session['metadata'],
            }
            : question === '1'
                ? {
                    ...session,
                    id: 'happy-harness-question',
                    seq: 2,
                    thinking: true,
                    thinkingAt: now - 3_000,
                    metadata: { ...session.metadata, flavor: 'happy-agent' } as Session['metadata'],
                }
                : permission === '1'
                    ? {
                        ...session,
                        id: 'happy-harness-permission',
                        seq: 2,
                        thinking: true,
                        thinkingAt: now - 3_000,
                        metadata: { ...session.metadata, flavor: 'happy-agent' } as Session['metadata'],
                    }
                    : failed === '1'
                        ? {
                            ...session,
                            id: 'happy-harness-failed-pending',
                            seq: 2,
                            thinking: false,
                            thinkingAt: 0,
                            metadata: { ...session.metadata, flavor: 'happy-agent' } as Session['metadata'],
                        }
                        : pending === '1'
                            ? {
                                ...session,
                                id: 'happy-harness-pending',
                                seq: 2,
                                thinking: false,
                                thinkingAt: 0,
                                metadata: { ...session.metadata, flavor: 'happy-agent' } as Session['metadata'],
                            }
                            : session;
    if (detail) {
        const mediaTreeItem = detail === 'media_tree'
            ? {
                ...presentationTypes.find((candidate) => candidate.presentation.type === 'media')!,
                id: 'call-media-tree',
                presentation: {
                    type: 'media',
                    items: (presentationTypes.find((candidate) => candidate.presentation.type === 'media')!.presentation as { items: unknown[] }).items,
                    layout: {
                        type: 'tree',
                        root: [
                            {
                                type: 'element',
                                tag: 'figure',
                                style: { display: 'flex', flexDirection: 'column', gap: '8px' },
                                children: [
                                    {
                                        type: 'element',
                                        tag: 'div',
                                        style: { display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '8px' },
                                        children: [
                                            { type: 'item', index: 0 },
                                            { type: 'item', index: 1 },
                                        ],
                                    },
                                    { type: 'text', text: ' ' },
                                    { type: 'item', index: 2 },
                                    { type: 'element', tag: 'figcaption', style: { tone: 'muted', fontSize: 'sm' }, children: [{ type: 'text', text: 'Media tree layout' }] },
                                ],
                            },
                        ],
                    },
                },
            }
            : null;
        const item = mediaTreeItem ?? presentationTypes.find((candidate) => candidate.presentation.type === detail);
        if (item) {
            const detailMessage: HappyHarnessToolCallMessage = {
                kind: 'tool-call',
                id: `detail-${item.id}`,
                localId: null,
                createdAt: now - 1_000,
                tool: {
                    name: item.name,
                    callId: item.id,
                    state: 'completed',
                    input: {},
                    description: null,
                    createdAt: now - 1_000,
                    startedAt: now - 1_000,
                    completedAt: now - 500,
                },
                children: [],
                presentation: item.presentation as any,
            };
            return (
                <ScrollView
                    testID="happy-harness-presentation-detail-fixture"
                    style={{ flex: 1, backgroundColor: theme.colors.surface }}
                    contentContainerStyle={{ padding: 16 }}
                >
                    <HappyHarnessPresentationDetail
                        message={detailMessage}
                        sessionId={session.id}
                        subagentId="child-fixture"
                    />
                </ScrollView>
            );
        }
    }
    return (
        <View style={{ flex: 1, backgroundColor: theme.colors.surface }}>
            {presentations === '1' && (
                <View style={{ flexDirection: 'row', gap: 6, paddingHorizontal: 12, paddingVertical: 8 }}>
                    {(['gen_ui', 'file_diff', 'media', 'media_tree'] as const).map((type) => (
                        <Pressable
                            key={type}
                            testID={`happy-harness-dev-detail-${type}`}
                            onPress={() => router.push(`/dev/happy-harness-transcript?presentations=1&detail=${type}`)}
                            style={{ paddingHorizontal: 8, paddingVertical: 6, borderRadius: 8, backgroundColor: theme.colors.surfaceHigh }}
                        >
                            <Text style={{ color: theme.colors.text, fontSize: 12 }}>{type === 'media_tree' ? 'tree' : type === 'file_diff' ? 'diff' : type}</Text>
                        </Pressable>
                    ))}
                </View>
            )}
            <HappyHarnessChatList session={fixtureSession} state={fixtureState} />
        </View>
    );
});
