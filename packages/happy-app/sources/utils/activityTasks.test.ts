import { describe, expect, it } from 'vitest';
import { activityTaskText, activityTasksForDisplay, groupActivityTasks, hasLiveBackgroundWork, hasLiveRigActivity, isLiveActivityTask, rigActivityTasks, subagentActivityTasks, type ActivityTask } from './activityTasks';

const task = (type: string, id = type): ActivityTask => ({ id, type, status: 'running', description: `${type} thing` });

describe('groupActivityTasks', () => {
    it('folds the two names Claude Code gives the same task onto one group', () => {
        // `task_started` says local_bash, the snapshot at the end of the turn says shell — for the
        // same task_id. Two groups here would mean a count that moves without anything changing.
        const groups = groupActivityTasks([task('local_bash', 'a'), task('shell', 'b'), task('local_agent', 'c')]);
        expect(groups.map((g) => [g.type, g.tasks.length])).toEqual([['subagent', 1], ['shell', 2]]);
    });

    it('gives every type its own group', () => {
        // Counting a subagent and a background command as one number says how much is running
        // without saying what — and a subagent is the one you can talk to.
        const groups = groupActivityTasks([task('subagent'), task('shell'), task('shell', 's2')]);
        expect(groups.map((g) => [g.type, g.tasks.length])).toEqual([['subagent', 1], ['shell', 2]]);
    });

    it('keeps the drawing order fixed, whatever order the tasks arrive in', () => {
        const groups = groupActivityTasks([task('shell'), task('workflow'), task('monitor')]);
        expect(groups.map((g) => g.type)).toEqual(['monitor', 'shell', 'workflow']);
    });

    it('gives a type it has never been taught its own group rather than folding it away', () => {
        // The CLI learns kinds of background work on its own schedule; a count that omits one is
        // worse than a count that names it.
        const groups = groupActivityTasks([task('subagent'), task('something-new', 'n1'), task('something-new', 'n2')]);
        expect(groups.map((g) => [g.type, g.tasks.length])).toEqual([['subagent', 1], ['something-new', 2]]);
    });

    it('reports nothing for a session with no tasks', () => {
        expect(groupActivityTasks(null)).toEqual([]);
        expect(groupActivityTasks(undefined)).toEqual([]);
        expect(groupActivityTasks([])).toEqual([]);
    });
});

describe('activityTaskText', () => {
    const base = { id: 't1', type: 'shell', status: 'running', description: '' };

    it('shows the name Claude Code gave the task, with the command underneath', () => {
        expect(activityTaskText({ ...base, description: 'Sleep 45 seconds', command: 'sleep 45' }))
            .toEqual({ title: 'Sleep 45 seconds', detail: 'sleep 45' });
    });

    it('marks a line that is a command as one instead of pretending it is a name', () => {
        // What Claude Code reports when the model gave the tool no description of its own: there is
        // no name to be had, so the line says what it is.
        expect(activityTaskText({ ...base, description: 'sleep 45', command: 'sleep 45' }))
            .toEqual({ title: '$ sleep 45' });
        expect(activityTaskText({ ...base, description: '', command: 'bun test' }))
            .toEqual({ title: '$ bun test' });
    });

    it('falls back to the kind only when there is nothing to run either', () => {
        expect(activityTaskText({ ...base, description: '   ' })).toEqual({ title: 'shell' });
        expect(activityTaskText({ id: 't9', type: 'local_bash', status: 'running', description: '' }))
            .toEqual({ title: 'shell' });
    });

    it('has a detail for the kinds that have no command', () => {
        expect(activityTaskText({ ...base, type: 'subagent', description: 'Audit the parser', agentType: 'code-reviewer' }))
            .toEqual({ title: 'Audit the parser', detail: 'code-reviewer' });
        expect(activityTaskText({ ...base, type: 'monitor', description: 'Watch CI', server: 'github', tool: 'checks' }))
            .toEqual({ title: 'Watch CI', detail: 'github · checks' });
    });
});


