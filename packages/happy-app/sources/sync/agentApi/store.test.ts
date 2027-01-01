import { describe, expect, it, vi } from 'vitest';
import type { AgentWireBootstrap, AgentWireMode, AgentWireRun } from '@slopus/happy-wire';
import { HappyAgentApiClient } from './client';
import {
    AgentApiSessionStore,
    createAgentApiInitialState,
    reduceAgentApiEvent,
    type AgentApiPendingMessage,
    type AgentApiSessionState,
} from './store';

const mode: AgentWireMode = {
    providerId: 'happy',
    modelId: 'deepseek-flash',
    effort: 'medium',
    serviceTier: null,
    permissionMode: 'auto',
};

function bootstrap(): AgentWireBootstrap {
    return {
        agent: { id: 'agent-1', workspaceId: '/work/repo', status: 'idle', title: 'Fix cache' },
        mode,
        draft: null,
        pending: [],
        subagents: [],
        context: null,
        slashCommands: [],
    };
}

function run(id: string, overrides: Partial<AgentWireRun> = {}): AgentWireRun {
    return {
        id,
        status: 'running',
        startedAt: 100,
        messages: [],
        ...overrides,
    };
}

function makeStore(
    fetchImpl: (url: string, init?: RequestInit) => Promise<Response>,
    initialState?: AgentApiSessionState,
) {
    const client = new HappyAgentApiClient({
        baseUrl: 'http://10.0.0.2:55673',
        machineKey: new Uint8Array(32),
        fetchImpl,
        getToken: vi.fn(async () => ({ token: 't1' })),
        invalidateToken: vi.fn(),
    });
    return new AgentApiSessionStore({ sessionId: 'agent-1', client, ...(initialState ? { initialState } : {}) });
}

