import { describe, expect, it } from 'vitest';
import { agentWireKnownEventSchema, type AgentWireMessage, type SessionEnvelope } from '@slopus/happy-wire';
import { HappyHarnessAgentApiEventProducer, type HappyHarnessAgentApiOutgoingEvent } from './agentApiEvents';

function envelope(
  id: string,
  time: number,
  ev: Record<string, unknown>,
  extra: Partial<SessionEnvelope> = {},
): SessionEnvelope {
  return {
    id,
    time,
    role: 'agent',
    ...(extra.turn ? { turn: extra.turn } : {}),
    ...(extra.subagent ? { subagent: extra.subagent } : {}),
    ev,
    ...extra,
  } as SessionEnvelope;
}

function producer() {
  const events: HappyHarnessAgentApiOutgoingEvent[] = [];
  const instance = new HappyHarnessAgentApiEventProducer({
    sessionId: 'agent-1',
    emit: (event) => {
      events.push(event as unknown as HappyHarnessAgentApiOutgoingEvent);
    },
    now: () => 500,
  });
  return { instance, events };
}

function validate(events: HappyHarnessAgentApiOutgoingEvent[]) {
  for (const event of events) {
    expect(agentWireKnownEventSchema.safeParse(event).success, JSON.stringify(event)).toBe(true);
  }
}

