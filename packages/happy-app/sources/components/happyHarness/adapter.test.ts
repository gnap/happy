import { describe, expect, it } from 'vitest';
import type { AgentWireMessage, AgentWireRun } from '@slopus/happy-wire';
import type { AgentApiSessionState } from '@/sync/agentApi/store';
import { buildHappyHarnessRows, findHappyHarnessMessage, liveHappyHarnessRun, type HappyHarnessToolCallMessage } from './adapter';

function message(overrides: Partial<AgentWireMessage> & Pick<AgentWireMessage, 'id' | 'role' | 'content'>): AgentWireMessage {
    return {
        createdAt: 100,
        metadata: {},
        ...overrides,
    } as AgentWireMessage;
}

function state(runs: AgentWireRun[]): AgentApiSessionState {
    return {
        sessionId: 'agent-1',
        availability: 'available',
        bootstrap: null,
        runs,
        pending: [],
        questions: {},
        loading: false,
        error: null,
        lastCursor: null,
        lastSyncedAt: 1,
        messageEventSeq: {},
        hasMore: false,
        loadingOlder: false,
        olderError: null,
    };
}

describe('Happy Harness transcript adapter', () => {
    it('converts user/agent blocks, keeps the author row and closes settled runs', () => {
        const run: AgentWireRun = {
            id: 'turn:t1',
            status: 'completed',
            startedAt: 100,
            endedAt: 500,
            usage: { input_tokens: 900, output_tokens: 120, cache_read_input_tokens: 400 },
            messages: [
                message({
                    id: 'u1',
                    role: 'user',
                    content: [
                        { type: 'text', text: 'look at this' },
                        { type: 'image', mimeType: 'image/png', data: 'YWJj', width: 10, height: 10 },
                    ],
                    status: 'accepted',
                    delivery: 'queue',
                    mode: null,
                    runId: 'turn:t1',
                }),
                message({
                    id: 'a1',
                    role: 'agent',
                    content: [
                        { type: 'reasoning', text: 'thinking' },
                        { type: 'text', text: 'first answer' },
                        { type: 'tool_call', id: 'c1', name: 'read_file', status: 'completed', arguments: { path: 'a.ts' }, result: 'ok' },
                        { type: 'tool_call', id: 'c2', name: 'bash', status: 'running', arguments: { command: 'ls' } },
                        { type: 'text', text: 'final answer' },
                    ],
                    runId: 'turn:t1',
                }),
            ],
        };
        const rows = buildHappyHarnessRows(state([run]));
        expect(rows.map((row) => row.kind)).toEqual([
            'message',
            'agent-turn',
            'message',
            'message',
            'message',
            'turn-summary',
        ]);
        const user = rows[0]!;
        expect(user.kind).toBe('message');
        if (user.kind === 'message') {
            expect(user.message).toMatchObject({
                kind: 'user-text',
                text: 'look at this',
                files: [{ name: 'image-1.png', mimeType: 'image/png', data: 'YWJj' }],
            });
        }
        const turn = rows[1]!;
        expect(turn).toMatchObject({
            kind: 'agent-turn',
            runId: 'turn:t1',
            traces: { hidden: true, toolCount: 2, totalTokens: 1420 },
        });
        const reasoning = rows[2]!;
        if (reasoning.kind === 'message') {
            expect(reasoning.message).toMatchObject({ kind: 'agent-text', isThinking: true, text: 'thinking' });
        }
        // A settled turn hides its tools until the reader opens the trace control.
        expect(rows.some((row) => row.kind === 'tool-section')).toBe(false);
        const summary = rows[rows.length - 1]!;
        expect(summary).toMatchObject({
            kind: 'turn-summary',
            runId: 'turn:t1',
            durationMs: 400,
            copyText: 'final answer',
        });
        expect(summary.kind === 'turn-summary' ? summary.reason : 'wrong').toBeUndefined();

        const shown = buildHappyHarnessRows(state([run]), { shownRunIds: new Set(['turn:t1']) });
        const shownSections = shown.filter((row) => row.kind === 'tool-section');
        // Opening traces cancels grouping: every call stands on its own row.
        expect(shownSections).toHaveLength(2);
        if (shownSections[0]?.kind === 'tool-section') {
            expect(shownSections[0].messages).toHaveLength(1);
            expect(shownSections[0].messages[0]!.tool).toMatchObject({
                name: 'read_file',
                callId: 'c1',
                state: 'completed',
                input: { path: 'a.ts' },
                result: 'ok',
            });
        }
        if (shownSections[1]?.kind === 'tool-section') {
            expect(shownSections[1].messages).toHaveLength(1);
            expect(shownSections[1].messages[0]!.tool).toMatchObject({ name: 'bash', state: 'running' });
        }
        expect(shown.find((row) => row.kind === 'agent-turn')).toMatchObject({ traces: { hidden: false } });
    });

    it('marks Agent API tools and carries their review and elevation', () => {
        const run: AgentWireRun = {
            id: 'turn:reviewed',
            status: 'completed',
            startedAt: 100,
            endedAt: 200,
            messages: [
                message({
                    id: 'a1',
                    role: 'agent',
                    content: [{
                        type: 'tool_call',
                        id: 'c1',
                        name: 'mcp__docs__lookup',
                        status: 'completed',
                        arguments: { title: 'Missing' },
                        result: 'ok',
                        elevated: true,
                        review: { outcome: 'allowed', reason: 'Inside workspace', risk: 'low', userAuthorization: 'high' },
                    }],
                    runId: 'turn:reviewed',
                }),
            ],
        };
        const rows = buildHappyHarnessRows(state([run]), { shownRunIds: new Set(['turn:reviewed']) });
        const toolSection = rows.find((row) => row.kind === 'tool-section');
        expect(toolSection?.kind).toBe('tool-section');
        if (toolSection && toolSection.kind === 'tool-section') {
            expect(toolSection.messages[0]).toMatchObject({
                agentApi: true,
                elevated: true,
                review: { outcome: 'allowed', reason: 'Inside workspace', risk: 'low', userAuthorization: 'high' },
            });
        }
    });

    it('renders tool requests, inline images and keeps question/agent-spawn traces visible', () => {
        const run: AgentWireRun = {
            id: 'turn:t1',
            status: 'completed',
            startedAt: 100,
            endedAt: 200,
            messages: [
                message({
                    id: 'a1',
                    role: 'agent',
                    content: [
                        {
                            type: 'tool_call_request',
                            name: 'request_user_input',
                            arguments: { question: 'Proceed?' },
                        },
                        {
                            type: 'image',
                            mimeType: 'image/png',
                            data: 'YWJj',
                            width: 10,
                            height: 10,
                        },
                        { type: 'text', text: 'done' },
                    ],
                    runId: 'turn:t1',
                }),
            ],
        };
        const testState = state([run]);
        const rows = buildHappyHarnessRows(testState);
        // The question request is asking, not work, and the inline image is a result step:
        // both stand on their own rows and stay visible while traces fold.
        const sections = rows.filter((row) => row.kind === 'tool-section');
        expect(sections).toHaveLength(2);
        if (sections[0]?.kind === 'tool-section') {
            expect(sections[0].messages).toHaveLength(1);
            expect(sections[0].messages[0]!.tool).toMatchObject({
                name: 'request_user_input',
                state: 'running',
                input: { question: 'Proceed?' },
            });
        }
        if (sections[1]?.kind === 'tool-section') {
            expect(sections[1].messages).toHaveLength(1);
            expect(sections[1].messages[0]!.presentation).toMatchObject({
                type: 'media',
                items: [{ kind: 'image', mimeType: 'image/png', data: 'YWJj' }],
            });
        }
        // Inline images remain resolvable for detail even when folded.
        const image = findHappyHarnessMessage(testState, 'a1:image:1');
        expect(image?.kind).toBe('tool-call');
    });

    it('keeps every assistant reply visible on iOS too, matching desktop', () => {
        const run: AgentWireRun = {
            id: 'turn:t1',
            status: 'completed',
            startedAt: 100,
            endedAt: 200,
            messages: [
                message({
                    id: 'a1',
                    role: 'agent',
                    content: [
                        { type: 'text', text: 'working on it' },
                        { type: 'tool_call', id: 'c1', name: 'read_file', status: 'completed', arguments: {}, result: 'ok' },
                        { type: 'text', text: 'finished' },
                    ],
                    runId: 'turn:t1',
                }),
            ],
        };
        const rows = buildHappyHarnessRows(state([run]), { isIOS: true });
        expect(rows.map((row) => row.kind)).toEqual(['agent-turn', 'message', 'message', 'turn-summary']);
        expect(rows.find((row) => row.kind === 'agent-turn')).toMatchObject({
            traces: { hidden: true, toolCount: 1 },
        });
        const textRows = rows.filter((row) => row.kind === 'message');
        expect(textRows).toHaveLength(2);
        expect(textRows.map((row) => row.kind === 'message' ? row.message : null)).toMatchObject([
            { kind: 'agent-text', text: 'working on it' },
            { kind: 'agent-text', text: 'finished' },
        ]);
    });

    it('maps service failures, compaction and configuration into agent-event rows', () => {
        const failureRun: AgentWireRun = {
            id: 'turn:fail',
            status: 'failed',
            startedAt: 10,
            endedAt: 20,
            messages: [
                message({
                    id: 's1',
                    role: 'service',
                    createdAt: 15,
                    content: [{ type: 'text', text: 'Error: out of usage' }],
                    failure: { kind: 'usage_limit', message: 'Error: out of usage', provider: { id: 'happy' } },
                    runId: 'turn:fail',
                }),
            ],
        };
        const compactionRun: AgentWireRun = {
            id: 'turn:comp',
            status: 'completed',
            startedAt: 30,
            endedAt: 40,
            messages: [
                message({
                    id: 'compaction:cmp1',
                    role: 'service',
                    createdAt: 35,
                    content: [{
                        type: 'compaction',
                        trigger: 'manual',
                        tokensBefore: 100,
                        tokensAfter: 20,
                        failureReason: null,
                        startedAt: 31,
                        completedAt: 35,
                        status: 'completed',
                    }],
                    runId: 'turn:comp',
                }),
                message({
                    id: 'a-cfg',
                    role: 'agent',
                    createdAt: 36,
                    content: [{
                        type: 'configuration',
                        before: { providerId: 'happy', modelId: 'old', effort: 'low', serviceTier: null, permissionMode: 'auto' },
                        after: { providerId: 'happy', modelId: 'new', effort: 'high', serviceTier: null, permissionMode: 'auto' },
                        beforeMessageId: null,
                    }],
                    runId: 'turn:comp',
                }),
            ],
        };
        const rows = buildHappyHarnessRows(state([failureRun, compactionRun]));
        const failure = rows.find((row) =>
            row.kind === 'message'
            && row.message.kind === 'agent-event'
            && row.message.event.type === 'message')!;
        expect(failure.kind).toBe('message');
        if (failure.kind === 'message') {
            expect(failure.message).toMatchObject({
                kind: 'agent-event',
                event: {
                    type: 'message',
                    message: 'Error: out of usage',
                    failure: { kind: 'usage_limit', retryable: true, providerId: 'happy' },
                },
            });
        }
        const compaction = rows.find((row) => row.kind === 'message' && row.message.kind === 'agent-event' && row.message.event.type === 'compaction');
        expect(compaction).toBeDefined();
        if (compaction && compaction.kind === 'message' && compaction.message.kind === 'agent-event' && compaction.message.event.type === 'compaction') {
            expect(compaction.message.event).toMatchObject({
                compactionId: 'cmp1',
                status: 'completed',
                tokensBefore: 100,
                tokensAfter: 20,
            });
        }
        const config = rows.find((row) => row.kind === 'message' && row.message.kind === 'agent-event' && row.message.event.type === 'configuration');
        expect(config).toBeDefined();
        if (config && config.kind === 'message' && config.message.kind === 'agent-event' && config.message.event.type === 'configuration') {
            expect(config.message.event.changes).toEqual([
                { field: 'model', before: 'old', after: 'new' },
                { field: 'effort', before: 'low', after: 'high' },
            ]);
        }
    });

    it('preserves typed presentations and resolves hidden tool messages for detail routes', () => {
        const run: AgentWireRun = {
            id: 'turn:t1',
            status: 'completed',
            startedAt: 100,
            endedAt: 200,
            messages: [
                message({
                    id: 'a1',
                    role: 'agent',
                    content: [
                        {
                            type: 'tool_call',
                            id: 'c1',
                            name: 'apply_patch',
                            status: 'completed',
                            arguments: {},
                            result: {},
                            presentation: {
                                type: 'file_diff',
                                files: [{
                                    path: 'src/a.ts',
                                    kind: 'update',
                                    added: 1,
                                    deleted: 1,
                                    hunks: [{ oldStart: 1, newStart: 1, lines: [{ kind: 'add', text: 'next' }] }],
                                }],
                            },
                        },
                        { type: 'text', text: 'done' },
                    ],
                    runId: 'turn:t1',
                }),
            ],
        };
        const testState = state([run]);
        // The settled turn folds the tool away from display rows...
        expect(buildHappyHarnessRows(testState, { isIOS: true }).some((row) => row.kind === 'tool-section')).toBe(false);
        // ...but the detail route still resolves the underlying tool leaf and its presentation.
        const leaf = findHappyHarnessMessage(testState, 'a1:tool:c1:0');
        expect(leaf?.kind).toBe('tool-call');
        if (leaf?.kind === 'tool-call') {
            expect((leaf as any).presentation).toMatchObject({ type: 'file_diff', files: [{ path: 'src/a.ts' }] });
        }
    });

    it('keeps result steps visible closed and ungroups them from tool sections', () => {
        const run: AgentWireRun = {
            id: 'turn:results',
            status: 'completed',
            startedAt: 100,
            endedAt: 500,
            messages: [
                message({
                    id: 'a1',
                    role: 'agent',
                    content: [
                        { type: 'tool_call', id: 'c1', name: 'read_file', status: 'completed', arguments: {}, result: 'ok' },
                        {
                            type: 'tool_call', id: 'c2', name: 'present_files', status: 'completed', arguments: {}, result: {},
                            presentation: { type: 'media', items: [{ kind: 'image', name: 'shot.png', mimeType: 'image/png' }] },
                        },
                        { type: 'tool_call', id: 'c3', name: 'show_page', status: 'completed', arguments: {}, result: {}, presentation: { type: 'page', url: 'http://localhost:5173/', title: 'Dev', display: null } },
                        { type: 'tool_call', id: 'c4', name: 'bash', status: 'completed', arguments: { command: 'ls' }, result: 'ok' },
                        { type: 'text', text: 'Done.' },
                    ],
                    runId: 'turn:results',
                }),
            ],
        };
        const fixture = state([run]);
        const ios = buildHappyHarnessRows(fixture, { isIOS: true });
        const iosCards = ios.filter((row) => row.kind === 'tool-section');
        expect(iosCards.map((row) => row.kind === 'tool-section' ? row.messages.map((item) => item.tool.name) : []))
            .toEqual([['present_files'], ['show_page']]);
        expect(ios.some((row) => row.kind === 'tool-section' && row.messages.some((item) => item.tool.name === 'read_file' || item.tool.name === 'bash'))).toBe(false);
        expect(ios.find((row) => row.kind === 'agent-turn')).toMatchObject({ traces: { toolCount: 4, hidden: true } });
        expect(ios.some((row) => row.kind === 'message' && row.message.kind === 'agent-text' && row.message.text === 'Done.')).toBe(true);

        const desktop = buildHappyHarnessRows(fixture);
        const desktopCards = desktop.filter((row) => row.kind === 'tool-section');
        expect(desktopCards.map((row) => row.kind === 'tool-section' ? row.messages.map((item) => item.tool.name) : []))
            .toEqual([['present_files'], ['show_page']]);

        const opened = buildHappyHarnessRows(fixture, { shownRunIds: new Set(['turn:results']), isIOS: true });
        const openedNames = opened
            .filter((row) => row.kind === 'tool-section')
            .map((row) => row.kind === 'tool-section' ? row.messages.map((item) => item.tool.name) : []);
        expect(openedNames).toEqual([['read_file'], ['present_files'], ['show_page'], ['bash']]);
        expect(opened.every((row) => row.kind !== 'tool-section' || row.messages.length === 1)).toBe(true);
    });

    it('keeps only the last tool call standing in a closed tool-only turn', () => {
        const run: AgentWireRun = {
            id: 'turn:tool-only',
            status: 'completed',
            startedAt: 100,
            endedAt: 300,
            messages: [
                message({
                    id: 'a1',
                    role: 'agent',
                    content: [
                        { type: 'tool_call', id: 'c1', name: 'read_file', status: 'completed', arguments: {}, result: 'a' },
                        { type: 'tool_call', id: 'c2', name: 'bash', status: 'completed', arguments: { command: 'ls' }, result: 'b' },
                    ],
                    runId: 'turn:tool-only',
                }),
            ],
        };
        const closed = buildHappyHarnessRows(state([run]));
        const sections = closed.filter((row) => row.kind === 'tool-section');
        expect(sections).toHaveLength(1);
        expect(sections[0]!.kind === 'tool-section' ? sections[0]!.messages.map((item) => item.tool.name) : []).toEqual(['bash']);
        expect(closed.map((row) => row.kind)).toEqual(['agent-turn', 'tool-section', 'turn-summary']);
        const trace = closed.find((row) => row.kind === 'agent-turn');
        expect(trace).toMatchObject({ traces: { hidden: true, toolCount: 2 } });

        const opened = buildHappyHarnessRows(state([run]), { shownRunIds: new Set(['turn:tool-only']) });
        expect(opened.filter((row) => row.kind === 'tool-section').map((row) =>
            row.kind === 'tool-section' ? row.messages.map((item) => item.tool.name) : [])).toEqual([['read_file'], ['bash']]);
    });

    it('keeps questions and delegations standalone and visible while folding neighboring calls', () => {
        const run: AgentWireRun = {
            id: 'turn:questions',
            status: 'completed',
            startedAt: 100,
            endedAt: 300,
            messages: [
                message({
                    id: 'a1',
                    role: 'agent',
                    content: [
                        { type: 'tool_call', id: 'c1', name: 'read_file', status: 'completed', arguments: {}, result: 'a' },
                        {
                            type: 'tool_call', id: 'c2', name: 'request_user_input', status: 'completed', arguments: {}, result: {},
                            presentation: {
                                type: 'user_input',
                                questions: [{ id: 'q1', header: 'Reviewer', question: 'Who?', multiSelect: false, options: [] }],
                                answers: { q1: ['Steve'] },
                            },
                        },
                        { type: 'tool_call', id: 'c3', name: 'create_agent', status: 'completed', arguments: {}, result: {}, presentation: { type: 'agent_spawn', model: null } },
                        { type: 'tool_call', id: 'c4', name: 'read_file', status: 'completed', arguments: {}, result: 'b' },
                        { type: 'text', text: 'Done.' },
                    ],
                    runId: 'turn:questions',
                }),
            ],
        };
        const rows = buildHappyHarnessRows(state([run]), { isIOS: true });
        const sections = rows.filter((row) => row.kind === 'tool-section');
        expect(sections.map((row) => row.kind === 'tool-section' ? row.messages.map((item) => item.tool.name) : []))
            .toEqual([['request_user_input'], ['create_agent']]);
        expect(rows.find((row) => row.kind === 'agent-turn')).toMatchObject({ traces: { toolCount: 4, hidden: true } });
    });

    it('reports the latest live run and skips standalone summaries', () => {
        const live: AgentWireRun = {
            id: 'turn:t2',
            status: 'running',
            startedAt: 200,
            messages: [message({ id: 'u2', role: 'user', content: [{ type: 'text', text: 'next' }] })],
        };
        const standalone: AgentWireRun = {
            id: 'standalone:pending',
            status: 'completed',
            kind: 'standalone',
            startedAt: 50,
            endedAt: 50,
            messages: [message({ id: 'u0', role: 'user', content: [{ type: 'text', text: 'orphan' }] })],
        };
        const testState = state([standalone, live]);
        expect(liveHappyHarnessRun(testState)?.id).toBe('turn:t2');
        expect(buildHappyHarnessRows(testState).some((row) => row.kind === 'turn-summary')).toBe(false);
    });

    it('keeps inline bytes on pending file attachments and sums nested run usage', () => {
        const run: AgentWireRun = {
            id: 'turn:t1',
            status: 'completed',
            startedAt: 100,
            endedAt: 200,
            usage: { happy: { 'deepseek-flash': { input: 600, output: 200, cacheRead: 100, cacheWrite: 50 } } },
            messages: [
                message({
                    id: 'a1',
                    role: 'agent',
                    content: [
                        { type: 'text', text: 'done' },
                        { type: 'tool_call', id: 'c1', name: 'read_file', status: 'completed', arguments: {}, result: 'ok' },
                    ],
                    runId: 'turn:t1',
                }),
            ],
        };
        const fixture = state([run]);
        fixture.pending = [message({
            id: 'pending-file',
            role: 'user',
            content: [
                { type: 'text', text: 'uploading' },
                { type: 'file', attachment: 'notes.pdf', name: 'notes.pdf', mimeType: 'application/pdf', size: 3, data: 'JWx2' } as any,
            ],
            status: 'pending',
            delivery: 'queue',
            mode: null,
            runId: null,
        })];
        const rows = buildHappyHarnessRows(fixture);
        expect(rows.find((row) => row.kind === 'agent-turn')).toMatchObject({ traces: { totalTokens: 950 } });
        const pendingRow = rows.find((row) => row.runId === 'pending');
        expect(pendingRow?.kind).toBe('message');
        if (pendingRow?.kind === 'message' && pendingRow.message.kind === 'user-text') {
            expect(pendingRow.message.files?.[0]).toMatchObject({
                name: 'notes.pdf',
                data: 'JWx2',
                ref: 'notes.pdf',
            });
        }
    });

    it('renders an accepted mid-turn steering prompt between the assistant output before and after it', () => {
        const run: AgentWireRun = {
            id: 'turn:t1',
            status: 'running',
            startedAt: 100,
            messages: [
                message({
                    id: 'a1',
                    role: 'agent',
                    content: [{ type: 'text', text: 'Before' }],
                    runId: 'turn:t1',
                }),
                message({
                    id: 'steer-mid',
                    role: 'user',
                    status: 'accepted',
                    delivery: 'steer',
                    mode: null,
                    runId: 'turn:t1',
                    content: [{ type: 'text', text: 'Turn left' }],
                }),
                message({
                    id: 'a2',
                    role: 'agent',
                    content: [{ type: 'text', text: 'After' }],
                    runId: 'turn:t1',
                }),
            ],
        };
        const rows = buildHappyHarnessRows(state([run]));
        const transcript = rows.filter((row) => row.kind === 'message').map((row) => {
            if (row.kind !== 'message') return '';
            return row.message.kind === 'user-text'
                ? `user:${row.message.text}`
                : row.message.kind === 'agent-text'
                    ? `agent:${row.message.text}`
                    : row.message.kind;
        });
        expect(transcript).toEqual(['agent:Before', 'user:Turn left', 'agent:After']);
    });

    it('renders pending steering messages after settled runs until a run accepts them', () => {
        const fixture = state([]);
        fixture.pending = [message({
            id: 'pending-1',
            role: 'user',
            status: 'pending',
            delivery: 'steer',
            mode: null,
            runId: null,
            content: [{ type: 'text', text: 'steer now' }],
        })];
        const rows = buildHappyHarnessRows(fixture);
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({ kind: 'message', runId: 'pending', message: { kind: 'user-text', text: 'steer now' } });
        expect(findHappyHarnessMessage(fixture, 'pending-1')?.kind).toBe('user-text');
    });

    it('marks a failed optimistic pending send for retry in the transcript', () => {
        const fixture = state([]);
        fixture.pending = [{
            ...message({
                id: 'pending-failed',
                role: 'user',
                status: 'pending',
                delivery: 'steer',
                mode: null,
                runId: null,
                content: [{ type: 'text', text: 'could not leave' }],
            }),
            localSend: { status: 'failed' as const, error: 'No connection to the session' },
        }];
        const rows = buildHappyHarnessRows(fixture);
        expect(rows[0]).toMatchObject({
            kind: 'message',
            runId: 'pending',
            sendStatus: 'failed',
            sendError: 'No connection to the session',
            message: { kind: 'user-text', text: 'could not leave' },
        });
    });

    it('keeps the encrypted ref on a file block whose bytes were not inlined', () => {
        const fixture = state([]);
        fixture.pending = [message({
            id: 'pending-ref-file',
            role: 'user',
            content: [
                { type: 'text', text: 'see attached' },
                { type: 'file', attachment: 'attachment-ref-1', name: 'report.pdf', mimeType: 'application/pdf', size: 2048 },
            ],
            status: 'pending',
            delivery: 'queue',
            mode: null,
            runId: null,
        })];
        const rows = buildHappyHarnessRows(fixture);
        const pendingRow = rows.find((row) => row.runId === 'pending');
        expect(pendingRow?.kind).toBe('message');
        if (pendingRow?.kind === 'message' && pendingRow.message.kind === 'user-text') {
            expect(pendingRow.message.files?.[0]).toMatchObject({
                name: 'report.pdf',
                mimeType: 'application/pdf',
                size: 2048,
                data: '',
                ref: 'attachment-ref-1',
            });
        }
    });

    it('skips sparse holes in content arrays left by older delta applications', () => {
        const content: unknown[] = [];
        content[0] = { type: 'tool_call', id: 'call-1', name: 'tool', status: 'completed', arguments: {}, result: 'ok' };
        content[13] = { type: 'text', text: 'The sub-agent finished' };
        const run: AgentWireRun = {
            id: 'turn:sparse',
            status: 'running',
            startedAt: 100,
            messages: [message({
                id: 'assistant-sparse',
                role: 'agent',
                content: content as any,
                runId: 'turn:sparse',
            })],
        };
        expect(() => buildHappyHarnessRows(state([run]))).not.toThrow();
        const rows = buildHappyHarnessRows(state([run]));
        const text = rows.find((row) => row.kind === 'message' && row.message.kind === 'agent-text');
        expect(text?.kind).toBe('message');
        if (text?.kind === 'message' && text.message.kind === 'agent-text') {
            expect(text.message.text).toBe('The sub-agent finished');
        }
    });

    it('records provider and model changes separately in configuration rows', () => {
        const run: AgentWireRun = {
            id: 'turn:switch',
            status: 'completed',
            startedAt: 100,
            endedAt: 200,
            messages: [message({
                id: 'cfg-provider',
                role: 'agent',
                createdAt: 100,
                runId: 'turn:switch',
                content: [{
                    type: 'configuration',
                    before: {
                        providerId: 'happy-profile:p1',
                        modelId: 'claude-sonnet-5',
                        effort: 'medium',
                        serviceTier: null,
                        permissionMode: 'auto',
                    },
                    after: {
                        providerId: 'happy-profile:p2',
                        modelId: 'claude-sonnet-5',
                        effort: 'medium',
                        serviceTier: null,
                        permissionMode: 'auto',
                    },
                    beforeMessageId: null,
                }],
            })],
        };
        const rows = buildHappyHarnessRows(state([run]));
        const config = rows.find((row) =>
            row.kind === 'message'
            && row.message.kind === 'agent-event'
            && row.message.event.type === 'configuration');
        expect(config).toBeDefined();
        if (config && config.kind === 'message' && config.message.kind === 'agent-event' && config.message.event.type === 'configuration') {
            expect(config.message.event.changes).toEqual([
                { field: 'provider', before: 'happy-profile:p1', after: 'happy-profile:p2' },
            ]);
        }
    });

    it('keeps retired ui, action and quick_replies blocks as opaque history rows', () => {
        const run: AgentWireRun = {
            id: 'turn:legacy',
            status: 'completed',
            startedAt: 100,
            endedAt: 200,
            messages: [message({
                id: 'legacy-message',
                role: 'agent',
                createdAt: 100,
                runId: 'turn:legacy',
                content: [
                    { type: 'ui', document: { anything: true } },
                    { type: 'action', action: 'approve' },
                    { type: 'quick_replies', options: ['Yes', 'No'] },
                ] as any,
            })],
        };
        const rows = buildHappyHarnessRows(state([run]));
        const opaque = rows.flatMap((row) =>
            row.kind === 'tool-section' ? row.messages : row.kind === 'message' && row.message.kind === 'tool-call' ? [row.message] : [],
        ).filter((leaf): leaf is HappyHarnessToolCallMessage =>
            (leaf as HappyHarnessToolCallMessage).opaqueBlock !== undefined);
        expect(opaque.map((leaf) => leaf.opaqueBlock!.type)).toEqual(['ui', 'action', 'quick_replies']);
        expect(findHappyHarnessMessage(state([run]), 'legacy-message:opaque:0')).toMatchObject({ kind: 'tool-call' });
    });
});
