import { describe, expect, it, vi } from 'vitest';
import { HappyHarnessAgentApi } from './agentApi';
import type { AgentWireMessage, AgentWireMode, AgentWireRun } from '@slopus/happy-wire';

const mode: AgentWireMode = {
    providerId: 'happy',
    modelId: 'deepseek-flash',
    effort: 'medium',
    serviceTier: null,
    permissionMode: 'auto',
};

function makeApi(overrides: Partial<ConstructorParameters<typeof HappyHarnessAgentApi>[0]> = {}) {
    const delivered: any[] = [];
    const abort = vi.fn(async () => {});
    const api = new HappyHarnessAgentApi({
        sessionId: 'session-1',
        workspaceId: '/work/repo',
        getTitle: () => 'Cache fix',
        getMode: () => mode,
        isWorking: () => true,
        getSubagents: () => [{
            id: 'child-1',
            workspaceId: '/work/repo',
            parentAgentId: 'agent-main',
            title: 'Explore',
            status: 'working',
            updatedAt: 12,
        }],
        readEntries: async () => [],
        deliverUserMessage: async (message) => { delivered.push(message); },
        abort,
        now: () => 1234,
        ...overrides,
    });
    return { api, delivered, abort };
}

describe('HappyHarnessAgentApi', () => {
    it('serves bootstrap from live Happy Harness state', async () => {
        const { api } = makeApi();
        const answer = await api.handle({ op: 'bootstrap' });
        expect(answer.ok).toBe(true);
        if (!answer.ok) return;
        expect(answer.result).toMatchObject({
            agent: {
                id: 'session-1',
                workspaceId: '/work/repo',
                title: 'Cache fix',
                status: 'working',
                canSendMessages: true,
                updatedAt: 1234,
            },
            mode,
            draft: null,
            pending: [],
            subagents: [{ id: 'child-1', title: 'Explore', status: 'working' }],
            slashCommands: [],
        });
    });

    it('projects the legacy session history into runs when serving messages', async () => {
        const { api } = makeApi({
            readEntries: async () => [
                { id: 'u1', at: 100, body: { role: 'user', content: { type: 'text', text: 'Hello' } } },
                {
                    id: 'e0', at: 100,
                    body: { role: 'session', content: { id: 'e0', time: 100, role: 'agent', turn: 't1', ev: { t: 'turn-start' } } },
                },
                {
                    id: 'e1', at: 101,
                    body: { role: 'session', content: { id: 'e1', time: 101, role: 'agent', turn: 't1', ev: { t: 'text', text: 'Hi' } } },
                },
            ],
        });
        const answer = await api.handle({ op: 'messages', limit: 10 });
        expect(answer.ok).toBe(true);
        if (!answer.ok) return;
        const result = answer.result as { runs: any[]; hasMore: boolean };
        expect(result.hasMore).toBe(false);
        expect(result.runs[0].messages[1].content[0]).toEqual({ type: 'text', text: 'Hi' });
    });

    it('pages runs by cursor/limit and can omit heavy tool results', async () => {
        const entries: any[] = [];
        for (let index = 1; index <= 4; index += 1) {
            entries.push(
                { id: `s${index}`, at: index * 10, body: { role: 'session', content: { id: `s${index}`, time: index * 10, role: 'agent', turn: `t${index}`, ev: { t: 'turn-start' } } } },
                { id: `c${index}`, at: index * 10 + 1, body: { role: 'session', content: { id: `c${index}`, time: index * 10 + 1, role: 'agent', turn: `t${index}`, ev: { t: 'tool-call-start', call: `call${index}`, name: 'read_file', args: { path: 'README.md' } } } } },
                { id: `r${index}`, at: index * 10 + 2, body: { role: 'session', content: { id: `r${index}`, time: index * 10 + 2, role: 'agent', turn: `t${index}`, ev: { t: 'tool-call-end', call: `call${index}`, result: 'big result' } } } },
                { id: `e${index}`, at: index * 10 + 3, body: { role: 'session', content: { id: `e${index}`, time: index * 10 + 3, role: 'agent', turn: `t${index}`, ev: { t: 'turn-end', status: 'completed' } } } },
            );
        }
        const { api } = makeApi({ readEntries: async () => entries });

        const latest = await api.handle({ op: 'messages', limit: 2 });
        expect(latest.ok).toBe(true);
        if (!latest.ok) return;
        expect((latest.result as any).runs.map((run: any) => run.id)).toEqual(['turn:t3', 'turn:t4']);
        expect((latest.result as any).hasMore).toBe(true);

        const before = await api.handle({ op: 'messages', before: 'turn:t3', limit: 2 });
        expect((before as any).result.runs.map((run: any) => run.id)).toEqual(['turn:t1', 'turn:t2']);
        expect((before as any).result.hasMore).toBe(false);

        const after = await api.handle({ op: 'messages', after: 'turn:t2', limit: 1 });
        expect((after as any).result.runs.map((run: any) => run.id)).toEqual(['turn:t3']);
        expect((after as any).result.hasMore).toBe(true);

        const light = await api.handle({ op: 'messages', limit: 1, omitToolData: true });
        expect((light as any).result.runs[0].messages[0].content[0]).toMatchObject({
            type: 'tool_call',
            status: 'completed',
            presentation: { type: 'exploration', operations: [{ kind: 'read', name: 'README.md' }] },
        });
        expect((light as any).result.runs[0].messages[0].content[0].result).toBeUndefined();
    });

    it('returns the nearest older runs when a before page is bounded', async () => {
        const entries: any[] = [];
        for (let index = 1; index <= 6; index += 1) {
            entries.push(
                { id: `s${index}`, at: index * 10, body: { role: 'session', content: { id: `s${index}`, time: index * 10, role: 'agent', turn: `t${index}`, ev: { t: 'turn-start' } } } },
                { id: `e${index}`, at: index * 10 + 3, body: { role: 'session', content: { id: `e${index}`, time: index * 10 + 3, role: 'agent', turn: `t${index}`, ev: { t: 'turn-end', status: 'completed' } } } },
            );
        }
        const { api } = makeApi({ readEntries: async () => entries });
        const latest = await api.handle({ op: 'messages', limit: 2 });
        expect(latest.ok).toBe(true);
        if (!latest.ok) return;
        expect((latest.result as any).runs.map((run: any) => run.id)).toEqual(['turn:t5', 'turn:t6']);
        expect((latest.result as any).hasMore).toBe(true);

        const older = await api.handle({ op: 'messages', before: 'turn:t5', limit: 2 });
        expect(older.ok).toBe(true);
        if (!older.ok) return;
        expect((older.result as any).runs.map((run: any) => run.id)).toEqual(['turn:t3', 'turn:t4']);
        expect((older.result as any).hasMore).toBe(true);

        const oldest = await api.handle({ op: 'messages', before: 'turn:t3', limit: 2 });
        expect(oldest.ok).toBe(true);
        if (!oldest.ok) return;
        expect((oldest.result as any).runs.map((run: any) => run.id)).toEqual(['turn:t1', 'turn:t2']);
        expect((oldest.result as any).hasMore).toBe(false);
    });

    it('serves child agent bootstrap and projects only the child stream', async () => {
        const readEntries = vi.fn(async (_subagent?: string) => [
            {
                id: 'p1', at: 90,
                body: { role: 'session', content: { id: 'p1', time: 90, role: 'agent', turn: 't1', ev: { t: 'turn-start' } } },
            },
            {
                id: 'c1', at: 100,
                subagent: 'child-1',
                body: { role: 'session', content: { id: 'c1', time: 100, role: 'agent', subagent: 'child-1', turn: 't1', ev: { t: 'turn-start' } } },
            },
            {
                id: 'c2', at: 101,
                subagent: 'child-1',
                body: { role: 'session', content: { id: 'c2', time: 101, role: 'agent', subagent: 'child-1', turn: 't1', ev: { t: 'text', text: 'child work' } } },
            },
            {
                id: 'c3', at: 102,
                subagent: 'child-1',
                body: { role: 'session', content: { id: 'c3', time: 102, role: 'agent', subagent: 'child-1', turn: 't1', ev: { t: 'turn-end', status: 'completed' } } },
            },
        ]);
        const { api } = makeApi({ readEntries });
        const bootstrap = await api.handle({ op: 'bootstrap', subagent: 'child-1' });
        expect(bootstrap.ok).toBe(true);
        if (bootstrap.ok) {
            expect((bootstrap.result as any).agent).toMatchObject({
                id: 'child-1',
                parentAgentId: 'agent-main',
                canSendMessages: true,
                title: 'Explore',
            });
            expect((bootstrap.result as any).subagents).toEqual([]);
        }
        expect(await api.handle({ op: 'bootstrap', subagent: 'missing' })).toMatchObject({
            ok: false,
            reason: 'absent',
        });
        const messages = await api.handle({ op: 'messages', subagent: 'child-1' });
        expect(readEntries).toHaveBeenCalledWith('child-1');
        expect((messages as any).result.runs.map((run: any) => run.id)).toEqual(['turn:child-1:t1']);
        expect((messages as any).result.runs[0].messages[0].content).toEqual([{ type: 'text', text: 'child work' }]);
    });

    it('maps send text, images and mode into the existing user-message delivery', async () => {
        const { api, delivered } = makeApi();
        const answer = await api.handle({
            op: 'send',
            body: {
                id: 'msg-1',
                text: 'Look at this',
                delivery: 'steer',
                content: [
                    { type: 'image', mimeType: 'image/png', data: 'YWJj' },
                ],
                mode: {
                    providerId: 'happy',
                    modelId: 'deepseek-flash',
                    effort: 'high',
                    serviceTier: null,
                    permissionMode: 'full_access',
                },
            },
        });
        expect(answer.ok).toBe(true);
        expect(delivered).toHaveLength(1);
        const message = delivered[0];
        expect(message.localKey).toBe('msg-1');
        expect(message.content).toMatchObject({
            type: 'content',
            blocks: [
                { type: 'text', text: 'Look at this' },
                { type: 'file', name: 'image-1.png', mimeType: 'image/png', data: 'YWJj' },
            ],
        });
        expect(message.meta).toMatchObject({
            model: 'deepseek-flash',
            effort: 'high',
            permissionMode: 'bypassPermissions',
            steering: true,
        });
    });

    it('carries a skill tool_call_request from the Agent API send into user delivery', async () => {
        const { api, delivered } = makeApi();
        const answer = await api.handle({
            op: 'send',
            body: {
                id: 'msg-skill',
                text: '/code-review the cache',
                delivery: 'steer',
                content: [
                    { type: 'tool_call_request', name: 'read_skill', arguments: { name: 'code-review' } },
                ],
                mode,
            },
        });
        expect(answer.ok).toBe(true);
        expect(delivered).toHaveLength(1);
        expect(delivered[0].content).toMatchObject({
            type: 'content',
            blocks: [
                { type: 'text', text: '/code-review the cache' },
                { type: 'tool_call_request', name: 'read_skill', arguments: { name: 'code-review' } },
            ],
        });
    });

    it('invokes slash commands directly with mode and returns the command catalog', async () => {
        const slashCommands = [
            { name: 'compact', hasArguments: false, description: 'Compact', kind: 'compaction' },
            { name: 'goal', hasArguments: true, description: 'Goal' },
            { name: 'dev-loop', hasArguments: true, description: 'Skill', kind: 'skill' },
        ];
        const compact = vi.fn(async () => {});
        const { api, delivered } = makeApi({
            getSlashCommands: () => slashCommands,
            compact,
        });

        const compacted = await api.handle({
            op: 'invokeSlashCommand',
            name: 'compact',
            body: { mode },
        });
        expect(compacted.ok).toBe(true);
        if (compacted.ok) {
            expect(compacted.result).toMatchObject({
                agent: { id: 'session-1' },
                profiles: [],
                slashCommands,
                command: slashCommands[0],
            });
        }
        expect(compact).toHaveBeenCalledWith(undefined);
        expect(delivered).toHaveLength(0);

        const skill = await api.handle({
            op: 'invokeSlashCommand',
            name: 'dev-loop',
            body: {
                arguments: 'check the cache',
                mode: { ...mode, modelId: 'mock-model', permissionMode: 'full_access' },
            },
        });
        expect(skill.ok).toBe(true);
        expect(delivered).toHaveLength(1);
        expect(delivered[0]).toMatchObject({
            role: 'user',
            content: {
                type: 'content',
                blocks: [
                    { type: 'text', text: '/dev-loop check the cache' },
                    { type: 'tool_call_request', name: 'read_skill', arguments: { name: 'dev-loop' } },
                ],
            },
            meta: {
                model: 'mock-model',
                permissionMode: 'bypassPermissions',
            },
        });

        const goal = await api.handle({
            op: 'invokeSlashCommand',
            name: 'goal',
            body: { arguments: 'ship it', mode },
        });
        expect(goal.ok).toBe(true);
        expect(delivered[1]).toMatchObject({
            content: { type: 'text', text: '/goal ship it' },
        });

        expect(await api.handle({ op: 'invokeSlashCommand', name: 'missing', body: { mode } }))
            .toMatchObject({ ok: false, reason: 'absent' });
        expect(await api.handle({
            op: 'invokeSlashCommand',
            name: 'compact',
            body: { arguments: 'not allowed', mode },
        })).toMatchObject({ ok: false, reason: 'invalid' });
        expect(await api.handle({ op: 'invokeSlashCommand', name: 'compact', body: {} }))
            .toMatchObject({ ok: false, reason: 'invalid' });
        expect(await api.handle({ op: 'invokeSlashCommand', name: 'dev-loop', body: { mode, arguments: 4 } }))
            .toMatchObject({ ok: false, reason: 'invalid' });
    });

    it('serves the daemon model catalog through the config op', async () => {
        const config = {
            config: {
                defaults: { providerId: 'happy', modelId: 'deepseek-flash', effort: 'medium', permissionMode: 'auto' },
                models: { 'deepseek-flash': { contextWindow: 1_000_000, autoCompactWindow: 900_000 } },
            },
        };
        const { api } = makeApi({ getConfig: () => config });
        expect(await api.handle({ op: 'config' })).toEqual({ ok: true, result: config });
        expect(await makeApi().api.handle({ op: 'config' })).toMatchObject({ ok: false, reason: 'error' });
    });

    it('returns the official compaction response with a running run and service message', async () => {
        const slashCommands = [{ name: 'compact', hasArguments: false, description: 'Compact', kind: 'compaction' }];
        const run: AgentWireRun = {
            id: 'standalone:compaction:cmp1',
            status: 'running',
            startedAt: 200,
            endedAt: null,
            reason: null,
            usage: {},
            costUsd: null,
        };
        const message: AgentWireMessage = {
            id: 'compaction:cmp1',
            role: 'service',
            createdAt: 200,
            metadata: {},
            runId: run.id,
            content: [{
                type: 'compaction',
                trigger: 'manual',
                tokensBefore: 950_000,
                tokensAfter: null,
                failureReason: null,
                startedAt: 199,
                completedAt: null,
                status: 'running',
            }],
        };
        const compact = vi.fn(async () => ({ run, message }));
        const { api } = makeApi({ compact, getSlashCommands: () => slashCommands });

        const answer = await api.handle({ op: 'compact' });
        expect(answer).toMatchObject({
            ok: true,
            result: {
                agent: { id: 'session-1', workspaceId: '/work/repo' },
                profiles: [],
                run,
                message,
                slashCommands,
            },
        });
        expect(compact).toHaveBeenCalledWith(undefined);
    });

    it('lets the slash-command path start compaction with a 202 without waiting for the running row', async () => {
        const slashCommands = [{ name: 'compact', hasArguments: false, description: 'Compact', kind: 'compaction' }];
        const compact = vi.fn(async () => {
            throw new Error('should not await the running row');
        });
        const startCompaction = vi.fn(async () => {});
        const { api } = makeApi({
            compact,
            startCompaction,
            getSlashCommands: () => slashCommands,
        });
        const answer = await api.handle({
            op: 'invokeSlashCommand',
            name: 'compact',
            body: { mode },
        });
        expect(answer).toMatchObject({ ok: true, result: { command: { name: 'compact' } } });
        expect(startCompaction).toHaveBeenCalledWith(undefined);
        expect(compact).not.toHaveBeenCalled();
    });

    it('serves the remaining official agent routes and reflects mutations in snapshots', async () => {
        const updates: Array<{ agentId: string; changes: Record<string, unknown>; meta: any }> = [];
        const processes = [{
            id: 'p1',
            agentId: 'session-1',
            command: 'sleep 60',
            status: 'running' as const,
            exitCode: null,
            version: 'v1',
            startedAt: 10,
            endedAt: null,
        }];
        const stopProcess = vi.fn(async (processId: string, agentId?: string) => ({
            ...processes[0],
            id: processId,
            agentId: agentId ?? 'session-1',
            status: 'exited' as const,
            exitCode: 0,
            endedAt: 20,
        }));
        const patchConfig = vi.fn(async () => ({
            config: { defaults: { providerId: 'happy' } },
        }));
        const slashCommands = [{ name: 'compact', hasArguments: false, description: 'Compact', kind: 'compaction' }];
        const { api, abort } = makeApi({
            getProcesses: () => processes,
            stopProcess,
            patchConfig,
            getSlashCommands: () => slashCommands,
            onAgentUpdated: (agentId, changes, meta) => updates.push({ agentId, changes, meta }),
        });

        const initial = await api.handle({ op: 'getAgent' });
        expect(initial).toMatchObject({
            ok: true,
            result: {
                agent: {
                    id: 'session-1',
                    archivedAt: null,
                    createdAt: 1234,
                    lastCursor: '',
                    orderKey: 'session-1',
                    processes: { running: 1 },
                    subagents: { running: 1, total: 1 },
                    titleStatus: 'ready',
                    unread: null,
                    version: expect.any(String),
                },
                profiles: [],
                slashCommands,
            },
        });
        if (!initial.ok) return;
        const initialVersion = (initial.result as any).agent.version;

        const read = await api.handle({ op: 'readAgent', body: { mutationId: 'm-read' } });
        expect(read).toMatchObject({ ok: true, result: { agent: { id: 'session-1', unread: null } } });
        expect(updates.at(-1)).toMatchObject({
            agentId: 'session-1',
            changes: { unread: null, updatedAt: 1234 },
            meta: { previousVersion: initialVersion, mutationId: 'm-read' },
        });
        const readVersion = updates.at(-1)!.meta.version;
        expect(readVersion).not.toBe(initialVersion);

        const archived = await api.handle({ op: 'archiveAgent', body: { mutationId: 'm-archive' } });
        expect(archived).toMatchObject({ ok: true, result: { agent: { archivedAt: 1234 } } });
        expect(abort).toHaveBeenCalledWith(undefined);
        expect(updates.at(-1)).toMatchObject({
            changes: { archivedAt: 1234 },
            meta: { mutationId: 'm-archive', previousVersion: readVersion },
        });
        const unarchived = await api.handle({ op: 'unarchiveAgent', body: {} });
        expect(unarchived).toMatchObject({ ok: true, result: { agent: { archivedAt: null } } });

        const reordered = await api.handle({ op: 'reorderAgent', body: { afterId: null, mutationId: 'm-order' } });
        expect(reordered).toMatchObject({ ok: true, result: { agent: { orderKey: expect.any(String) } } });
        expect(updates.at(-1)).toMatchObject({
            changes: { orderKey: expect.any(String) },
            meta: { mutationId: 'm-order' },
        });
        const subtask = await api.handle({
            op: 'reorderSubtask',
            subagent: 'child-1',
            body: { afterId: null, mutationId: 'm-sub' },
        });
        expect(subtask).toMatchObject({
            ok: true,
            result: { agent: { id: 'child-1', subtaskOrderKey: expect.any(String) } },
        });

        const activity = await api.handle({ op: 'getActivity' });
        expect(activity).toMatchObject({
            ok: true,
            result: {
                subagents: [{ id: 'child-1', parentAgentId: 'agent-main', version: expect.any(String) }],
                processes,
            },
        });
        expect(await api.handle({ op: 'getUsage' })).toMatchObject({
            ok: true,
            result: { context: null, usage: {} },
        });
        const stopped = await api.handle({ op: 'stopProcess', processId: 'p1' });
        expect(stopped).toMatchObject({ ok: true, result: { process: { id: 'p1', status: 'exited' } } });
        expect(stopProcess).toHaveBeenCalledWith('p1', undefined);

        const patched = await api.handle({ op: 'patchConfig', body: { settings: { showReasoning: false } } });
        expect(patched).toMatchObject({ ok: true, result: { config: { defaults: { providerId: 'happy' } } } });
        expect(patchConfig).toHaveBeenCalledWith({ settings: { showReasoning: false } });

        expect(await api.handle({ op: 'reorderAgent', body: { afterId: 5 } }))
            .toMatchObject({ ok: false, reason: 'invalid' });
        expect(await api.handle({ op: 'reorderAgent', subagent: 'missing', body: { afterId: null } }))
            .toMatchObject({ ok: false, reason: 'absent' });
    });

    it('maps config patch and process failures to their Agent API reasons', async () => {
        const conflict = Object.assign(new Error('cannot change voice'), { reason: 'conflict' });
        const api = makeApi({
            patchConfig: async () => { throw conflict; },
            stopProcess: async () => { throw new Error('Unknown process p9.'); },
        }).api;
        expect(await api.handle({ op: 'patchConfig', body: { voice: {} } }))
            .toMatchObject({ ok: false, error: 'cannot change voice', reason: 'conflict' });
        expect(await api.handle({ op: 'stopProcess', processId: 'p9' }))
            .toMatchObject({ ok: false, reason: 'absent' });
    });

    it('serves pending questions in bootstrap and answers them through the question op', async () => {
        const question = {
            id: 'q1',
            status: 'pending',
            questions: [{
                id: 'q0',
                header: 'Reviewer',
                question: 'Who should review?',
                multiSelect: false,
                options: [{ label: 'Steve' }],
            }],
            answers: null,
        };
        const answerQuestion = vi.fn(async (questionId: string, answers: Record<string, string[]>) => ({
            ...question,
            status: 'answered',
            answers: { [questionId]: ['Steve'], ...answers },
        }));
        const { api } = makeApi({
            getQuestions: () => [question],
            answerQuestion,
        });
        const bootstrap = await api.handle({ op: 'bootstrap' });
        expect(bootstrap.ok).toBe(true);
        if (!bootstrap.ok) return;
        expect((bootstrap.result as any).questions).toEqual([question]);

        const answer = await api.handle({
            op: 'answerQuestion',
            body: { questionId: 'q1', answers: { q0: ['Steve'] } },
        });
        expect(answer.ok).toBe(true);
        expect(answerQuestion).toHaveBeenCalledWith('q1', { q0: ['Steve'] });
        if (answer.ok) {
            expect((answer.result as any).question).toMatchObject({ id: 'q1', status: 'answered' });
        }
        expect(await api.handle({ op: 'answerQuestion', body: {} })).toMatchObject({
            ok: false,
            reason: 'invalid',
        });
    });

    it('rejects empty sends and forwards abort', async () => {
        const { api, abort } = makeApi();
        const empty = await api.handle({ op: 'send', body: {} });
        expect(empty).toMatchObject({ ok: false, reason: 'invalid' });
        const aborted = await api.handle({ op: 'abort' });
        expect(aborted.ok).toBe(true);
        expect(abort).toHaveBeenCalledTimes(1);
    });

    it('serves draft/mode state, updates drafts with last-write-wins stamps, and emits no stale write', async () => {
        let draft: any = null;
        const saved: any[] = [];
        const { api } = makeApi({
            getDraft: () => draft,
            saveDraft: async (value, updatedAt) => {
                if (draft && updatedAt !== undefined && updatedAt < draft.updatedAt) return draft;
                draft = { value, updatedAt: updatedAt ?? 500 };
                saved.push(draft);
                return draft;
            },
        });
        expect(await api.handle({ op: 'getDraft' })).toMatchObject({ ok: true, result: { draft: null } });
        const draftValue = { ...mode, text: 'half typed' };
        const first = await api.handle({ op: 'saveDraft', body: { draft: draftValue, updatedAt: 100 } });
        expect(first.ok).toBe(true);
        if (first.ok) expect((first.result as any).draft).toEqual({ value: draftValue, updatedAt: 100 });
        const stale = await api.handle({ op: 'saveDraft', body: { draft: { ...draftValue, text: 'old' }, updatedAt: 90 } });
        expect(stale.ok).toBe(true);
        if (stale.ok) expect((stale.result as any).draft.value.text).toBe('half typed');
        const cleared = await api.handle({ op: 'saveDraft', body: { draft: null, updatedAt: 101 } });
        expect(cleared.ok).toBe(true);
        if (cleared.ok) expect((cleared.result as any).draft.value).toBeNull();
        expect(saved).toHaveLength(2);
        expect(await api.handle({ op: 'saveDraft', body: {} })).toMatchObject({ ok: false, reason: 'invalid' });
        expect(await api.handle({ op: 'getMode' })).toMatchObject({ ok: true, result: { mode } });
        const bootstrap = await api.handle({ op: 'bootstrap' });
        expect(bootstrap.ok).toBe(true);
        if (bootstrap.ok) expect((bootstrap.result as any).draft).toEqual({ value: null, updatedAt: 101 });
    });

    it('serves child questions scoped to that child and forwards sub-agent send/abort', async () => {
        const childQuestion = {
            id: 'child-q1',
            agentId: 'child-1',
            status: 'pending',
            questions: [{ id: 'q0', question: 'Proceed?', options: [{ label: 'Yes' }] }],
            answers: null,
        };
        const delivered: any[] = [];
        const deliverSubagentMessage = vi.fn(async (subagentId: string, message: any, options: any) => {
            delivered.push({ subagentId, message, options });
            return {
                id: message.localKey,
                role: 'user' as const,
                createdAt: 1,
                metadata: {},
                content: [{ type: 'text' as const, text: 'follow up' }],
                status: 'pending' as const,
                delivery: options.delivery,
                mode: options.mode,
                runId: null,
                profile: null,
            };
        });
        const abort = vi.fn(async () => {});
        const { api } = makeApi({
            getQuestions: (subagent) => subagent === 'child-1' ? [childQuestion] : [],
            deliverSubagentMessage,
            abort,
        });
        const mainBootstrap = await api.handle({ op: 'bootstrap' });
        expect((mainBootstrap as any).result.questions).toEqual([]);
        const childBootstrap = await api.handle({ op: 'bootstrap', subagent: 'child-1' });
        expect((childBootstrap as any).result.questions).toEqual([childQuestion]);
        expect((childBootstrap as any).result.agent.pendingQuestionId).toBe('child-q1');
        const sent = await api.handle({
            op: 'send',
            subagent: 'child-1',
            body: { id: 'follow-1', text: 'follow up', delivery: 'steer', mode: { ...mode, permissionMode: 'workspace_write' } },
        });
        expect(sent.ok).toBe(true);
        expect(deliverSubagentMessage).toHaveBeenCalledWith('child-1', expect.objectContaining({ localKey: 'follow-1' }), {
            delivery: 'steer',
            mode: { ...mode, permissionMode: 'workspace_write' },
        });
        if (sent.ok) expect((sent.result as any).message).toMatchObject({ id: 'follow-1', delivery: 'steer' });
        await api.handle({ op: 'abort', subagent: 'child-1' });
        expect(abort).toHaveBeenCalledWith('child-1');
        const pending = await api.handle({ op: 'getPendingQuestion', subagent: 'child-1' });
        expect((pending as any).result.question).toEqual(childQuestion);
    });

    it('forwards retry and switch failure resolutions through the Agent API', async () => {
        const retryFailedTurn = vi.fn(async () => {});
        const switchAndContinue = vi.fn(async () => {});
        const { api } = makeApi({ retryFailedTurn, switchAndContinue });
        const retried = await api.handle({ op: 'retryFailedTurn', messageId: 'm1' });
        expect(retried.ok).toBe(true);
        expect(retryFailedTurn).toHaveBeenCalledWith('m1', undefined);
        const switched = await api.handle({
            op: 'switchAndContinue',
            messageId: 'm2',
            body: { providerId: 'happy', modelId: 'opus' },
        });
        expect(switched.ok).toBe(true);
        expect(switchAndContinue).toHaveBeenCalledWith('m2', 'happy', 'opus', undefined, undefined);
        expect(await api.handle({ op: 'retryFailedTurn', messageId: '' })).toMatchObject({ ok: false, reason: 'invalid' });
    });

    it('rejects a non-legacy provider switch until route switching is advertised', async () => {
        const switchAndContinue = vi.fn(async () => {});
        const { api } = makeApi({ switchAndContinue });
        expect(await api.handle({
            op: 'switchAndContinue',
            messageId: 'm2',
            body: { providerId: 'happy-profile:b', modelId: 'opus' },
        })).toMatchObject({ ok: false, reason: 'unsupported' });
        expect(switchAndContinue).not.toHaveBeenCalled();

        const capable = makeApi({
            switchAndContinue,
            capabilities: ['route-switch'],
        }).api;
        expect(await capable.handle({
            op: 'switchAndContinue',
            messageId: 'm2',
            body: { providerId: 'happy-profile:b', modelId: 'opus' },
        })).toMatchObject({ ok: true });
        expect(switchAndContinue).toHaveBeenCalledWith('m2', 'happy-profile:b', 'opus', undefined, undefined);
    });

    it('preserves mode.providerId in the legacy user message metadata', async () => {
        const { api, delivered } = makeApi();
        const sent = await api.handle({
            op: 'send',
            body: {
                id: 'msg-provider',
                text: 'continue with this provider',
                mode: { ...mode, providerId: 'happy-profile:work', serviceTier: 'priority' },
            },
        });
        expect(sent.ok).toBe(true);
        expect(delivered[0]?.meta).toMatchObject({
            providerId: 'happy-profile:work',
            model: mode.modelId,
            effort: mode.effort,
            serviceTier: 'priority',
            permissionMode: 'default',
        });
    });
});
