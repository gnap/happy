import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentMessage } from '@/agent/core';
import { DefaultTransport } from '@/agent/transport';
import {
  handleToolCall,
  handleToolCallUpdate,
  type HandlerContext,
  type SessionUpdate,
} from './sessionUpdateHandlers';

function createContext(): { ctx: HandlerContext; emitted: AgentMessage[] } {
  const emitted: AgentMessage[] = [];
  const ctx: HandlerContext = {
    transport: new DefaultTransport('agy'),
    activeToolCalls: new Set(),
    toolCallStartTimes: new Map(),
    toolCallTimeouts: new Map(),
    toolCallIdToNameMap: new Map(),
    toolCallIdToKindMap: new Map(),
    idleTimeout: null,
    toolCallCountSincePrompt: 0,
    emit: (msg) => emitted.push(msg),
    emitIdleStatus: () => {},
    clearIdleTimeout: () => {},
    setIdleTimeout: (callback, ms) => {
      ctx.idleTimeout = setTimeout(callback, ms);
    },
  };
  return { ctx, emitted };
}

function cleanup(ctx: HandlerContext): void {
  for (const timeout of ctx.toolCallTimeouts.values()) clearTimeout(timeout);
  if (ctx.idleTimeout) clearTimeout(ctx.idleTimeout);
}

describe('sessionUpdateHandlers tool status', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('keeps the initial status on the tool-call message', () => {
    const { ctx, emitted } = createContext();
    handleToolCall({
      sessionUpdate: 'tool_call',
      toolCallId: 'call-1',
      status: 'pending',
      kind: 'execute',
      title: 'echo hi',
      rawInput: { CommandLine: 'echo hi' },
    } as SessionUpdate, ctx);

    expect(emitted).toEqual([
      { type: 'status', status: 'running' },
      expect.objectContaining({
        type: 'tool-call',
        callId: 'call-1',
        kind: 'execute',
        status: 'pending',
        toolName: 'echo hi',
      }),
    ]);
    cleanup(ctx);
  });

  it('emits tool-status when an active call changes from pending to in_progress', () => {
    const { ctx, emitted } = createContext();
    handleToolCall({
      sessionUpdate: 'tool_call',
      toolCallId: 'call-1',
      status: 'pending',
      kind: 'execute',
      title: 'echo hi',
      rawInput: { CommandLine: 'echo hi' },
    } as SessionUpdate, ctx);
    emitted.length = 0;

    handleToolCallUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call-1',
      status: 'in_progress',
    } as SessionUpdate, ctx);

    expect(emitted).toEqual([
      { type: 'event', name: 'tool-status', payload: { callId: 'call-1', status: 'in_progress' } },
    ]);
    cleanup(ctx);
  });

  it('does not emit an extra tool-status when the update starts the call', () => {
    const { ctx, emitted } = createContext();
    handleToolCallUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'call-2',
      status: 'in_progress',
      kind: 'execute',
      title: 'sleep 1',
      rawInput: { CommandLine: 'sleep 1' },
    } as SessionUpdate, ctx);

    expect(emitted.filter((msg) => msg.type === 'event' && msg.name === 'tool-status')).toEqual([]);
    expect(emitted.some((msg) => msg.type === 'tool-call' && msg.status === 'in_progress')).toBe(true);
    cleanup(ctx);
  });
});
