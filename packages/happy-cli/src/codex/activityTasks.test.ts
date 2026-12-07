import { describe, expect, it } from 'vitest';
import { activityTasksFor, agentDescription, isTerminalAgentStatus } from './activityTasks';

describe('activityTasksFor', () => {
    it('publishes a running terminal as the shell task Claude would show', () => {
        const tasks = activityTasksFor([{ processId: 'proc-1', command: 'npm run dev', startedAt: 1000 }]);

        expect(tasks).toEqual([{
            id: 'terminal:proc-1',
            type: 'shell',
            status: 'running',
            description: 'npm run dev',
            command: 'npm run dev',
            startedAt: 1000,
        }]);
    });

    it('keeps a nameless command readable instead of publishing an empty title', () => {
        const tasks = activityTasksFor([{ processId: 'proc-2', command: '   ', startedAt: 1000 }]);

        expect(tasks[0]).toMatchObject({ type: 'shell', description: 'Background command' });
        expect(tasks[0].command).toBeUndefined();
    });

    it('orders by id so a removal and re-add does not move a badge', () => {
        const tasks = activityTasksFor([
            { processId: 'b', command: 'b', startedAt: 1 },
            { processId: 'a', command: 'a', startedAt: 2 },
        ]);

        expect(tasks.map((task) => task.id)).toEqual(['terminal:a', 'terminal:b']);
    });
});

describe('isTerminalAgentStatus', () => {
    it('treats running states as live and terminal states as done', () => {
        expect(isTerminalAgentStatus('running')).toBe(false);
        expect(isTerminalAgentStatus('pendingInit')).toBe(false);
        for (const status of ['completed', 'errored', 'interrupted', 'shutdown', 'notFound']) {
            expect(isTerminalAgentStatus(status)).toBe(true);
        }
        expect(isTerminalAgentStatus(undefined)).toBe(false);
    });
});

describe('agentDescription', () => {
    it('uses the first meaningful line of the spawn prompt', () => {
        expect(agentDescription('\n\nReview the auth module\nand report', 'fallback')).toBe('Review the auth module');
    });

    it('truncates a long prompt and falls back when there is none', () => {
        expect(agentDescription('x'.repeat(200), 'fallback')).toHaveLength(120);
        expect(agentDescription('   ', 'fallback')).toBe('fallback');
    });
});
