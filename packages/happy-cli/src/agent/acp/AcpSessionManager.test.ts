import { describe, expect, it } from 'vitest';
import { isCuid } from '@paralleldrive/cuid2';
import type { AgentMessage } from '@/agent/core';
import { AcpSessionManager } from './AcpSessionManager';

function mapMany(mapper: AcpSessionManager, messages: AgentMessage[]) {
  return messages.flatMap((message) => mapper.mapMessage(message));
}

describe('AcpSessionManager turn lifecycle', () => {
  it('emits turn-start from startTurn()', () => {
    const mapper = new AcpSessionManager();
    const envelopes = mapper.startTurn();

    expect(envelopes).toHaveLength(1);
    expect(envelopes[0].ev.t).toBe('turn-start');
    expect(typeof envelopes[0].turn).toBe('string');
    expect(isCuid(envelopes[0].turn!)).toBe(true);
  });

  it('emits completed turn-end from endTurn()', () => {
    const mapper = new AcpSessionManager();
    const started = mapper.startTurn();
    const ended = mapper.endTurn('completed');

    expect(started).toHaveLength(1);
    expect(ended).toHaveLength(1);
    expect(ended[0].ev).toEqual({ t: 'turn-end', status: 'completed' });
    expect(ended[0].turn).toBe(started[0].turn);
  });

  it('emits failed turn-end from endTurn()', () => {
    const mapper = new AcpSessionManager();
    const started = mapper.startTurn();
    const ended = mapper.endTurn('failed');

    expect(ended).toHaveLength(1);
    expect(ended[0].ev).toEqual({ t: 'turn-end', status: 'failed' });
    expect(ended[0].turn).toBe(started[0].turn);
  });

  it('emits cancelled turn-end from endTurn()', () => {
    const mapper = new AcpSessionManager();
    const started = mapper.startTurn();
    const ended = mapper.endTurn('cancelled');

    expect(ended).toHaveLength(1);
    expect(ended[0].ev).toEqual({ t: 'turn-end', status: 'cancelled' });
    expect(ended[0].turn).toBe(started[0].turn);
  });

  it('is idempotent for repeated startTurn()', () => {
    const mapper = new AcpSessionManager();
    const first = mapper.startTurn();
    const second = mapper.startTurn();

    expect(first).toHaveLength(1);
    expect(second).toHaveLength(0);
  });

  it('does not emit turn-end without active turn', () => {
    const mapper = new AcpSessionManager();
    const envelopes = mapper.endTurn('completed');
    expect(envelopes).toHaveLength(0);
  });

  it('is idempotent for repeated endTurn()', () => {
    const mapper = new AcpSessionManager();
    mapper.startTurn();
    const first = mapper.endTurn('completed');
    const second = mapper.endTurn('completed');

    expect(first).toHaveLength(1);
    expect(first[0].ev.t).toBe('turn-end');
    expect(second).toHaveLength(0);
  });

  it('supports multiple complete turn cycles with distinct turn ids', () => {
    const mapper = new AcpSessionManager();
    const start1 = mapper.startTurn();
    mapper.endTurn('completed');
    const start2 = mapper.startTurn();
    mapper.endTurn('completed');

    expect(start1[0].turn).not.toBe(start2[0].turn);
    expect(isCuid(start1[0].turn!)).toBe(true);
    expect(isCuid(start2[0].turn!)).toBe(true);
  });

  it('ignores status messages in mapMessage', () => {
    const mapper = new AcpSessionManager();
    expect(mapper.mapMessage({ type: 'status', status: 'running' })).toHaveLength(0);
    expect(mapper.mapMessage({ type: 'status', status: 'idle' })).toHaveLength(0);
    expect(mapper.mapMessage({ type: 'status', status: 'error' })).toHaveLength(0);
    expect(mapper.mapMessage({ type: 'status', status: 'stopped' })).toHaveLength(0);
    expect(mapper.mapMessage({ type: 'status', status: 'starting' })).toHaveLength(0);
  });

  it('flushes pending text on endTurn()', () => {
    const mapper = new AcpSessionManager();
    mapper.startTurn();
    mapper.mapMessage({ type: 'model-output', textDelta: 'What command would you like me' });

    const ended = mapper.endTurn('completed');
    expect(ended).toHaveLength(2);
    expect(ended[0].ev).toEqual({ t: 'text', text: 'What command would you like me' });
    expect(ended[1].ev.t).toBe('turn-end');
  });

  it('flushes pending text on endTurn() even without active turn', () => {
    const mapper = new AcpSessionManager();
    mapper.startTurn();
    mapper.endTurn('completed');

    // Late output arrives after turn ended
    mapper.mapMessage({ type: 'model-output', textDelta: 'late text' });

    // endTurn flushes it even though no active turn
    const ended = mapper.endTurn('completed');
    expect(ended).toHaveLength(1);
    expect(ended[0].ev).toEqual({ t: 'text', text: 'late text' });
  });
});

