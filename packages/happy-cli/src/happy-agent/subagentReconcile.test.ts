import { describe, expect, it } from 'vitest';

import { reconcileSubagentRecords } from './subagentReconcile';

describe('reconcileSubagentRecords', () => {
    it('marks persisted running sub-agents as interrupted', () => {
        const now = 2_000;
        expect(reconcileSubagentRecords([
            {
                id: 'sub-1',
                taskCall: 'call-1',
                agentType: 'Claude Code',
                description: 'running',
                status: 'running',
                startedAt: 1_000,
                updatedAt: 1_500,
                model: 'opus',
            },
            {
                id: 'sub-2',
                description: 'done',
                status: 'completed',
                startedAt: 500,
                updatedAt: 600,
            },
        ], now)).toEqual([
            {
                id: 'sub-1',
                taskCall: 'call-1',
                agentType: 'Claude Code',
                description: 'running',
                status: 'interrupted',
                startedAt: 1_000,
                updatedAt: now,
                model: 'opus',
            },
            {
                id: 'sub-2',
                description: 'done',
                status: 'completed',
                startedAt: 500,
                updatedAt: 600,
            },
        ]);
    });

    it('handles an absent list', () => {
        expect(reconcileSubagentRecords(undefined)).toEqual([]);
    });
});
