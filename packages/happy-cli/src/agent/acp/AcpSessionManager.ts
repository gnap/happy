import { createId } from '@paralleldrive/cuid2';
import {
  createEnvelope,
  type CreateEnvelopeOptions,
  type SessionEnvelope,
  type SessionEvent,
  type SessionInferenceUsage,
} from '@slopus/happy-wire';
import type { AgentMessage } from '@/agent/core';
import { sessionUsageFromAcpSnapshot } from './acpUsage';

function turnOptions(turnId: string | null, time: number): CreateEnvelopeOptions {
  return turnId ? { turn: turnId, time } : { time };
}

function isAntigravityAgent(agentName: string | undefined): boolean {
  return agentName === 'agy' || agentName === 'antigravity';
}

function nonEmptyString(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function stringField(args: Record<string, unknown>, keys: string[]): string | undefined {
  for (const key of keys) {
    const value = nonEmptyString(args[key]);
    if (value !== undefined) return value;
  }
  return undefined;
}

/** `<conversationId>:<callId>` is how Antigravity names a sub-agent's tool calls. */
const ANTIGRAVITY_SUBAGENT_CALL = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(.+)$/i;

export function parseAntigravitySubagentCallId(callId: string): { conversationId: string; callId: string } | undefined {
  const match = ANTIGRAVITY_SUBAGENT_CALL.exec(callId);
  if (!match) return undefined;
  return { conversationId: match[1], callId: match[2] };
}

type ToolCallMessage = Extract<AgentMessage, { type: 'tool-call' }>;
type ToolResultMessage = Extract<AgentMessage, { type: 'tool-result' }>;

type InvokeSubagent = {
  description: string;
  prompt: string;
  agentType?: string;
  model?: string;
};

function parseInvokeSubagent(msg: ToolCallMessage): InvokeSubagent | undefined {
  const args = msg.args ?? {};
  const prompt = stringField(args, ['Prompt', 'prompt']);
  const role = stringField(args, ['Role', 'role']);
  const agentType = stringField(args, ['TypeName', 'typeName', 'type_name']);
  const title = msg.toolName ?? '';
  const looksLikeInvoke = /invoke_subagent/i.test(title);
  if (!looksLikeInvoke && !(prompt && (role || agentType))) {
    return undefined;
  }
  const description = role ?? agentType ?? 'Subagent';
  const rawModel = stringField(args, ['Model', 'model']);
  const model = rawModel && rawModel.toLowerCase() !== 'inherit' ? rawModel : undefined;
  return {
    description,
    prompt: prompt ?? description,
    ...(agentType !== undefined ? { agentType } : {}),
    ...(model !== undefined ? { model } : {}),
  };
}

export type AcpSubagentStatus = 'running' | 'completed' | 'failed' | 'interrupted';

export type AcpSubagentRecord = {
  id: string;
  /** The Task tool call that spawned this stream. Equal to `id` for Antigravity. */
  taskCall?: string;
  agentType?: string;
  description: string;
  prompt?: string;
  startModel?: string;
  model?: string;
  status: AcpSubagentStatus;
  startedAt: number;
};

export type AcpSubagentSnapshot = AcpSubagentRecord & { updatedAt: number };

export type AcpSessionManagerOptions = {
  agentName?: string;
  /** Called when a sub-agent's canonical record is created or its status changes. */
  onSubagent?: (record: AcpSubagentSnapshot) => void;
};

type NormalizedTool = {
  name: string;
  title: string;
  description: string;
  args: Record<string, unknown>;
};

function normalizeToolCall(msg: ToolCallMessage, antigravity: boolean): NormalizedTool {
  if (antigravity) {
    const args = msg.args ?? {};
    const command = stringField(args, ['CommandLine', 'commandLine', 'command']);
    if (command !== undefined) {
      const summary = stringField(args, ['toolSummary', 'tool_summary']);
      const title = summary ?? command;
      const description = summary ?? command;
      return {
        name: 'CursorBash',
        title: title || msg.toolName,
        description: description || msg.toolName,
        args: {
          ...args,
          command,
          ...(summary !== undefined ? { description: summary } : {}),
        },
      };
    }
  }

  const rawDesc = typeof msg.description === 'string' ? msg.description.trim() : '';
  // Use the machine-readable kind ("CursorBash", "CursorEdit", …) as the
  // canonical name so the App can look up the correct knownTools entry.
  // Fall back to toolName only when kind is absent (non-cursor ACP agents).
  const name = msg.kind ?? msg.toolName;
  // Use the human-readable description as the display title (from backend; App shows envelope.ev.title).
  const fallbackLabel = `Running ${name}`;
  const title = rawDesc || msg.toolName || fallbackLabel;
  const description = rawDesc || fallbackLabel;
  return { name, title, description, args: msg.args };
}

function isErrorToolResult(result: unknown): { status: 'failed' | 'interrupted'; error?: string } | undefined {
  if (typeof result === 'string' && /^error\b/i.test(result.trim())) {
    return { status: 'failed', error: result };
  }
  if (result === null || typeof result !== 'object' || Array.isArray(result)) {
    return undefined;
  }
  const r = result as Record<string, unknown>;
  const rawStatus = typeof r['status'] === 'string' ? r['status'].toLowerCase() : undefined;
  const hasError = r['error'] !== undefined && r['error'] !== null;
  if (!hasError && rawStatus !== 'failed' && rawStatus !== 'cancelled' && rawStatus !== 'canceled' && rawStatus !== 'interrupted') {
    return undefined;
  }
  const status = rawStatus === 'cancelled' || rawStatus === 'canceled' || rawStatus === 'interrupted'
    ? 'interrupted'
    : 'failed';
  const error = typeof r['error'] === 'string'
    ? r['error']
    : (r['error'] !== undefined && r['error'] !== null ? JSON.stringify(r['error']) : undefined);
  return { status, ...(error !== undefined ? { error } : {}) };
}

function formatToolResult(toolName: string, result: unknown): Record<string, unknown> | string | undefined {
  if (result === null || result === undefined) return undefined;
  if (typeof result !== 'object' || Array.isArray(result)) return undefined;
  const r = result as Record<string, unknown>;
  if (toolName === 'execute' || toolName === 'CursorBash') {
    // Antigravity's rawOutput is `{ output, exit_code }`; cursor-agent reports stdout/stderr/exitCode.
    const hasAntigravityShape = r['output'] !== undefined || r['exit_code'] !== undefined;
    const stdout = hasAntigravityShape
      ? (typeof r['output'] === 'string' ? r['output'].trim() : '')
      : (typeof r['stdout'] === 'string' ? r['stdout'].trim() : '');
    const stderr = typeof r['stderr'] === 'string' ? r['stderr'].trim() : '';
    const exitCode = hasAntigravityShape ? r['exit_code'] : r['exitCode'];
    if (exitCode !== undefined && exitCode !== 0 && stderr) return `exit ${exitCode}\n${stderr}`;
    if (exitCode !== undefined && exitCode !== 0) return `exit ${exitCode}`;
    return stdout || undefined;
  }
  if (toolName === 'read' || toolName === 'CursorRead') {
    const content = typeof r['content'] === 'string' ? r['content'].trim() : '';
    return content || undefined;
  }
  if (toolName === 'CursorEdit') {
    // Result has been normalized by sessionUpdateHandlers and encoded by maybeLazyEncodeResult.
    // Pass through so CursorEditView can render the diffString.
    return r;
  }
  if (toolName === 'search' || toolName === 'Grep') {
    const totalMatches = r['totalMatches'];
    return totalMatches !== undefined ? { totalMatches } : undefined;
  }
  if (toolName === 'TodoWrite') {
    // Pass newTodos through so TodoView can render them from tool.result.newTodos
    if (Array.isArray(r['newTodos'])) {
      return { newTodos: r['newTodos'] };
    }
    return undefined;
  }
  return r;
}

export class AcpSessionManager {
  private currentTurnId: string | null = null;
  private readonly acpCallToSessionCall = new Map<string, string>();
  private readonly toolNameByAcpCall = new Map<string, string>();
  private readonly taskCallByAcpCall = new Map<string, string>();
  private readonly openTaskCalls = new Set<string>();
  private readonly pendingInvokeSubagents: string[] = [];
  private readonly providerSubagentToSessionSubagent = new Map<string, string>();
  private readonly subagents = new Map<string, AcpSubagentRecord>();
  private readonly stoppedSubagents = new Set<string>();
  private readonly isAntigravity: boolean;
  private readonly onSubagent?: (record: AcpSubagentSnapshot) => void;

  private turnUsage: SessionInferenceUsage | undefined;
  private pendingUsage: SessionInferenceUsage | undefined;

  constructor(options: AcpSessionManagerOptions = {}) {
    this.isAntigravity = isAntigravityAgent(options.agentName);
    this.onSubagent = options.onSubagent;
  }

  /** Monotonic clock: max(lastTime + 1, Date.now()) */
  private lastTime = 0;

  /** Pending text waiting to be flushed when the stream type changes */
  private pendingText = '';
  private pendingType: 'thinking' | 'output' | null = null;

  private nextTime(): number {
    this.lastTime = Math.max(this.lastTime + 1, Date.now());
    return this.lastTime;
  }

  private ensureSessionCallId(acpCallId: string): string {
    const existing = this.acpCallToSessionCall.get(acpCallId);
    if (existing) {
      return existing;
    }

    const created = createId();
    this.acpCallToSessionCall.set(acpCallId, created);
    return created;
  }

  private consumeUsageOption(): Pick<CreateEnvelopeOptions, 'usage'> {
    const usage = this.pendingUsage;
    if (!usage) return {};
    this.pendingUsage = undefined;
    return { usage };
  }

  private notifySubagent(record: AcpSubagentRecord): void {
    this.onSubagent?.({
      ...record,
      updatedAt: Date.now(),
    });
  }

  /** Running sub-agent records, for republishing after an offline session is adopted. */
  activeSubagentRecords(): AcpSubagentSnapshot[] {
    return [...this.subagents.values()]
      .filter((record) => record.status === 'running')
      .map((record) => ({ ...record, updatedAt: Date.now() }));
  }

  private assignSubagent(conversationId: string): AcpSubagentRecord {
    const existingId = this.providerSubagentToSessionSubagent.get(conversationId);
    if (existingId) {
      const existing = this.subagents.get(existingId);
      if (existing) return existing;
    }

    let id = this.pendingInvokeSubagents.shift();
    if (!id) {
      id = createId();
      const record: AcpSubagentRecord = {
        id,
        description: 'Subagent',
        status: 'running',
        startedAt: this.nextTime(),
      };
      this.subagents.set(id, record);
      this.notifySubagent(record);
    }
    this.providerSubagentToSessionSubagent.set(conversationId, id);
    const record = this.subagents.get(id);
    if (!record) {
      throw new Error(`Missing subagent record ${id}`);
    }
    return record;
  }

  private subagentContextForCall(callId: string): { subagentId?: string; taskCall?: string } {
    if (!this.isAntigravity) return {};
    const parsed = parseAntigravitySubagentCallId(callId);
    if (!parsed) return {};
    const record = this.assignSubagent(parsed.conversationId);
    return {
      subagentId: record.id,
      ...(record.taskCall !== undefined ? { taskCall: record.taskCall } : {}),
    };
  }

  private stopSubagent(record: AcpSubagentRecord, status: AcpSubagentStatus, turnId: string): SessionEnvelope[] {
    const envelopes: SessionEnvelope[] = [];
    const next: AcpSubagentRecord = { ...record, status };
    this.subagents.set(record.id, next);
    this.notifySubagent(next);

    if (!this.stoppedSubagents.has(record.id)) {
      this.stoppedSubagents.add(record.id);
      envelopes.push(createEnvelope('agent', { t: 'stop' }, {
        turn: turnId,
        time: this.nextTime(),
        subagent: record.id,
        ...(record.taskCall !== undefined ? { taskCall: record.taskCall } : {}),
      }));
    }
    if (record.taskCall !== undefined && this.openTaskCalls.delete(record.taskCall)) {
      envelopes.push(createEnvelope('agent', {
        t: 'tool-call-end',
        call: record.taskCall,
        ...(status === 'failed' ? { result: { error: 'Subagent failed' } } : {}),
      }, { turn: turnId, time: this.nextTime() }));
    }
    return envelopes;
  }

  private flush(): SessionEnvelope[] {
    if (!this.pendingText || !this.pendingType) {
      return [];
    }
    // Preserve the raw text (including any trailing newlines) so the App can
    // reconstruct paragraph breaks that straddle a flush-window boundary.
    // Only skip a chunk that is entirely empty (no characters at all).
    const text = this.pendingText;
    const type = this.pendingType;
    this.pendingText = '';
    this.pendingType = null;

    if (!text) {
      return [];
    }
    const opts: CreateEnvelopeOptions = {
      ...turnOptions(this.currentTurnId, this.nextTime()),
      ...this.consumeUsageOption(),
    };
    if (type === 'thinking') {
      return [createEnvelope('agent', { t: 'text', text, thinking: true }, opts)];
    }
    return [createEnvelope('agent', { t: 'text', text }, opts)];
  }

  /**
   * Flush accumulated output text as a single envelope.
   * Called periodically by the runner (e.g. every 80ms) so the app receives
   * batched chunks instead of one envelope per token.
   */
  flushText(): SessionEnvelope[] {
    if (this.pendingType !== 'output') {
      return [];
    }
    return this.flush();
  }

  startTurn(): SessionEnvelope[] {
    if (this.currentTurnId) {
      return [];
    }

    this.currentTurnId = createId();
    this.acpCallToSessionCall.clear();
    this.turnUsage = undefined;
    this.pendingUsage = undefined;
    this.pendingInvokeSubagents.length = 0;
    return [
      createEnvelope('agent', { t: 'turn-start' }, { turn: this.currentTurnId, time: this.nextTime() }),
    ];
  }

  endTurn(status: 'completed' | 'failed' | 'cancelled'): SessionEnvelope[] {
    const flushed = this.flush();
    if (!this.currentTurnId) {
      return flushed;
    }

    const turnId = this.currentTurnId;
    const subagentStatus: AcpSubagentStatus = status === 'completed'
      ? 'completed'
      : status === 'cancelled'
        ? 'interrupted'
        : 'failed';
    const stopped: SessionEnvelope[] = [];
    for (const record of [...this.subagents.values()]) {
      if (record.status !== 'running') continue;
      stopped.push(...this.stopSubagent(record, subagentStatus, turnId));
    }
    this.pendingInvokeSubagents.length = 0;
    const usage = this.turnUsage;
    this.currentTurnId = null;
    this.turnUsage = undefined;
    this.pendingUsage = undefined;
    this.acpCallToSessionCall.clear();
    return [
      ...flushed,
      ...stopped,
      createEnvelope('agent', {
        t: 'turn-end',
        status,
        ...(usage ? { usage } : {}),
      } as SessionEvent, { turn: turnId, time: this.nextTime() }),
    ];
  }

  private mapToolCallMsg(msg: ToolCallMessage): SessionEnvelope[] {
    const flushed = this.flush();
    const args = msg.args ?? {};

    if (this.isAntigravity) {
      const invoke = parseInvokeSubagent(msg);
      if (invoke) {
        const subagentId = createId();
        const sessionCall = subagentId;
        this.acpCallToSessionCall.set(msg.callId, sessionCall);
        this.toolNameByAcpCall.set(msg.callId, 'Task');
        this.taskCallByAcpCall.set(msg.callId, subagentId);
        this.openTaskCalls.add(subagentId);

        const startedAt = this.nextTime();
        const record: AcpSubagentRecord = {
          id: subagentId,
          taskCall: subagentId,
          description: invoke.description,
          ...(invoke.agentType !== undefined ? { agentType: invoke.agentType } : {}),
          prompt: invoke.prompt,
          ...(invoke.model !== undefined ? { startModel: invoke.model, model: invoke.model } : {}),
          status: 'running',
          startedAt,
        };
        this.subagents.set(subagentId, record);
        this.pendingInvokeSubagents.push(subagentId);
        this.notifySubagent(record);

        const taskArgs: Record<string, unknown> = {
          description: invoke.description,
          prompt: invoke.prompt,
          ...(invoke.agentType !== undefined ? { subagent_type: invoke.agentType } : {}),
          ...(invoke.model !== undefined ? { model: invoke.model } : {}),
        };
        return [
          ...flushed,
          createEnvelope('agent', {
            t: 'tool-call-start',
            call: sessionCall,
            name: 'Task',
            title: invoke.description,
            description: invoke.description,
            args: taskArgs,
          }, {
            ...turnOptions(this.currentTurnId, this.nextTime()),
            ...this.consumeUsageOption(),
          }),
          createEnvelope('agent', { t: 'start', title: invoke.description }, {
            turn: this.currentTurnId ?? undefined,
            time: this.nextTime(),
            subagent: subagentId,
            taskCall: subagentId,
          }),
        ];
      }
    }

    const subagent = this.subagentContextForCall(msg.callId);
    const normalized = normalizeToolCall(msg, this.isAntigravity);
    const call = this.ensureSessionCallId(msg.callId);
    this.toolNameByAcpCall.set(msg.callId, normalized.name);

    const subagentOpts = subagent.subagentId !== undefined
      ? {
          subagent: subagent.subagentId,
          ...(subagent.taskCall !== undefined ? { taskCall: subagent.taskCall } : {}),
        }
      : {};
    return [
      ...flushed,
      createEnvelope('agent', {
        t: 'tool-call-start',
        call,
        name: normalized.name,
        title: normalized.title,
        description: normalized.description,
        args: normalized.args,
      }, {
        ...turnOptions(this.currentTurnId, this.nextTime()),
        ...subagentOpts,
        ...(subagent.subagentId === undefined ? this.consumeUsageOption() : {}),
      }),
    ];
  }

  private mapToolResultMsg(msg: ToolResultMessage): SessionEnvelope[] {
    const flushed = this.flush();

    const taskCall = this.taskCallByAcpCall.get(msg.callId);
    if (taskCall !== undefined) {
      const record = this.subagents.get(taskCall);
      const error = isErrorToolResult(msg.result);
      if (error) {
        const status: AcpSubagentStatus = error.status;
        const envelopes: SessionEnvelope[] = [];
        if (record) {
          const updated: AcpSubagentRecord = { ...record, status };
          this.subagents.set(taskCall, updated);
          this.notifySubagent(updated);
          if (!this.stoppedSubagents.has(taskCall)) {
            this.stoppedSubagents.add(taskCall);
            envelopes.push(createEnvelope('agent', { t: 'stop' }, {
              turn: this.currentTurnId ?? undefined,
              time: this.nextTime(),
              subagent: taskCall,
              taskCall,
            }));
          }
        }
        if (this.openTaskCalls.delete(taskCall)) {
          envelopes.push(createEnvelope('agent', {
            t: 'tool-call-end',
            call: taskCall,
            ...(msg.result !== undefined ? { result: msg.result } : {}),
          }, { turn: this.currentTurnId ?? undefined, time: this.nextTime() }));
        }
        const index = this.pendingInvokeSubagents.indexOf(taskCall);
        if (index >= 0) this.pendingInvokeSubagents.splice(index, 1);
        return [...flushed, ...envelopes];
      }
      // Antigravity reports the spawn itself as completed while the child keeps running.
      // Keep the Task tool card open until the sub-agent stops.
      return flushed;
    }

    const subagent = this.subagentContextForCall(msg.callId);
    const call = this.ensureSessionCallId(msg.callId);
    const toolName = this.toolNameByAcpCall.get(msg.callId) ?? msg.toolName;
    const result = formatToolResult(toolName, msg.result);
    const subagentOpts = subagent.subagentId !== undefined
      ? {
          subagent: subagent.subagentId,
          ...(subagent.taskCall !== undefined ? { taskCall: subagent.taskCall } : {}),
        }
      : {};
    return [
      ...flushed,
      createEnvelope('agent', {
        t: 'tool-call-end',
        call,
        ...(result !== undefined ? { result } : {}),
      } as SessionEvent, {
        ...turnOptions(this.currentTurnId, this.nextTime()),
        ...subagentOpts,
        ...(subagent.subagentId === undefined ? this.consumeUsageOption() : {}),
      }),
    ];
  }

  mapMessage(msg: AgentMessage): SessionEnvelope[] {
    if (msg.type === 'event' && msg.name === 'usage_update') {
      const usage = sessionUsageFromAcpSnapshot(msg.payload);
      if (usage) {
        this.turnUsage = usage;
        this.pendingUsage = usage;
      }
      return [];
    }

    if (msg.type === 'event' && msg.name === 'thinking') {
      const payload = msg.payload as { text?: string; streaming?: boolean } | string | null;
      const text = typeof payload === 'string' ? payload : (payload as { text?: string })?.text ?? '';
      const streaming = typeof payload === 'object' && payload !== null && (payload as { streaming?: boolean }).streaming === true;
      const trimmed = text.replace(/^\n+|\n+$/g, '');
      if (!trimmed) {
        return streaming ? [] : this.flush();
      }
      if (streaming) {
        const flushed = this.pendingType !== 'thinking' ? this.flush() : [];
        this.pendingType = 'thinking';
        this.pendingText += trimmed;
        return flushed;
      }
      return [
        ...this.flush(),
        createEnvelope('agent', { t: 'text', text: trimmed, thinking: true }, {
          ...turnOptions(this.currentTurnId, this.nextTime()),
          ...this.consumeUsageOption(),
        }),
      ];
    }

    if (msg.type === 'status') {
      return [];
    }

    if (msg.type === 'model-output') {
      const text = msg.textDelta ?? '';
      if (!text) {
        return [];
      }
      // Flush pending if switching from a different type (e.g. thinking → output)
      const flushed = this.pendingType !== 'output' ? this.flush() : [];
      this.pendingType = 'output';
      // Accumulate instead of emitting per-token; caller flushes periodically via flushText()
      this.pendingText += text;
      return flushed;
    }

    if (msg.type === 'tool-call') {
      return this.mapToolCallMsg(msg);
    }

    if (msg.type === 'tool-result') {
      return this.mapToolResultMsg(msg);
    }

    return [];
  }
}