describe('AcpSessionManager text mapping', () => {
  it('accumulates model-output chunks and flushText() emits them batched', () => {
    const mapper = new AcpSessionManager();
    const start = mapper.startTurn()[0];

    // Chunks accumulate; mapMessage returns []
    expect(mapper.mapMessage({ type: 'model-output', textDelta: 'hel' })).toHaveLength(0);
    expect(mapper.mapMessage({ type: 'model-output', textDelta: 'lo' })).toHaveLength(0);

    // flushText() emits accumulated text as a single envelope
    const flushed = mapper.flushText();
    expect(flushed).toHaveLength(1);
    expect(flushed[0].ev).toEqual({ t: 'text', text: 'hello' });
    expect(flushed[0].turn).toBe(start.turn);

    // endTurn with no pending text emits turn-end only
    const envelopes = mapper.endTurn('completed');
    expect(envelopes).toHaveLength(1);
    expect(envelopes[0].ev).toEqual({ t: 'turn-end', status: 'completed' });
  });

  it('flushes accumulated output when thinking starts', () => {
    const mapper = new AcpSessionManager();
    mapper.startTurn();

    mapper.mapMessage({ type: 'model-output', textDelta: 'hello' });
    // Thinking flushes the pending output
    const envelopes = mapper.mapMessage({ type: 'event', name: 'thinking', payload: { text: 'hmm', streaming: true } });
    expect(envelopes).toHaveLength(1);
    expect(envelopes[0].ev).toEqual({ t: 'text', text: 'hello' });
  });

  it('skips empty model-output text', () => {
    const mapper = new AcpSessionManager();
    expect(mapper.mapMessage({ type: 'model-output', textDelta: '' })).toHaveLength(0);
    expect(mapper.mapMessage({ type: 'model-output' })).toHaveLength(0);
  });
});

