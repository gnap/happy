import { describe, expect, it } from 'vitest';

import {
    BackgroundSubagents,
    type BackgroundSubagentNotification,
    type BackgroundSubagentRecord,
    type BackgroundSubagentTask,
} from './backgroundSubagents';

function record(id: string): BackgroundSubagentRecord {
    return {
        id,
        harness: 'Happy Agent',
        model: 'claude-sonnet',
        description: `task ${id}`,
        status: 'running',
        startedAt: 1_000,
        updatedAt: 1_000,
    };
}

function deferred<T>() {
    let resolve!: (value: T) => void;
    let reject!: (error: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
        resolve = res;
        reject = rej;
    });
    return { promise, resolve, reject };
}

async function waitFor(check: () => void, timeoutMs = 1_000): Promise<void> {
    const start = Date.now();
    let last: unknown;
    while (Date.now() - start < timeoutMs) {
        try {
            check();
            return;
        } catch (error) {
            last = error;
            await new Promise((resolve) => setTimeout(resolve, 1));
        }
    }
    throw last;
}

describe('BackgroundSubagents', () => {
    it('keeps a running record until the child finishes, then cleans up before notifying the parent', async () => {
        const tracker = new BackgroundSubagents(100, () => 5_000);
        const events: string[] = [];
        const notifications: BackgroundSubagentNotification[] = [];
        const gate = deferred<string>();
        const item = record('child-1');
        const task: BackgroundSubagentTask = {
            record: item,
            run: async () => {
                events.push('run');
                return await gate.promise;
            },
            succeed: (output) => events.push(`succeed:${output}`),
            fail: () => {
                events.push('fail');
                return new Error('unexpected');
            },
            cleanup: async () => {
                events.push('cleanup');
            },
            wasAbortedByCaller: () => false,
            shouldNotify: () => true,
            notify: (notification) => {
                events.push('notify');
                notifications.push(notification);
            },
        };
        let aborterCalled = 0;
        tracker.registerAborter('child-1', () => { aborterCalled += 1; });
        tracker.start(task);

        expect(tracker.get('child-1')).toMatchObject({ status: 'running', updatedAt: 1_000 });
        expect(tracker.list().map((entry) => entry.id)).toEqual(['child-1']);

        gate.resolve('finished work');
        await waitFor(() => expect(notifications).toHaveLength(1));

        expect(events).toEqual(['run', 'succeed:finished work', 'cleanup', 'notify']);
        expect(notifications[0]).toEqual({
            id: 'child-1',
            harness: 'Happy Agent',
            status: 'completed',
            output: 'finished work',
        });
        expect(tracker.get('child-1')).toMatchObject({
            status: 'completed',
            output: 'finished work',
            updatedAt: 5_000,
        });
        // The completed child is no longer abortable.
        tracker.abortAll();
        expect(aborterCalled).toBe(0);
    });

    it('reports failures and caller aborts distinctly', async () => {
        let aborted = false;
        const tracker = new BackgroundSubagents();
        const notifications: BackgroundSubagentNotification[] = [];
        const gate = deferred<string>();
        const item = record('child-2');
        tracker.registerAborter('child-2', () => { aborted = true; });
        tracker.start({
            record: item,
            run: async () => await gate.promise,
            succeed: () => undefined,
            fail: (error, wasAborted) => new Error(`${wasAborted ? 'aborted' : 'failed'}: ${String(error)}`),
            cleanup: async () => undefined,
            wasAbortedByCaller: () => aborted,
            shouldNotify: () => true,
            notify: (notification) => notifications.push(notification),
        });

        tracker.abortAll();
        gate.reject(new Error('boom'));
        await waitFor(() => expect(notifications).toHaveLength(1));

        expect(notifications[0]).toEqual({
            id: 'child-2',
            harness: 'Happy Agent',
            status: 'interrupted',
            error: 'aborted: Error: boom',
        });
        expect(tracker.get('child-2')).toMatchObject({
            status: 'interrupted',
            error: 'aborted: Error: boom',
        });

        const failedGate = deferred<string>();
        const failureNotifications: BackgroundSubagentNotification[] = [];
        tracker.start({
            record: record('child-3'),
            run: async () => await failedGate.promise,
            succeed: () => undefined,
            fail: (_error, wasAborted) => new Error(wasAborted ? 'aborted' : 'failed'),
            cleanup: async () => undefined,
            wasAbortedByCaller: () => false,
            shouldNotify: () => true,
            notify: (notification) => failureNotifications.push(notification),
        });
        failedGate.reject(new Error('provider error'));
        await waitFor(() => expect(failureNotifications).toHaveLength(1));
        expect(tracker.get('child-3')?.status).toBe('failed');
    });

    it('caps retained records and skips notifications while the session exits', async () => {
        const tracker = new BackgroundSubagents(2);
        const gates = ['a', 'b', 'c'].map((id) => {
            const gate = deferred<string>();
            tracker.start({
                record: record(id),
                run: async () => await gate.promise,
                succeed: () => undefined,
                fail: (_error, aborted) => new Error(aborted ? 'aborted' : 'failed'),
                cleanup: async () => undefined,
                wasAbortedByCaller: () => false,
                shouldNotify: () => false,
                notify: () => {
                    throw new Error('must not notify when exiting');
                },
            });
            return gate;
        });
        expect(tracker.list().map((entry) => entry.id)).toEqual(['b', 'c']);
        expect(tracker.get('a')).toBeUndefined();
        for (const gate of gates) gate.resolve('done');
        // Let the completion paths run; the cleanup is async even without notifications.
        await waitFor(() => expect(gates.length).toBe(3));
        await new Promise((resolve) => setTimeout(resolve, 5));
    });
});