describe('reduceAgentApiEvent', () => {
    it('applies run lifecycle and message events to the transcript', () => {
        let state = createAgentApiInitialState('agent-1');
        state = reduceAgentApiEvent(state, {
            type: 'run.started',
            cursor: '1',
            payload: { run: run('turn:t1'), acceptedMessageIds: null },
        });
        expect(state.runs).toHaveLength(1);
        expect(state.lastCursor).toBe('1');

        state = reduceAgentApiEvent(state, {
            type: 'message.created',
            cursor: '2',
            payload: {
                runId: 'turn:t1',
                message: {
                    id: 'turn:turn:t1:assistant',
                    role: 'agent',
                    createdAt: 101,
                    metadata: {},
                    content: [],
                    runId: 'turn:t1',
                },
            },
        });
        state = reduceAgentApiEvent(state, {
            type: 'message.delta',
            cursor: '3',
            payload: {
                runId: 'turn:t1',
                messageId: 'turn:turn:t1:assistant',
                blockIndex: 0,
                offset: 0,
                append: 'Hello',
            },
        });
        expect(state.runs[0]!.messages?.[0]?.content[0]).toEqual({ type: 'text', text: 'Hello' });

        state = reduceAgentApiEvent(state, {
            type: 'message.updated',
            cursor: '4',
            payload: {
                runId: 'turn:t1',
                message: {
                    id: 'turn:turn:t1:assistant',
                    role: 'agent',
                    createdAt: 101,
                    metadata: {},
                    content: [
                        { type: 'text', text: 'Hello' },
                        { type: 'tool_call', id: 'call-1', name: 'read_file', status: 'completed', arguments: {}, result: 'ok' },
                    ],
                    runId: 'turn:t1',
                },
            },
        });
        expect(state.runs[0]!.messages?.[0]?.content[1]).toMatchObject({ type: 'tool_call', status: 'completed' });

        state = reduceAgentApiEvent(state, {
            type: 'run.finished',
            cursor: '5',
            payload: { run: run('turn:t1', { status: 'completed', endedAt: 200 }) },
        });
        expect(state.runs[0]).toMatchObject({ status: 'completed', endedAt: 200 });
        // A run summary without messages must not erase the loaded transcript.
        expect(state.runs[0]!.messages).toHaveLength(1);
    });

    it('creates a synthetic run for a live delta before run.started', () => {
        let state = createAgentApiInitialState('agent-1');
        state = reduceAgentApiEvent(state, {
            type: 'message.delta',
            cursor: '1',
            payload: {
                runId: 'turn:t1',
                messageId: 'assistant-1',
                blockIndex: 0,
                offset: 0,
                append: 'hi',
            },
        });
        expect(state.runs[0]!.id).toBe('turn:t1');
        expect(state.runs[0]!.messages?.[0]?.content[0]).toEqual({ type: 'text', text: 'hi' });
    });

    it('mends a delta gap with a full partial snapshot and ignores stale partials', () => {
        let state = createAgentApiInitialState('agent-1');
        state = reduceAgentApiEvent(state, {
            type: 'message.created',
            cursor: '1',
            payload: {
                runId: 'turn:t1',
                seq: 1,
                message: {
                    id: 'assistant-1',
                    role: 'agent',
                    createdAt: 100,
                    metadata: {},
                    content: [],
                    runId: 'turn:t1',
                },
            },
        });
        state = reduceAgentApiEvent(state, {
            type: 'message.delta',
            cursor: '2',
            payload: {
                runId: 'turn:t1',
                seq: 2,
                messageId: 'assistant-1',
                blockIndex: 0,
                offset: 0,
                append: 'Hel',
            },
        });
        state = reduceAgentApiEvent(state, {
            type: 'message.partial',
            cursor: '3',
            payload: {
                runId: 'turn:t1',
                seq: 3,
                message: {
                    id: 'assistant-1',
                    role: 'agent',
                    createdAt: 100,
                    metadata: {},
                    content: [{ type: 'text', text: 'Hello' }],
                    runId: 'turn:t1',
                },
            },
        });
        expect(state.runs[0]!.messages?.[0]?.content[0]).toEqual({ type: 'text', text: 'Hello' });
        state = reduceAgentApiEvent(state, {
            type: 'message.partial',
            cursor: '4',
            payload: {
                runId: 'turn:t1',
                seq: 2,
                message: {
                    id: 'assistant-1',
                    role: 'agent',
                    createdAt: 100,
                    metadata: {},
                    content: [{ type: 'text', text: 'He' }],
                    runId: 'turn:t1',
                },
            },
        });
        expect(state.runs[0]!.messages?.[0]?.content[0]).toEqual({ type: 'text', text: 'Hello' });
        state = reduceAgentApiEvent(state, {
            type: 'message.delta',
            cursor: '5',
            payload: {
                runId: 'turn:t1',
                seq: 4,
                messageId: 'assistant-1',
                blockIndex: 0,
                offset: 5,
                append: ' world',
            },
        });
        expect(state.runs[0]!.messages?.[0]?.content[0]).toEqual({ type: 'text', text: 'Hello world' });
    });

    it('does not append a delta twice when its chunk is already in the snapshot or was redelivered', () => {
        let state = createAgentApiInitialState('agent-1');
        state = reduceAgentApiEvent(state, {
            type: 'message.created',
            cursor: '1',
            payload: {
                runId: 'turn:t1',
                message: {
                    id: 'assistant-1',
                    role: 'agent',
                    createdAt: 100,
                    metadata: {},
                    content: [{ type: 'text', text: 'Hello' }],
                    runId: 'turn:t1',
                },
            },
        });
        state = reduceAgentApiEvent(state, {
            type: 'message.delta',
            cursor: '2',
            payload: {
                runId: 'turn:t1',
                seq: 2,
                messageId: 'assistant-1',
                blockIndex: 0,
                offset: 0,
                append: 'Hello',
            },
        });
        expect(state.runs[0]!.messages?.[0]?.content[0]).toEqual({ type: 'text', text: 'Hello' });
        state = reduceAgentApiEvent(state, {
            type: 'message.delta',
            cursor: '3',
            payload: {
                runId: 'turn:t1',
                seq: 3,
                messageId: 'assistant-1',
                blockIndex: 0,
                offset: 5,
                append: ' world',
            },
        });
        state = reduceAgentApiEvent(state, {
            type: 'message.delta',
            cursor: '4',
            payload: {
                runId: 'turn:t1',
                seq: 3,
                messageId: 'assistant-1',
                blockIndex: 0,
                offset: 5,
                append: ' world',
            },
        });
        expect(state.runs[0]!.messages?.[0]?.content[0]).toEqual({ type: 'text', text: 'Hello world' });
    });

    it('clamps a delta past missing blocks instead of creating sparse content', () => {
        let state = createAgentApiInitialState('agent-1');
        state = reduceAgentApiEvent(state, {
            type: 'message.created',
            cursor: '1',
            payload: {
                runId: 'turn:t1',
                message: {
                    id: 'assistant-1',
                    role: 'agent',
                    createdAt: 100,
                    metadata: {},
                    content: [{ type: 'tool_call', id: 'call-1', name: 'tool', status: 'completed', arguments: {}, result: 'ok' }],
                    runId: 'turn:t1',
                },
            },
        });
        state = reduceAgentApiEvent(state, {
            type: 'message.delta',
            cursor: '2',
            payload: {
                runId: 'turn:t1',
                seq: 2,
                messageId: 'assistant-1',
                blockIndex: 13,
                offset: 0,
                append: 'The sub-agent finished',
            },
        });
        const content = state.runs[0]!.messages![0]!.content as unknown[];
        expect(Object.keys(content)).toEqual(['0', '1']);
        expect(content.every((block) => block && typeof (block as { type?: unknown }).type === 'string')).toBe(true);
        expect(content[1]).toEqual({ type: 'text', text: 'The sub-agent finished' });
    });

    it('ignores a stale updated snapshot after a newer message sequence', () => {
        let state = createAgentApiInitialState('agent-1');
        state = reduceAgentApiEvent(state, {
            type: 'message.created',
            cursor: '1',
            payload: {
                runId: 'turn:t1',
                message: {
                    id: 'assistant-1',
                    role: 'agent',
                    createdAt: 100,
                    metadata: {},
                    content: [],
                    runId: 'turn:t1',
                },
            },
        });
        state = reduceAgentApiEvent(state, {
            type: 'message.updated',
            cursor: '2',
            payload: {
                runId: 'turn:t1',
                seq: 5,
                message: {
                    id: 'assistant-1',
                    role: 'agent',
                    createdAt: 100,
                    metadata: {},
                    content: [{ type: 'text', text: 'Hello world' }],
                    runId: 'turn:t1',
                },
            },
        });
        state = reduceAgentApiEvent(state, {
            type: 'message.updated',
            cursor: '3',
            payload: {
                runId: 'turn:t1',
                seq: 4,
                message: {
                    id: 'assistant-1',
                    role: 'agent',
                    createdAt: 100,
                    metadata: {},
                    content: [{ type: 'text', text: 'Hello' }],
                    runId: 'turn:t1',
                },
            },
        });
        expect(state.runs[0]!.messages![0]!.content[0]).toEqual({ type: 'text', text: 'Hello world' });
    });

    it('moves an accepted optimistic user message into the started run without leaving an empty run', () => {
        let state = createAgentApiInitialState('agent-1');
        state = reduceAgentApiEvent(state, {
            type: 'message.created',
            cursor: '1',
            payload: {
                runId: null,
                message: {
                    id: 'local-1',
                    role: 'user',
                    createdAt: 100,
                    metadata: {},
                    content: [{ type: 'text', text: 'hello' }],
                    status: 'accepted',
                    delivery: 'queue',
                    mode: null,
                    runId: null,
                },
            },
        });
        expect(state.runs.map((item) => item.id)).toEqual(['run:local-1']);
        state = reduceAgentApiEvent(state, {
            type: 'run.started',
            cursor: '2',
            payload: { run: run('turn:t1'), acceptedMessageIds: ['local-1'] },
        });
        expect(state.runs.map((item) => item.id)).toEqual(['turn:t1']);
        expect(state.runs[0]!.messages?.[0]).toMatchObject({ id: 'local-1', runId: 'turn:t1' });
    });

    it('merges agent, context, draft, slash and question updates', () => {
        let state: AgentApiSessionState = { ...createAgentApiInitialState('agent-1'), bootstrap: bootstrap() };
        state = reduceAgentApiEvent(state, {
            type: 'agent.updated',
            cursor: '1',
            payload: { agentId: 'agent-1', changes: { status: 'working', title: 'Renamed' } },
        });
        expect(state.bootstrap!.agent).toMatchObject({ status: 'working', title: 'Renamed' });

        state = reduceAgentApiEvent(state, {
            type: 'agent.context.updated',
            cursor: '2',
            payload: {
                context: {
                    approximate: false,
                    contextTokens: 1234,
                    contextWindow: 100000,
                    modelId: 'deepseek-flash',
                    providerId: 'happy',
                },
            },
        });
        expect(state.bootstrap!.context?.contextTokens).toBe(1234);

        state = reduceAgentApiEvent(state, {
            type: 'agent.draft.updated',
            cursor: '3',
            payload: { draft: { value: { text: 'unfinished', ...mode }, updatedAt: 10 } },
        });
        expect(state.bootstrap!.draft?.value?.text).toBe('unfinished');

        state = reduceAgentApiEvent(state, {
            type: 'agent.slash_commands.updated',
            cursor: '4',
            payload: { slashCommands: [{ name: 'compact', hasArguments: false, description: 'Compact' }] },
        });
        expect(state.bootstrap!.slashCommands?.[0]?.name).toBe('compact');

        state = reduceAgentApiEvent(state, {
            type: 'question.created',
            cursor: '5',
            payload: {
                question: {
                    id: 'q1',
                    status: 'pending',
                    questions: [{ id: 'q', question: 'Proceed?', options: [{ label: 'Yes' }] }],
                },
            },
        });
        expect(state.questions.q1?.status).toBe('pending');
        state = reduceAgentApiEvent(state, {
            type: 'question.updated',
            cursor: '6',
            payload: { questionId: 'q1', changes: { status: 'answered', answers: { q: ['Yes'] } } },
        });
        expect(state.questions.q1).toMatchObject({ status: 'answered', answers: { q: ['Yes'] } });
    });


    it('keeps child-agent events out of the main transcript while preserving subagent updates', () => {
        let state: AgentApiSessionState = {
            ...createAgentApiInitialState('agent-1'),
            bootstrap: {
                agent: { id: 'agent-1', workspaceId: '/work', status: 'working' },
                mode,
                draft: null,
                pending: [],
                subagents: [],
                context: null,
                slashCommands: [],
            },
        };
        state = reduceAgentApiEvent(state, {
            type: 'run.started',
            cursor: '1',
            payload: { agentId: 'child-1', run: run('turn:child-1:t1'), acceptedMessageIds: null },
        });
        state = reduceAgentApiEvent(state, {
            type: 'message.created',
            cursor: '2',
            payload: {
                agentId: 'child-1',
                runId: 'turn:child-1:t1',
                message: {
                    id: 'child-message',
                    role: 'agent',
                    createdAt: 1,
                    metadata: {},
                    content: [{ type: 'text', text: 'child only' }],
                    runId: 'turn:child-1:t1',
                },
            },
        });
        expect(state.runs).toEqual([]);
        expect(state.lastCursor).toBe('2');

        state = reduceAgentApiEvent(state, {
            type: 'agent.created',
            cursor: '3',
            payload: {
                agent: {
                    id: 'child-1',
                    workspaceId: '/work',
                    parentAgentId: 'agent-1',
                    title: 'Explore',
                    status: 'working',
                },
            },
        });
        expect(state.bootstrap?.subagents).toMatchObject([{ id: 'child-1', title: 'Explore' }]);
        expect(state.runs).toEqual([]);

        state = reduceAgentApiEvent(state, {
            type: 'run.started',
            cursor: '4',
            payload: { agentId: 'agent-1', run: run('turn:t1'), acceptedMessageIds: null },
        });
        expect(state.runs.map((item) => item.id)).toEqual(['turn:t1']);
    });

    it('ignores unknown event types while still advancing the cursor', () => {
        const before = createAgentApiInitialState('agent-1');
        const after = reduceAgentApiEvent(before, { type: 'future.event', cursor: '9', payload: {} });
        expect(after.lastCursor).toBe('9');
        expect(after.runs).toBe(before.runs);
    });

    it('moves a mid-turn steering prompt into the active run and keeps both assistant segments around it', () => {
        let state: AgentApiSessionState = { ...createAgentApiInitialState('agent-1'), bootstrap: bootstrap() };
        state = reduceAgentApiEvent(state, {
            type: 'run.started',
            cursor: '1',
            payload: { agentId: 'agent-1', run: run('turn:t1'), acceptedMessageIds: null },
        });
        state = reduceAgentApiEvent(state, {
            type: 'message.created',
            cursor: '2',
            payload: {
                agentId: 'agent-1',
                runId: 'turn:t1',
                message: {
                    id: 'turn:turn:t1:assistant',
                    role: 'agent',
                    createdAt: 101,
                    metadata: {},
                    content: [{ type: 'text', text: 'Before' }],
                    runId: 'turn:t1',
                },
            },
        });
        state = reduceAgentApiEvent(state, {
            type: 'message.created',
            cursor: '3',
            payload: {
                agentId: 'agent-1',
                runId: null,
                message: {
                    id: 'steer-mid',
                    role: 'user',
                    createdAt: 102,
                    metadata: {},
                    content: [{ type: 'text', text: 'Turn left' }],
                    status: 'pending',
                    delivery: 'steer',
                    mode,
                    runId: null,
                },
            },
        });
        expect(state.pending.map((message) => message.id)).toEqual(['steer-mid']);

        state = reduceAgentApiEvent(state, {
            type: 'message.updated',
            cursor: '4',
            payload: {
                agentId: 'agent-1',
                runId: 'turn:t1',
                message: {
                    id: 'steer-mid',
                    role: 'user',
                    createdAt: 102,
                    metadata: {},
                    content: [{ type: 'text', text: 'Turn left' }],
                    status: 'accepted',
                    delivery: 'steer',
                    mode,
                    runId: 'turn:t1',
                },
            },
        });
        state = reduceAgentApiEvent(state, {
            type: 'message.created',
            cursor: '5',
            payload: {
                agentId: 'agent-1',
                runId: 'turn:t1',
                message: {
                    id: 'turn:turn:t1:assistant:2',
                    role: 'agent',
                    createdAt: 103,
                    metadata: {},
                    content: [{ type: 'text', text: 'After' }],
                    runId: 'turn:t1',
                },
            },
        });

        expect(state.pending).toEqual([]);
        expect(state.runs[0]!.messages!.map((message) => message.id)).toEqual([
            'turn:turn:t1:assistant',
            'steer-mid',
            'turn:turn:t1:assistant:2',
        ]);
    });

    it('keeps pending steering messages until a run accepts them and ignores stale drafts', () => {
        let state: AgentApiSessionState = { ...createAgentApiInitialState('agent-1'), bootstrap: bootstrap() };
        state = reduceAgentApiEvent(state, {
            type: 'message.created',
            cursor: '1',
            payload: {
                runId: null,
                message: {
                    id: 'steer-1',
                    role: 'user',
                    createdAt: 100,
                    metadata: {},
                    content: [{ type: 'text', text: 'change plan' }],
                    status: 'pending',
                    delivery: 'steer',
                    mode,
                    runId: null,
                },
            },
        });
        expect(state.pending).toHaveLength(1);
        expect(state.runs).toEqual([]);
        state = reduceAgentApiEvent(state, {
            type: 'run.started',
            cursor: '2',
            payload: { run: run('turn:t1'), acceptedMessageIds: ['steer-1'] },
        });
        expect(state.pending).toEqual([]);
        expect(state.runs[0]!.messages?.[0]).toMatchObject({ id: 'steer-1', status: 'accepted', runId: 'turn:t1' });

        state = reduceAgentApiEvent(state, {
            type: 'agent.draft.updated',
            cursor: '3',
            payload: { agentId: 'agent-1', draft: { value: { text: 'newer', ...mode }, updatedAt: 200 } },
        });
        expect(state.bootstrap!.draft?.value?.text).toBe('newer');
        state = reduceAgentApiEvent(state, {
            type: 'agent.draft.updated',
            cursor: '4',
            payload: { agentId: 'agent-1', draft: { value: { text: 'stale', ...mode }, updatedAt: 100 } },
        });
        expect(state.bootstrap!.draft?.value?.text).toBe('newer');
        // A child's context/draft never replaces the main composer state.
        state = reduceAgentApiEvent(state, {
            type: 'agent.context.updated',
            cursor: '5',
            payload: {
                agentId: 'child-1',
                context: { approximate: true, contextTokens: 1, contextWindow: null, modelId: 'm', providerId: 'p' },
            },
        });
        expect(state.bootstrap!.context).toBeNull();
    });

    it('treats a live standalone service notice as a completed run', () => {
        let state = createAgentApiInitialState('agent-1');
        state = reduceAgentApiEvent(state, {
            type: 'message.created',
            cursor: '1',
            payload: {
                runId: 'standalone:local-1',
                message: {
                    id: 'local-1',
                    role: 'service',
                    createdAt: 55,
                    metadata: {},
                    content: [{ type: 'text', text: 'Provider context was reset.' }],
                    runId: 'standalone:local-1',
                },
            },
        });
        expect(state.runs).toHaveLength(1);
        expect(state.runs[0]).toMatchObject({
            id: 'standalone:local-1',
            kind: 'standalone',
            status: 'completed',
            endedAt: 55,
        });
    });
});