describe('AcpSessionManager tool mapping', () => {
  it('maps tool-call to tool-call-start with generated call id', () => {
    const mapper = new AcpSessionManager();
    const start = mapper.startTurn()[0];

    const envelopes = mapper.mapMessage({
      type: 'tool-call',
      callId: 'acp-call-1',
      toolName: 'ReadFile',
      args: { path: 'README.md' },
    });

    expect(envelopes).toHaveLength(1);
    expect(envelopes[0].ev.t).toBe('tool-call-start');
    if (envelopes[0].ev.t === 'tool-call-start') {
      expect(isCuid(envelopes[0].ev.call)).toBe(true);
      expect(envelopes[0].ev.name).toBe('ReadFile');
      expect(envelopes[0].ev.title).toBe('ReadFile');
      expect(envelopes[0].ev.description).toContain('ReadFile');
      expect(envelopes[0].ev.args).toEqual({ path: 'README.md' });
    }
    expect(envelopes[0].turn).toBe(start.turn);
  });

  it('maps tool-result to paired tool-call-end', () => {
    const mapper = new AcpSessionManager();
    mapper.startTurn();
    const start = mapper.mapMessage({
      type: 'tool-call',
      callId: 'acp-call-1',
      toolName: 'ReadFile',
      args: { path: 'README.md' },
    })[0];
    const end = mapper.mapMessage({
      type: 'tool-result',
      callId: 'acp-call-1',
      toolName: 'ReadFile',
      result: { ok: true },
    })[0];

    expect(start.ev.t).toBe('tool-call-start');
    expect(end.ev.t).toBe('tool-call-end');
    if (start.ev.t === 'tool-call-start' && end.ev.t === 'tool-call-end') {
      expect(end.ev.call).toBe(start.ev.call);
    }
  });

  it('creates distinct call ids for multiple tool calls', () => {
    const mapper = new AcpSessionManager();
    mapper.startTurn();

    const first = mapper.mapMessage({
      type: 'tool-call',
      callId: 'acp-call-1',
      toolName: 'ReadFile',
      args: {},
    })[0];
    const second = mapper.mapMessage({
      type: 'tool-call',
      callId: 'acp-call-2',
      toolName: 'WriteFile',
      args: {},
    })[0];

    expect(first.ev.t).toBe('tool-call-start');
    expect(second.ev.t).toBe('tool-call-start');
    if (first.ev.t === 'tool-call-start' && second.ev.t === 'tool-call-start') {
      expect(first.ev.call).not.toBe(second.ev.call);
    }
  });

  it('emits tool-call-end with generated call id for unknown tool result', () => {
    const mapper = new AcpSessionManager();
    mapper.startTurn();
    const envelope = mapper.mapMessage({
      type: 'tool-result',
      callId: 'missing-call',
      toolName: 'ReadFile',
      result: { ok: true },
    })[0];

    expect(envelope.ev.t).toBe('tool-call-end');
    if (envelope.ev.t === 'tool-call-end') {
      expect(isCuid(envelope.ev.call)).toBe(true);
    }
  });
});

