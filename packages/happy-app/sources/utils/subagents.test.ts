import { describe, expect, it } from 'vitest';
import type { LanSubagentSummary } from '@/sync/lan/types';
import {
    findSubagentPrompt,
    formatSubagentDuration,
    groupSubagentsByActivity,
    isActiveSubagentStatus,
    mergeAgentApiSubagents,
    mergeSubagents,
    resolveSubagentModel,
    sameSubagentModel,
    subagentElapsedMs,
    subagentStatusKey,
} from './subagents';

const record = {
    id: 'sub-1',
    taskCall: 'call-1',
    agentType: 'Explore',
    description: 'Audit the parser',
    status: 'running' as const,
    startedAt: 1000,
    updatedAt: 2000,
    model: 'claude-sonnet',
};

describe('mergeSubagents', () => {
    it('joins a canonical record with its stream summary by id', () => {
        const streams: LanSubagentSummary[] = [{
            subagent: 'sub-1',
            taskCall: 'call-1',
            entries: 12,
            firstAt: 900,
            lastAt: 3000,
            model: 'claude-opus',
            status: 'completed',
        }];

        expect(mergeSubagents([record], streams)).toEqual([{
            id: 'sub-1',
            description: 'Audit the parser',
            agentType: 'Explore',
            model: 'claude-sonnet',
            status: 'running',
            taskCall: 'call-1',
            startedAt: 1000,
            updatedAt: 2000,
            entries: 12,
            hasStream: true,
        }]);
    });

    it('lists a stream with no canonical record and a record with no stream', () => {
        const streams: LanSubagentSummary[] = [{
            subagent: 'sub-2',
            entries: 3,
            firstAt: 500,
            lastAt: 800,
            description: 'Only in the log',
        }];

        expect(mergeSubagents([record], streams).map((row) => [row.id, row.hasStream, row.description])).toEqual([
            ['sub-2', true, 'Only in the log'],
            ['sub-1', false, 'Audit the parser'],
        ]);
    });

    it('does not let a log-only stream claim a live status it cannot prove', () => {
        const streams: LanSubagentSummary[] = [
            { subagent: 'stale-live', status: 'running', entries: 3, firstAt: 100, lastAt: 200 },
            { subagent: 'stale-pending', status: 'pending', entries: 1, firstAt: 50, lastAt: 50 },
            { subagent: 'logged-failed', status: 'failed', entries: 2, firstAt: 10, lastAt: 20 },
        ];
        const rows = mergeSubagents([], streams);
        expect(rows.map((row) => [row.id, row.status])).toEqual([
            ['logged-failed', 'failed'],
            ['stale-pending', undefined],
            ['stale-live', undefined],
        ]);
        const groups = groupSubagentsByActivity(rows);
        expect(groups.active).toEqual([]);
        expect(groups.waiting).toEqual([]);
        expect(groups.finished.map((row) => row.id)).toEqual(['stale-live', 'stale-pending', 'logged-failed']);
    });

    it('tolerates either side being absent and sorts by start time', () => {
        const later = { ...record, id: 'sub-b', startedAt: 5000 };
        const earlier = { ...record, id: 'sub-a', startedAt: 500 };
        expect(mergeSubagents([later, earlier], null).map((row) => row.id)).toEqual(['sub-a', 'sub-b']);
        expect(mergeSubagents(null, null)).toEqual([]);
    });
});

describe('mergeAgentApiSubagents', () => {
    it('keeps legacy records and adds Agent API-only sub-agents with mapped status', () => {
        const rows = mergeAgentApiSubagents([record], [
            { id: 'sub-1', title: 'Stale title', status: 'idle', updatedAt: 9000 },
            { id: 'sub-2', title: 'Background benchmark', status: 'working', startModel: 'opus', updatedAt: 5000 },
            { id: 'sub-3', title: 'Finished job', status: 'idle', startModel: 'sonnet', updatedAt: 6000 },
        ]);
        expect(rows).toMatchObject([
            { id: 'sub-1', description: 'Audit the parser', status: 'running' },
            { id: 'sub-2', description: 'Background benchmark', status: 'running', startModel: 'opus' },
            { id: 'sub-3', description: 'Finished job', status: 'completed', startModel: 'sonnet' },
        ]);
    });
});

describe('groupSubagentsByActivity', () => {
    it('puts live agents first and orders finished history newest first', () => {
        const rows = mergeSubagents([
            { ...record, id: 'done-old', status: 'completed', updatedAt: 1000 },
            { ...record, id: 'live', status: 'running', startedAt: 3000 },
            { ...record, id: 'done-new', status: 'failed', updatedAt: 4000 },
            { ...record, id: 'queued', status: 'pending', startedAt: 2000 },
        ], [{
            subagent: 'log-only-queued',
            status: 'queued',
            entries: 1,
            firstAt: 2000,
            lastAt: 2000,
        }]);
        const groups = groupSubagentsByActivity(rows);
        expect(groups.active.map((row) => row.id)).toEqual(['live']);
        expect(groups.waiting.map((row) => row.id)).toEqual(['queued']);
        expect(groups.finished.map((row) => row.id)).toEqual(['done-new', 'log-only-queued', 'done-old']);
        expect(isActiveSubagentStatus('running')).toBe(true);
        expect(isActiveSubagentStatus('paused')).toBe(false);
        expect(groups.finished.map((row) => row.id)).toContain('log-only-queued');
        expect(isActiveSubagentStatus('pending')).toBe(false);
        expect(isActiveSubagentStatus('completed')).toBe(false);
        expect(isActiveSubagentStatus(undefined)).toBe(false);
    });
});

