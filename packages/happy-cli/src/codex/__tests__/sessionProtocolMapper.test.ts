import { describe, expect, it } from 'vitest';
import { createId, isCuid } from '@paralleldrive/cuid2';
import {
    mapCodexMcpMessageToSessionEnvelopes,
    mapCodexProcessorMessageToSessionEnvelopes,
} from '../utils/sessionProtocolMapper';

describe('mapCodexMcpMessageToSessionEnvelopes', () => {
    it('starts and ends turns for task lifecycle events', () => {
        const started = mapCodexMcpMessageToSessionEnvelopes({ type: 'task_started' }, { currentTurnId: null });

        expect(started.envelopes).toHaveLength(1);
        expect(started.envelopes[0].ev.t).toBe('turn-start');
        expect(started.envelopes[0].turn).toBe(started.currentTurnId);
        expect(started.envelopes[0].turn).not.toBe(started.envelopes[0].id);

        const ended = mapCodexMcpMessageToSessionEnvelopes({ type: 'task_complete' }, { currentTurnId: started.currentTurnId });
        expect(ended.envelopes).toHaveLength(1);
        expect(ended.envelopes[0].ev.t).toBe('turn-end');
        if (ended.envelopes[0].ev.t === 'turn-end') {
            expect(ended.envelopes[0].ev.status).toBe('completed');
        }
        expect(ended.envelopes[0].turn).toBe(started.currentTurnId);
        expect(ended.currentTurnId).toBeNull();
    });

    it('mints a turn for agent output the provider never opened a turn for', () => {
        // The app-server can begin a turn from queued input without announcing it, and the
        // previous turn-end has already cleared the id. The envelopes that follow must still
        // name a turn: the App dropped turnless agent envelopes, so its session read as silent.
        const result = mapCodexMcpMessageToSessionEnvelopes(
            { type: 'agent_message', message: 'late reply' },
            { currentTurnId: null }
        );

        expect(result.envelopes.map((envelope) => envelope.ev.t)).toEqual(['turn-start', 'text']);
        expect(result.currentTurnId).not.toBeNull();
        expect(result.envelopes[0].turn).toBe(result.currentTurnId);
        expect(result.envelopes[1].turn).toBe(result.currentTurnId);
    });

    it('mints a turn on the processor path and keeps it in the shared state', () => {
        const state: { currentTurnId: string | null } = { currentTurnId: null };
        const envelopes = mapCodexProcessorMessageToSessionEnvelopes(
            { type: 'reasoning', message: 'thinking' } as any,
            state as any,
        );

        expect(envelopes.map((envelope) => envelope.ev.t)).toEqual(['turn-start', 'text']);
        expect(state.currentTurnId).not.toBeNull();
        expect(envelopes[1].turn).toBe(state.currentTurnId);

        // The next item joins the same turn instead of minting another one.
        const next = mapCodexProcessorMessageToSessionEnvelopes(
            { type: 'reasoning', message: 'more thinking' } as any,
            state as any,
        );
        expect(next).toHaveLength(1);
        expect(next[0].turn).toBe(state.currentTurnId);
    });

    it('names the queued prompt a turn starts from', () => {
        const started = mapCodexMcpMessageToSessionEnvelopes(
            { type: 'task_started' },
            { currentTurnId: null, turnPromptId: 'app-message-1' }
        );

        expect(started.envelopes[0].ev).toEqual({ t: 'turn-start', prompt: 'app-message-1' });
    });

    it('maps abort lifecycle with cancelled turn-end status', () => {
        const result = mapCodexMcpMessageToSessionEnvelopes(
            { type: 'turn_aborted' },
            { currentTurnId: 'turn-1' }
        );

        expect(result.envelopes).toHaveLength(1);
        expect(result.envelopes[0].ev).toEqual({
            t: 'turn-end',
            status: 'cancelled',
        });
        expect(result.currentTurnId).toBeNull();
    });

    it('maps agent text messages with turn context', () => {
        const result = mapCodexMcpMessageToSessionEnvelopes(
            { type: 'agent_message', message: 'hello' },
            { currentTurnId: 'turn-1' }
        );

        expect(result.envelopes).toHaveLength(1);
        expect(result.envelopes[0].turn).toBe('turn-1');
        expect(result.envelopes[0].ev).toEqual({ t: 'text', text: 'hello' });
    });

    it('maps parent call linkage to subagent field', () => {
        const result = mapCodexMcpMessageToSessionEnvelopes(
            { type: 'agent_message', message: 'subagent hello', parent_call_id: 'parent-call-1' },
            { currentTurnId: 'turn-1' }
        );

        expect(result.envelopes).toHaveLength(2);
        const subagent = result.envelopes[1].subagent;
        expect(typeof subagent).toBe('string');
        expect(isCuid(subagent!)).toBe(true);
        expect(result.envelopes[0]).toMatchObject({
            subagent,
            ev: { t: 'start' },
        });
        expect(subagent).not.toBe('parent-call-1');
    });

    it('resolves a child thread key to the canonical subagent id already known', () => {
        const canonical = createId();
        const startedSubagents = new Set<string>();
        const activeSubagents = new Set<string>();
        const result = mapCodexMcpMessageToSessionEnvelopes(
            {
                type: 'agent_message',
                message: 'SUBAGENT-OK',
                subagent: 'child-thread',
                thread_id: 'child-thread',
                threadId: 'child-thread',
            },
            {
                currentTurnId: 'turn-1',
                startedSubagents,
                activeSubagents,
                providerSubagentToSessionSubagent: new Map([['child-thread', canonical]]),
            }
        );

        expect(result.envelopes).toHaveLength(2);
        expect(result.envelopes[0]).toMatchObject({
            subagent: canonical,
            turn: 'turn-1',
            ev: { t: 'start' },
        });
        expect(result.envelopes[1]).toMatchObject({
            subagent: canonical,
            turn: 'turn-1',
            ev: { t: 'text', text: 'SUBAGENT-OK' },
        });
        expect(Array.from(result.activeSubagents)).toEqual([canonical]);
    });

    it('keeps attribution fields out of mapped exec tool args', () => {
        const canonical = createId();
        const result = mapCodexMcpMessageToSessionEnvelopes(
            {
                type: 'exec_command_begin',
                call_id: 'child-thread:exec-1',
                callId: 'child-thread:exec-1',
                subagent: 'child-thread',
                thread_id: 'child-thread',
                threadId: 'child-thread',
                command: 'echo hi',
                cwd: '/tmp',
            },
            {
                currentTurnId: 'turn-1',
                providerSubagentToSessionSubagent: new Map([['child-thread', canonical]]),
            }
        );

        const start = result.envelopes.find((envelope) => envelope.ev.t === 'tool-call-start');
        expect(start?.subagent).toBe(canonical);
        expect(start?.ev.t).toBe('tool-call-start');
        if (start?.ev.t === 'tool-call-start') {
            expect(start.ev.args).toEqual({ command: 'echo hi', cwd: '/tmp' });
        }
    });

    it('emits stop for active subagents before turn-end', () => {
        const subagent = createId();
        const activeSubagents = new Set<string>([subagent]);
        const startedSubagents = new Set<string>([subagent]);
        const result = mapCodexMcpMessageToSessionEnvelopes(
            { type: 'task_complete' },
            { currentTurnId: 'turn-1', activeSubagents, startedSubagents }
        );

        expect(result.envelopes).toHaveLength(2);
        expect(result.envelopes[0]).toMatchObject({
            subagent,
            ev: { t: 'stop' },
        });
        expect(result.envelopes[1].ev).toEqual({
            t: 'turn-end',
            status: 'completed',
        });
    });

    it('maps exec command begin to tool-call-start', () => {
        const result = mapCodexMcpMessageToSessionEnvelopes(
            {
                type: 'exec_command_begin',
                call_id: 'call-1',
                command: 'ls -la',
                cwd: '/tmp',
            },
            { currentTurnId: 'turn-1' }
        );

        expect(result.envelopes).toHaveLength(1);
        const envelope = result.envelopes[0];
        expect(envelope.ev.t).toBe('tool-call-start');
        if (envelope.ev.t === 'tool-call-start') {
            expect(envelope.ev.call).toBe('call-1');
            expect(envelope.ev.name).toBe('CodexBash');
            expect(envelope.ev.title).toContain('Run `ls -la`');
            expect(envelope.ev.args).toEqual({ command: 'ls -la', cwd: '/tmp' });
        }
    });

    it('skips token_count messages', () => {
        const result = mapCodexMcpMessageToSessionEnvelopes(
            { type: 'token_count', total_tokens: 10 },
            { currentTurnId: 'turn-1' }
        );

        expect(result.envelopes).toHaveLength(0);
        expect(result.currentTurnId).toBe('turn-1');
    });

    it('carries the app-server token report on turn-end', () => {
        const result = mapCodexMcpMessageToSessionEnvelopes(
            { type: 'task_complete' },
            {
                currentTurnId: 'turn-1',
                lastTokenUsage: {
                    last: {
                        inputTokens: 193091,
                        outputTokens: 473,
                        cachedInputTokens: 192768,
                        cacheWriteInputTokens: 0,
                    },
                    modelContextWindow: 475000,
                },
            }
        );

        expect(result.envelopes).toHaveLength(1);
        expect(result.envelopes[0].ev).toEqual({
            t: 'turn-end',
            status: 'completed',
            usage: {
                input_tokens: 193091,
                output_tokens: 473,
                cache_read_input_tokens: 192768,
                cache_creation_input_tokens: 0,
                context_size: 193091,
                context_window_tokens: 475000,
            },
        });
    });
});