describe('AcpSessionManager thinking mapping', () => {
  it('accumulates streaming thinking and flushes on type change', () => {
    const mapper = new AcpSessionManager();
    mapper.startTurn();

    // Streaming thinking accumulates
    expect(mapper.mapMessage({ type: 'event', name: 'thinking', payload: { text: 'The user', streaming: true } })).toHaveLength(0);
    expect(mapper.mapMessage({ type: 'event', name: 'thinking', payload: { text: ' wants X', streaming: true } })).toHaveLength(0);

    // Model output flushes accumulated thinking, then accumulates output
    const envelopes = mapper.mapMessage({ type: 'model-output', textDelta: 'answer' });
    expect(envelopes).toHaveLength(1);
    expect(envelopes[0].ev).toEqual({ t: 'text', text: 'The user wants X', thinking: true });
  });

  it('emits non-streaming thinking immediately', () => {
    const mapper = new AcpSessionManager();
    mapper.startTurn();

    const envelopes = mapper.mapMessage({ type: 'event', name: 'thinking', payload: { text: 'full thought' } });
    expect(envelopes).toHaveLength(1);
    expect(envelopes[0].ev).toEqual({ t: 'text', text: 'full thought', thinking: true });
  });

  it('flushes streaming thinking on endTurn()', () => {
    const mapper = new AcpSessionManager();
    const start = mapper.startTurn()[0];

    mapper.mapMessage({ type: 'event', name: 'thinking', payload: { text: 'A', streaming: true } });
    mapper.mapMessage({ type: 'event', name: 'thinking', payload: { text: 'B', streaming: true } });

    const envelopes = mapper.endTurn('completed');
    expect(envelopes).toHaveLength(2);
    expect(envelopes[0].ev).toEqual({ t: 'text', text: 'AB', thinking: true });
    expect(envelopes[1].ev).toEqual({ t: 'turn-end', status: 'completed' });
    expect(envelopes[0].turn).toBe(start.turn);
  });

  it('alternates between thinking and output correctly', () => {
    const mapper = new AcpSessionManager();
    mapper.startTurn();

    // Streaming thinking
    mapper.mapMessage({ type: 'event', name: 'thinking', payload: { text: 'think1', streaming: true } });
    mapper.mapMessage({ type: 'event', name: 'thinking', payload: { text: 'think2', streaming: true } });
    // Output flushes thinking, then accumulates
    const e1 = mapper.mapMessage({ type: 'model-output', textDelta: 'out1' });
    expect(e1).toHaveLength(1);
    expect(e1[0].ev).toEqual({ t: 'text', text: 'think1think2', thinking: true });

    mapper.mapMessage({ type: 'model-output', textDelta: 'out2' });
    // More thinking flushes accumulated output
    const e2 = mapper.mapMessage({ type: 'event', name: 'thinking', payload: { text: 'think3', streaming: true } });
    expect(e2).toHaveLength(1);
    expect(e2[0].ev).toEqual({ t: 'text', text: 'out1out2' });

    // Turn end flushes remaining thinking
    const end = mapper.endTurn('completed');
    expect(end).toHaveLength(2);
    expect(end[0].ev).toEqual({ t: 'text', text: 'think3', thinking: true });
    expect(end[1].ev.t).toBe('turn-end');
  });

  it('skips thinking messages with empty text', () => {
    const mapper = new AcpSessionManager();
    expect(mapper.mapMessage({ type: 'event', name: 'thinking', payload: { text: '' } })).toHaveLength(0);
    expect(mapper.mapMessage({ type: 'event', name: 'thinking', payload: {} })).toHaveLength(0);
  });
});

describe('AcpSessionManager ignored messages', () => {
  it('ignores non-session-protocol ACP messages', () => {
    const mapper = new AcpSessionManager();
    const messages: AgentMessage[] = [
      { type: 'permission-request', id: 'p1', reason: 'ReadFile', payload: {} },
      { type: 'permission-response', id: 'p1', approved: true },
      { type: 'token-count', total: 1 },
      { type: 'fs-edit', description: 'edit' },
      { type: 'terminal-output', data: 'stdout' },
    ];

    const envelopes = mapMany(mapper, messages);
    expect(envelopes).toHaveLength(0);
  });
});