describe('subagentActivityTasks', () => {
    const subagent = {
        id: 'stream-1',
        taskCall: 'call-1',
        agentType: 'general-purpose',
        description: 'Review the auth module',
        status: 'running' as const,
        startedAt: 1000,
        updatedAt: 1000,
    };

    it('turns a running canonical record into the badge subagent row', () => {
        expect(subagentActivityTasks([subagent])).toEqual([{
            id: 'subagent:stream-1',
            type: 'subagent',
            status: 'running',
            description: 'Review the auth module',
            agentType: 'general-purpose',
            startedAt: 1000,
        }]);
    });

    it('keeps settled records for the page but not for the running badge', () => {
        expect(subagentActivityTasks([{ ...subagent, status: 'completed' }])).toEqual([]);
    });
});

describe('activityTasksForDisplay', () => {
    const subagent = {
        id: 'stream-1',
        description: 'Review the auth module',
        status: 'running' as const,
        startedAt: 1000,
        updatedAt: 1000,
    };

    it('reads sub-agents only from the canonical list, never from the old background field', () => {
        // Old CLIs still send the summary in backgroundTasks. Once the canonical field exists,
        // that entry is a duplicate source and must not be counted again.
        const tasks = activityTasksForDisplay([
            { id: 'shell', type: 'shell', status: 'running', description: 'npm test' },
            { id: 'old-subagent', type: 'subagent', status: 'running', description: 'duplicate' },
            { id: 'legacy-agent', type: 'local_agent', status: 'running', description: 'duplicate again' },
        ], [subagent]);

        expect(tasks.map((task) => task.id)).toEqual(['shell', 'subagent:stream-1']);
        expect(tasks[0].type).toBe('shell');
        expect(tasks[1].type).toBe('subagent');
    });
});

describe('live background work', () => {
    const now = 10_000_000;
    const running = (deadlineAt?: number): ActivityTask => ({
        id: 'task-1',
        type: 'shell',
        status: 'running',
        description: 'npm test',
        ...(deadlineAt !== undefined ? { deadlineAt } : {}),
    });

    it('drops a running task once its declared deadline is comfortably past', () => {
        expect(isLiveActivityTask(running(now - 61_000), now)).toBe(false);
        expect(isLiveActivityTask(running(now - 30_000), now)).toBe(true);
        expect(isLiveActivityTask(running(), now)).toBe(true);
    });

    it('reports the same background work the rail can draw', () => {
        expect(hasLiveBackgroundWork([running(now - 61_000)], [], now)).toBe(false);
        expect(hasLiveBackgroundWork([running(now - 30_000)], [], now)).toBe(true);
        expect(hasLiveBackgroundWork([], [{
            id: 'stream-1',
            description: 'Review the auth module',
            status: 'running',
            startedAt: now,
            updatedAt: now,
        }], now)).toBe(true);
    });
});

describe('rigActivityTasks', () => {
    it('turns Happy Agent activity counts into rows the existing badge can draw', () => {
        const labels = { agents: 'Agents', workflows: 'Workflows', processes: 'Processes', tasks: 'Tasks' };
        const tasks = rigActivityTasks({
            subagents: { running: 2, queued: 1, total: 5 },
            workflows: { running: 1, total: 1 },
            processes: { running: 2 },
            tasks: { pending: 1, inProgress: 1, completed: 3, total: 5 },
        }, labels);
        expect(tasks.filter((task) => task.type === 'subagent')).toHaveLength(3);
        expect(tasks.filter((task) => task.type === 'workflow')).toHaveLength(1);
        expect(tasks.filter((task) => task.type === 'process')).toHaveLength(2);
        expect(tasks.filter((task) => task.type === 'task')).toHaveLength(2);
        expect(tasks.every((task) => task.status === 'running')).toBe(true);
        expect(hasLiveRigActivity({ processes: { running: 1 } })).toBe(true);
    });

    it('reports nothing for an absent or empty activity object', () => {
        expect(rigActivityTasks(null, { agents: 'a', workflows: 'w', processes: 'p', tasks: 't' })).toEqual([]);
        expect(rigActivityTasks({ subagents: { running: 0, queued: 0 } }, { agents: 'a', workflows: 'w', processes: 'p', tasks: 't' })).toEqual([]);
        expect(hasLiveRigActivity({ subagents: { running: 0 } })).toBe(false);
    });
});
