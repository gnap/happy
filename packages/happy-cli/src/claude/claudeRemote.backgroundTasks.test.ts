/**
 * The rule that decides what a background task is *called*.
 *
 * Worth its own test because the two sources disagree in a way that is easy to miss: the snapshot
 * knows the command, the `task_started` frame knows the name, and the snapshot's name is the command
 * whenever the model gave the tool no description of its own.
 */

import { describe, expect, it } from 'vitest';
import {
    backgroundTaskFromStarted,
    backgroundTasksFromChangedFrame,
    mergeTask,
    normalizeTaskType,
    scheduledWakeupTask,
    taskTypeOf,
    toolTimeoutMs,
    type BackgroundTaskForApp,
} from './claudeRemote';

const task = (patch: Partial<BackgroundTaskForApp>): BackgroundTaskForApp => ({
    id: 't1',
    type: 'shell',
    status: 'running',
    description: '',
    ...patch,
});

describe('mergeTask', () => {
    it('keeps a name the snapshot only repeats the command of', () => {
        expect(mergeTask(
            task({ description: 'Sleep 45 seconds' }),
            task({ description: 'sleep 45', command: 'sleep 45' }),
        )).toMatchObject({ description: 'Sleep 45 seconds', command: 'sleep 45' });
    });

    it('keeps a name the snapshot has none of', () => {
        expect(mergeTask(task({ description: 'Sleep 45 seconds' }), task({ description: '  ', command: 'sleep 45' })))
            .toMatchObject({ description: 'Sleep 45 seconds' });
    });

    it('takes a name the snapshot has, even when a stale one is known', () => {
        expect(mergeTask(
            task({ description: 'sleep 45', command: 'sleep 45' }),
            task({ description: 'Sleep 45 seconds', command: 'sleep 45' }),
        )).toMatchObject({ description: 'Sleep 45 seconds' });
    });

    it('takes the snapshot as it comes for a task seen for the first time', () => {
        const only = task({ description: 'sleep 45', command: 'sleep 45' });
        expect(mergeTask(undefined, only)).toBe(only);
        expect(mergeTask(task({ description: '' }), only)).toBe(only);
    });

    it('keeps the tool call that started the task when a turn-end snapshot omits it', () => {
        // The tool call is what joins this summary to the sub-agent's stream. The Stop hook knows
        // the task id and status but not the call; losing it here would leave the agents page with
        // a record it cannot connect to its transcript.
        expect(mergeTask(
            task({ type: 'subagent', description: 'Review', taskCall: 'call-1' }),
            task({ type: 'subagent', description: 'Review', status: 'completed' }),
        )).toMatchObject({ taskCall: 'call-1', status: 'completed' });
    });
});

describe('the vocabulary a task is named in', () => {
    it('folds the stream name and the snapshot name of one task together', () => {
        // Same task_id, two words: a task must not change kind (or count twice) when a turn ends.
        expect(normalizeTaskType('local_bash')).toBe('shell');
        expect(normalizeTaskType('local_agent')).toBe('subagent');
        expect(normalizeTaskType('shell')).toBe('shell');
        expect(normalizeTaskType('monitor')).toBe('monitor');
    });

    it('believes the tool over the reported name, because the reported name is wrong for a monitor', () => {
        // A Monitor task is reported as local_bash / shell — the same words as a background command.
        expect(taskTypeOf('Monitor', 'local_bash')).toBe('monitor');
        expect(taskTypeOf('Bash', 'local_bash')).toBe('shell');
        expect(taskTypeOf('Agent', 'local_agent')).toBe('subagent');
        expect(taskTypeOf(undefined, 'local_agent')).toBe('subagent');
    });

    it('keeps the precise kind when a coarse snapshot arrives for it', () => {
        // What a Monitor task looks like: precise from the tool, then "shell" from the snapshot.
        const merged = mergeTask(
            task({ type: 'monitor', description: 'Watch the build log' }),
            task({ type: 'shell', description: 'Watch the build log', command: 'tail -f build.log' }),
        );
        expect(merged).toMatchObject({ type: 'monitor', description: 'Watch the build log', command: 'tail -f build.log' });
    });
});