describe('HappyHarnessAgentApiEventProducer', () => {
  it('emits run, streamed text, tool call and finish events matching the wire schema', () => {
    const { instance, events } = producer();
    instance.onEnvelope(envelope('e1', 100, { t: 'turn-start' }, { turn: 't1' }));
    instance.onEnvelope(envelope('e2', 101, { t: 'text', text: 'Hel' }, { turn: 't1' }));
    instance.onEnvelope(envelope('e3', 102, { t: 'text', text: 'lo' }, { turn: 't1' }));
    instance.onEnvelope(envelope('e4', 103, {
      t: 'tool-call-start', call: 'c1', name: 'read_file', args: { path: 'README.md' },
    }, { turn: 't1' }));
    instance.onEnvelope(envelope('e5', 104, { t: 'tool-call-end', call: 'c1', result: 'file text' }, { turn: 't1' }));
    instance.onEnvelope(envelope('e6', 105, { t: 'turn-end', status: 'completed' }, { turn: 't1' }));

    validate(events);
    expect(events.map((event) => event.type)).toEqual([
      'run.started',
      'agent.updated',
      'message.created',
      'message.delta',
      'message.delta',
      'message.updated',
      'message.updated',
      'message.updated',
      'run.finished',
      'agent.updated',
    ]);
    const deltas = events.filter((event) => event.type === 'message.delta');
    expect(deltas.map((event) => (event.payload as { append: string }).append)).toEqual(['Hel', 'lo']);
    expect(deltas[1]!.payload).toMatchObject({
      runId: 'turn:t1',
      messageId: 'turn:turn:t1:assistant',
      blockIndex: 0,
      offset: 3,
    });
    const updates = events.filter((event) => event.type === 'message.updated');
    const finalMessage = (updates[updates.length - 1]!.payload as { message: AgentWireMessage }).message;
    expect(finalMessage.content).toEqual([
      { type: 'text', text: 'Hello' },
      {
        type: 'tool_call',
        id: 'c1',
        name: 'read_file',
        status: 'completed',
        arguments: { path: 'README.md' },
        result: 'file text',
        presentation: {
          type: 'exploration',
          operations: [{ kind: 'read', name: 'README.md' }],
        },
      },
    ]);
    expect(events[events.length - 2]!.payload).toMatchObject({
      run: { id: 'turn:t1', status: 'completed', endedAt: 105 },
    });
  });

  it('accepts message.created user events and attaches their ids to the next run', () => {
    const { instance, events } = producer();
    instance.onUserMessage({
      role: 'user',
      localKey: 'local-1',
      content: {
        type: 'content',
        blocks: [
          { type: 'text', text: 'look' },
          { type: 'file', name: 'screen.png', mimeType: 'image/png', data: 'YWJj', size: 3 },
        ],
      },
      meta: { steering: true } as never,
    });
    instance.onEnvelope(envelope('e1', 100, { t: 'turn-start' }, { turn: 't1' }));
    validate(events);
    expect(events[0]).toMatchObject({
      type: 'message.created',
      payload: {
        runId: null,
        message: {
          id: 'local-1',
          role: 'user',
          delivery: 'steer',
          content: [
            { type: 'text', text: 'look' },
            { type: 'image', mimeType: 'image/png', data: 'YWJj' },
          ],
        },
      },
    });
    expect(events[1]!.payload).toMatchObject({ acceptedMessageIds: ['local-1'] });
  });

  it('updates compaction rows in place and emits service failures', () => {
    const { instance, events } = producer();
    instance.onEnvelope(envelope('c1', 200, {
      t: 'compaction', compactionId: 'cmp1', status: 'running', trigger: 'manual',
      tokensBefore: 100, startedAt: 199,
    }, { turn: 't1' }));
    instance.onEnvelope(envelope('c2', 201, {
      t: 'compaction', compactionId: 'cmp1', status: 'completed', trigger: 'manual',
      tokensBefore: 100, tokensAfter: 20, startedAt: 199, completedAt: 201,
    }, { turn: 't1' }));
    instance.onEnvelope(envelope('s1', 202, {
      t: 'service', text: 'Error: out of usage', failure: { kind: 'usage_limit', providerId: 'happy' },
    }, { turn: 't1' }));
    validate(events);
    expect(events.filter((event) => event.type === 'message.created').map((event) => (event.payload as { message: { id: string } }).message.id))
      .toEqual(['compaction:cmp1', 's1']);
    expect(events.find((event) => event.type === 'message.updated')).toMatchObject({
      payload: {
        message: {
          id: 'compaction:cmp1',
          content: [{ type: 'compaction', status: 'completed', tokensAfter: 20 }],
        },
      },
    });
    expect(events[events.length - 1]!.payload).toMatchObject({
      message: {
        role: 'service',
        content: [{ type: 'text', text: 'Error: out of usage' }],
        failure: { kind: 'usage_limit', provider: { id: 'happy' } },
      },
    });
  });

  it('keeps sub-agent events addressed to the child agent', () => {
    const { instance, events } = producer();
    instance.onEnvelope(envelope('e1', 100, { t: 'turn-start' }, { turn: 't1', subagent: 'child-1' }));
    instance.onEnvelope(envelope('e2', 101, { t: 'text', text: 'child work' }, { turn: 't1', subagent: 'child-1' }));
    validate(events);
    expect(events[0]!.payload).toMatchObject({
      agentId: 'child-1',
      run: { id: 'turn:child-1:t1' },
    });
    expect(events.find((event) => event.type === 'message.created')!.payload).toMatchObject({ agentId: 'child-1' });
  });

  it('keeps pending child follow-ups addressed to the child and emits collaboration events', () => {
    const { instance, events } = producer();
    const mode = {
      providerId: 'happy',
      modelId: 'deepseek-flash',
      effort: 'medium',
      serviceTier: null,
      permissionMode: 'auto' as const,
    };
    const emitted = instance.onUserMessage({
      role: 'user',
      localKey: 'child-local-1',
      content: { type: 'text', text: 'follow up' },
      meta: { steering: true } as never,
    }, 'child-1', { delivery: 'steer', mode });
    expect(emitted).toMatchObject({ id: 'child-local-1', status: 'pending', delivery: 'steer', mode });
    instance.onAgentUpdated({ status: 'working' }, 'child-1');
    instance.onContextUpdated({ approximate: true, contextTokens: 42, contextWindow: null, modelId: 'm', providerId: 'p' }, 'child-1');
    instance.onDraftUpdated('agent-1', { value: { ...mode, text: 'draft' }, updatedAt: 10 });
    instance.onEnvelope(envelope('e1', 100, { t: 'turn-start' }, { turn: 't1', subagent: 'child-1' }));
    validate(events);
    expect(events[0]).toMatchObject({
      type: 'message.created',
      payload: { agentId: 'child-1', message: { id: 'child-local-1', status: 'pending', delivery: 'steer' } },
    });
    expect(events[1]).toMatchObject({ type: 'agent.updated', payload: { agentId: 'child-1', changes: { status: 'working' } } });
    expect(events[2]).toMatchObject({ type: 'agent.context.updated', payload: { agentId: 'child-1', context: { contextTokens: 42 } } });
    expect(events[3]).toMatchObject({ type: 'agent.draft.updated', payload: { agentId: 'agent-1', draft: { value: { text: 'draft' } } } });
    const started = events.find((event) => event.type === 'run.started');
    expect(started).toMatchObject({ payload: { agentId: 'child-1', acceptedMessageIds: ['child-local-1'] } });
  });
});
