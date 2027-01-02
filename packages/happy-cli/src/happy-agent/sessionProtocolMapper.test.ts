import { createId } from '@paralleldrive/cuid2';
import { describe, expect, it } from 'vitest';

import { HappyHarnessSessionMapper } from './sessionProtocolMapper';
import { DEFAULT_HAPPY_AGENT_OPERATING_MODE, toAgentPermissionMode, toAppPermissionMode } from './permissions';
import { normalizeHappyAgentEffort } from './harnessEnv';

describe('HappyHarnessSessionMapper', () => {
    it('maps streamed text into one buffered agent envelope per turn', () => {
        const mapper = new HappyHarnessSessionMapper();
        expect(mapper.startSession().map((envelope) => envelope.ev.t)).toEqual(['start']);
        const turnStarted = mapper.startTurn();
        expect(turnStarted.map((envelope) => envelope.ev.t)).toEqual(['turn-start']);

        mapper.mapEvent({ type: 'text_start' });
        expect(mapper.mapEvent({ type: 'text_delta', delta: 'Hello ' })).toEqual([]);
        mapper.mapEvent({ type: 'text_delta', delta: 'world' });
        const flushed = mapper.flushText();
        expect(flushed).toHaveLength(1);
        expect(flushed[0].role).toBe('agent');
        expect(flushed[0].ev).toMatchObject({ t: 'text', text: 'Hello world', stream: expect.any(String) });
        expect(flushed[0].turn).toBe(turnStarted[0].turn);

        const ended = mapper.endTurn('completed', { usage: { input: 10, output: 5 } });
        expect(ended).toHaveLength(1);
        expect(ended[0].ev).toMatchObject({
            t: 'turn-end',
            status: 'completed',
            usage: { input_tokens: 10, output_tokens: 5, context_size: 15 },
        });
    });

    it('carries the provider-reported model on turn-end usage', () => {
        const mapper = new HappyHarnessSessionMapper();
        mapper.startTurn();
        mapper.mapEvent({ type: 'session_model', model: 'claude-opus-4-8' } as never);
        const ended = mapper.endTurn('completed', { usage: { input: 10, output: 5 } });
        expect(ended.at(-1)?.ev).toMatchObject({
            t: 'turn-end',
            usage: {
                input_tokens: 10,
                output_tokens: 5,
                model: 'claude-opus-4-8',
                model_key: 'claude-opus-4-8',
            },
        });
    });

    it('publishes the resolved context window on turn-end usage', () => {
        const mapper = new HappyHarnessSessionMapper();
        mapper.startTurn();
        mapper.mapEvent({ type: 'session_model', model: 'deepseek-flash' } as never);
        const ended = mapper.endTurn('completed', {
            usage: { input: 120, output: 8 },
            contextWindowTokens: 1_000_000,
        });
        expect(ended.at(-1)?.ev).toMatchObject({
            t: 'turn-end',
            usage: {
                input_tokens: 120,
                output_tokens: 8,
                context_size: 128,
                context_window_tokens: 1_000_000,
            },
        });
    });

    it('flushes one envelope per text block at block end without a timer', () => {
        const mapper = new HappyHarnessSessionMapper();
        mapper.startTurn();
        mapper.mapEvent({ type: 'text_delta', delta: 'first block' });
        const first = mapper.mapEvent({ type: 'text_end' });
        expect(first.map((envelope) => envelope.ev)).toEqual([
            { t: 'text', text: 'first block', stream: expect.any(String) },
        ]);
        mapper.mapEvent({ type: 'reasoning_delta', delta: 'a thought' });
        const reasoning = mapper.mapEvent({ type: 'reasoning_end' });
        expect(reasoning.map((envelope) => envelope.ev)).toEqual([
            { t: 'text', text: 'a thought', thinking: true, stream: expect.any(String) },
        ]);
        mapper.mapEvent({ type: 'text_delta', delta: 'second block' });
        const second = mapper.mapEvent({ type: 'text_end' });
        expect(second.map((envelope) => envelope.ev)).toEqual([
            { t: 'text', text: 'second block', stream: expect.any(String) },
        ]);
        const firstEv = first[0]?.ev as { stream?: string };
        const secondEv = second[0]?.ev as { stream?: string };
        expect(secondEv.stream).not.toBe(firstEv.stream);
        expect(second[0]?.turn).toBe(first[0]?.turn);
        expect(second[0]?.time).toBeGreaterThan(first[0]?.time ?? 0);
    });

    it('keeps reasoning buffered separately and flushes it before output', () => {
        const mapper = new HappyHarnessSessionMapper();
        mapper.startTurn();
        mapper.mapEvent({ type: 'reasoning_start' });
        mapper.mapEvent({ type: 'reasoning_delta', delta: 'thinking' });
        mapper.mapEvent({ type: 'text_delta', delta: 'answer' });
        const flushed = mapper.flushText();
        expect(flushed.map((envelope) => envelope.ev)).toEqual([
            { t: 'text', text: 'thinking', thinking: true, stream: expect.any(String) },
            { t: 'text', text: 'answer', stream: expect.any(String) },
        ]);
    });

    it('drops tentative buffers on provider retry reset', () => {
        const mapper = new HappyHarnessSessionMapper();
        mapper.startTurn();
        mapper.mapEvent({ type: 'text_delta', delta: 'broken' });
        mapper.mapEvent({ type: 'block_reset' });
        mapper.mapEvent({ type: 'text_delta', delta: 'fixed' });
        expect(mapper.flushText().map((envelope) => envelope.ev)).toEqual([
            { t: 'text', text: 'fixed', stream: expect.any(String) },
        ]);
    });

    it('keeps one stream across timer flushes and resets it after tentative text was sent', () => {
        const mapper = new HappyHarnessSessionMapper();
        mapper.startTurn();
        mapper.mapEvent({ type: 'text_delta', delta: 'bro' });
        const first = mapper.flushText();
        const stream = (first[0]?.ev as { stream?: string }).stream;
        expect(stream).toEqual(expect.any(String));
        mapper.mapEvent({ type: 'text_delta', delta: 'ken' });
        expect(mapper.flushText().map((envelope) => envelope.ev)).toEqual([
            { t: 'text', text: 'ken', stream },
        ]);
        const reset = mapper.mapEvent({ type: 'block_reset' });
        expect(reset.map((envelope) => envelope.ev)).toEqual([
            { t: 'text', text: '', stream, reset: true },
        ]);
        mapper.mapEvent({ type: 'text_delta', delta: 'fixed' });
        expect(mapper.flushText().map((envelope) => envelope.ev)).toEqual([
            { t: 'text', text: 'fixed', stream },
        ]);
        mapper.mapEvent({ type: 'text_end' });
        mapper.mapEvent({ type: 'text_delta', delta: 'next block' });
        const nextStream = (mapper.flushText()[0]?.ev as { stream?: string }).stream;
        expect(nextStream).toEqual(expect.any(String));
        expect(nextStream).not.toBe(stream);
    });

    it('announces a tool call with parsed arguments and its committed result', () => {
        const mapper = new HappyHarnessSessionMapper();
        mapper.startTurn();
        mapper.mapEvent({ type: 'toolcall_start', callId: 'call-1', name: 'search' });
        mapper.mapEvent({ type: 'toolcall_delta', callId: 'call-1', delta: '{"q":' });
        const started = mapper.mapEvent({ type: 'toolcall_end', callId: 'call-1', arguments: '{"q":"x"}' });
        expect(started.at(-1)?.ev).toMatchObject({
            t: 'tool-call-start',
            call: 'call-1',
            name: 'search',
            args: { q: 'x' },
        });
        const finished = mapper.toolResult('call-1', [{ type: 'text', text: 'found' }]);
        expect(finished.at(-1)?.ev).toEqual({ t: 'tool-call-end', call: 'call-1', result: 'found' });
    });

    it('carries image output as a structured media tool result', () => {
        const mapper = new HappyHarnessSessionMapper();
        mapper.startTurn();
        mapper.mapEvent({ type: 'toolcall_start', callId: 'img-1', name: 'view_image' });
        mapper.mapEvent({ type: 'toolcall_delta', callId: 'img-1', delta: '{"path":"/demo/pixel.png"}' });
        mapper.mapEvent({ type: 'toolcall_end', callId: 'img-1', arguments: '{"path":"/demo/pixel.png"}' });
        const finished = mapper.toolResult('img-1', [
            { type: 'text', text: 'Image: /demo/pixel.png (68 bytes)' },
            { type: 'image', mimeType: 'image/png', data: 'AAAA' },
        ]);
        expect(finished.at(-1)?.ev).toEqual({
            t: 'tool-call-end',
            call: 'img-1',
            result: {
                path: '/demo/pixel.png',
                mime_type: 'image/png',
                data: 'AAAA',
                bytes: 68,
                text: 'Image: /demo/pixel.png (68 bytes)',
            },
        });
    });

    it('keeps freeform apply_patch input intact and names its first target file', () => {
        const mapper = new HappyHarnessSessionMapper();
        mapper.startTurn();
        mapper.mapEvent({ type: 'toolcall_start', callId: 'patch-1', name: 'apply_patch' });
        const patch = '*** Begin Patch\n*** Update File: src/a.ts\n@@\n-old\n+new\n*** Add File: src/b.ts\n+b\n*** End Patch';
        const started = mapper.mapEvent({ type: 'toolcall_end', callId: 'patch-1', arguments: patch });
        expect(started.at(-1)?.ev).toMatchObject({
            t: 'tool-call-start',
            name: 'apply_patch',
            title: 'src/a.ts +1',
            args: { patch },
        });
    });

    it('stamps sub-agent id and spawning task call on every envelope', () => {
        const subagent = createId();
        const mapper = new HappyHarnessSessionMapper({ subagent, taskCall: 'call-parent' });
        expect(mapper.startSession()[0]).toMatchObject({ subagent, taskCall: 'call-parent' });
        const started = mapper.startTurn();
        expect(started[0]).toMatchObject({ subagent, taskCall: 'call-parent', ev: { t: 'turn-start' } });
        mapper.mapEvent({ type: 'text_delta', delta: 'child' });
        const flushed = mapper.flushText();
        expect(flushed[0]).toMatchObject({
            subagent,
            taskCall: 'call-parent',
            ev: { t: 'text', text: 'child', stream: expect.any(String) },
        });
    });

    it('emits compaction lifecycle envelopes sharing one compaction id', () => {
        const mapper = new HappyHarnessSessionMapper();
        const turn = mapper.startTurn();
        mapper.mapEvent({ type: 'text_delta', delta: 'before compact' });
        const started = mapper.compaction({
            compactionId: 'compact-1',
            status: 'running',
            trigger: 'manual',
            tokensBefore: 249_234,
            startedAt: 1_000,
        });
        expect(started.map((envelope) => envelope.ev)).toEqual([
            { t: 'text', text: 'before compact', stream: expect.any(String) },
            {
                t: 'compaction',
                compactionId: 'compact-1',
                status: 'running',
                trigger: 'manual',
                tokensBefore: 249_234,
                startedAt: 1_000,
            },
        ]);
        expect(started[1]?.turn).toBe(turn[0]?.turn);
        const completed = mapper.compaction({
            compactionId: 'compact-1',
            status: 'completed',
            trigger: 'manual',
            tokensBefore: 249_234,
            tokensAfter: 5_330,
            startedAt: 1_000,
            completedAt: 2_000,
        });
        expect(completed.map((envelope) => envelope.ev)).toEqual([
            {
                t: 'compaction',
                compactionId: 'compact-1',
                status: 'completed',
                trigger: 'manual',
                tokensBefore: 249_234,
                tokensAfter: 5_330,
                startedAt: 1_000,
                completedAt: 2_000,
            },
        ]);
        expect(completed[0]?.id).not.toBe(started[1]?.id);
    });

    it('emits configuration changes as one envelope', () => {
        const mapper = new HappyHarnessSessionMapper();
        const envelopes = mapper.configuration([
            { field: 'model', before: 'Sonnet', after: 'Opus' },
            { field: 'permissions', before: 'default', after: 'bypassPermissions' },
        ]);
        expect(envelopes).toHaveLength(1);
        expect(envelopes[0]?.ev).toEqual({
            t: 'configuration',
            changes: [
                { field: 'model', before: 'Sonnet', after: 'Opus' },
                { field: 'permissions', before: 'default', after: 'bypassPermissions' },
            ],
        });
    });

    it('emits a service Error message when a provider turn fails', () => {
        const mapper = new HappyHarnessSessionMapper();
        mapper.startTurn();
        mapper.mapEvent({ type: 'text_delta', delta: 'partial answer' });
        const envelopes = mapper.mapEvent({
            type: 'done',
            state: 'error',
            kind: 'unknown',
            message: 'provider refused the request',
        }, { providerId: 'deepseek', modelId: 'deepseek-v4-flash' });
        expect(envelopes.map((envelope) => envelope.ev)).toEqual([
            { t: 'text', text: 'partial answer', stream: expect.any(String) },
            {
                t: 'service',
                text: 'Error: provider refused the request',
                failure: {
                    kind: 'unknown',
                    retryable: true,
                    providerId: 'deepseek',
                    modelId: 'deepseek-v4-flash',
                },
            },
        ]);
    });

    it('attaches a service notice to the open turn before turn-end', () => {
        const mapper = new HappyHarnessSessionMapper();
        const started = mapper.startTurn();
        mapper.mapEvent({ type: 'text_delta', delta: 'final answer' });
        const noticeEnvelopes = mapper.serviceNotice('Provider context was reset. Durable conversation history was handed off to the new provider.');
        expect(noticeEnvelopes.map((envelope) => envelope.ev)).toEqual([
            { t: 'text', text: 'final answer', stream: expect.any(String) },
            {
                t: 'service',
                text: 'Provider context was reset. Durable conversation history was handed off to the new provider.',
            },
        ]);
        expect(noticeEnvelopes[1]?.turn).toBe(started[0]?.turn);
        const ended = mapper.endTurn('completed');
        expect(ended.map((envelope) => envelope.ev.t)).toEqual(['turn-end']);
        expect(ended[0]?.turn).toBe(started[0]?.turn);

        const idleNotice = mapper.serviceNotice('Goal cleared.');
        expect(idleNotice).toHaveLength(1);
        expect(idleNotice[0]?.turn).toBeUndefined();
    });

    it('uses the context-overflow wording the App maps to New chat', () => {
        const mapper = new HappyHarnessSessionMapper();
        mapper.startTurn();
        const envelopes = mapper.mapEvent({
            type: 'done',
            state: 'error',
            kind: 'context_overflow',
            message: 'prompt exceeds window',
        });
        expect(envelopes.map((envelope) => envelope.ev)).toEqual([
            {
                t: 'service',
                text: 'Error: This conversation is too long for the selected model, even after a reset.',
                failure: {
                    kind: 'context_too_long',
                    retryable: false,
                },
            },
        ]);
    });

    it('does not emit a failure message for a cancelled turn', () => {
        const mapper = new HappyHarnessSessionMapper();
        mapper.startTurn();
        expect(mapper.mapEvent({ type: 'done', state: 'cancelled' })).toEqual([]);
    });

    it('ends an open turn as failed when settlement reports an error', () => {
        const mapper = new HappyHarnessSessionMapper();
        mapper.startTurn();
        expect(mapper.hasOpenTurn()).toBe(true);
        const ended = mapper.endTurn('failed', { reason: 'error' });
        expect(ended[0].ev).toMatchObject({ t: 'turn-end', status: 'failed', reason: 'error' });
        expect(mapper.hasOpenTurn()).toBe(false);
    });
});

describe('Happy Agent permissions and effort', () => {
    it('maps the App vocabulary onto Agent Base permission modes and back', () => {
        expect(toAgentPermissionMode('plan')).toBe('read_only');
        expect(toAgentPermissionMode('acceptEdits')).toBe('workspace_write');
        expect(toAgentPermissionMode('default')).toBe('auto');
        expect(toAgentPermissionMode('bypassPermissions')).toBe('full_access');
        expect(toAgentPermissionMode('unknown')).toBeUndefined();
        expect(toAppPermissionMode('read_only')).toBe('plan');
        expect(toAppPermissionMode('workspace_write')).toBe('acceptEdits');
        expect(toAppPermissionMode('auto')).toBe('default');
        expect(toAppPermissionMode('full_access')).toBe('bypassPermissions');
        expect(DEFAULT_HAPPY_AGENT_OPERATING_MODE).toBe('default');
    });

    it('normalizes only known reasoning effort names', () => {
        expect(normalizeHappyAgentEffort('HIGH')).toBe('high');
        expect(normalizeHappyAgentEffort('weird')).toBeUndefined();
        expect(normalizeHappyAgentEffort(null)).toBeUndefined();
    });
});