describe('AcpSessionManager id consistency', () => {
  it('keeps ids consistent across a full turn sequence', () => {
    const mapper = new AcpSessionManager();
    // startTurn, then output "hello" accumulates, tool-call flushes it,
    // tool-result, then output "done" accumulates, endTurn flushes it + turn-end
    const envelopes = [
      ...mapper.startTurn(),
      ...mapper.mapMessage({ type: 'model-output', textDelta: 'hello' }),
      ...mapper.mapMessage({ type: 'tool-call', callId: 'tool-1', toolName: 'ReadFile', args: { path: 'a.txt' } }),
      ...mapper.mapMessage({ type: 'tool-result', callId: 'tool-1', toolName: 'ReadFile', result: { ok: true } }),
      ...mapper.mapMessage({ type: 'model-output', textDelta: 'done' }),
      ...mapper.endTurn('completed'),
    ];

    expect(envelopes).toHaveLength(6);
    const turnId = envelopes[0].turn!;
    for (const envelope of envelopes) {
      expect(envelope.turn).toBe(turnId);
      expect(isCuid(envelope.id)).toBe(true);
    }

    const toolStart = envelopes.find((envelope) => envelope.ev.t === 'tool-call-start');
    const toolEnd = envelopes.find((envelope) => envelope.ev.t === 'tool-call-end');
    expect(toolStart).toBeDefined();
    expect(toolEnd).toBeDefined();
    if (toolStart?.ev.t === 'tool-call-start' && toolEnd?.ev.t === 'tool-call-end') {
      expect(toolStart.ev.call).toBe(toolEnd.ev.call);
      expect(isCuid(toolStart.ev.call)).toBe(true);
    }

    const allIds = envelopes.map((envelope) => envelope.id);
    expect(new Set(allIds).size).toBe(allIds.length);
  });

  it('assigns strictly increasing timestamps to all envelopes', () => {
    const mapper = new AcpSessionManager();
    const envelopes = [
      ...mapper.startTurn(),
      ...mapper.mapMessage({ type: 'event', name: 'thinking', payload: { text: 'hmm', streaming: true } }),
      ...mapper.mapMessage({ type: 'model-output', textDelta: 'hello' }),
      ...mapper.mapMessage({ type: 'tool-call', callId: 'c1', toolName: 'Bash', args: {} }),
      ...mapper.mapMessage({ type: 'tool-result', callId: 'c1', toolName: 'Bash', result: {} }),
      ...mapper.endTurn('completed'),
    ];

    // Every envelope should have a unique, strictly increasing time
    for (let i = 1; i < envelopes.length; i++) {
      expect(envelopes[i].time).toBeGreaterThan(envelopes[i - 1].time);
    }
  });

  it('uses different turn ids between separate turns', () => {
    const mapper = new AcpSessionManager();
    const firstStart = mapper.startTurn()[0];
    mapper.endTurn('completed');
    const secondStart = mapper.startTurn()[0];

    expect(firstStart.turn).not.toBe(secondStart.turn);
    expect(isCuid(firstStart.turn!)).toBe(true);
    expect(isCuid(secondStart.turn!)).toBe(true);
  });
});

describe('AcpSessionManager usage updates', () => {
  it('attaches usage to the next envelope and to turn-end', () => {
    const mapper = new AcpSessionManager({ agentName: 'agy' });
    mapper.startTurn();
    const first = {
      used: 12618,
      size: 1048576,
      inputTokens: 12276,
      outputTokens: 342,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      thoughtTokens: 249,
      totalTokens: 12618,
    };

    expect(mapper.mapMessage({ type: 'event', name: 'usage_update', payload: first })).toHaveLength(0);
    mapper.mapMessage({ type: 'model-output', textDelta: 'hello' });
    const flushed = mapper.flushText();
    expect(flushed).toHaveLength(1);
    expect(flushed[0].usage).toEqual({
      input_tokens: 12276,
      output_tokens: 342,
      cache_read_input_tokens: 0,
      cache_creation_input_tokens: 0,
      context_size: 12618,
      context_window_tokens: 1048576,
    });

    const final = {
      ...first,
      used: 14692,
      inputTokens: 30385,
      outputTokens: 600,
      cacheReadTokens: 11740,
      totalTokens: 42725,
    };
    mapper.mapMessage({ type: 'event', name: 'usage_update', payload: final });
    const ended = mapper.endTurn('completed');
    const turnEnd = ended.find((envelope) => envelope.ev.t === 'turn-end');
    expect(turnEnd).toBeDefined();
    if (turnEnd?.ev.t === 'turn-end') {
      expect(turnEnd.ev.usage).toEqual({
        input_tokens: 30385,
        output_tokens: 600,
        cache_read_input_tokens: 11740,
        cache_creation_input_tokens: 0,
        context_size: 14692,
        context_window_tokens: 1048576,
      });
    }
  });

  it('resets turn usage when a new turn starts', () => {
    const mapper = new AcpSessionManager({ agentName: 'agy' });
    mapper.startTurn();
    mapper.mapMessage({
      type: 'event',
      name: 'usage_update',
      payload: { used: 10, size: 100, inputTokens: 5, outputTokens: 2 },
    });
    mapper.endTurn('completed');
    mapper.startTurn();
    const ended = mapper.endTurn('completed');
    const turnEnd = ended.find((envelope) => envelope.ev.t === 'turn-end');
    expect(turnEnd?.ev.t).toBe('turn-end');
    if (turnEnd?.ev.t === 'turn-end') {
      expect(turnEnd.ev.usage).toBeUndefined();
    }
  });
});