describe('findSubagentPrompt', () => {
    it('finds the prompt on the matching parent tool call, including nested children', () => {
        const messages = [
            { kind: 'agent-text', text: 'hello' },
            {
                kind: 'tool-call',
                tool: { callId: 'call-1', input: { description: 'Audit' } },
                children: [{
                    kind: 'tool-call',
                    tool: { callId: 'call-2', input: { prompt: 'Audit the parser' } },
                    children: [],
                }],
            },
        ];
        expect(findSubagentPrompt(messages, 'call-2')).toBe('Audit the parser');
        expect(findSubagentPrompt(messages, 'missing')).toBeUndefined();
        expect(findSubagentPrompt(messages, undefined)).toBeUndefined();
    });
});

describe('subagent model identity', () => {
    it('merges prompt and startup/actual model metadata from the record', () => {
        const [row] = mergeSubagents([{
            ...record,
            prompt: 'Audit the parser',
            startModel: 'claude-opus-5-5',
            model: 'claude-sonnet-4-5',
        }], null);
        expect(row.prompt).toBe('Audit the parser');
        expect(row.startModel).toBe('claude-opus-5-5');
        expect(row.model).toBe('claude-sonnet-4-5');
    });

    it('treats aliases, provider prefixes, dates and [1m] as the same model', () => {
        expect(sameSubagentModel('sonnet', 'claude-sonnet-4-5')).toBe(true);
        expect(sameSubagentModel('opus', 'claude-opus-4-8')).toBe(true);
        expect(sameSubagentModel('anthropic/claude-sonnet-4-5', 'claude-sonnet-4-5-20250929')).toBe(true);
        expect(sameSubagentModel('claude-opus-5-5', 'claude-opus-5-5[1m]')).toBe(true);
        expect(sameSubagentModel('claude-opus-5-5', 'claude-opus-4-8')).toBe(false);
        expect(sameSubagentModel('claude-opus-5-5', 'claude-sonnet-4-5')).toBe(false);
    });

    it('prefers the actual model and reports a fallback only on a real mismatch', () => {
        expect(resolveSubagentModel({ startModel: 'sonnet', model: 'claude-sonnet-4-5' })).toEqual({
            label: 'claude-sonnet-4-5',
        });
        expect(resolveSubagentModel({ startModel: 'opus', model: 'claude-opus-4-8' })).toEqual({
            label: 'claude-opus-4-8',
        });
        expect(resolveSubagentModel({ startModel: 'claude-opus-5-5', model: 'claude-opus-4-8' })).toEqual({
            label: 'claude-opus-4-8',
            fallback: { from: 'claude-opus-5-5', to: 'claude-opus-4-8' },
        });
        expect(resolveSubagentModel({ startModel: 'claude-opus-5-5', model: 'claude-sonnet-4-5' })).toEqual({
            label: 'claude-sonnet-4-5',
            fallback: { from: 'claude-opus-5-5', to: 'claude-sonnet-4-5' },
        });
        expect(resolveSubagentModel({ startModel: 'claude-opus-5-5' })).toEqual({ label: 'claude-opus-5-5' });
        expect(resolveSubagentModel({})).toEqual({});
    });
});

describe('subagent presentation helpers', () => {
    it('labels known lifecycle states and leaves unknown ones unlabelled', () => {
        expect(subagentStatusKey('running')).toBe('session.subagentStatusRunning');
        expect(subagentStatusKey('completed')).toBe('session.subagentStatusCompleted');
        expect(subagentStatusKey('failed')).toBe('session.subagentStatusFailed');
        expect(subagentStatusKey('interrupted')).toBe('session.subagentStatusInterrupted');
        expect(subagentStatusKey('paused')).toBe('session.subagentStatusPaused');
        expect(subagentStatusKey('pending')).toBe('session.subagentStatusPending');
    });

    it('measures a running child to now and a settled one to its last update', () => {
        expect(subagentElapsedMs({ status: 'running', startedAt: 1000, updatedAt: 1200 }, 9000)).toBe(8000);
        expect(subagentElapsedMs({ status: 'completed', startedAt: 1000, updatedAt: 4200 }, 9000)).toBe(3200);
        expect(subagentElapsedMs({ status: 'completed', updatedAt: 4200 }, 9000)).toBeUndefined();
        expect(formatSubagentDuration(3200)).toBe('3s');
        expect(formatSubagentDuration(65_000)).toBe('1m 5s');
        expect(formatSubagentDuration(3_600_000 * 2 + 60_000 * 5)).toBe('2h 5m');
    });
});
