import { describe, expect, it } from 'vitest';
import { createEnvelope } from '@slopus/happy-wire';
import { createId } from '@paralleldrive/cuid2';
import { SubagentRegistry, isTerminalSubagentStatus, normalizeSubagentStatus } from './subagents';
import type { SubagentState } from './types';

function registryWithSink(): { registry: SubagentRegistry; published: SubagentState[][] } {
    const registry = new SubagentRegistry();
    const published: SubagentState[][] = [];
    registry.setListener((subagents) => published.push(subagents));
    return { registry, published };
}

describe('SubagentRegistry', () => {
    it('creates a record from the first sub-agent envelope', () => {
        const streamId = createId();
        const { registry, published } = registryWithSink();
        registry.observeEnvelope(createEnvelope('agent', { t: 'text', text: 'working' }, {
            subagent: streamId,
            taskCall: 'call-1',
            time: 1000,
        }));

        expect(registry.list()).toEqual([{
            id: streamId,
            taskCall: 'call-1',
            description: 'call-1',
            status: 'running',
            startedAt: 1000,
            updatedAt: expect.any(Number),
        }]);
        expect(published).toHaveLength(2); // the empty initial publish, then the record
    });

    it('joins provider metadata that arrived before the stream id', () => {
        const { registry } = registryWithSink();
        registry.updateByTaskCall('call-1', {
            description: 'Review the auth module',
            agentType: 'general-purpose',
            status: 'running',
        });
        const streamId = createId();
        registry.observeEnvelope(createEnvelope('agent', { t: 'text', text: 'working' }, {
            subagent: streamId,
            taskCall: 'call-1',
            time: 1000,
        }));

        expect(registry.list()[0]).toMatchObject({
            id: streamId,
            taskCall: 'call-1',
            description: 'Review the auth module',
            agentType: 'general-purpose',
            status: 'running',
        });
    });

    it('enriches an existing stream when the provider reports later', () => {
        const { registry } = registryWithSink();
        const streamId = createId();
        registry.observeEnvelope(createEnvelope('agent', { t: 'text', text: 'working' }, {
            subagent: streamId, taskCall: 'call-1', time: 1000,
        }));
        registry.updateByTaskCall('call-1', {
            description: 'Review the auth module',
            agentType: 'general-purpose',
        });

        expect(registry.list()[0]).toMatchObject({
            description: 'Review the auth module',
            agentType: 'general-purpose',
        });
    });

    it('marks the stream settled on stop, and does not publish unchanged envelopes', () => {
        const { registry, published } = registryWithSink();
        const streamId = createId();
        registry.observeEnvelope(createEnvelope('agent', { t: 'start' }, { subagent: streamId, time: 1000 }));
        registry.observeEnvelope(createEnvelope('agent', { t: 'text', text: 'a' }, { subagent: streamId, time: 1001 }));
        const beforeStop = published.length;
        registry.observeEnvelope(createEnvelope('agent', { t: 'stop' }, { subagent: streamId, time: 1002 }));

        expect(published.length).toBe(beforeStop + 1);
        expect(registry.list()[0].status).toBe('completed');
    });

    it('keeps a failed status instead of downgrading it to completed', () => {
        const { registry } = registryWithSink();
        const streamId = createId();
        registry.observeEnvelope(createEnvelope('agent', { t: 'start' }, { subagent: streamId, taskCall: 'call-1', time: 1 }));
        registry.updateByTaskCall('call-1', { status: 'failed' });
        registry.observeEnvelope(createEnvelope('agent', { t: 'stop' }, { subagent: streamId, time: 2 }));
        expect(registry.list()[0].status).toBe('failed');
    });

    it('keeps paused and pending states out of running, and lets a resumed start run again', () => {
        const { registry } = registryWithSink();
        const streamId = createId();
        registry.observeEnvelope(createEnvelope('agent', { t: 'start' }, { subagent: streamId, taskCall: 'call-1', time: 1 }));
        registry.updateByTaskCall('call-1', { status: 'paused' });
        expect(registry.list()[0].status).toBe('paused');

        // A Stop-hook disappearance is not proof of completion: only a running child is
        // promoted by the fallback path.
        registry.updateByTaskCall('call-1', { status: 'completed' }, { onlyIfActive: true });
        expect(registry.list()[0].status).toBe('paused');

        registry.observeEnvelope(createEnvelope('agent', { t: 'start' }, { subagent: streamId, taskCall: 'call-1', time: 2 }));
        expect(registry.list()[0].status).toBe('running');
    });

    it('keeps prompt and launch/actual model metadata by stream id before and after the first envelope', () => {
        const { registry } = registryWithSink();
        const streamId = createId();
        registry.updateById(streamId, {
            prompt: 'Audit the parser',
            startModel: 'claude-opus-5-5',
        });
        registry.observeEnvelope(createEnvelope('agent', { t: 'start' }, { subagent: streamId, taskCall: 'call-1', time: 1000 }));

        expect(registry.list()[0]).toMatchObject({
            id: streamId,
            prompt: 'Audit the parser',
            startModel: 'claude-opus-5-5',
        });

        registry.updateById(streamId, { model: 'claude-sonnet-4-5' });
        expect(registry.list()[0]).toMatchObject({
            prompt: 'Audit the parser',
            startModel: 'claude-opus-5-5',
            model: 'claude-sonnet-4-5',
        });
        // A later update never rewrites the prompt or startup baseline.
        registry.updateById(streamId, { prompt: 'follow-up', startModel: 'sonnet', model: 'claude-haiku-4-5' });
        expect(registry.list()[0]).toMatchObject({
            prompt: 'Audit the parser',
            startModel: 'claude-opus-5-5',
            model: 'claude-haiku-4-5',
        });
        // The log mirror carries models but never the prompt plaintext.
        expect(registry.logMetadata(streamId)).toEqual({
            description: 'call-1',
            status: 'running',
            startModel: 'claude-opus-5-5',
            model: 'claude-haiku-4-5',
        });
    });

    it('finds records by task call and knows which statuses are terminal', () => {
        const { registry } = registryWithSink();
        const first = createId();
        const second = createId();
        registry.observeEnvelope(createEnvelope('agent', { t: 'start' }, { subagent: first, taskCall: 'call-1', time: 1 }));
        registry.observeEnvelope(createEnvelope('agent', { t: 'start' }, { subagent: second, taskCall: 'call-2', time: 2 }));
        expect(registry.listByTaskCall('call-1').map((record) => record.id)).toEqual([first]);
        expect(registry.listByTaskCall(undefined)).toEqual([]);

        expect(isTerminalSubagentStatus('running')).toBe(false);
        expect(isTerminalSubagentStatus('pending')).toBe(false);
        expect(isTerminalSubagentStatus('paused')).toBe(false);
        expect(isTerminalSubagentStatus('completed')).toBe(true);
        expect(isTerminalSubagentStatus('failed')).toBe(true);
        expect(isTerminalSubagentStatus('interrupted')).toBe(true);
    });

    it('publishes an empty list on clear so a stale badge cannot outlive the process', () => {
        const { registry, published } = registryWithSink();
        registry.observeEnvelope(createEnvelope('agent', { t: 'start' }, { subagent: createId(), time: 1 }));
        registry.clear();
        expect(published[published.length - 1]).toEqual([]);
    });

    it('keeps persisted history when a fresh registry hydrates before its first envelope', () => {
        const registry = new SubagentRegistry();
        const persisted: SubagentState = {
            id: 'old-sub',
            taskCall: 'call-old',
            description: 'Finished earlier',
            status: 'completed',
            startedAt: 100,
            updatedAt: 200,
        };
        registry.hydrate([persisted]);
        const published: SubagentState[][] = [];
        registry.setListener((subagents) => published.push(subagents));
        expect(published[0]).toEqual([persisted]);
        expect(registry.listByTaskCall('call-old').map((record) => record.id)).toEqual(['old-sub']);
    });

    it('marks a hydrated completed sub-agent running again when it resumes', () => {
        const registry = new SubagentRegistry();
        const id = createId();
        registry.hydrate([{
            id,
            taskCall: 'call-old',
            description: 'Background work',
            status: 'completed',
            startedAt: 100,
            updatedAt: 200,
        }]);
        registry.setListener(() => undefined);
        registry.observeEnvelope(createEnvelope('agent', { t: 'start' }, { subagent: id, taskCall: 'call-old', time: 300 }));
        expect(registry.list()[0]).toMatchObject({
            id,
            taskCall: 'call-old',
            description: 'Background work',
            status: 'running',
        });
    });
});

describe('normalizeSubagentStatus', () => {
    it('maps provider words onto the list statuses', () => {
        expect(normalizeSubagentStatus('running')).toBe('running');
        expect(normalizeSubagentStatus('done')).toBe('completed');
        expect(normalizeSubagentStatus('errored')).toBe('failed');
        expect(normalizeSubagentStatus('cancelled')).toBe('interrupted');
        expect(normalizeSubagentStatus('killed')).toBe('interrupted');
        expect(normalizeSubagentStatus('paused')).toBe('paused');
        expect(normalizeSubagentStatus('pending')).toBe('pending');
        expect(normalizeSubagentStatus(undefined)).toBe('running');
    });
});