describe('AcpSessionManager Antigravity sub-agents', () => {
  const conversationId = '90b22caa-a5ca-43ec-a6b6-b7aaad72c42a';

  it('maps invoke_subagent to a Task with a canonical subagent stream id', () => {
    const updates: Array<{ id: string; taskCall?: string; status: string; description: string }> = [];
    const mapper = new AcpSessionManager({
      agentName: 'agy',
      onSubagent: (record) => updates.push(record),
    });
    const turn = mapper.startTurn()[0];

    const invoke = mapper.mapMessage({
      type: 'tool-call',
      callId: 'call_10926906972789751361',
      toolName: 'Run invoke_subagent',
      kind: 'other',
      status: 'in_progress',
      args: {
        Model: 'inherit',
        Prompt: 'Count directory entries',
        Role: 'Directory Entry Counter',
        TypeName: 'research',
      },
    });

    expect(invoke.map((envelope) => envelope.ev.t)).toEqual(['tool-call-start', 'start']);
    const taskStart = invoke[0];
    const subagentStart = invoke[1];
    expect(taskStart.turn).toBe(turn.turn);
    if (taskStart.ev.t !== 'tool-call-start') throw new Error('expected Task tool call');
    expect(taskStart.ev.name).toBe('Task');
    expect(taskStart.ev.title).toBe('Directory Entry Counter');
    expect(taskStart.ev.args).toMatchObject({
      description: 'Directory Entry Counter',
      prompt: 'Count directory entries',
      subagent_type: 'research',
    });
    expect(taskStart.ev.args).not.toHaveProperty('model');
    expect(isCuid(taskStart.ev.call)).toBe(true);
    expect(subagentStart.subagent).toBe(taskStart.ev.call);
    expect(subagentStart.taskCall).toBe(taskStart.ev.call);
    expect(subagentStart.ev).toEqual({ t: 'start', title: 'Directory Entry Counter' });
    expect(updates).toEqual([expect.objectContaining({
      id: taskStart.ev.call,
      taskCall: taskStart.ev.call,
      description: 'Directory Entry Counter',
      agentType: 'research',
      prompt: 'Count directory entries',
      status: 'running',
    })]);

    // The spawn notification itself completes while the child runs; keep the Task card open.
    const spawnResult = mapper.mapMessage({
      type: 'tool-result',
      callId: 'call_10926906972789751361',
      toolName: 'other',
      result: undefined,
    });
    expect(spawnResult).toHaveLength(0);

    const childCallId = `${conversationId}:call_16830249674281354758`;
    const childStart = mapper.mapMessage({
      type: 'tool-call',
      callId: childCallId,
      toolName: 'ls -1Ap /Users/gnap/Projects/MyAgents',
      kind: 'execute',
      status: 'pending',
      args: {
        CommandLine: 'ls -1Ap /Users/gnap/Projects/MyAgents',
        WaitMsBeforeAsync: 5000,
        toolSummary: 'List directory entries including hidden',
      },
    });
    expect(childStart).toHaveLength(1);
    expect(childStart[0].subagent).toBe(taskStart.ev.call);
    expect(childStart[0].taskCall).toBe(taskStart.ev.call);
    if (childStart[0].ev.t !== 'tool-call-start') throw new Error('expected child tool call');
    expect(childStart[0].ev.name).toBe('CursorBash');
    expect(childStart[0].ev.title).toBe('List directory entries including hidden');
    expect(childStart[0].ev.args).toMatchObject({
      command: 'ls -1Ap /Users/gnap/Projects/MyAgents',
      description: 'List directory entries including hidden',
    });

    const childEnd = mapper.mapMessage({
      type: 'tool-result',
      callId: childCallId,
      toolName: 'execute',
      result: { output: 'AGENTS.md\npackages\n', exit_code: 0 },
    });
    expect(childEnd).toHaveLength(1);
    expect(childEnd[0].subagent).toBe(taskStart.ev.call);
    if (childEnd[0].ev.t !== 'tool-call-end') throw new Error('expected child tool end');
    expect(childEnd[0].ev.call).toBe(childStart[0].ev.call);
    expect(childEnd[0].ev.result).toBe('AGENTS.md\npackages');

    const ended = mapper.endTurn('completed');
    expect(ended.map((envelope) => envelope.ev.t)).toEqual(['stop', 'tool-call-end', 'turn-end']);
    expect(ended[0].subagent).toBe(taskStart.ev.call);
    expect(ended[0].taskCall).toBe(taskStart.ev.call);
    if (ended[1].ev.t !== 'tool-call-end') throw new Error('expected Task tool end');
    expect(ended[1].ev.call).toBe(taskStart.ev.call);
    expect(updates.at(-1)?.status).toBe('completed');
  });

  it('marks a failed spawn as failed and closes its Task card', () => {
    const updates: Array<{ status: string }> = [];
    const mapper = new AcpSessionManager({
      agentName: 'antigravity',
      onSubagent: (record) => updates.push(record),
    });
    mapper.startTurn();
    const invoke = mapper.mapMessage({
      type: 'tool-call',
      callId: 'call_spawn',
      toolName: 'Run invoke_subagent',
      kind: 'other',
      status: 'in_progress',
      args: { Prompt: 'Work', Role: 'Helper', TypeName: 'research' },
    });
    const taskStart = invoke.find((envelope) => envelope.ev.t === 'tool-call-start');
    if (!taskStart || taskStart.ev.t !== 'tool-call-start') throw new Error('expected Task tool call');

    const failed = mapper.mapMessage({
      type: 'tool-result',
      callId: 'call_spawn',
      toolName: 'other',
      result: { error: 'spawn failed', status: 'failed' },
    });
    expect(failed.map((envelope) => envelope.ev.t)).toEqual(['stop', 'tool-call-end']);
    expect(failed[0].subagent).toBe(taskStart.ev.call);
    if (failed[1].ev.t !== 'tool-call-end') throw new Error('expected Task tool end');
    expect(failed[1].ev.call).toBe(taskStart.ev.call);
    expect(updates.at(-1)?.status).toBe('failed');

    const ended = mapper.endTurn('completed');
    expect(ended.map((envelope) => envelope.ev.t)).toEqual(['turn-end']);
  });

  it('keeps the same call id between an Antigravity command and its result', () => {
    const mapper = new AcpSessionManager({ agentName: 'agy' });
    mapper.startTurn();
    const start = mapper.mapMessage({
      type: 'tool-call',
      callId: 'call_5682364176516018965',
      toolName: 'sleep 8; echo BG_DONE',
      kind: 'execute',
      status: 'in_progress',
      args: {
        CommandLine: 'sleep 8; echo BG_DONE',
        WaitMsBeforeAsync: 1000,
        NotificationTimeoutSeconds: 30,
        toolSummary: 'Background sleep echo test',
      },
    })[0];
    const end = mapper.mapMessage({
      type: 'tool-result',
      callId: 'call_5682364176516018965',
      toolName: 'execute',
      result: { output: 'Duration: 8s\nBG_DONE\n', exit_code: 0 },
    })[0];

    if (start.ev.t !== 'tool-call-start' || end.ev.t !== 'tool-call-end') {
      throw new Error('expected matched command events');
    }
    expect(start.ev.name).toBe('CursorBash');
    expect(end.ev.call).toBe(start.ev.call);
    expect(end.ev.result).toBe('Duration: 8s\nBG_DONE');
  });
});