describe('mapCodexProcessorMessageToSessionEnvelopes', () => {
    it('maps reasoning tool lifecycle to start/text/end session events', () => {
        const startEvents = mapCodexProcessorMessageToSessionEnvelopes({
            type: 'tool-call',
            callId: 'reasoning-1',
            name: 'CodexReasoning',
            input: { title: 'Plan changes' },
            id: 'legacy-id-1',
        }, { currentTurnId: 'turn-1' });

        expect(startEvents).toHaveLength(1);
        expect(startEvents[0].ev.t).toBe('tool-call-start');

        const endEvents = mapCodexProcessorMessageToSessionEnvelopes({
            type: 'tool-call-result',
            callId: 'reasoning-1',
            output: { content: 'Step 1, Step 2', status: 'completed' },
            id: 'legacy-id-2',
        }, { currentTurnId: 'turn-1' });

        expect(endEvents).toHaveLength(2);
        expect(endEvents[0].ev.t).toBe('text');
        if (endEvents[0].ev.t === 'text') {
            expect(endEvents[0].ev.thinking).toBe(true);
        }
        expect(endEvents[1].ev).toEqual({ t: 'tool-call-end', call: 'reasoning-1' });
    });

    it('maps reasoning text to thinking text event', () => {
        const events = mapCodexProcessorMessageToSessionEnvelopes({
            type: 'reasoning',
            message: 'Working through options',
            id: 'legacy-id-3',
        }, { currentTurnId: 'turn-1' });

        expect(events).toHaveLength(1);
        expect(events[0].ev).toEqual({
            t: 'text',
            text: 'Working through options',
            thinking: true,
        });
    });
});
