import { describe, expect, it } from 'vitest';
import { projectLegacySessionToAgentWire } from './agentWireProjection';

const envelope = (id: string, time: number, role: 'agent' | 'user', ev: Record<string, unknown>, turn?: string) => ({
    id,
    time,
    role,
    ...(turn ? { turn } : {}),
    ev,
});

describe('projectLegacySessionToAgentWire', () => {
    it('projects a user prompt, streamed text, tool call and turn end into runs', () => {
        const runs = projectLegacySessionToAgentWire([
            {
                id: 'u1', at: 100,
                body: { role: 'user', content: { type: 'text', text: 'Fix the cache' } },
            },
            {
                id: 'e1', at: 101,
                body: { role: 'session', content: envelope('e1', 101, 'agent', { t: 'turn-start' }, 't1') },
            },
            {
                id: 'e2', at: 102,
                body: { role: 'session', content: envelope('e2', 102, 'agent', { t: 'text', text: 'Hello ' }, 't1') },
            },
            {
                id: 'e3', at: 103,
                body: { role: 'session', content: envelope('e3', 103, 'agent', { t: 'text', text: 'world' }, 't1') },
            },
            {
                id: 'e4', at: 104,
                body: { role: 'session', content: envelope('e4', 104, 'agent', {
                    t: 'tool-call-start', call: 'c1', name: 'Read', title: 'README', description: 'README', args: { file_path: 'README' },
                }, 't1') },
            },
            {
                id: 'e5', at: 105,
                body: { role: 'session', content: envelope('e5', 105, 'agent', {
                    t: 'tool-call-end', call: 'c1', result: 'ok',
                }, 't1') },
            },
            {
                id: 'e6', at: 106,
                body: { role: 'session', content: envelope('e6', 106, 'agent', {
                    t: 'turn-end', status: 'completed', usage: { input_tokens: 12, output_tokens: 3, context_size: 15 }, costUsd: 0.001,
                    contextUsage: { currentTokens: 15, maxTokens: 128000, pct: 0 }, durationMs: 5,
                }, 't1') },
            },
        ]);

        expect(runs).toHaveLength(1);
        expect(runs[0]).toMatchObject({
            id: 'turn:t1', status: 'completed', startedAt: 101, endedAt: 106,
            usage: { input_tokens: 12, output_tokens: 3, context_size: 15 },
            costUsd: 0.001,
            durationMs: 5,
            contextUsage: { currentTokens: 15, maxTokens: 128000 },
        });
        const messages = runs[0]!.messages!;
        expect(messages[0]).toMatchObject({ id: 'u1', role: 'user', runId: 'turn:t1' });
        const assistant = messages[1]!;
        expect(assistant.role).toBe('agent');
        expect(assistant.content[0]).toEqual({ type: 'text', text: 'Hello world' });
        expect(assistant.content[1]).toMatchObject({ type: 'tool_call', id: 'c1', status: 'completed', result: 'ok' });
    });


    it('places a steering prompt inside the open turn and splits assistant output around it', () => {
        const runs = projectLegacySessionToAgentWire([
            {
                id: 'u1', at: 99,
                body: { role: 'user', content: { type: 'text', text: 'Start' } },
            },
            {
                id: 'e1', at: 100,
                body: { role: 'session', content: envelope('e1', 100, 'agent', { t: 'turn-start' }, 't1') },
            },
            {
                id: 'e2', at: 101,
                body: { role: 'session', content: envelope('e2', 101, 'agent', { t: 'text', text: 'Before' }, 't1') },
            },
            {
                id: 'u2', at: 102,
                body: { role: 'user', meta: { steering: true }, content: { type: 'text', text: 'Turn left' } },
            },
            {
                id: 'e3', at: 103,
                body: { role: 'session', content: envelope('e3', 103, 'agent', { t: 'text', text: 'After' }, 't1') },
            },
            {
                id: 'e4', at: 104,
                body: { role: 'session', content: envelope('e4', 104, 'agent', { t: 'turn-end', status: 'completed' }, 't1') },
            },
            {
                id: 'u2', at: 105,
                body: { role: 'user', meta: { steering: true }, content: { type: 'text', text: 'Turn left' } },
            },
        ]);

        expect(runs.map((run) => run.id)).toEqual(['turn:t1']);
        const messages = runs[0]!.messages!;
        expect(messages.map((message) => message.role)).toEqual(['user', 'agent', 'user', 'agent']);
        expect(messages[0]).toMatchObject({ id: 'u1', runId: 'turn:t1' });
        expect(messages[1]).toMatchObject({ id: 'turn:turn:t1:assistant', runId: 'turn:t1' });
        expect(messages[1]!.content[0]).toEqual({ type: 'text', text: 'Before' });
        expect(messages[2]).toMatchObject({ id: 'u2', runId: 'turn:t1', delivery: 'steer' });
        expect(messages[3]).toMatchObject({ id: 'turn:turn:t1:assistant:2', runId: 'turn:t1' });
        expect(messages[3]!.content[0]).toEqual({ type: 'text', text: 'After' });
    });

    it('drops a duplicate user entry instead of leaving it in standalone pending', () => {
        const runs = projectLegacySessionToAgentWire([
            {
                id: 'u1', at: 100,
                body: { role: 'user', content: { type: 'text', text: 'Fix the cache' } },
            },
            {
                id: 'e1', at: 101,
                body: { role: 'session', content: envelope('e1', 101, 'agent', { t: 'turn-start' }, 't1') },
            },
            {
                id: 'e2', at: 102,
                body: { role: 'session', content: envelope('e2', 102, 'agent', { t: 'turn-end', status: 'completed' }, 't1') },
            },
            {
                id: 'u1', at: 103,
                body: { role: 'user', content: { type: 'text', text: 'Fix the cache' } },
            },
        ]);
        expect(runs.map((run) => run.id)).toEqual(['turn:t1']);
        expect(runs[0]?.messages?.filter((message) => message.role === 'user')).toHaveLength(1);
    });

    it('projects service failures and compaction into service messages', () => {
        const runs = projectLegacySessionToAgentWire([
            {
                id: 'e1', at: 200,
                body: { role: 'session', content: envelope('e1', 200, 'agent', { t: 'compaction', compactionId: 'cmp1', status: 'completed', trigger: 'manual', tokensBefore: 10, tokensAfter: 2, startedAt: 199, completedAt: 200 }, 't1') },
            },
            {
                id: 'e2', at: 201,
                body: { role: 'session', content: envelope('e2', 201, 'agent', { t: 'service', text: 'Error: out of usage', failure: { kind: 'usage_limit', retryable: false } }, 't1') },
            },
            {
                id: 'e3', at: 202,
                body: { role: 'session', content: envelope('e3', 202, 'agent', { t: 'turn-end', status: 'failed' }, 't1') },
            },
        ]);
        expect(runs[0]!.status).toBe('failed');
        expect(runs[0]!.messages?.[0]?.content[0]).toMatchObject({ type: 'compaction', status: 'completed' });
        expect(runs[0]!.messages?.[1]).toMatchObject({
            role: 'service',
            failure: { kind: 'usage_limit', message: 'Error: out of usage' },
        });
    });

    it('keeps user images and non-image files in the user message', () => {
        const runs = projectLegacySessionToAgentWire([{
            id: 'u1', at: 1,
            body: {
                role: 'user',
                content: {
                    type: 'content',
                    blocks: [
                        { type: 'text', text: 'see files' },
                        { type: 'file', name: 'shot.png', size: 3, mimeType: 'image/png', data: 'YWJj' },
                        { type: 'file', name: 'notes.pdf', size: 20, mimeType: 'application/pdf', data: 'ZGVm' },
                    ],
                },
            },
        }]);
        const content = runs[0]!.messages?.[0]?.content ?? [];
        expect(content[0]).toEqual({ type: 'text', text: 'see files' });
        expect(content[1]).toMatchObject({ type: 'image', mimeType: 'image/png', data: 'YWJj' });
        expect(content[2]).toMatchObject({ type: 'file', name: 'notes.pdf', mimeType: 'application/pdf', data: 'ZGVm' });
    });

    it('keeps a user skill tool_call_request in the projected user message', () => {
        const runs = projectLegacySessionToAgentWire([{
            id: 'u1', at: 1,
            body: {
                role: 'user',
                content: {
                    type: 'content',
                    blocks: [
                        { type: 'text', text: '/code-review' },
                        { type: 'tool_call_request', name: 'read_skill', arguments: { name: 'code-review' } },
                    ],
                },
            },
        }]);
        expect(runs[0]!.messages?.[0]?.content).toEqual([
            { type: 'text', text: '/code-review' },
            { type: 'tool_call_request', name: 'read_skill', arguments: { name: 'code-review' } },
        ]);
    });

    it('projects a child subagent stream with the same run id shape as live events', () => {
        const runs = projectLegacySessionToAgentWire([
            {
                id: 'p1', at: 90,
                body: { role: 'session', content: envelope('p1', 90, 'agent', { t: 'turn-start' }, 't1') },
            },
            {
                id: 'c1', at: 100,
                body: { role: 'session', content: { ...envelope('c1', 100, 'agent', { t: 'turn-start' }, 't1'), subagent: 'child-1' } },
            },
            {
                id: 'c2', at: 101,
                body: { role: 'session', content: { ...envelope('c2', 101, 'agent', { t: 'text', text: 'child' }, 't1'), subagent: 'child-1' } },
            },
            {
                id: 'c3', at: 102,
                body: { role: 'session', content: { ...envelope('c3', 102, 'agent', { t: 'turn-end', status: 'completed' }, 't1'), subagent: 'child-1' } },
            },
        ], { subagent: 'child-1' });
        expect(runs).toHaveLength(1);
        expect(runs[0]).toMatchObject({ id: 'turn:child-1:t1', status: 'completed' });
        expect(runs[0]!.messages?.[0]).toMatchObject({ role: 'agent' });
        expect(runs[0]!.messages?.[0]?.content[0]).toEqual({ type: 'text', text: 'child' });
    });
});
