import { describe, expect, it } from 'vitest';
import { CodexAppServerClient } from '../codexAppServerClient';
import type { EventMsg } from '../codexAppServerTypes';

type ClientInternals = {
    _threadId: string | null;
    _turnId: string | null;
    pendingTurnCompletion: { resolve: (aborted: boolean) => void; turnId: string | null } | null;
    handleRawNotification(method: string, params: unknown): boolean;
};

function setup(rootThreadId = 'root-thread') {
    const client = new CodexAppServerClient();
    const internals = client as unknown as ClientInternals;
    internals._threadId = rootThreadId;
    const events: EventMsg[] = [];
    client.setEventHandler((event) => events.push(event));
    const dispatch = (method: string, params: unknown) => {
        internals.handleRawNotification(method, params);
    };
    return { client, internals, events, dispatch };
}

describe('Codex app-server collaborator thread isolation', () => {
    it('does not let a child thread turn or status drive the root turn', () => {
        const { client, internals, events, dispatch } = setup();

        dispatch('turn/started', {
            threadId: 'root-thread',
            turn: { id: 'root-turn' },
        });
        expect(events).toEqual([{ type: 'task_started', turn_id: 'root-turn' }]);
        expect(client.turnId).toBe('root-turn');

        let rootResolved = false;
        internals.pendingTurnCompletion = {
            resolve: () => { rootResolved = true; },
            turnId: 'root-turn',
        };

        // The child announces its own turn, goes idle, updates usage and completes while the
        // parent is still waiting on it. None of this belongs to the root turn.
        dispatch('turn/started', {
            threadId: 'child-thread',
            turn: { id: 'child-turn', rootTurnId: 'root-turn' },
        });
        dispatch('thread/status/changed', {
            threadId: 'child-thread',
            status: { type: 'idle' },
        });
        dispatch('thread/tokenUsage/updated', {
            threadId: 'child-thread',
            tokenUsage: { last: { inputTokens: 10, outputTokens: 2 } },
        });
        dispatch('turn/completed', {
            threadId: 'child-thread',
            turn: { id: 'child-turn', status: 'completed' },
        });
        dispatch('item/completed', {
            threadId: 'child-thread',
            turnId: 'child-turn',
            item: { type: 'agentMessage', id: 'msg-child', text: 'SUBAGENT-OK', phase: 'final_answer' },
        });

        expect(events).toEqual([{
            type: 'task_started',
            turn_id: 'root-turn',
        }, {
            type: 'agent_message',
            message: 'SUBAGENT-OK',
            item_id: 'msg-child',
            phase: 'final_answer',
            thread_id: 'child-thread',
            threadId: 'child-thread',
        }]);
        expect(rootResolved).toBe(false);
        expect(client.turnId).toBe('root-turn');

        dispatch('turn/completed', {
            threadId: 'root-thread',
            turn: { id: 'root-turn', status: 'completed' },
        });
        expect(rootResolved).toBe(true);
        expect(events.at(-1)).toEqual({
            type: 'task_complete',
            turn_id: 'root-turn',
            status: 'completed',
        });
    });

    it('tags child item events with the thread id and scoped call id', () => {
        const { events, dispatch } = setup();

        dispatch('item/started', {
            threadId: 'child-thread',
            turnId: 'child-turn',
            item: {
                type: 'commandExecution',
                id: 'exec-1',
                command: 'echo hi',
                cwd: '/tmp',
            },
        });
        dispatch('item/completed', {
            threadId: 'child-thread',
            turnId: 'child-turn',
            item: {
                type: 'commandExecution',
                id: 'exec-1',
                command: 'echo hi',
                cwd: '/tmp',
                aggregatedOutput: 'hi',
                exitCode: 0,
                status: 'completed',
            },
        });

        expect(events).toEqual([
            {
                type: 'exec_command_begin',
                call_id: 'child-thread:exec-1',
                callId: 'child-thread:exec-1',
                thread_id: 'child-thread',
                threadId: 'child-thread',
                command: 'echo hi',
                cwd: '/tmp',
                description: 'echo hi',
            },
            {
                type: 'exec_command_end',
                call_id: 'child-thread:exec-1',
                callId: 'child-thread:exec-1',
                thread_id: 'child-thread',
                threadId: 'child-thread',
                output: 'hi',
                exit_code: 0,
                duration_ms: null,
                status: 'completed',
                cwd: '/tmp',
                command: 'echo hi',
            },
        ]);
    });

    it('attributes child patches and keeps root items on the root thread id', () => {
        const { events, dispatch } = setup();

        dispatch('item/completed', {
            threadId: 'child-thread',
            turnId: 'child-turn',
            item: {
                type: 'agentMessage',
                id: 'msg-child',
                text: 'child reply',
                phase: 'commentary',
            },
        });
        dispatch('item/started', {
            threadId: 'root-thread',
            turnId: 'root-turn',
            item: {
                type: 'fileChange',
                id: 'patch-1',
                changes: [{ path: '/tmp/a', kind: { type: 'update' }, diff: '@@' }],
            },
        });

        expect(events[0]).toMatchObject({
            type: 'agent_message',
            message: 'child reply',
            thread_id: 'child-thread',
            threadId: 'child-thread',
        });
        expect(events[1]).toMatchObject({
            type: 'patch_apply_begin',
            call_id: 'root-thread:patch-1',
            callId: 'root-thread:patch-1',
            thread_id: 'root-thread',
            threadId: 'root-thread',
        });
    });
});
