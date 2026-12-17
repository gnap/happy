import { describe, expect, it } from 'vitest';
import type { LanSubagentSummary } from '@/sync/lan/types';
import {
    formatSubagentDuration,
    groupSubagentsByActivity,
    isActiveSubagentStatus,
    mergeSubagents,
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

    it('tolerates either side being absent and sorts by start time', () => {
        const later = { ...record, id: 'sub-b', startedAt: 5000 };
        const earlier = { ...record, id: 'sub-a', startedAt: 500 };
        expect(mergeSubagents([later, earlier], null).map((row) => row.id)).toEqual(['sub-a', 'sub-b']);
        expect(mergeSubagents(null, null)).toEqual([]);
    });
});

describe('groupSubagentsByActivity', () => {
    it('puts live agents first and orders finished history newest first', () => {
        const rows = mergeSubagents([
            { ...record, id: 'done-old', status: 'completed', updatedAt: 1000 },
            { ...record, id: 'live', status: 'running', startedAt: 3000 },
            { ...record, id: 'done-new', status: 'failed', updatedAt: 4000 },
        ], [{
            subagent: 'queued',
            status: 'queued',
            entries: 1,
            firstAt: 2000,
            lastAt: 2000,
        }]);
        const groups = groupSubagentsByActivity(rows);
        expect(groups.active.map((row) => row.id)).toEqual(['live']);
        expect(groups.waiting.map((row) => row.id)).toEqual(['queued']);
        expect(groups.finished.map((row) => row.id)).toEqual(['done-new', 'done-old']);
        expect(isActiveSubagentStatus('running')).toBe(true);
        expect(isActiveSubagentStatus('paused')).toBe(false);
        expect(isActiveSubagentStatus('pending')).toBe(false);
        expect(isActiveSubagentStatus('completed')).toBe(false);
        expect(isActiveSubagentStatus(undefined)).toBe(false);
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
