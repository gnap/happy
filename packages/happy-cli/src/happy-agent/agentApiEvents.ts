import {
  type AgentWireAgent,
  type AgentWireBlock,
  type AgentWireContextUsage,
  type AgentWireDraft,
  type AgentWireEventEnvelope,
  type AgentWireKnownEvent,
  type AgentWireMessage,
  type AgentWireMode,
  type AgentWireQuestion,
  type AgentWireRun,
  type AgentWireToolCallBlock,
  type SessionEnvelope,
} from '@slopus/happy-wire';
import type { UserMessage } from '@/api/types';
import { presentationForToolCall } from './toolPresentations';
import type { AgentApiBackgroundProcess } from './backgroundProcesses';

type DistributeWithoutCursor<T> = T extends { cursor?: unknown }
  ? Omit<T, 'cursor'>
  : never;
export type HappyHarnessAgentApiOutgoingEvent = DistributeWithoutCursor<AgentWireKnownEvent>;

export type HappyHarnessAgentApiEventProducerOptions = {
  sessionId: string | (() => string);
  emit: (event: AgentWireEventEnvelope) => void;
  now?: () => number;
};

type TurnState = {
  key: string;
  agentId: string;
  run: AgentWireRun;
  assistant: AgentWireMessage | null;
  /** Number of assistant message segments created for this turn (split by mid-turn prompts). */
  assistantCount: number;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function snapshotMessage(message: AgentWireMessage): AgentWireMessage {
  return {
    ...message,
    metadata: { ...message.metadata },
    content: message.content.map((block) => ({ ...block })) as AgentWireBlock[],
  };
}

function snapshotRun(run: AgentWireRun): AgentWireRun {
  const { messages: _messages, ...rest } = run;
  return { ...rest };
}

function resultIsError(result: unknown): boolean {
  return asRecord(result)?.isError === true;
}

function resultValue(result: unknown): unknown {
  const record = asRecord(result);
  if (record && record.isError === true && 'result' in record) return record.result;
  return result;
}

export function agentWireUserMessageFromUserMessage(
  message: UserMessage,
  options: { id?: string; delivery?: 'queue' | 'steer'; mode?: AgentWireMode | null; createdAt?: number } = {},
): AgentWireMessage {
  const blocks = userBlocksFromMessage(message);
  const id = options.id ?? message.localKey ?? `user:${options.createdAt ?? Date.now()}`;
  return {
    id,
    role: 'user',
    createdAt: options.createdAt ?? Date.now(),
    metadata: {},
    content: blocks,
    status: 'pending',
    delivery: options.delivery
      ?? ((message.meta as { steering?: boolean } | undefined)?.steering === true ? 'steer' : 'queue'),
    mode: options.mode ?? null,
    runId: null,
    profile: null,
  } as AgentWireMessage;
}

function userBlocksFromMessage(message: UserMessage): AgentWireBlock[] {
  const content = message.content;
  if (content.type === 'text') {
    return content.text.trim().length > 0 ? [{ type: 'text', text: content.text }] : [];
  }
  if (content.type !== 'content') return [];
  const blocks: AgentWireBlock[] = [];
  for (const block of content.blocks) {
    if (block.type === 'text') {
      if (block.text.trim().length > 0) blocks.push({ type: 'text', text: block.text });
      continue;
    }
    if (block.type === 'tool_call_request') {
      blocks.push({
        type: 'tool_call_request',
        name: block.name,
        ...(block.arguments ? { arguments: block.arguments } : {}),
      } as AgentWireBlock);
      continue;
    }
    if (block.type === 'file') {
      if (block.mimeType.toLowerCase().startsWith('image/')) {
        blocks.push({
          type: 'image',
          mimeType: block.mimeType,
          data: block.data,
          ...(block.width !== undefined ? { width: block.width } : {}),
          ...(block.height !== undefined ? { height: block.height } : {}),
        });
      } else {
        blocks.push({
          type: 'file',
          attachment: block.name,
          name: block.name,
          mimeType: block.mimeType,
          size: block.size,
          ...(typeof block.data === 'string' ? { data: block.data } : {}),
          ...(block.width !== undefined ? { width: block.width } : {}),
          ...(block.height !== undefined ? { height: block.height } : {}),
        });
      }
    }
  }
  return blocks;
}

/**
 * Turns the Happy Harness's live session envelopes into Agent API events.
 *
 * The legacy log remains the durable history (and `/messages` projects it), while this emits the
 * same messages/runs as they are produced so new clients can follow a turn without polling. It is
 * intentionally stateless beyond the current turn: a reconnect resyncs history through `/messages`
 * and continues from the stream.
 */
export class HappyHarnessAgentApiEventProducer {
  private readonly turns = new Map<string, TurnState>();
  private readonly compactions = new Map<string, AgentWireMessage>();
  /** Pending user message ids keyed by the agent that will accept them. */
  private readonly pendingUserMessageIds = new Map<string, string[]>();
  /** Full pending messages by id, used when a running turn accepts them mid-turn. */
  private readonly pendingUserMessagesById = new Map<string, { agentId: string; message: AgentWireMessage }>();
  private readonly questionOwners = new Map<string, string>();
  private readonly subagentStates = new Map<string, AgentWireAgent>();
  private readonly messageSeqs = new Map<string, number>();
  private readonly partialAt = new Map<string, number>();
  private readonly pendingConfigurationBlocks = new Map<string, AgentWireBlock>();
  private readonly now: () => number;

  constructor(private readonly options: HappyHarnessAgentApiEventProducerOptions) {
    this.now = options.now ?? Date.now;
  }

  private mainSessionId(): string {
    return typeof this.options.sessionId === 'function'
      ? this.options.sessionId()
      : this.options.sessionId;
  }

  private emit(event: HappyHarnessAgentApiOutgoingEvent): void {
    this.options.emit(event as AgentWireEventEnvelope);
  }

  private turnKey(envelope: SessionEnvelope): string | null {
    if (!envelope.turn) return null;
    return envelope.subagent ? `${envelope.subagent}\u0000${envelope.turn}` : envelope.turn;
  }

  private turnAgentId(envelope: SessionEnvelope): string {
    return envelope.subagent ?? this.mainSessionId();
  }

  private ensureTurn(envelope: SessionEnvelope, turnKey: string, emitStarted: boolean): TurnState {
    const key = `${envelope.subagent ?? ''}\u0000${turnKey}`;
    const existing = this.turns.get(key);
    if (existing) return existing;
    const runId = envelope.subagent
      ? `turn:${envelope.subagent}:${envelope.turn}`
      : `turn:${envelope.turn}`;
    const run: AgentWireRun = {
      id: runId,
      status: 'running',
      startedAt: envelope.time,
      messages: [],
    };
    const state: TurnState = {
      key,
      agentId: this.turnAgentId(envelope),
      run,
      assistant: null,
      assistantCount: 0,
    };
    this.turns.set(key, state);
    if (emitStarted) {
      this.emit({
        type: 'run.started',
        payload: {
          agentId: this.turnAgentId(envelope),
          run: snapshotRun(run),
          acceptedMessageIds: this.drainPendingUserMessageIds(this.turnAgentId(envelope)),
        },
      });
      if (!envelope.subagent) {
        this.emitAgentUpdated({ status: 'working' });
      }
    }
    return state;
  }

  private drainPendingUserMessageIds(agentId: string): string[] | null {
    const pending = this.pendingUserMessageIds.get(agentId);
    if (!pending || pending.length === 0) return null;
    this.pendingUserMessageIds.delete(agentId);
    for (const id of pending) this.pendingUserMessagesById.delete(id);
    return pending;
  }

  private activeTurnForAgent(agentId: string): TurnState | undefined {
    let active: TurnState | undefined;
    for (const turn of this.turns.values()) {
      if (turn.agentId === agentId && turn.run.status === 'running') active = turn;
    }
    return active;
  }

  private ensureAssistant(turn: TurnState, envelope: SessionEnvelope): AgentWireMessage {
    if (turn.assistant) return turn.assistant;
    const segment = turn.assistantCount + 1;
    turn.assistantCount = segment;
    const pendingConfiguration = this.pendingConfigurationBlocks.get(this.turnAgentId(envelope));
    if (pendingConfiguration) this.pendingConfigurationBlocks.delete(this.turnAgentId(envelope));
    const message: AgentWireMessage = {
      id: segment === 1
        ? `turn:${turn.run.id}:assistant`
        : `turn:${turn.run.id}:assistant:${segment}`,
      role: 'agent',
      createdAt: envelope.time,
      metadata: {},
      content: pendingConfiguration ? [pendingConfiguration] : [],
      runId: turn.run.id,
    };
    turn.assistant = message;
    turn.run.messages = [...(turn.run.messages ?? []), message];
    this.emit({
      type: 'message.created',
      payload: {
        agentId: this.turnAgentId(envelope),
        runId: turn.run.id,
        message: snapshotMessage(message),
      },
    });
    return message;
  }

  private nextMessageSeq(messageId: string): number {
    const next = (this.messageSeqs.get(messageId) ?? 0) + 1;
    this.messageSeqs.set(messageId, next);
    return next;
  }

  private updateAssistant(turn: TurnState, envelope: SessionEnvelope): void {
    if (!turn.assistant) return;
    this.emit({
      type: 'message.updated',
      payload: {
        agentId: this.turnAgentId(envelope),
        runId: turn.run.id,
        seq: this.nextMessageSeq(turn.assistant.id),
        message: snapshotMessage(turn.assistant),
      },
    });
  }

  /** A full current copy during streaming; clients use it to mend skipped deltas. */
  private emitAssistantPartial(turn: TurnState, envelope: SessionEnvelope): void {
    if (!turn.assistant) return;
    const at = this.now();
    const previous = this.partialAt.get(turn.assistant.id);
    if (previous !== undefined && at - previous < 100) return;
    this.partialAt.set(turn.assistant.id, at);
    this.emit({
      type: 'message.partial',
      payload: {
        agentId: this.turnAgentId(envelope),
        runId: turn.run.id,
        seq: this.nextMessageSeq(turn.assistant.id),
        message: snapshotMessage(turn.assistant),
      },
    });
  }

  /**
   * Replace a completed tool call's presentation with one derived from the tool's structured
   * result. The legacy envelope carries only the model-facing text, so tools that present media,
   * pages, Gen UI or search sources pass their structured result here after the envelope lands.
   */
  onToolResult(callId: string, result: unknown): void {
    if (result === undefined) return;
    for (const turn of this.turns.values()) {
      const messages = turn.assistant ? [turn.assistant] : [];
      for (const message of turn.run.messages ?? []) {
        if (message.role === 'agent' && !messages.includes(message)) messages.push(message);
      }
      for (const message of messages) {
        const index = message.content.findIndex(
          (block) => block.type === 'tool_call' && block.id === callId,
        );
        if (index === -1) continue;
        const existing = message.content[index] as AgentWireToolCallBlock;
        const structured = asRecord(result);
        const presentation = presentationForToolCall({
          name: existing.name,
          args: existing.arguments,
          result: structured && Object.prototype.hasOwnProperty.call(structured, 'data') ? structured.data : result,
          status: existing.status,
        });
        if (!presentation) continue;
        message.content[index] = { ...existing, presentation } as AgentWireBlock;
        this.emit({
          type: 'message.updated',
          payload: {
            agentId: turn.agentId,
            runId: turn.run.id,
            seq: this.nextMessageSeq(message.id),
            message: snapshotMessage(message),
          },
        });
        return;
      }
    }
  }

  private emitAgentUpdated(
    changes: Record<string, unknown>,
    agentId = this.mainSessionId(),
    meta?: { previousVersion?: string; version?: string; mutationId?: string },
  ): void {
    this.emit({
      type: 'agent.updated',
      payload: {
        agentId,
        changes,
        ...(meta?.previousVersion !== undefined ? { previousVersion: meta.previousVersion } : {}),
        ...(meta?.version !== undefined ? { version: meta.version } : {}),
        ...(meta?.mutationId !== undefined ? { mutationId: meta.mutationId } : {}),
      },
    });
  }

  /**
   * The durable run and service message for one compaction attempt, in the official
   * `AgentCompactResponse` shape. The response is captured after the running event was emitted so
   * clients adopt the exact identities the live stream will continue to update.
   */
  compactionResponse(compactionId: string): { run: AgentWireRun; message: AgentWireMessage } | undefined {
    const key = compactionId.startsWith('compaction:') ? compactionId : `compaction:${compactionId}`;
    const message = this.compactions.get(key);
    if (!message) return undefined;
    const turnRun = message.runId === undefined || message.runId === null
      ? undefined
      : [...this.turns.values()].map((turn) => turn.run).find((run) => run.id === message.runId);
    const run = turnRun
      ? snapshotRun(turnRun)
      : {
          id: message.runId ?? `turn:${compactionId}`,
          status: 'running',
          startedAt: message.createdAt,
        };
    return {
      run: {
        reason: null,
        endedAt: null,
        usage: {},
        costUsd: null,
        ...run,
      } as AgentWireRun,
      message: snapshotMessage(message),
    };
  }

  /** Public for mode/config and Agent API mutation updates that do not arrive as a session envelope. */
  onAgentUpdated(
    changes: Record<string, unknown>,
    agentId?: string,
    meta?: { previousVersion?: string; version?: string; mutationId?: string },
  ): void {
    if (Object.keys(changes).length === 0) return;
    this.emitAgentUpdated(changes, agentId, meta);
  }

  onSubagentCreated(agent: AgentWireAgent): void {
    const normalized: AgentWireAgent = {
      ...agent,
      updatedAt: agent.updatedAt ?? this.now(),
    };
    this.subagentStates.set(normalized.id, normalized);
    this.emit({ type: 'agent.created', payload: { agent: normalized } });
    this.emitParentSubagentCounts();
  }

  onSubagentUpdated(agentId: string, changes: Record<string, unknown>): void {
    if (Object.keys(changes).length === 0) return;
    const existing = this.subagentStates.get(agentId);
    if (existing) {
      this.subagentStates.set(agentId, { ...existing, ...changes, updatedAt: this.now() });
    }
    this.emitAgentUpdated(changes, agentId);
    if (changes.status !== undefined) this.emitParentSubagentCounts();
  }

  private emitParentSubagentCounts(): void {
    if (this.subagentStates.size === 0) return;
    let running = 0;
    for (const agent of this.subagentStates.values()) {
      if (agent.status === 'working' || agent.status === 'running') running += 1;
    }
    this.emitAgentUpdated({ subagents: { total: this.subagentStates.size, running } });
  }

  onContextUpdated(context: AgentWireContextUsage | null, agentId?: string): void {
    this.emit({
      type: 'agent.context.updated',
      payload: { ...(agentId ? { agentId } : {}), context },
    });
  }

  onConfigUpdated(): void {
    this.emit({ type: 'config.updated', payload: {} });
  }

  onProcessStarted(process: AgentApiBackgroundProcess): void {
    this.emit({ type: 'process.started', payload: { process: { ...process } } });
  }

  onProcessExited(
    process: AgentApiBackgroundProcess,
    previousVersion: string,
    changes: Partial<AgentApiBackgroundProcess>,
  ): void {
    this.emit({
      type: 'process.exited',
      payload: {
        processId: process.id,
        previousVersion,
        version: process.version,
        changes: { ...changes },
      },
    });
  }

  onDraftUpdated(agentId: string, draft: AgentWireDraft | null): void {
    this.emit({
      type: 'agent.draft.updated',
      payload: { agentId, draft },
    });
  }

  onQuestionCreated(question: AgentWireQuestion): void {
    const owner = question.agentId ?? this.mainSessionId();
    this.questionOwners.set(question.id, owner);
    this.emit({ type: 'question.created', payload: { question } });
    this.emitAgentUpdated({ pendingQuestionId: question.id }, owner);
  }

  onQuestionUpdated(
    questionId: string,
    changes: { status?: string; answers?: Record<string, string[]> | null },
  ): void {
    const owner = this.questionOwners.get(questionId) ?? this.mainSessionId();
    this.emit({ type: 'question.updated', payload: { questionId, changes } });
    if (changes.status !== undefined && changes.status !== 'pending') {
      this.questionOwners.delete(questionId);
      this.emitAgentUpdated({ pendingQuestionId: null }, owner);
    }
  }

  /**
   * Queue a configuration block for the next assistant message of an agent.
   *
   * A turn's configuration row belongs before its first output; the block is attached when the
   * assistant message is created so live clients and the transcript projection see the same
   * before/after mode snapshot.
   */
  onConfiguration(agentId: string, before: AgentWireMode | null, after: AgentWireMode): void {
    const same = before !== null
      && before.providerId === after.providerId
      && before.modelId === after.modelId
      && before.effort === after.effort
      && before.serviceTier === after.serviceTier
      && before.permissionMode === after.permissionMode;
    if (same) return;
    this.pendingConfigurationBlocks.set(agentId, {
      type: 'configuration',
      before,
      after,
      beforeMessageId: null,
    } as AgentWireBlock);
  }

  onUserMessage(
    message: UserMessage,
    agentId = this.mainSessionId(),
    options: { delivery?: 'queue' | 'steer'; mode?: AgentWireMode | null } = {},
  ): AgentWireMessage | null {
    const agentMessage = agentWireUserMessageFromUserMessage(message, {
      id: message.localKey,
      createdAt: this.now(),
      ...options,
    });
    if (agentMessage.content.length === 0) return null;
    const pending = this.pendingUserMessageIds.get(agentId);
    if (pending) pending.push(agentMessage.id);
    else this.pendingUserMessageIds.set(agentId, [agentMessage.id]);
    this.pendingUserMessagesById.set(agentMessage.id, { agentId, message: agentMessage });
    this.emit({
      type: 'message.created',
      payload: {
        agentId,
        runId: null,
        message: snapshotMessage(agentMessage),
      },
    });
    return agentMessage;
  }

  /**
   * Move a pending user message into the turn that accepted it. A message sent while a turn is
   * already running is consumed inside that same turn (Agent Base has no new turn-start for it),
   * so its bubble has to be inserted there and the remaining assistant output starts a fresh
   * message; otherwise the bubble stays in the trailing pending run forever.
   */
  onUserMessageAccepted(messageId: string): void {
    const pending = this.pendingUserMessagesById.get(messageId);
    if (!pending) return;
    const turn = this.activeTurnForAgent(pending.agentId);
    if (!turn) return;
    this.pendingUserMessagesById.delete(messageId);
    const ids = this.pendingUserMessageIds.get(pending.agentId);
    if (ids) {
      const index = ids.indexOf(messageId);
      if (index !== -1) ids.splice(index, 1);
      if (ids.length === 0) this.pendingUserMessageIds.delete(pending.agentId);
    }
    const accepted: AgentWireMessage = {
      ...pending.message,
      status: 'accepted',
      runId: turn.run.id,
    };
    turn.run.messages = [...(turn.run.messages ?? []), accepted];
    turn.assistant = null;
    this.emit({
      type: 'message.updated',
      payload: {
        agentId: pending.agentId,
        runId: turn.run.id,
        seq: this.nextMessageSeq(accepted.id),
        message: snapshotMessage(accepted),
      },
    });
  }

  onEnvelope(envelope: SessionEnvelope): void {
    const ev = asRecord(envelope.ev);
    if (!ev) return;
    const agentId = this.turnAgentId(envelope);
    const turnKey = this.turnKey(envelope);

    if (ev.t === 'turn-start' && turnKey) {
      this.ensureTurn(envelope, turnKey, true);
      return;
    }

    if (ev.t === 'goal-status') {
      const condition = typeof ev.condition === 'string' ? ev.condition : '';
      if (!condition) return;
      const status = ev.sentinel === true
        ? 'pending'
        : ev.met === true
          ? 'met'
          : 'failed';
      const activeGoal = {
        condition,
        status,
        ...(typeof ev.reason === 'string' ? { reason: ev.reason } : {}),
        ...(typeof ev.iterations === 'number' ? { iterations: ev.iterations } : {}),
        updatedAt: envelope.time,
      };
      this.emitAgentUpdated({ activeGoal }, envelope.subagent);
      return;
    }

    if (ev.t === 'text' && turnKey) {
      const turn = this.ensureTurn(envelope, turnKey, false);
      const assistant = this.ensureAssistant(turn, envelope);
      const type = ev.thinking === true ? 'reasoning' : 'text';
      if (ev.reset === true) {
        assistant.content = assistant.content.filter((block) => block.type !== type);
        this.partialAt.delete(assistant.id);
        this.updateAssistant(turn, envelope);
        return;
      }
      if (typeof ev.text !== 'string' || ev.text.length === 0) return;
      const lastIndex = assistant.content.length - 1;
      const last = lastIndex >= 0 ? assistant.content[lastIndex] : undefined;
      const blockIndex = last && last.type === type ? lastIndex : assistant.content.length;
      const offset = last && last.type === type && typeof last.text === 'string' ? last.text.length : 0;
      if (last && last.type === type && typeof last.text === 'string') {
        assistant.content[blockIndex] = { ...last, text: `${last.text}${ev.text}` } as AgentWireBlock;
      } else {
        assistant.content.push({ type, text: ev.text } as AgentWireBlock);
      }
      this.emit({
        type: 'message.delta',
        payload: {
          agentId,
          runId: turn.run.id,
          messageId: assistant.id,
          blockIndex,
          offset,
          append: ev.text,
          seq: this.nextMessageSeq(assistant.id),
        },
      });
      this.emitAssistantPartial(turn, envelope);
      return;
    }

    if (ev.t === 'tool-call-start' && turnKey) {
      const turn = this.ensureTurn(envelope, turnKey, false);
      const assistant = this.ensureAssistant(turn, envelope);
      const call = typeof ev.call === 'string' ? ev.call : '';
      const existing = assistant.content.find((block) => block.type === 'tool_call' && block.id === call);
      if (!existing) {
        const name = typeof ev.name === 'string' ? ev.name : 'tool';
        const args = ev.args ?? {};
        const presentation = presentationForToolCall({ name, args, status: 'running' });
        assistant.content.push({
          type: 'tool_call',
          id: call,
          name,
          status: 'running',
          arguments: args,
          ...(presentation ? { presentation } : {}),
        } as AgentWireBlock);
        this.updateAssistant(turn, envelope);
      }
      return;
    }

    if (ev.t === 'tool-call-end' && turnKey) {
      const turn = this.ensureTurn(envelope, turnKey, false);
      const call = typeof ev.call === 'string' ? ev.call : '';
      const status = resultIsError(ev.result) ? 'failed' : 'completed';
      const result = resultValue(ev.result);
      let target: AgentWireMessage | null = null;
      let index = -1;
      for (const message of turn.run.messages ?? []) {
        if (message.role !== 'agent') continue;
        const found = message.content.findIndex((block) => block.type === 'tool_call' && block.id === call);
        if (found !== -1) {
          target = message;
          index = found;
          break;
        }
      }
      if (!target) {
        target = this.ensureAssistant(turn, envelope);
        index = target.content.findIndex((block) => block.type === 'tool_call' && block.id === call);
      }
      if (index === -1) {
        const presentation = presentationForToolCall({ name: 'tool', args: {}, result, status });
        target.content.push({
          type: 'tool_call',
          id: call,
          name: 'tool',
          status,
          arguments: {},
          ...(result === undefined ? {} : { result }),
          ...(presentation ? { presentation } : {}),
        } as AgentWireBlock);
      } else {
        const existing = target.content[index] as AgentWireToolCallBlock;
        const presentation = presentationForToolCall({
          name: existing.name,
          args: existing.arguments,
          result,
          status,
        });
        target.content[index] = {
          ...existing,
          status,
          ...(result === undefined ? {} : { result }),
          ...(presentation ? { presentation } : {}),
        } as AgentWireBlock;
      }
      if (target === turn.assistant) {
        this.updateAssistant(turn, envelope);
      } else {
        this.emit({
          type: 'message.updated',
          payload: {
            agentId: this.turnAgentId(envelope),
            runId: turn.run.id,
            seq: this.nextMessageSeq(target.id),
            message: snapshotMessage(target),
          },
        });
      }
      return;
    }

    if (ev.t === 'compaction') {
      const compactionId = typeof ev.compactionId === 'string' ? ev.compactionId : `compaction:${envelope.id}`;
      const messageId = `compaction:${compactionId}`;
      const status = ev.status === 'failed'
        ? 'failed'
        : ev.status === 'running'
          ? 'running'
          : 'completed';
      const completedAt = status === 'running'
        ? null
        : (typeof ev.completedAt === 'number' ? ev.completedAt : envelope.time);
      const block: AgentWireBlock = {
        type: 'compaction',
        trigger: ev.trigger === 'manual' ? 'manual' : 'automatic',
        tokensBefore: typeof ev.tokensBefore === 'number' ? ev.tokensBefore : null,
        tokensAfter: status === 'completed' && typeof ev.tokensAfter === 'number' ? ev.tokensAfter : null,
        failureReason: status === 'failed' ? (typeof ev.failureReason === 'string' ? ev.failureReason : 'Compaction failed') : null,
        startedAt: typeof ev.startedAt === 'number' ? ev.startedAt : envelope.time,
        completedAt,
        status,
      } as AgentWireBlock;
      const existing = this.compactions.get(messageId);
      if (existing) {
        existing.content = [block];
        const run = turnKey
          ? this.ensureTurn(envelope, turnKey, false).run
          : this.turns.get(`${envelope.subagent ?? ''}\u0000${envelope.turn ?? ''}`)?.run;
        this.emit({
          type: 'message.updated',
          payload: {
            agentId,
            runId: run?.id ?? existing.runId ?? null,
            message: snapshotMessage(existing),
          },
        });
        return;
      }
      const turn = turnKey ? this.ensureTurn(envelope, turnKey, false) : null;
      const run = turn?.run ?? {
        id: `standalone:${messageId}`,
        status: 'completed',
        startedAt: envelope.time,
        endedAt: envelope.time,
        kind: 'standalone',
        messages: [],
      };
      const message: AgentWireMessage = {
        id: messageId,
        role: 'service',
        createdAt: envelope.time,
        metadata: {},
        content: [block],
        runId: run.id,
      } as AgentWireMessage;
      this.compactions.set(messageId, message);
      this.emit({
        type: 'message.created',
        payload: { agentId, runId: run.id, message: snapshotMessage(message) },
      });
      return;
    }

    if (ev.t === 'service') {
      const text = typeof ev.text === 'string' ? ev.text : '';
      if (!text) return;
      const failure = asRecord(ev.failure);
      const message: AgentWireMessage = {
        id: envelope.id,
        role: 'service',
        createdAt: envelope.time,
        metadata: {},
        content: [{ type: 'text', text }],
        runId: turnKey ? this.ensureTurn(envelope, turnKey, false).run.id : `standalone:${envelope.id}`,
        ...(failure ? {
          failure: {
            kind: typeof failure.kind === 'string' ? failure.kind : 'unknown',
            message: text,
            ...(typeof failure.providerId === 'string' ? { provider: { id: failure.providerId } } : {}),
          },
        } : {}),
      } as AgentWireMessage;
      this.emit({
        type: 'message.created',
        payload: { agentId, runId: message.runId ?? null, message: snapshotMessage(message) },
      });
      return;
    }

    if (ev.t === 'configuration') {
      if (Array.isArray(ev.changes)) {
        this.emitAgentUpdated({ configuration: ev.changes });
      }
      return;
    }

    if (ev.t === 'file') {
      const image = asRecord(ev.image);
      const block: AgentWireBlock = {
        type: 'file',
        attachment: typeof ev.ref === 'string' ? ev.ref : envelope.id,
        name: typeof ev.name === 'string' ? ev.name : 'file',
        ...(typeof ev.mimeType === 'string' ? { mimeType: ev.mimeType } : {}),
        ...(typeof ev.size === 'number' ? { size: ev.size } : {}),
        ...(image && typeof image.width === 'number' ? { width: image.width } : {}),
        ...(image && typeof image.height === 'number' ? { height: image.height } : {}),
        ...(image && typeof image.thumbhash === 'string' ? { thumbhash: image.thumbhash } : {}),
      };
      const message: AgentWireMessage = {
        id: envelope.id,
        role: 'user',
        createdAt: envelope.time,
        metadata: {},
        content: [block],
        status: 'accepted',
        delivery: 'queue',
        mode: null,
        runId: null,
        profile: null,
      } as AgentWireMessage;
      const pendingForAgent = this.pendingUserMessageIds.get(agentId);
      if (pendingForAgent) pendingForAgent.push(message.id);
      else this.pendingUserMessageIds.set(agentId, [message.id]);
      this.emit({
        type: 'message.created',
        payload: { agentId, runId: null, message: snapshotMessage(message) },
      });
      return;
    }

    if (ev.t === 'turn-end' && turnKey) {
      const turn = this.ensureTurn(envelope, turnKey, false);
      turn.run.status = ev.status === 'failed' ? 'failed' : ev.status === 'cancelled' ? 'settled' : 'completed';
      turn.run.endedAt = envelope.time;
      if (typeof ev.reason === 'string') turn.run.reason = ev.reason;
      const usage = asRecord(ev.usage);
      if (usage) turn.run.usage = usage;
      if (typeof ev.costUsd === 'number' && Number.isFinite(ev.costUsd)) turn.run.costUsd = ev.costUsd;
      if (typeof ev.durationMs === 'number' && Number.isFinite(ev.durationMs)) turn.run.durationMs = Math.max(0, ev.durationMs);
      else if (typeof turn.run.startedAt === 'number' && envelope.time >= turn.run.startedAt) {
        turn.run.durationMs = envelope.time - turn.run.startedAt;
      }
      const contextUsage = asRecord(ev.contextUsage);
      if (contextUsage) turn.run.contextUsage = contextUsage;
      if (turn.assistant) this.updateAssistant(turn, envelope);
      this.emit({
        type: 'run.finished',
        payload: { agentId, run: snapshotRun(turn.run) },
      });
      if (!envelope.subagent) {
        this.emitAgentUpdated({ status: 'idle' });
      }
    }
  }
}