describe('AgentApiSessionStore', () => {
    it('drops a stale cached copy of a live service notice on initialize', async () => {
        const text = 'Provider context was reset. Durable conversation history was handed off to the new provider.';
        const canonical = {
            id: 'standalone:cmyd43qb8jj4a012a4jpbiooo',
            kind: 'standalone' as const,
            status: 'completed' as const,
            startedAt: 100,
            endedAt: 100,
            messages: [{
                id: 'cmyd43qb8jj4a012a4jpbiooo',
                role: 'service' as const,
                createdAt: 100,
                metadata: {},
                content: [{ type: 'text' as const, text }],
                runId: 'standalone:cmyd43qb8jj4a012a4jpbiooo',
            }],
        };
        const stale = {
            id: 'standalone:a5emwlv57a7zzul6pi4s3vk9',
            status: 'running' as const,
            startedAt: 100,
            messages: [{
                id: 'a5emwlv57a7zzul6pi4s3vk9',
                role: 'service' as const,
                createdAt: 100,
                metadata: {},
                content: [{ type: 'text' as const, text }],
                runId: 'standalone:a5emwlv57a7zzul6pi4s3vk9',
            }],
        };
        const cached: AgentApiSessionState = {
            ...createAgentApiInitialState('agent-1'),
            availability: 'available',
            bootstrap: { ...bootstrap(), cursor: '4' } as AgentWireBootstrap,
            runs: [run('turn:t1', { status: 'completed', endedAt: 200 }), canonical, stale],
            lastCursor: '4',
        };
        let messageCalls = 0;
        const fetchImpl = vi.fn(async (url: string) => {
            if (String(url).includes('/v0/config')) return Promise.resolve(new Response(JSON.stringify({ config: {} }), { status: 200 }));
            if (url.endsWith('/bootstrap')) return Promise.resolve(new Response(JSON.stringify({ ...bootstrap(), cursor: '4' }), { status: 200 }));
            if (url.includes('/messages')) {
                messageCalls += 1;
                return Promise.resolve(new Response(JSON.stringify({ runs: [], hasMore: false }), { status: 200 }));
            }
            return Promise.resolve(new Response('{}', { status: 404 }));
        });
        const store = makeStore(fetchImpl as unknown as (url: string, init?: RequestInit) => Promise<Response>, cached);
        await store.initialize();
        expect(messageCalls).toBe(0);
        expect(store.getState().runs.map((item) => item.id)).toEqual([
            'turn:t1',
            'standalone:cmyd43qb8jj4a012a4jpbiooo',
        ]);
    });

    it('loads bootstrap and messages, and marks old daemons unsupported', async () => {
        const fetchImpl = vi.fn(async (url: string) => {
            if (String(url).includes('/v0/config')) return Promise.resolve(new Response(JSON.stringify({ config: {} }), { status: 200 }));
            if (url.endsWith('/v0/health')) return new Response(JSON.stringify({ ready: true, capabilities: {} }), { status: 200 });
            if (url.endsWith('/bootstrap')) return new Response(JSON.stringify(bootstrap()), { status: 200 });
            return new Response(JSON.stringify({ runs: [run('turn:t1')], hasMore: false, cursor: '7' }), { status: 200 });
        });
        const store = makeStore(fetchImpl as unknown as (url: string, init?: RequestInit) => Promise<Response>);
        expect(await store.initialize()).toBe('available');
        expect(store.getState()).toMatchObject({
            availability: 'available',
            lastCursor: '7',
            bootstrap: { agent: { id: 'agent-1' } },
            runs: [{ id: 'turn:t1' }],
        });

        const oldDaemon = makeStore(vi.fn(async () => new Response(JSON.stringify({ error: 'no route' }), { status: 404 })) as unknown as (url: string, init?: RequestInit) => Promise<Response>);
        expect(await oldDaemon.initialize()).toBe('unsupported');
        expect(oldDaemon.getState().availability).toBe('unsupported');
    });

    it('skips the full messages projection when the daemon cursor still matches the snapshot', async () => {
        let cursor = '6';
        let messageCalls = 0;
        let latestRuns = [run('turn:t1')];
        const fetchImpl = vi.fn(async (url: string) => {
            if (String(url).includes('/v0/config')) return Promise.resolve(new Response(JSON.stringify({ config: {} }), { status: 200 }));
            if (url.endsWith('/v0/health')) return new Response(JSON.stringify({ ready: true, capabilities: {} }), { status: 200 });
            if (url.endsWith('/bootstrap')) return new Response(JSON.stringify({ ...bootstrap(), cursor }), { status: 200 });
            messageCalls += 1;
            return new Response(JSON.stringify({ runs: latestRuns, hasMore: false, cursor }), { status: 200 });
        });
        const first = makeStore(fetchImpl as unknown as (url: string, init?: RequestInit) => Promise<Response>);
        await first.initialize();
        expect(first.getState()).toMatchObject({ lastCursor: '6', runs: [{ id: 'turn:t1' }] });
        expect(messageCalls).toBe(1);

        const second = makeStore(
            fetchImpl as unknown as (url: string, init?: RequestInit) => Promise<Response>,
            first.getState(),
        );
        await second.initialize();
        expect(messageCalls).toBe(1);
        expect(second.getState()).toMatchObject({ lastCursor: '6', runs: [{ id: 'turn:t1' }] });

        cursor = '7';
        latestRuns = [run('turn:t1'), run('turn:t2')];
        const third = makeStore(
            fetchImpl as unknown as (url: string, init?: RequestInit) => Promise<Response>,
            second.getState(),
        );
        await third.initialize();
        expect(messageCalls).toBe(2);
        expect(third.getState().runs.map((item) => item.id)).toEqual(['turn:t1', 'turn:t2']);
    });

    it('refreshes a cached transcript with the latest page while preserving older runs', async () => {
        let cursor = '10';
        const messageUrls: string[] = [];
        let fullRuns = ['r1', 'r2', 'r3', 'r4', 'r5'].map((id) => run(id));
        const fetchImpl = vi.fn(async (url: string) => {
            if (String(url).includes('/v0/config')) return Promise.resolve(new Response(JSON.stringify({ config: {} }), { status: 200 }));
            if (url.endsWith('/v0/health')) return new Response(JSON.stringify({ ready: true, capabilities: {} }), { status: 200 });
            if (url.endsWith('/bootstrap')) return new Response(JSON.stringify({ ...bootstrap(), cursor }), { status: 200 });
            messageUrls.push(url);
            const limit = Number(new URL(url).searchParams.get('limit'));
            return new Response(JSON.stringify({ runs: fullRuns.slice(-limit), hasMore: fullRuns.length > limit, cursor }), { status: 200 });
        });
        const first = makeStore(fetchImpl as unknown as (url: string, init?: RequestInit) => Promise<Response>);
        await first.initialize();
        expect(first.getState().runs.map((item) => item.id)).toEqual(['r1', 'r2', 'r3', 'r4', 'r5']);
        expect(messageUrls).toHaveLength(1);

        cursor = '11';
        fullRuns = [
            ...fullRuns.slice(0, 4),
            run('r5', { status: 'completed', endedAt: 200 }),
            run('r6'),
        ];
        const second = makeStore(
            fetchImpl as unknown as (url: string, init?: RequestInit) => Promise<Response>,
            first.getState(),
        );
        await second.initialize();
        expect(messageUrls.at(-1)).toContain('limit=5');
        expect(second.getState().runs.map((item) => item.id)).toEqual([
            'r1', 'r2', 'r3', 'r4', 'r5', 'r6',
        ]);
        expect(second.getState().runs[4]).toMatchObject({ status: 'completed', endedAt: 200 });
        expect(second.getState().hasMore).toBe(false);
    });

    it('cold-opens with the latest runs page before bootstrap resolves', async () => {
        let resolveBootstrap: ((response: Response) => void) | null = null;
        const fetchImpl = vi.fn((url: string) => {
            if (String(url).includes('/v0/config')) return Promise.resolve(new Response(JSON.stringify({ config: {} }), { status: 200 }));
            if (url.endsWith('/bootstrap')) {
                return new Promise<Response>((resolve) => { resolveBootstrap = resolve; });
            }
            if (url.includes('/messages?')) {
                return Promise.resolve(new Response(JSON.stringify({
                    runs: ['t10', 't11', 't12', 't13', 't14'].map((id) => run(id)),
                    hasMore: true,
                    cursor: '14',
                }), { status: 200 }));
            }
            return Promise.resolve(new Response('{}', { status: 404 }));
        });
        const store = makeStore(fetchImpl as unknown as (url: string, init?: RequestInit) => Promise<Response>);
        const pending = store.initialize();

        await vi.waitFor(() => {
            expect(fetchImpl.mock.calls.some(([url]) => String(url).endsWith('/bootstrap'))).toBe(true);
            expect(fetchImpl.mock.calls.some(([url]) => String(url).endsWith('/messages?limit=5'))).toBe(true);
        });
        expect(fetchImpl.mock.calls.some(([url]) => String(url).includes('limit=50'))).toBe(false);

        resolveBootstrap!(new Response(JSON.stringify(bootstrap()), { status: 200 }));
        expect(await pending).toBe('available');
        expect(store.getState()).toMatchObject({
            availability: 'available',
            hasMore: true,
            lastCursor: '14',
        });
        expect(store.getState().runs.map((item) => item.id)).toEqual(['t10', 't11', 't12', 't13', 't14']);
    });

    it('loads older history before the oldest run and keeps live state across pages', async () => {
        const requests: URL[] = [];
        const fetchImpl = vi.fn(async (url: string) => {
            if (String(url).includes('/v0/config')) return Promise.resolve(new Response(JSON.stringify({ config: {} }), { status: 200 }));
            const parsed = new URL(url);
            requests.push(parsed);
            if (url.endsWith('/v0/health')) return new Response(JSON.stringify({ ready: true, capabilities: {} }), { status: 200 });
            if (url.endsWith('/bootstrap')) return new Response(JSON.stringify(bootstrap()), { status: 200 });
            if (parsed.pathname.endsWith('/messages')) {
                const before = parsed.searchParams.get('before');
                if (before === 'turn:t4') {
                    return new Response(JSON.stringify({ runs: [run('turn:t2'), run('turn:t3')], hasMore: true }), { status: 200 });
                }
                if (before === 'turn:t2') {
                    return new Response(JSON.stringify({ runs: [run('turn:t1')], hasMore: false }), { status: 200 });
                }
                return new Response(JSON.stringify({ runs: [run('turn:t4', { messages: [{ id: 'm4', role: 'user', createdAt: 1, metadata: {}, content: [{ type: 'text', text: 'four' }], status: 'accepted', delivery: 'queue', mode: null, runId: 'turn:t4' }] }), run('turn:t5')], hasMore: true, cursor: '7' }), { status: 200 });
            }
            return new Response('{}', { status: 404 });
        });
        const store = makeStore(fetchImpl as unknown as (url: string, init?: RequestInit) => Promise<Response>);
        await store.initialize();
        expect(store.getState()).toMatchObject({ hasMore: true, loadingOlder: false, olderError: null, lastCursor: '7' });

        await store.loadOlder(2);
        const olderRequest = requests.filter((request) => request.searchParams.get('before')).at(-1)!;
        expect(olderRequest.searchParams.get('before')).toBe('turn:t4');
        expect(olderRequest.searchParams.get('limit')).toBe('2');
        expect(store.getState().runs.map((item) => item.id)).toEqual(['turn:t2', 'turn:t3', 'turn:t4', 'turn:t5']);
        expect(store.getState().runs[2]!.messages?.[0]?.id).toBe('m4');
        expect(store.getState()).toMatchObject({ hasMore: true, loadingOlder: false, olderError: null, lastCursor: '7' });

        await store.loadOlder(2);
        expect(store.getState().runs.map((item) => item.id)).toEqual(['turn:t1', 'turn:t2', 'turn:t3', 'turn:t4', 'turn:t5']);
        expect(store.getState().hasMore).toBe(false);
        // No older page is requested once the daemon says there is none.
        const countBefore = requests.length;
        await store.loadOlder(2);
        expect(requests.length).toBe(countBefore);
    });

    it('keeps loaded older pages when refreshing the latest window', async () => {
        let latestRuns = [run('turn:t4'), run('turn:t5')];
        let latestHasMore = true;
        const fetchImpl = vi.fn(async (url: string) => {
            if (String(url).includes('/v0/config')) return Promise.resolve(new Response(JSON.stringify({ config: {} }), { status: 200 }));
            const parsed = new URL(url);
            if (url.endsWith('/v0/health')) return new Response(JSON.stringify({ ready: true, capabilities: {} }), { status: 200 });
            if (url.endsWith('/bootstrap')) return new Response(JSON.stringify(bootstrap()), { status: 200 });
            if (parsed.pathname.endsWith('/messages')) {
                const before = parsed.searchParams.get('before');
                if (before === 'turn:t4') {
                    return new Response(JSON.stringify({ runs: [run('turn:t2'), run('turn:t3')], hasMore: false }), { status: 200 });
                }
                return new Response(JSON.stringify({ runs: latestRuns, hasMore: latestHasMore, cursor: '9' }), { status: 200 });
            }
            return new Response('{}', { status: 404 });
        });
        const store = makeStore(fetchImpl as unknown as (url: string, init?: RequestInit) => Promise<Response>);
        await store.initialize();
        await store.loadOlder();
        expect(store.getState()).toMatchObject({
            hasMore: false,
            runs: [{ id: 'turn:t2' }, { id: 'turn:t3' }, { id: 'turn:t4' }, { id: 'turn:t5' }],
        });

        // New runs arrive while the reader is reconnoitring; refresh keeps the older pages and
        // retains the fact that everything older is already loaded.
        latestRuns = [run('turn:t5', { status: 'completed', endedAt: 200 }), run('turn:t6')];
        latestHasMore = true;
        await store.refreshMessages();
        expect(store.getState().runs.map((item) => item.id)).toEqual([
            'turn:t2', 'turn:t3', 'turn:t4', 'turn:t5', 'turn:t6',
        ]);
        expect(store.getState().runs.find((item) => item.id === 'turn:t5')).toMatchObject({ status: 'completed' });
        expect(store.getState().hasMore).toBe(false);
        expect(store.getState().lastCursor).toBe('9');
    });

    it('keeps a paging failure on the transcript and retries cleanly', async () => {
        let failOlder = true;
        const fetchImpl = vi.fn(async (url: string) => {
            if (String(url).includes('/v0/config')) return Promise.resolve(new Response(JSON.stringify({ config: {} }), { status: 200 }));
            const parsed = new URL(url);
            if (url.endsWith('/v0/health')) return new Response(JSON.stringify({ ready: true, capabilities: {} }), { status: 200 });
            if (url.endsWith('/bootstrap')) return new Response(JSON.stringify(bootstrap()), { status: 200 });
            if (parsed.pathname.endsWith('/messages')) {
                if (parsed.searchParams.get('before')) {
                    if (failOlder) return new Response('offline', { status: 503 });
                    return new Response(JSON.stringify({ runs: [run('turn:t1')], hasMore: false }), { status: 200 });
                }
                return new Response(JSON.stringify({ runs: [run('turn:t2')], hasMore: true }), { status: 200 });
            }
            return new Response('{}', { status: 404 });
        });
        const store = makeStore(fetchImpl as unknown as (url: string, init?: RequestInit) => Promise<Response>);
        await store.initialize();
        await store.loadOlder();
        expect(store.getState()).toMatchObject({
            availability: 'available',
            loadingOlder: false,
            hasMore: true,
        });
        expect(store.getState().olderError).toContain('503');
        expect(store.getState().runs.map((item) => item.id)).toEqual(['turn:t2']);

        failOlder = false;
        await store.loadOlder();
        expect(store.getState()).toMatchObject({
            hasMore: false,
            loadingOlder: false,
            olderError: null,
        });
        expect(store.getState().runs.map((item) => item.id)).toEqual(['turn:t1', 'turn:t2']);
    });

    it('loads pending questions from bootstrap and answers them through the question endpoint', async () => {
        const pending = {
            id: 'q1',
            status: 'pending',
            questions: [{
                id: 'q0',
                header: 'Reviewer',
                question: 'Who should review?',
                multiSelect: false,
                options: [{ label: 'Steve' }, { label: 'Kirill' }],
            }],
            answers: null,
        };
        const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
            if (String(url).includes('/v0/config')) return Promise.resolve(new Response(JSON.stringify({ config: {} }), { status: 200 }));
            if (url.endsWith('/v0/health')) return new Response(JSON.stringify({ ready: true, capabilities: {} }), { status: 200 });
            if (url.endsWith('/bootstrap')) return new Response(JSON.stringify({ ...bootstrap(), questions: [pending] }), { status: 200 });
            if (url.endsWith('/messages?limit=5')) return new Response(JSON.stringify({ runs: [], hasMore: false }), { status: 200 });
            if (url.endsWith('/question/q1/answer')) {
                expect(JSON.parse(String(init?.body))).toEqual({ answers: { q0: ['Steve'] } });
                return new Response(JSON.stringify({
                    question: { ...pending, status: 'answered', answers: { q0: ['Steve'] } },
                }), { status: 200 });
            }
            return new Response('{}', { status: 404 });
        });
        const store = makeStore(fetchImpl as unknown as (url: string, init?: RequestInit) => Promise<Response>);
        await store.initialize();
        expect(store.getState().questions.q1).toMatchObject({ id: 'q1', status: 'pending' });
        await store.answerQuestion('q1', { q0: ['Steve'] });
        expect(store.getState().questions.q1).toMatchObject({
            status: 'answered',
            answers: { q0: ['Steve'] },
        });
    });

    it('applies live events and notifies subscribers', async () => {
        const fetchImpl = vi.fn(async (url: string) => {
            if (String(url).includes('/v0/config')) return Promise.resolve(new Response(JSON.stringify({ config: {} }), { status: 200 }));
            if (url.endsWith('/v0/health')) return new Response(JSON.stringify({ ready: true, capabilities: {} }), { status: 200 });
            if (url.endsWith('/bootstrap')) return new Response(JSON.stringify(bootstrap()), { status: 200 });
            if (url.endsWith('/messages?limit=5')) return new Response(JSON.stringify({ runs: [], hasMore: false }), { status: 200 });
            return new Response(JSON.stringify({}), { status: 200 });
        });
        const store = makeStore(fetchImpl as unknown as (url: string, init?: RequestInit) => Promise<Response>);
        await store.initialize();
        const listener = vi.fn();
        store.subscribe(listener);
        store.applyEvent({
            type: 'run.started',
            cursor: '8',
            payload: { run: run('turn:t2'), acceptedMessageIds: null },
        });
        expect(store.getState().runs.map((item) => item.id)).toEqual(['turn:t2']);
        expect(listener).toHaveBeenCalledTimes(1);
        expect(store.getState().lastCursor).toBe('8');
    });

    it('sends optimistically, persists drafts, and keeps API failures from hiding the session', async () => {
        const calls: Array<{ url: string; method: string; body: unknown }> = [];
        const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
            if (String(url).includes('/v0/config')) return Promise.resolve(new Response(JSON.stringify({ config: {} }), { status: 200 }));
            const body = init?.body ? JSON.parse(String(init.body)) : undefined;
            calls.push({ url, method: init?.method ?? 'GET', body });
            if (url.endsWith('/v0/health')) return new Response(JSON.stringify({ ready: true, capabilities: {} }), { status: 200 });
            if (url.endsWith('/bootstrap')) return new Response(JSON.stringify(bootstrap()), { status: 200 });
            if (url.endsWith('/messages?limit=5')) return new Response(JSON.stringify({ runs: [], hasMore: false, cursor: '1' }), { status: 200 });
            if (url.endsWith('/send')) {
                return new Response(JSON.stringify({
                    message: {
                        id: body.id,
                        role: 'user',
                        createdAt: 10,
                        metadata: {},
                        content: [{ type: 'text', text: 'hello' }],
                        status: 'pending',
                        delivery: 'steer',
                        mode,
                        runId: null,
                    },
                    cursor: '2',
                }), { status: 200 });
            }
            if (url.endsWith('/draft')) {
                return new Response(JSON.stringify({ draft: { value: body.draft, updatedAt: body.updatedAt } }), { status: 200 });
            }
            if (url.endsWith('/abort')) return new Response('{}', { status: 502 });
            return new Response('{}', { status: 404 });
        });
        const store = makeStore(fetchImpl as unknown as (url: string, init?: RequestInit) => Promise<Response>);
        await store.initialize();
        const sent = await store.send({ id: 'local-1', text: 'hello', delivery: 'steer', mode });
        expect(sent?.id).toBe('local-1');
        expect(store.getState().pending[0]).toMatchObject({ id: 'local-1', delivery: 'steer' });
        expect(calls.find((call) => call.url.endsWith('/send'))?.body).toMatchObject({ id: 'local-1', text: 'hello' });

        const draft = await store.saveDraft({ ...mode, text: 'half typed' }, 500);
        expect(draft?.value?.text).toBe('half typed');
        expect(store.getState().bootstrap?.draft?.value?.text).toBe('half typed');
        // A failed action must not flip an available session to unavailable.
        await expect(store.abort()).rejects.toBeTruthy();
        expect(store.getState().availability).toBe('available');
    });

    it('does not re-add a pending bubble when the send response lands after SSE acceptance', async () => {
        let resolveSend: ((response: Response) => void) | null = null;
        const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
            if (String(url).includes('/v0/config')) return Promise.resolve(new Response(JSON.stringify({ config: {} }), { status: 200 }));
            const body = init?.body ? JSON.parse(String(init.body)) : undefined;
            if (url.endsWith('/bootstrap')) return new Response(JSON.stringify(bootstrap()), { status: 200 });
            if (url.endsWith('/messages?limit=5')) return new Response(JSON.stringify({ runs: [], hasMore: false, cursor: '0' }), { status: 200 });
            if (url.endsWith('/send')) {
                return await new Promise<Response>((resolve) => { resolveSend = resolve; });
            }
            return new Response('{}', { status: 404 });
        });
        const store = makeStore(fetchImpl as unknown as (url: string, init?: RequestInit) => Promise<Response>);
        await store.initialize();

        const sendPromise = store.send({ id: 'local-race', text: 'hello', delivery: 'steer', mode });
        expect(store.getState().pending.map((message) => message.id)).toEqual(['local-race']);
        store.applyEvent({
            type: 'run.started',
            cursor: '1',
            payload: { run: run('turn:t1'), acceptedMessageIds: ['local-race'] },
        });
        expect(store.getState().pending).toEqual([]);
        expect(store.getState().runs[0]?.messages?.[0]?.id).toBe('local-race');

        await vi.waitFor(() => expect(resolveSend).toBeTypeOf('function'));
        resolveSend!(new Response(JSON.stringify({
            message: {
                id: 'local-race',
                role: 'user',
                createdAt: 101,
                metadata: {},
                content: [{ type: 'text', text: 'hello' }],
                status: 'pending',
                delivery: 'steer',
                mode,
                runId: null,
            },
        }), { status: 200 }));
        await sendPromise;
        expect(store.getState().pending).toEqual([]);
        expect(store.getState().runs[0]?.messages?.filter((message) => message.id === 'local-race')).toHaveLength(1);
    });

    it('keeps an optimistic pending bubble across a snapshot that has not seen it yet', async () => {
        let latestRuns: AgentWireRun[] = [];
        const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
            if (String(url).includes('/v0/config')) return Promise.resolve(new Response(JSON.stringify({ config: {} }), { status: 200 }));
            const body = init?.body ? JSON.parse(String(init.body)) : undefined;
            if (url.endsWith('/v0/health')) return new Response(JSON.stringify({ ready: true, capabilities: {} }), { status: 200 });
            if (url.endsWith('/bootstrap')) return new Response(JSON.stringify(bootstrap()), { status: 200 });
            if (url.endsWith('/messages?limit=5')) return new Response(JSON.stringify({ runs: latestRuns, hasMore: false, cursor: '1' }), { status: 200 });
            if (url.endsWith('/send')) {
                return new Response(JSON.stringify({
                    message: {
                        id: body.id,
                        role: 'user',
                        createdAt: Date.now(),
                        metadata: {},
                        content: [{ type: 'text', text: 'hello' }],
                        status: 'pending',
                        delivery: 'steer',
                        mode,
                        runId: null,
                    },
                }), { status: 200 });
            }
            return new Response('{}', { status: 404 });
        });
        const store = makeStore(fetchImpl as unknown as (url: string, init?: RequestInit) => Promise<Response>);
        await store.initialize();
        await store.send({ id: 'local-live', text: 'hello', delivery: 'steer', mode });
        expect(store.getState().pending.map((message) => message.id)).toEqual(['local-live']);

        // A route change can recreate the controller before the legacy log projection catches up.
        await store.initialize();
        expect(store.getState().pending.map((message) => message.id)).toEqual(['local-live']);

        // Once the message appears in a run, the pending copy is no longer rendered.
        latestRuns = [{
            ...run('turn:t1', { status: 'completed', endedAt: 101 }),
            messages: [{
                id: 'local-live',
                role: 'user',
                createdAt: 100,
                metadata: {},
                content: [{ type: 'text', text: 'hello' }],
                status: 'accepted',
                delivery: 'steer',
                mode,
                runId: 'turn:t1',
            }],
        }];
        await store.initialize();
        expect(store.getState().pending).toEqual([]);
        expect(store.getState().runs[0]?.messages?.[0]?.id).toBe('local-live');
    });

    it('keeps a skill tool_call_request in the optimistic pending message', async () => {
        const calls: Array<{ url: string; body: unknown }> = [];
        const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
            if (String(url).includes('/v0/config')) return Promise.resolve(new Response(JSON.stringify({ config: {} }), { status: 200 }));
            const body = init?.body ? JSON.parse(String(init.body)) : undefined;
            calls.push({ url, body });
            if (url.endsWith('/v0/health')) return new Response(JSON.stringify({ ready: true, capabilities: {} }), { status: 200 });
            if (url.endsWith('/bootstrap')) return new Response(JSON.stringify(bootstrap()), { status: 200 });
            if (url.endsWith('/messages?limit=5')) return new Response(JSON.stringify({ runs: [], hasMore: false, cursor: '1' }), { status: 200 });
            if (url.endsWith('/send')) return new Response(JSON.stringify({ cursor: '2' }), { status: 200 });
            return new Response('{}', { status: 404 });
        });
        const store = makeStore(fetchImpl as unknown as (url: string, init?: RequestInit) => Promise<Response>);
        await store.initialize();
        await store.send({
            id: 'local-skill',
            text: '/code-review the cache',
            delivery: 'steer',
            mode,
            content: [{ type: 'tool_call_request', name: 'read_skill', arguments: { name: 'code-review' } }],
        });
        expect(store.getState().pending[0]?.content).toEqual([
            { type: 'text', text: '/code-review the cache' },
            { type: 'tool_call_request', name: 'read_skill', arguments: { name: 'code-review' } },
        ]);
        expect(calls.find((call) => call.url.endsWith('/send'))?.body).toMatchObject({
            content: [{ type: 'tool_call_request', name: 'read_skill', arguments: { name: 'code-review' } }],
        });
    });

    it('loads the provider directory, refreshes on config.updated and sends switch mutation ids', async () => {
        let capabilities = ['route-switch'];
        let providerName = 'Claude Work';
        const switches: Array<Record<string, unknown>> = [];
        const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
            if (String(url).includes('/v0/config')) {
                return new Response(JSON.stringify({
                    config: {
                        capabilities,
                        providers: {
                            'happy-profile:p1': {
                                name: providerName,
                                type: 'claude',
                                profileId: 'p1',
                                kind: 'profile',
                                compatibility: 'claude',
                                availability: { available: true },
                                models: [{ enabled: true, id: 'claude-sonnet-5', name: 'Sonnet' }],
                            },
                        },
                    },
                }), { status: 200 });
            }
            if (url.endsWith('/bootstrap')) return new Response(JSON.stringify(bootstrap()), { status: 200 });
            if (url.includes('/messages?')) return new Response(JSON.stringify({ runs: [], hasMore: false, cursor: '1' }), { status: 200 });
            if (url.includes('/messages/') && url.endsWith('/switch')) {
                switches.push(init?.body ? JSON.parse(String(init.body)) : {});
                return new Response('{}', { status: 200 });
            }
            return new Response('{}', { status: 404 });
        });
        const store = makeStore(fetchImpl as unknown as (url: string, init?: RequestInit) => Promise<Response>);
        expect(await store.initialize()).toBe('available');
        expect(store.getState().config?.capabilities).toEqual(['route-switch']);
        expect(store.getState().config?.providers?.['happy-profile:p1']?.name).toBe('Claude Work');

        providerName = 'Claude Work Renamed';
        capabilities = ['route-switch', 'context-handoff'];
        store.applyEvent({ type: 'config.updated', cursor: '2', payload: {} });
        await vi.waitFor(() => {
            expect(store.getState().config?.providers?.['happy-profile:p1']?.name).toBe('Claude Work Renamed');
        });
        expect(store.getState().config?.capabilities).toEqual(['route-switch', 'context-handoff']);
        expect(store.getState().lastCursor).toBe('2');

        await store.switchAndContinue('msg-1', 'happy-profile:p1', 'claude-sonnet-5', 'Sonnet', 'mutation-1');
        expect(switches[0]).toEqual({
            providerId: 'happy-profile:p1',
            modelId: 'claude-sonnet-5',
            model: 'Sonnet',
            mutationId: 'mutation-1',
        });
    });

    it('keeps a failed pending bubble and retries with the original send body', async () => {
        const sends: Array<Record<string, unknown>> = [];
        const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
            if (String(url).includes('/v0/config')) return Promise.resolve(new Response(JSON.stringify({ config: {} }), { status: 200 }));
            const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
            if (url.endsWith('/v0/health')) return new Response(JSON.stringify({ ready: true, capabilities: {} }), { status: 200 });
            if (url.endsWith('/bootstrap')) return new Response(JSON.stringify(bootstrap()), { status: 200 });
            if (url.endsWith('/messages?limit=5')) return new Response(JSON.stringify({ runs: [], hasMore: false }), { status: 200 });
            if (url.endsWith('/send')) {
                sends.push(body!);
                if (sends.length === 1) return new Response(JSON.stringify({ error: 'refused' }), { status: 400 });
                return new Response(JSON.stringify({
                    message: {
                        id: body!.id,
                        role: 'user',
                        createdAt: 10,
                        metadata: {},
                        content: [{ type: 'text', text: 'no' }],
                        status: 'pending',
                        delivery: 'steer',
                        mode,
                        runId: null,
                    },
                    cursor: '2',
                }), { status: 200 });
            }
            return new Response('{}', { status: 404 });
        });
        const store = makeStore(fetchImpl as unknown as (url: string, init?: RequestInit) => Promise<Response>);
        await store.initialize();
        const originalBody = {
            id: 'local-2',
            text: 'no',
            delivery: 'steer' as const,
            mode,
            profile: 'profile-1',
            clientMetadata: { sentFrom: 'web', displayText: 'No' },
            content: [
                { type: 'file', name: 'notes.txt', size: 3, mimeType: 'text/plain', data: 'abc' },
                { type: 'tool_call_request', name: 'read_skill', arguments: { name: 'review' } },
            ],
        };
        await expect(store.send(originalBody)).rejects.toBeTruthy();
        const failed = store.getState().pending.find((message) => message.id === 'local-2') as AgentApiPendingMessage | undefined;
        expect(failed?.localSend).toMatchObject({ status: 'failed', error: 'refused (HTTP 400)' });
        expect(store.getState().availability).toBe('available');

        // Failed sends survive the next snapshot that has not seen them yet.
        await store.initialize();
        expect((store.getState().pending[0] as AgentApiPendingMessage | undefined)?.localSend?.status).toBe('failed');

        const retried = await store.retrySend('local-2');
        expect(retried?.id).toBe('local-2');
        expect(sends).toHaveLength(2);
        expect(sends[1]).toMatchObject({
            id: 'local-2',
            text: 'no',
            delivery: 'steer',
            mode,
            profile: 'profile-1',
            clientMetadata: { sentFrom: 'web', displayText: 'No' },
        });
        expect(sends[1]?.content).toEqual(originalBody.content);
        expect((store.getState().pending[0] as AgentApiPendingMessage | undefined)?.localSend).toBeUndefined();
    });
});