describe('the background-task frames', () => {
    it('never turns a foreground command into background work', () => {
        // Every ordinary Bash call emits task_started with is_backgrounded:false. Adding it to
        // the rail is what made a normal tool run look like a background task.
        const foreground = {
            task_id: 'task-1',
            tool_use_id: 'call-1',
            description: 'Run the tests',
            task_type: 'local_bash',
            is_backgrounded: false,
        };

        expect(backgroundTaskFromStarted(foreground, 'Bash', undefined, 1)).toBeNull();
        expect(backgroundTaskFromStarted({ ...foreground, is_backgrounded: undefined }, 'Bash', undefined, 1)).toBeNull();
    });

    it('describes a background task with the tool that started it', () => {
        const task = backgroundTaskFromStarted({
            task_id: 'task-1',
            tool_use_id: 'call-1',
            description: 'Run the tests',
            task_type: 'local_bash',
            is_backgrounded: true,
        }, 'Bash', 5_000, 1_000);

        expect(task).toMatchObject({
            id: 'task-1',
            type: 'shell',
            status: 'running',
            description: 'Run the tests',
            startedAt: 1_000,
            deadlineAt: 5_000,
        });
    });

    it('reads the kind a background_tasks_changed frame actually sends', () => {
        // The frame keys the kind as task_type and omits status: every entry is live.
        expect(backgroundTasksFromChangedFrame([
            { task_id: 'task-1', task_type: 'local_agent', subagent_type: 'general-purpose', description: 'Search' },
        ])).toEqual([{
            id: 'task-1',
            type: 'subagent',
            status: 'running',
            description: 'Search',
        }]);
    });

    it('treats an empty frame as no background work', () => {
        expect(backgroundTasksFromChangedFrame([])).toEqual([]);
        expect(backgroundTasksFromChangedFrame(undefined)).toEqual([]);
    });
});

describe('toolTimeoutMs', () => {
    it('reads the timeout only where a tool declares one', () => {
        expect(toolTimeoutMs('Monitor', { timeout_ms: 60_000 })).toBe(60_000);
        // A persistent watch has no deadline at all.
        expect(toolTimeoutMs('Monitor', { timeout_ms: 60_000, persistent: true })).toBeNull();
        expect(toolTimeoutMs('Bash', { command: 'sleep 5', timeout: 5_000 })).toBe(5_000);
        // A subagent runs until it is done; there is nothing to count down to.
        expect(toolTimeoutMs('Agent', { prompt: 'x' })).toBeNull();
        expect(toolTimeoutMs('Bash', { command: 'ls' })).toBeNull();
        expect(toolTimeoutMs('Monitor', null)).toBeNull();
    });
});

describe('mergeTask deadlines', () => {
    it('keeps the deadline the snapshot cannot know', () => {
        // The snapshot decides what is still running; the deadline came from the tool call, which
        // only the incremental set saw.
        const merged = mergeTask(
            task({ type: 'monitor', deadlineAt: 1_700_000_000_000, startedAt: 1_699_999_000_000 }),
            task({ type: 'monitor' }),
        );
        expect(merged.deadlineAt).toBe(1_700_000_000_000);
        expect(merged.startedAt).toBe(1_699_999_000_000);
    });

    it('prefers a deadline the incoming task carries, when it has one', () => {
        const merged = mergeTask(task({ deadlineAt: 1 }), task({ deadlineAt: 2 }));
        expect(merged.deadlineAt).toBe(2);
    });
});

describe('scheduledWakeupTask', () => {
    it('turns the tool’s delay into a deadline the App can count down', () => {
        const at = 1_700_000_000_000;
        const wakeup = scheduledWakeupTask(90, 'check the build again', at);
        expect(wakeup).toMatchObject({
            type: 'wakeup',
            status: 'scheduled',
            description: 'check the build again',
            startedAt: at,
            deadlineAt: at + 90_000,
        });
    });

    it('names a wakeup that gave no reason, so the list never shows a bare type', () => {
        expect(scheduledWakeupTask(5, '   ', 0).description).toBe('Scheduled wakeup');
    });

    it('never sets a deadline in the past for a zero delay', () => {
        expect(scheduledWakeupTask(0, 'now', 1_000).deadlineAt).toBe(1_000);
    });
});
