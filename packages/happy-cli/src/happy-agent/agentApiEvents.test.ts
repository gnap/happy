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
      'message.partial',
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

  it('moves a mid-turn steering prompt into the active run and splits the next assistant segment', () => {
    const { instance, events } = producer();
    instance.onEnvelope(envelope('e1', 100, { t: 'turn-start' }, { turn: 't1' }));
    instance.onEnvelope(envelope('e2', 101, { t: 'text', text: 'Before' }, { turn: 't1' }));
    instance.onUserMessage({
      role: 'user',
      localKey: 'steer-1',
      content: { type: 'text', text: 'Turn left' },
      meta: { steering: true } as never,
    });
    instance.onUserMessageAccepted('steer-1');
    instance.onEnvelope(envelope('e3', 102, { t: 'text', text: 'After' }, { turn: 't1' }));
    instance.onEnvelope(envelope('e4', 103, { t: 'turn-end', status: 'completed' }, { turn: 't1' }));

    validate(events);
    const accepted = events.find((event) =>
      event.type === 'message.updated'
      && (event.payload as { message?: AgentWireMessage }).message?.id === 'steer-1');
    expect(accepted?.payload).toMatchObject({
      agentId: 'agent-1',
      runId: 'turn:t1',
      message: {
        id: 'steer-1',
        role: 'user',
        status: 'accepted',
        delivery: 'steer',
        runId: 'turn:t1',
      },
    });
    const created = events
      .filter((event) => event.type === 'message.created')
      .map((event) => (event.payload as { message: AgentWireMessage }).message);
    expect(created.map((message) => message.id)).toEqual([
      'turn:turn:t1:assistant',
      'steer-1',
      'turn:turn:t1:assistant:2',
    ]);
    const afterText = events.find((event) =>
      event.type === 'message.delta'
      && (event.payload as { append: string }).append === 'After');
    expect(afterText?.payload).toMatchObject({ messageId: 'turn:turn:t1:assistant:2' });
  });

  it('does not re-emit a message already accepted into the run at turn start', () => {
    const { instance, events } = producer();
    instance.onUserMessage({
      role: 'user',
      localKey: 'local-1',
      content: { type: 'text', text: 'look' },
      meta: {} as never,
    });
    instance.onEnvelope(envelope('e1', 100, { t: 'turn-start' }, { turn: 't1' }));
    const before = events.length;
    instance.onUserMessageAccepted('local-1');
    expect(events).toHaveLength(before);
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

  it('emits a valid config.updated invalidation after a runtime config patch', () => {
    const { instance, events } = producer();
    instance.onConfigUpdated();
    validate(events);
    expect(events).toEqual([{ type: 'config.updated', payload: {} }]);
  });

  it('emits process started and exited events in the official resource-update shape', () => {
    const { instance, events } = producer();
    const process = {
      id: 'p1',
      agentId: 'agent-1',
      command: 'sleep 30',
      status: 'running' as const,
      exitCode: null,
      version: 'p-v1',
      startedAt: 100,
      endedAt: null,
    };
    instance.onProcessStarted(process);
    instance.onProcessExited(
      { ...process, status: 'exited', exitCode: 0, endedAt: 200, version: 'p-v2' },
      'p-v1',
      { status: 'exited', exitCode: 0, endedAt: 200 },
    );
    validate(events);
    expect(events[0]).toMatchObject({
      type: 'process.started',
      payload: { process: { id: 'p1', agentId: 'agent-1', status: 'running' } },
    });
    expect(events[1]).toMatchObject({
      type: 'process.exited',
      payload: {
        processId: 'p1',
        previousVersion: 'p-v1',
        version: 'p-v2',
        changes: { status: 'exited', exitCode: 0, endedAt: 200 },
      },
    });
  });

  it('captures the official standalone compaction response while the row is running', () => {
    const { instance } = producer();
    instance.onEnvelope(envelope('c1', 300, {
      t: 'compaction', compactionId: 'cmp1', status: 'running', trigger: 'manual',
      tokensBefore: 950_000, startedAt: 299,
    }));
    const captured = instance.compactionResponse('cmp1');
    expect(captured).toBeDefined();
    expect(captured!.message).toMatchObject({
      id: 'compaction:cmp1',
      role: 'service',
      createdAt: 300,
      runId: 'standalone:compaction:cmp1',
      content: [{
        type: 'compaction',
        trigger: 'manual',
        tokensBefore: 950_000,
        tokensAfter: null,
        failureReason: null,
        startedAt: 299,
        completedAt: null,
        status: 'running',
      }],
    });
    expect(captured!.run).toMatchObject({
      id: 'standalone:compaction:cmp1',
      status: 'running',
      startedAt: 300,
      endedAt: null,
      reason: null,
      usage: {},
      costUsd: null,
    });
    expect(captured!.run.messages).toBeUndefined();
    expect(instance.compactionResponse('missing')).toBeUndefined();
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

  it('emits throttled partial snapshots that heal skipped deltas', () => {
    let clock = 1000;
    const events: HappyHarnessAgentApiOutgoingEvent[] = [];
    const instance = new HappyHarnessAgentApiEventProducer({
      sessionId: 'agent-1',
      emit: (event) => { events.push(event as unknown as HappyHarnessAgentApiOutgoingEvent); },
      now: () => clock,
    });
    instance.onEnvelope(envelope('e1', 100, { t: 'turn-start' }, { turn: 't1' }));
    instance.onEnvelope(envelope('e2', 101, { t: 'text', text: 'Hel' }, { turn: 't1' }));
    clock = 1020;
    instance.onEnvelope(envelope('e3', 102, { t: 'text', text: 'lo' }, { turn: 't1' }));
    clock = 1100;
    instance.onEnvelope(envelope('e4', 103, { t: 'text', text: '!' }, { turn: 't1' }));
    clock = 1220;
    instance.onEnvelope(envelope('e5', 104, { t: 'text', text: '?' }, { turn: 't1' }));
    validate(events);
    const partials = events.filter((event) => event.type === 'message.partial');
    expect(partials).toHaveLength(3);
    expect(partials.map((event) => (event.payload as { message: AgentWireMessage }).message.content[0])).toEqual([
      { type: 'text', text: 'Hel' },
      { type: 'text', text: 'Hello!' },
      { type: 'text', text: 'Hello!?' },
    ]);
    const deltas = events.filter((event) => event.type === 'message.delta');
    expect(deltas.every((event) => typeof (event.payload as { seq?: unknown }).seq === 'number')).toBe(true);
  });

  it('carries turn usage, cost, duration and context on the finished run', () => {
    const { instance, events } = producer();
    instance.onEnvelope(envelope('e1', 100, { t: 'turn-start' }, { turn: 't1' }));
    instance.onEnvelope(envelope('e2', 101, { t: 'text', text: 'done' }, { turn: 't1' }));
    instance.onEnvelope(envelope('e3', 250, {
      t: 'turn-end',
      status: 'completed',
      usage: { input_tokens: 120, output_tokens: 30, context_size: 150, context_window_tokens: 128000 },
      costUsd: 0.012,
      durationMs: 145,
      contextUsage: { currentTokens: 150, maxTokens: 128000, pct: 0 },
    }, { turn: 't1' }));
    validate(events);
    const finished = events.find((event) => event.type === 'run.finished');
    expect(finished).toMatchObject({
      payload: {
        run: {
          id: 'turn:t1',
          status: 'completed',
          endedAt: 250,
          durationMs: 145,
          costUsd: 0.012,
          usage: { input_tokens: 120, output_tokens: 30, context_size: 150 },
          contextUsage: { currentTokens: 150, maxTokens: 128000 },
        },
      },
    });
  });

  it('announces child agents and keeps the parent subagent counts current', () => {
    const { instance, events } = producer();
    instance.onSubagentCreated({
      id: 'child-1',
      workspaceId: '/work/repo',
      parentAgentId: 'agent-1',
      title: 'Explore',
      status: 'working',
      canSendMessages: true,
    });
    instance.onSubagentCreated({
      id: 'child-2',
      workspaceId: '/work/repo',
      parentAgentId: 'agent-1',
      title: 'Review',
      status: 'working',
      canSendMessages: true,
    });
    instance.onSubagentUpdated('child-1', { status: 'idle' });
    validate(events);
    expect(events.filter((event) => event.type === 'agent.created').map((event) => (event.payload as { agent: { id: string } }).agent.id))
      .toEqual(['child-1', 'child-2']);
    const parentCounts = events
      .filter((event) => event.type === 'agent.updated' && (event.payload as { changes: { subagents?: unknown } }).changes.subagents !== undefined)
      .map((event) => (event.payload as { changes: { subagents?: { total: number; running: number } } }).changes.subagents);
    expect(parentCounts).toEqual([
      { total: 1, running: 1 },
      { total: 2, running: 2 },
      { total: 2, running: 1 },
    ]);
    expect(events.find((event) => event.type === 'agent.updated' && (event.payload as { agentId?: string }).agentId === 'child-1'))
      .toMatchObject({ payload: { changes: { status: 'idle' } } });
  });

  it('uses structured tool result data to complete a rich presentation', () => {
    const { instance, events } = producer();
    instance.onEnvelope(envelope('e1', 100, { t: 'turn-start' }, { turn: 't1' }));
    instance.onEnvelope(envelope('e2', 101, {
      t: 'tool-call-start', call: 'c1', name: 'present_files', args: { paths: ['a.png'] },
    }, { turn: 't1' }));
    instance.onEnvelope(envelope('e3', 102, { t: 'tool-call-end', call: 'c1', result: 'a.png (image)' }, { turn: 't1' }));
    instance.onToolResult('c1', {
      text: 'a.png (image)',
      isError: false,
      data: {
        items: [{
          kind: 'image', name: 'a.png', mimeType: 'image/png', size: 70,
          width: 1, height: 1, thumbhash: '', data: 'YWJj', source: { path: 'a.png', absolutePath: '/work/a.png' },
        }],
        layout: { type: 'columns', columns: 1 },
      },
    });
    validate(events);
    const updated = events.filter((event) => event.type === 'message.updated').pop();
    expect(updated).toMatchObject({
      payload: {
        message: {
          content: [{
            type: 'tool_call',
            id: 'c1',
            presentation: {
              type: 'media',
              items: [{ kind: 'image', name: 'a.png', width: 1, height: 1, data: 'YWJj' }],
              layout: { type: 'columns', columns: 1 },
            },
          }],
        },
      },
    });
  });

  it('mirrors goal-status envelopes as activeGoal updates', () => {
    const { instance, events } = producer();
    instance.onEnvelope(envelope('g1', 300, {
      t: 'goal-status', condition: 'ship it', met: false, sentinel: true,
    }));
    instance.onEnvelope(envelope('g2', 400, {
      t: 'goal-status', condition: 'ship it', met: true, iterations: 2,
    }));
    validate(events);
    expect(events[0]).toMatchObject({
      type: 'agent.updated',
      payload: {
        agentId: 'agent-1',
        changes: { activeGoal: { condition: 'ship it', status: 'pending', updatedAt: 300 } },
      },
    });
    expect(events[1]).toMatchObject({
      type: 'agent.updated',
      payload: {
        agentId: 'agent-1',
        changes: { activeGoal: { condition: 'ship it', status: 'met', iterations: 2, updatedAt: 400 } },
      },
    });
  });

  it('keeps a skill tool_call_request block in the emitted user message', () => {
    const { instance, events } = producer();
    instance.onUserMessage({
      role: 'user',
      localKey: 'local-skill',
      content: {
        type: 'content',
        blocks: [
          { type: 'text', text: '/code-review' },
          { type: 'tool_call_request', name: 'read_skill', arguments: { name: 'code-review' } },
        ],
      },
      meta: {} as never,
    });
    validate(events);
    expect(events[0]).toMatchObject({
      payload: {
        message: {
          content: [
            { type: 'text', text: '/code-review' },
            { type: 'tool_call_request', name: 'read_skill', arguments: { name: 'code-review' } },
          ],
        },
      },
    });
  });

  it('keeps inline file bytes on user file blocks so attachments stay previewable', () => {
    const { instance, events } = producer();
    instance.onUserMessage({
      role: 'user',
      localKey: 'local-file',
      content: {
        type: 'content',
        blocks: [
          { type: 'text', text: 'notes' },
          { type: 'file', name: 'notes.pdf', mimeType: 'application/pdf', data: 'JWx2', size: 3 },
        ],
      },
      meta: {} as never,
    });
    validate(events);
    expect(events[0]).toMatchObject({
      payload: {
        message: {
          content: [
            { type: 'text', text: 'notes' },
            { type: 'file', name: 'notes.pdf', data: 'JWx2' },
          ],
        },
      },
    });
  });
});
