import { randomUUID } from 'node:crypto';
import {
  agentWireDraftValueSchema,
  projectLegacySessionToAgentWire,
  type AgentWireAgent,
  type AgentWireBootstrap,
  type AgentWireContextUsage,
  type AgentWireDraft,
  type AgentWireDraftValue,
  type AgentWireMessagesResponse,
  type AgentWireMode,
  type AgentWireQuestion,
  type AgentWireRun,
  type AgentWireSlashCommand,
  type LegacySessionProjectionEntry,
} from '@slopus/happy-wire';
import { agentWireUserMessageFromUserMessage } from './agentApiEvents';
import { presentationForToolCall } from './toolPresentations';
import type { AgentApiBackgroundProcess } from './backgroundProcesses';

export type { AgentApiBackgroundProcess } from './backgroundProcesses';
import { collapseSessionLogEntries, readSessionLogPage, type SessionLogEntry } from '@/api/sessionLog';
import { decodeBase64, decrypt } from '@/api/encryption';
import type { MessageMeta, UserMessage } from '@/api/types';
import type { AgentWireMessage } from '@slopus/happy-wire';
import type { AgentApiRequest, AgentApiResponse } from '@/daemon/agentApiTypes';

export type AgentApiAgentUpdateMeta = {
  previousVersion: string;
  version: string;
  mutationId?: string;
};

export type HappyHarnessAgentApiOptions = {
  sessionId: string | (() => string);
  workspaceId: string;
  getTitle?: () => string | null;
  /** Main agent's birth time, used for the official agent snapshot. */
  getCreatedAt?: () => number;
  getMode: (agentId?: string) => AgentWireMode;
  isWorking: (agentId?: string) => boolean;
  getSubagents?: () => AgentWireAgent[];
  getProcesses?: (agentId?: string) => AgentApiBackgroundProcess[];
  stopProcess?: (processId: string, agentId?: string) => Promise<AgentApiBackgroundProcess>;
  getContext?: (agentId?: string) => AgentWireContextUsage | null;
  getDraft?: () => AgentWireDraft | null;
  saveDraft?: (draft: AgentWireDraftValue | null, updatedAt?: number) => Promise<AgentWireDraft>;
  getSlashCommands?: (agentId?: string) => AgentWireSlashCommand[];
  getQuestions?: (subagent?: string) => AgentWireQuestion[];
  answerQuestion?: (questionId: string, answers: Record<string, string[]>, subagent?: string) => Promise<AgentWireQuestion>;
  /** Called after Agent API mutations so live clients receive the same changes their response carries. */
  onAgentUpdated?: (agentId: string, changes: Record<string, unknown>, meta: AgentApiAgentUpdateMeta) => void;
  readEntries: (subagent?: string) => Promise<LegacySessionProjectionEntry[]>;
  deliverUserMessage: (
    message: UserMessage,
    options?: { delivery?: 'queue' | 'steer'; mode?: AgentWireMode | null },
  ) => Promise<AgentWireMessage | void>;
  deliverSubagentMessage?: (
    subagentId: string,
    message: UserMessage,
    options?: { delivery?: 'queue' | 'steer'; mode?: AgentWireMode | null },
  ) => Promise<AgentWireMessage | void>;
  abort: (subagent?: string) => Promise<void>;
  retryFailedTurn?: (messageId: string, subagent?: string) => Promise<void>;
  switchAndContinue?: (
    messageId: string,
    providerId: string,
    modelId: string,
    subagent?: string,
    modelLabel?: string,
    mutationId?: string,
  ) => Promise<void>;
  compact?: (subagent?: string) => Promise<{ run: AgentWireRun; message: AgentWireMessage } | void>;
  /** Begin compaction without waiting for the running message (the 202 slash-command path). */
  startCompaction?: (subagent?: string) => Promise<void>;
  /** Official daemon config catalog, built from this focused runtime's active profile. */
  getConfig?: () => unknown;
  /** Apply a validated `PATCH /v0/config` to the focused runtime's config. */
  patchConfig?: (patch: unknown) => Promise<unknown> | unknown;
  /** Agent API capabilities this runtime advertises (route-switch, context-handoff, read-history). */
  capabilities?: readonly string[];
  now?: () => number;
};

type SendBody = {
  id?: unknown;
  text?: unknown;
  delivery?: unknown;
  content?: unknown;
  mode?: unknown;
  clientMetadata?: unknown;
};

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function imageExtension(mimeType: string): string {
  switch (mimeType.toLowerCase()) {
    case 'image/jpeg':
    case 'image/jpg': return 'jpg';
    case 'image/gif': return 'gif';
    case 'image/webp': return 'webp';
    default: return 'png';
  }
}

function appPermissionMode(mode: unknown): MessageMeta['permissionMode'] | undefined {
  switch (mode) {
    case 'read_only': return 'plan';
    case 'workspace_write': return 'acceptEdits';
    case 'auto': return 'default';
    case 'full_access': return 'bypassPermissions';
    case 'plan':
    case 'acceptEdits':
    case 'default':
    case 'bypassPermissions':
      return mode;
    default:
      return undefined;
  }
}

const MAX_SLASH_COMMAND_ARGUMENTS_LENGTH = 1_000_000;

function mutationIdFromBody(body: unknown): { ok: true; mutationId?: string } | { ok: false } {
  if (body === undefined || body === null) return { ok: true };
  const record = asRecord(body);
  if (!record) return { ok: false };
  if (record.mutationId === undefined) return { ok: true };
  return typeof record.mutationId === 'string'
    ? { ok: true, mutationId: record.mutationId }
    : { ok: false };
}

function reorderRequestFromBody(body: unknown): { ok: true; afterId: string | null; mutationId?: string } | { ok: false } {
  const record = asRecord(body);
  if (!record) return { ok: false };
  const afterId = record.afterId;
  if (afterId !== null && (typeof afterId !== 'string' || afterId.length === 0)) return { ok: false };
  const mutation = mutationIdFromBody(record);
  if (!mutation.ok) return { ok: false };
  return {
    ok: true,
    afterId,
    ...(mutation.mutationId !== undefined ? { mutationId: mutation.mutationId } : {}),
  };
}

const ORDER_DIGITS = '0123456789';

/** Port of Happy Agent's decimal fractional order key, compared as plain strings. */
function orderKeyDecimalBetween(before: string | null, after: string | null): string {
  const lower = before ?? '';
  if (after !== null && lower >= after) throw new Error('Order keys are out of order.');
  let prefix = '';
  for (let index = 0; ; index += 1) {
    const low = index < lower.length ? lower.charCodeAt(index) - 48 : 0;
    const high = after !== null && index < after.length ? after.charCodeAt(index) - 48 : 10;
    if (high - low > 1) return `${prefix}${ORDER_DIGITS[low + Math.floor((high - low) / 2)]!}`;
    if (high - low === 1) return `${prefix}${ORDER_DIGITS[low]!}${orderKeyAbove(lower.slice(index + 1))}`;
    prefix += ORDER_DIGITS[low]!;
  }
}

function orderKeyBefore(first: string | null): string {
  return orderKeyDecimalBetween(null, first === null ? null : decimalOrNull(first));
}

function orderKeyAbove(rest: string): string {
  let prefix = '';
  for (let index = 0; ; index += 1) {
    const digit = index < rest.length ? rest.charCodeAt(index) - 48 : 0;
    if (digit < 9) return `${prefix}${ORDER_DIGITS[digit + Math.floor((10 - digit) / 2)]!}`;
    prefix += '9';
  }
}

function decimalOrNull(value: unknown): string | null {
  return typeof value === 'string' && /^[0-9]+$/u.test(value) && value.length > 0
    ? value
    : null;
}

function parseAgentWireMode(value: unknown): AgentWireMode | null {
  const mode = asRecord(value);
  if (!mode) return null;
  if (typeof mode.providerId !== 'string'
    || typeof mode.modelId !== 'string'
    || typeof mode.effort !== 'string') {
    return null;
  }
  if (mode.permissionMode !== 'read_only'
    && mode.permissionMode !== 'workspace_write'
    && mode.permissionMode !== 'auto'
    && mode.permissionMode !== 'full_access') {
    return null;
  }
  if (mode.serviceTier !== undefined && mode.serviceTier !== null && typeof mode.serviceTier !== 'string') {
    return null;
  }
  return {
    providerId: mode.providerId,
    modelId: mode.modelId,
    effort: mode.effort,
    serviceTier: typeof mode.serviceTier === 'string' ? mode.serviceTier : null,
    permissionMode: mode.permissionMode,
  };
}

function userMessageFromSendBody(input: unknown): UserMessage | null {
  const body = asRecord(input) as SendBody | null;
  if (!body) return null;
  const text = typeof body.text === 'string' ? body.text : '';
  const fileBlocks: Extract<UserMessage['content'], { type: 'content' }>['blocks'] = [];
  const toolBlocks: Extract<UserMessage['content'], { type: 'content' }>['blocks'] = [];
  const textParts: string[] = [];
  if (Array.isArray(body.content)) {
    body.content.forEach((raw, index) => {
      const block = asRecord(raw);
      if (!block) return;
      if (block.type === 'text' && typeof block.text === 'string') {
        // The App sends the prompt as the top-level `text` and some clients mirror it in
        // `content`; avoid duplicating an identical text block in the stored UserMessage.
        if (!(text.trim().length > 0 && block.text === text)) {
          textParts.push(block.text);
        }
        return;
      }
      if (block.type === 'tool_call_request' && typeof block.name === 'string' && block.name.trim().length > 0) {
        const args = asRecord(block.arguments);
        if (block.arguments !== undefined && block.arguments !== null && !args) return;
        toolBlocks.push({
          type: 'tool_call_request',
          name: block.name,
          ...(args ? { arguments: args } : {}),
        });
        return;
      }
      if (block.type === 'image' && typeof block.mimeType === 'string' && typeof block.data === 'string') {
        const mimeType = block.mimeType;
        const data = block.data;
        fileBlocks.push({
          type: 'file',
          name: `image-${index + 1}.${imageExtension(mimeType)}`,
          size: Math.max(0, Math.floor(data.length * 3 / 4)),
          mimeType,
          data,
          ...(typeof block.width === 'number' ? { width: block.width } : {}),
          ...(typeof block.height === 'number' ? { height: block.height } : {}),
        });
        return;
      }
      if (
        block.type === 'file'
        && typeof block.name === 'string'
        && typeof block.mimeType === 'string'
        && typeof block.data === 'string'
        && typeof block.size === 'number'
      ) {
        fileBlocks.push({
          type: 'file',
          name: block.name,
          size: block.size,
          mimeType: block.mimeType,
          data: block.data,
          ...(typeof block.width === 'number' ? { width: block.width } : {}),
          ...(typeof block.height === 'number' ? { height: block.height } : {}),
        });
      }
    });
  }
  if (text.trim().length > 0) textParts.unshift(text);
  const combinedText = textParts.join('\n').trim();
  if (fileBlocks.length === 0 && toolBlocks.length === 0 && combinedText.length === 0) return null;

  const richBlocks = [
    ...(combinedText.length > 0 ? [{ type: 'text' as const, text: combinedText }] : []),
    ...fileBlocks,
    ...toolBlocks,
  ];
  const content: UserMessage['content'] = fileBlocks.length === 0 && toolBlocks.length === 0
    ? { type: 'text', text: combinedText }
    : { type: 'content', blocks: richBlocks };
  const mode = asRecord(body.mode);
  const meta: MessageMeta & { steering?: boolean; [key: string]: unknown } = {};
  if (mode) {
    if (typeof mode.providerId === 'string' && mode.providerId.length > 0) meta.providerId = mode.providerId;
    if (typeof mode.modelId === 'string') meta.model = mode.modelId;
    if (typeof mode.effort === 'string') meta.effort = mode.effort;
    if (mode.serviceTier === null || typeof mode.serviceTier === 'string') meta.serviceTier = mode.serviceTier;
    const permissionMode = appPermissionMode(mode.permissionMode);
    if (permissionMode) meta.permissionMode = permissionMode;
  }
  if (body.delivery === 'steer') meta.steering = true;
  const clientMetadata = asRecord((body as Record<string, unknown>).clientMetadata);
  const metadataSource: Record<string, unknown> = {
    ...(clientMetadata ?? {}),
    ...(Object.prototype.hasOwnProperty.call(body, 'profileId') ? { profileId: (body as Record<string, unknown>).profileId } : {}),
    ...(Object.prototype.hasOwnProperty.call(body, 'profile') ? { profileId: (body as Record<string, unknown>).profile } : {}),
    ...(Object.prototype.hasOwnProperty.call(body, 'environmentVariables')
      ? { environmentVariables: (body as Record<string, unknown>).environmentVariables }
      : {}),
    ...(Object.prototype.hasOwnProperty.call(body, 'proxyViaRelay')
      ? { proxyViaRelay: (body as Record<string, unknown>).proxyViaRelay }
      : {}),
  };
  for (const key of [
    'displayText', 'profileId', 'smartProfileId', 'environmentVariables', 'profileEnvFallback', 'proxyViaRelay', 'maxMode',
    'sandboxIsolation', 'sentFrom', 'failureResolution',
  ]) {
    if (Object.prototype.hasOwnProperty.call(metadataSource, key)) {
      const value = metadataSource[key];
      if (value !== undefined) meta[key] = value;
    }
  }
  const localKey = typeof body.id === 'string' && body.id.length > 0 ? body.id : randomUUID();
  return {
    role: 'user',
    content,
    localKey,
    ...(Object.keys(meta).length > 0 ? { meta: meta as MessageMeta } : {}),
  };
}

function questionAnswerFromBody(input: unknown): { questionId: string; answers: Record<string, string[]> } | null {
  const body = asRecord(input);
  if (!body) return null;
  const questionId = typeof body.questionId === 'string' && body.questionId.length > 0
    ? body.questionId
    : typeof body.id === 'string' && body.id.length > 0
      ? body.id
      : null;
  const rawAnswers = asRecord(body.answers);
  if (!questionId || !rawAnswers) return null;
  const answers: Record<string, string[]> = {};
  for (const [key, raw] of Object.entries(rawAnswers)) {
    if (Array.isArray(raw)) {
      const values = raw.filter((entry): entry is string => typeof entry === 'string');
      if (values.length > 0) answers[key] = values;
    } else if (typeof raw === 'string' && raw.length > 0) {
      answers[key] = [raw];
    }
  }
  return { questionId, answers };
}

function draftFromBody(input: unknown): { draft: AgentWireDraftValue | null; updatedAt?: number } | null {
  const body = asRecord(input);
  if (!body || !Object.prototype.hasOwnProperty.call(body, 'draft')) return null;
  let draft: AgentWireDraftValue | null = null;
  if (body.draft !== null) {
    const parsed = agentWireDraftValueSchema.safeParse(body.draft);
    if (!parsed.success) return null;
    draft = parsed.data;
  }
  const updatedAt = typeof body.updatedAt === 'number' && Number.isFinite(body.updatedAt)
    ? Math.floor(body.updatedAt)
    : undefined;
  return { draft, ...(updatedAt !== undefined ? { updatedAt } : {}) };
}

function retryMessageId(request: { messageId?: unknown }): string | null {
  return typeof request.messageId === 'string' && request.messageId.length > 0
    ? request.messageId
    : null;
}

function enrichRunPresentations(run: AgentWireRun): AgentWireRun {
  if (!run.messages) return run;
  return {
    ...run,
    messages: run.messages.map((message) => ({
      ...message,
      content: message.content.map((block) => {
        if (block.type !== 'tool_call' || block.presentation) return block;
        const presentation = presentationForToolCall({
          name: block.name,
          args: block.arguments,
          result: block.result,
          status: block.status,
        });
        return presentation ? { ...block, presentation } as typeof block : block;
      }),
    })),
  };
}

function stripToolData(run: AgentWireRun): AgentWireRun {
  if (!run.messages) return run;
  return {
    ...run,
    messages: run.messages.map((message) => ({
      ...message,
      content: message.content.map((block) => {
        if (block.type !== 'tool_call' || !('result' in block)) return block;
        const { result: _result, ...rest } = block as typeof block & { result?: unknown };
        return rest as typeof block;
      }),
    })),
  };
}

/** Read and decrypt the legacy session log as the projection input for the Agent API. */
export async function readLegacyAgentProjectionEntries(options: {
  tag: string;
  site: string | undefined;
  encryptionKey: Uint8Array;
  encryptionVariant: 'legacy' | 'dataKey';
  subagent?: string;
  maxPages?: number;
}): Promise<LegacySessionProjectionEntry[]> {
  const entries: SessionLogEntry[] = [];
  let before: string | undefined;
  const maxPages = options.maxPages ?? 64;
  for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
    // Filter the thread inside the log reader so entries from a busy sub-agent do not consume
    // this page budget and evict earlier main-thread turns from the projected history.
    const page = readSessionLogPage({
      tag: options.tag,
      site: options.site,
      before,
      maxEntries: 5_000,
      maxBytes: 16 * 1024 * 1024,
      ...(options.subagent !== undefined
        ? { subagent: options.subagent }
        : { mainThread: true }),
    });
    if (page.entries.length > 0) entries.unshift(...page.entries);
    if (!page.hasOlder) break;
    if (page.older === before) break;
    before = page.older;
  }
  const collapsed = collapseSessionLogEntries(entries);
  const projected: LegacySessionProjectionEntry[] = [];
  for (const entry of collapsed) {
    try {
      const body = decrypt(options.encryptionKey, options.encryptionVariant, decodeBase64(entry.c));
      if (body && typeof body === 'object') {
        projected.push({
          id: entry.id,
          localId: entry.localId,
          at: entry.at,
          ...(entry.subagent !== undefined ? { subagent: entry.subagent } : {}),
          body,
        });
      }
    } catch {
      // A single unreadable old entry must not hide the rest of the history.
    }
  }
  return projected;
}

/**
 * The in-process Happy Harness side of the Agent API. It serves the daemon's \
 * `/v0/agents/:id/*` routes over the daemon↔session socket, keeping ownership of
 * the session encryption key, live agent state, and message delivery inside the
 * Happy Harness process.
 */
export class HappyHarnessAgentApi {
  private readonly now: () => number;
  private readonly createdAt: number;
  private versionCounter = 0;
  private readonly agentVersions = new Map<string, string>();
  private readonly agentOverrides = new Map<string, Record<string, unknown>>();

  constructor(private readonly options: HappyHarnessAgentApiOptions) {
    this.now = options.now ?? Date.now;
    this.createdAt = options.getCreatedAt?.() ?? this.now();
  }

  private mainSessionId(): string {
    return typeof this.options.sessionId === 'function'
      ? this.options.sessionId()
      : this.options.sessionId;
  }

  private versionFor(agentId: string, updatedAt: number): string {
    const existing = this.agentVersions.get(agentId);
    if (existing !== undefined) return existing;
    const initial = `${String(updatedAt).padStart(13, '0')}-0000`;
    this.agentVersions.set(agentId, initial);
    return initial;
  }

  private bumpAgentVersion(agentId: string): { previousVersion: string; version: string } {
    const at = this.now();
    const previousVersion = this.versionFor(agentId, at);
    const version = `${String(at).padStart(13, '0')}-${String(++this.versionCounter).padStart(4, '0')}`;
    this.agentVersions.set(agentId, version);
    return { previousVersion, version };
  }

  private presentAgent(base: AgentWireAgent, isChild: boolean): AgentWireAgent {
    const override = this.agentOverrides.get(base.id) ?? {};
    const merged = { ...base, ...override } as AgentWireAgent;
    const updatedAt = typeof merged.updatedAt === 'number' ? merged.updatedAt : this.now();
    const version = this.versionFor(base.id, updatedAt);
    const processes = this.options.getProcesses?.(base.id) ?? [];
    const rawSubagents = isChild ? [] : (this.options.getSubagents?.() ?? []);
    const runningSubagents = isChild
      ? 0
      : rawSubagents.filter((candidate) => (
        candidate.status === 'working'
        || candidate.status === 'running'
        || this.options.isWorking(candidate.id) === true
      )).length;
    return {
      ...merged,
      archivedAt: merged.archivedAt === undefined ? null : merged.archivedAt,
      createdAt: typeof merged.createdAt === 'number'
        ? merged.createdAt
        : (isChild ? updatedAt : this.createdAt),
      lastCursor: typeof merged.lastCursor === 'string' ? merged.lastCursor : '',
      orderKey: merged.orderKey === undefined
        ? (isChild ? null : this.mainSessionId())
        : merged.orderKey,
      processes: merged.processes === undefined
        ? { running: processes.filter((process) => process.status === 'running').length }
        : merged.processes,
      subagents: merged.subagents === undefined
        ? { running: runningSubagents, total: isChild ? 0 : rawSubagents.length }
        : merged.subagents,
      title: merged.title === undefined ? null : merged.title,
      titleStatus: merged.titleStatus === 'ready' || merged.titleStatus === 'idle'
        ? merged.titleStatus
        : (merged.title ? 'ready' : 'idle'),
      unread: merged.unread === undefined ? null : merged.unread,
      updatedAt,
      version,
    };
  }

  private agentSnapshot(subagentId?: string): AgentWireAgent | null {
    const now = this.now();
    const questions = this.options.getQuestions?.(subagentId) ?? [];
    if (subagentId) {
      const child = this.options.getSubagents?.().find((candidate) => candidate.id === subagentId);
      if (!child) return null;
      return this.presentAgent({
        ...child,
        parentAgentId: child.parentAgentId ?? this.mainSessionId(),
        canSendMessages: child.canSendMessages ?? true,
        pendingQuestionId: questions[0]?.id ?? null,
        status: this.options.isWorking(subagentId) ? 'working' : (child.status ?? 'idle'),
        updatedAt: child.updatedAt ?? now,
      }, true);
    }
    return this.presentAgent({
      id: this.mainSessionId(),
      workspaceId: this.options.workspaceId,
      parentAgentId: null,
      title: this.options.getTitle?.() ?? null,
      status: this.options.isWorking() ? 'working' : 'idle',
      pendingQuestionId: questions[0]?.id ?? null,
      canSendMessages: true,
      updatedAt: now,
    }, false);
  }

  private agentResponse(subagentId?: string): {
    agent: AgentWireAgent;
    slashCommands: AgentWireSlashCommand[];
    profiles: [];
  } | null {
    const agent = this.agentSnapshot(subagentId);
    if (!agent) return null;
    return {
      agent,
      slashCommands: subagentId ? [] : (this.options.getSlashCommands?.() ?? []),
      profiles: [],
    };
  }

  private mutateAgent(
    subagentId: string | undefined,
    changes: Record<string, unknown>,
    mutationId?: string,
  ): ReturnType<HappyHarnessAgentApi['agentResponse']> {
    const agentId = subagentId ?? this.mainSessionId();
    const before = this.agentSnapshot(subagentId);
    if (!before) return null;
    const updatedAt = this.now();
    const previous = this.agentOverrides.get(agentId) ?? {};
    this.agentOverrides.set(agentId, { ...previous, ...changes, updatedAt });
    const { previousVersion, version } = this.bumpAgentVersion(agentId);
    this.options.onAgentUpdated?.(agentId, { ...changes, updatedAt }, {
      previousVersion,
      version,
      ...(mutationId !== undefined ? { mutationId } : {}),
    });
    return this.agentResponse(subagentId);
  }

  private nextOrderKey(
    subagentId: string | undefined,
    afterId: string | null,
    field: 'orderKey' | 'subtaskOrderKey',
  ): string {
    const targetId = subagentId ?? this.mainSessionId();
    const rawChildren = this.options.getSubagents?.() ?? [];
    const agents = subagentId
      ? rawChildren.map((child) => this.presentAgent(child, true))
      : [this.agentSnapshot()].filter((agent): agent is AgentWireAgent => agent !== null);
    const keyOf = (agentId: string): string | null => {
      const override = this.agentOverrides.get(agentId)?.[field];
      if (decimalOrNull(override) !== null) return decimalOrNull(override);
      const agent = agents.find((candidate) => candidate.id === agentId);
      return agent ? decimalOrNull(agent[field]) : null;
    };
    if (afterId === null) {
      const firstKey = agents
        .filter((agent) => agent.id !== targetId)
        .map((agent) => decimalOrNull(agent[field]))
        .filter((key): key is string => key !== null)
        .sort()[0] ?? null;
      return orderKeyBefore(firstKey);
    }
    const afterKey = keyOf(afterId);
    if (afterKey === null) return orderKeyDecimalBetween(null, null);
    const nextKey = agents
      .filter((agent) => agent.id !== targetId && agent.id !== afterId)
      .map((agent) => decimalOrNull(agent[field]))
      .filter((key): key is string => key !== null && key > afterKey)
      .sort()[0] ?? null;
    return orderKeyDecimalBetween(afterKey, nextKey);
  }

  async handle(request: AgentApiRequest): Promise<AgentApiResponse> {
    switch (request.op) {
      case 'bootstrap': {
        const result = this.bootstrap(request.subagent);
        return result
          ? { ok: true, result }
          : { ok: false, error: 'subagent not found', reason: 'absent' };
      }
      case 'messages':
        return { ok: true, result: await this.messages(request) };
      case 'getAgent': {
        const response = this.agentResponse(request.subagent);
        return response
          ? { ok: true, result: response }
          : { ok: false, error: 'subagent not found', reason: 'absent' };
      }
      case 'readAgent': {
        const parsed = mutationIdFromBody(request.body);
        if (!parsed.ok) return { ok: false, error: 'mutationId must be a string', reason: 'invalid' };
        const response = this.mutateAgent(request.subagent, { unread: null }, parsed.mutationId);
        return response
          ? { ok: true, result: response }
          : { ok: false, error: 'subagent not found', reason: 'absent' };
      }
      case 'archiveAgent': {
        const parsed = mutationIdFromBody(request.body);
        if (!parsed.ok) return { ok: false, error: 'mutationId must be a string', reason: 'invalid' };
        if (!this.agentSnapshot(request.subagent)) {
          return { ok: false, error: 'subagent not found', reason: 'absent' };
        }
        const response = this.mutateAgent(
          request.subagent,
          { archivedAt: this.now() },
          parsed.mutationId,
        );
        await Promise.resolve(this.options.abort(request.subagent)).catch(() => undefined);
        return response
          ? { ok: true, result: response }
          : { ok: false, error: 'subagent not found', reason: 'absent' };
      }
      case 'unarchiveAgent': {
        const parsed = mutationIdFromBody(request.body);
        if (!parsed.ok) return { ok: false, error: 'mutationId must be a string', reason: 'invalid' };
        const response = this.mutateAgent(request.subagent, { archivedAt: null }, parsed.mutationId);
        return response
          ? { ok: true, result: response }
          : { ok: false, error: 'subagent not found', reason: 'absent' };
      }
      case 'reorderAgent':
      case 'reorderSubtask': {
        const parsed = reorderRequestFromBody(request.body);
        if (!parsed.ok) {
          return { ok: false, error: 'afterId must be a string or null', reason: 'invalid' };
        }
        if (!this.agentSnapshot(request.subagent)) {
          return { ok: false, error: 'subagent not found', reason: 'absent' };
        }
        const field = request.op === 'reorderSubtask' ? 'subtaskOrderKey' : 'orderKey';
        const orderKey = this.nextOrderKey(request.subagent, parsed.afterId, field);
        const response = this.mutateAgent(
          request.subagent,
          { [field]: orderKey },
          parsed.mutationId,
        );
        return response
          ? { ok: true, result: response }
          : { ok: false, error: 'subagent not found', reason: 'absent' };
      }
      case 'getActivity': {
        if (request.subagent && !this.agentSnapshot(request.subagent)) {
          return { ok: false, error: 'subagent not found', reason: 'absent' };
        }
        const rawSubagents = this.options.getSubagents?.() ?? [];
        const subagents = (request.subagent
          ? rawSubagents.filter((child) => child.parentAgentId === request.subagent)
          : rawSubagents)
          .map((child) => this.presentAgent(child, true))
          .sort((left, right) => (right.updatedAt ?? 0) - (left.updatedAt ?? 0));
        const processes = [...(this.options.getProcesses?.(request.subagent) ?? [])]
          .sort((left, right) => right.startedAt - left.startedAt);
        return { ok: true, result: { subagents, processes } };
      }
      case 'getUsage': {
        if (request.subagent && !this.agentSnapshot(request.subagent)) {
          return { ok: false, error: 'subagent not found', reason: 'absent' };
        }
        return {
          ok: true,
          result: {
            context: this.options.getContext?.(request.subagent) ?? null,
            usage: {},
          },
        };
      }
      case 'stopProcess': {
        if (!this.agentSnapshot(request.subagent)) {
          return { ok: false, error: 'subagent not found', reason: 'absent' };
        }
        if (!this.options.stopProcess) {
          return { ok: false, error: 'process stopping is unavailable', reason: 'error' };
        }
        try {
          const process = await this.options.stopProcess(request.processId, request.subagent);
          return { ok: true, result: { process } };
        } catch (error) {
          const text = error instanceof Error ? error.message : String(error);
          return {
            ok: false,
            error: text,
            reason: /not found|unknown process|no such process/i.test(text) ? 'absent' : 'error',
          };
        }
      }
      case 'patchConfig':
        try {
          if (!this.options.patchConfig) throw new Error('configuration is unavailable');
          return { ok: true, result: await this.options.patchConfig(request.body) };
        } catch (error) {
          const text = error instanceof Error ? error.message : String(error);
          const reason = (error as { reason?: unknown } | null)?.reason;
          return {
            ok: false,
            error: text,
            reason: reason === 'invalid' ? 'invalid' : reason === 'conflict' ? 'conflict' : 'error',
          };
        }
      case 'send': {
        const body = asRecord(request.body);
        const message = userMessageFromSendBody(request.body);
        if (!message) {
          return { ok: false, error: 'send requires text or content blocks', reason: 'invalid' };
        }
        const delivery = body?.delivery === 'steer' ? 'steer' as const : 'queue' as const;
        const rawMode = asRecord(body?.mode);
        const mode: AgentWireMode | null = rawMode && typeof rawMode.providerId === 'string' && typeof rawMode.modelId === 'string'
          && typeof rawMode.effort === 'string'
          && (rawMode.permissionMode === 'read_only' || rawMode.permissionMode === 'workspace_write'
            || rawMode.permissionMode === 'auto' || rawMode.permissionMode === 'full_access')
          ? {
              providerId: rawMode.providerId,
              modelId: rawMode.modelId,
              effort: rawMode.effort,
              serviceTier: typeof rawMode.serviceTier === 'string' ? rawMode.serviceTier : null,
              permissionMode: rawMode.permissionMode as AgentWireMode['permissionMode'],
            }
          : null;
        try {
          const delivered = request.subagent
            ? await (() => {
                if (!this.options.deliverSubagentMessage) {
                  throw new Error('sub-agent messaging is unavailable');
                }
                return this.options.deliverSubagentMessage(request.subagent, message, { delivery, mode });
              })()
            : await this.options.deliverUserMessage(message, { delivery, mode });
          const resultMessage = delivered
            ?? agentWireUserMessageFromUserMessage(message, {
              id: message.localKey,
              createdAt: this.now(),
              delivery,
              mode,
            });
          return { ok: true, result: { message: resultMessage } };
        } catch (error) {
          const text = error instanceof Error ? error.message : String(error);
          const reason = /not found|no such sub-?agent/i.test(text)
            ? 'absent'
            : /^(Unknown provider|Provider "|Smart Profile ")/.test(text)
              ? 'invalid'
              : 'error';
          return {
            ok: false,
            error: text,
            reason,
          };
        }
      }
      case 'answerQuestion': {
        const parsed = questionAnswerFromBody(request.body);
        if (!parsed) {
          return { ok: false, error: 'answerQuestion requires questionId and answers', reason: 'invalid' };
        }
        if (!this.options.answerQuestion) {
          return { ok: false, error: 'question answering is unavailable', reason: 'error' };
        }
        try {
          const question = request.subagent !== undefined
            ? await this.options.answerQuestion(parsed.questionId, parsed.answers, request.subagent)
            : await this.options.answerQuestion(parsed.questionId, parsed.answers);
          return { ok: true, result: { question } };
        } catch (error) {
          const message = error instanceof Error ? error.message : String(error);
          return {
            ok: false,
            error: message,
            reason: /not found|already resolved/i.test(message) ? 'absent' : 'error',
          };
        }
      }
      case 'abort':
        try {
          await this.options.abort(request.subagent);
          return { ok: true, result: {} };
        } catch (error) {
          const text = error instanceof Error ? error.message : String(error);
          return {
            ok: false,
            error: text,
            reason: /not found|no such sub-?agent/i.test(text) ? 'absent' : 'error',
          };
        }
      case 'getDraft':
        return { ok: true, result: { draft: this.options.getDraft?.() ?? null } };
      case 'saveDraft': {
        const parsed = draftFromBody(request.body);
        if (!parsed) {
          return { ok: false, error: 'draft requires a draft value or null', reason: 'invalid' };
        }
        if (!this.options.saveDraft) {
          return { ok: false, error: 'draft saving is unavailable', reason: 'error' };
        }
        try {
          const draft = await this.options.saveDraft(parsed.draft, parsed.updatedAt);
          return { ok: true, result: { draft } };
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error), reason: 'error' };
        }
      }
      case 'getMode':
        return { ok: true, result: { mode: this.options.getMode(request.subagent) } };
      case 'getPendingQuestion': {
        const questions = this.options.getQuestions?.(request.subagent) ?? [];
        return { ok: true, result: { question: questions[0] ?? null } };
      }
      case 'retryFailedTurn': {
        const messageId = retryMessageId(request);
        if (!messageId) return { ok: false, error: 'messageId is required', reason: 'invalid' };
        if (!this.options.retryFailedTurn) {
          return { ok: false, error: 'retry is unavailable', reason: 'error' };
        }
        try {
          await this.options.retryFailedTurn(messageId, request.subagent);
          return { ok: true, result: {} };
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error), reason: 'error' };
        }
      }
      case 'switchAndContinue': {
        const messageId = retryMessageId(request);
        if (!messageId) return { ok: false, error: 'messageId is required', reason: 'invalid' };
        if (!this.options.switchAndContinue) {
          return { ok: false, error: 'model switch is unavailable', reason: 'error' };
        }
        const body = asRecord(request.body);
        const providerId = typeof body?.providerId === 'string' ? body.providerId : '';
        const modelId = typeof body?.modelId === 'string' ? body.modelId : '';
        const mutation = mutationIdFromBody(body);
        if (!mutation.ok) {
          return { ok: false, error: 'mutationId must be a string', reason: 'invalid' };
        }
        if (providerId.length > 0 && providerId !== 'happy'
          && !(this.options.capabilities ?? []).includes('route-switch')) {
          return { ok: false, error: 'provider switching is unavailable', reason: 'unsupported' };
        }
        try {
          const modelLabel = typeof body?.model === 'string' && body.model.length > 0 ? body.model : undefined;
          if (mutation.mutationId !== undefined) {
            await this.options.switchAndContinue(messageId, providerId, modelId, request.subagent, modelLabel, mutation.mutationId);
          } else {
            await this.options.switchAndContinue(messageId, providerId, modelId, request.subagent, modelLabel);
          }
          return { ok: true, result: {} };
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error), reason: 'error' };
        }
      }
      case 'config':
        try {
          if (!this.options.getConfig) throw new Error('configuration is unavailable');
          return { ok: true, result: this.options.getConfig() };
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error), reason: 'error' };
        }
      case 'compact':
        try {
          if (!this.options.compact) throw new Error('compaction is unavailable');
          const compacted = await this.options.compact(request.subagent);
          if (!compacted) throw new Error('compaction did not produce a running message');
          const snapshot = this.bootstrap(request.subagent);
          if (!snapshot) return { ok: false, error: 'subagent not found', reason: 'absent' };
          return {
            ok: true,
            result: {
              agent: snapshot.agent,
              profiles: [],
              run: compacted.run,
              message: compacted.message,
              slashCommands: this.options.getSlashCommands?.(request.subagent) ?? snapshot.slashCommands,
            },
          };
        } catch (error) {
          const text = error instanceof Error ? error.message : String(error);
          return { ok: false, error: text, reason: /timed out/i.test(text) ? 'timeout' : 'error' };
        }
      case 'invokeSlashCommand':
        return await this.invokeSlashCommand(request);
      default:
        return { ok: false, error: 'unknown agent api operation', reason: 'invalid' };
    }
  }

  private async invokeSlashCommand(
    request: Extract<AgentApiRequest, { op: 'invokeSlashCommand' }>,
  ): Promise<AgentApiResponse> {
    const name = request.name.trim();
    const body = asRecord(request.body);
    if (!body) {
      return { ok: false, error: 'slash command invocation requires a JSON object', reason: 'invalid' };
    }
    const mode = parseAgentWireMode(body.mode);
    if (!mode) {
      return { ok: false, error: 'slash command invocation requires a valid mode', reason: 'invalid' };
    }
    if (body.mutationId !== undefined && typeof body.mutationId !== 'string') {
      return { ok: false, error: 'mutationId must be a string', reason: 'invalid' };
    }
    let args: string | undefined;
    if (Object.prototype.hasOwnProperty.call(body, 'arguments')) {
      if (typeof body.arguments !== 'string') {
        return { ok: false, error: 'arguments must be a string', reason: 'invalid' };
      }
      if (body.arguments.length > MAX_SLASH_COMMAND_ARGUMENTS_LENGTH) {
        return { ok: false, error: 'arguments are too long', reason: 'invalid' };
      }
      args = body.arguments;
    }
    const commands = this.options.getSlashCommands?.(request.subagent) ?? [];
    const command = commands.find((candidate) => candidate.name === name);
    if (!command) {
      return { ok: false, error: `Unknown slash command "${name}".`, reason: 'absent' };
    }
    if (!command.hasArguments && args !== undefined) {
      return { ok: false, error: `The /${name} command does not accept arguments.`, reason: 'invalid' };
    }
    try {
      if (command.kind === 'compaction') {
        if (this.options.startCompaction) {
          await this.options.startCompaction(request.subagent);
        } else if (this.options.compact) {
          await this.options.compact(request.subagent);
        } else {
          throw new Error('compaction is unavailable');
        }
      } else {
        const trimmedArgs = args?.trim();
        const text = trimmedArgs ? `/${command.name} ${trimmedArgs}` : `/${command.name}`;
        const meta: MessageMeta & { [key: string]: unknown } = {
          providerId: mode.providerId,
          model: mode.modelId,
          effort: mode.effort,
          ...(mode.serviceTier !== null ? { serviceTier: mode.serviceTier } : {}),
        };
        const permissionMode = appPermissionMode(mode.permissionMode);
        if (permissionMode) meta.permissionMode = permissionMode;
        const content: UserMessage['content'] = command.kind === 'skill'
          ? {
              type: 'content',
              blocks: [
                { type: 'text', text },
                { type: 'tool_call_request', name: 'read_skill', arguments: { name: command.name } },
              ],
            }
          : { type: 'text', text };
        const message: UserMessage = {
          role: 'user',
          content,
          localKey: randomUUID(),
          ...(Object.keys(meta).length > 0 ? { meta: meta as MessageMeta } : {}),
        };
        if (request.subagent) {
          if (!this.options.deliverSubagentMessage) throw new Error('sub-agent messaging is unavailable');
          await this.options.deliverSubagentMessage(request.subagent, message, { delivery: 'queue', mode });
        } else {
          await this.options.deliverUserMessage(message, { delivery: 'queue', mode });
        }
      }
      const snapshot = this.bootstrap(request.subagent);
      if (!snapshot) {
        return { ok: false, error: 'subagent not found', reason: 'absent' };
      }
      return {
        ok: true,
        result: {
          agent: snapshot.agent,
          profiles: [],
          slashCommands: this.options.getSlashCommands?.(request.subagent) ?? commands,
          command,
        },
      };
    } catch (error) {
      const text = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        error: text,
        reason: /busy|already running|in progress|concurrent/i.test(text)
          ? 'conflict'
          : /not found|no such sub-?agent/i.test(text)
            ? 'absent'
            : 'error',
      };
    }
  }

  private bootstrap(subagentId?: string): AgentWireBootstrap | null {
    const questions = this.options.getQuestions?.(subagentId) ?? [];
    const agent = this.agentSnapshot(subagentId);
    if (!agent) return null;
    const subagents = subagentId
      ? []
      : (this.options.getSubagents?.() ?? []).map((child) => this.presentAgent(child, true));
    const result = {
      agent,
      mode: this.options.getMode(subagentId),
      draft: subagentId ? null : (this.options.getDraft?.() ?? null),
      pending: [],
      subagents,
      context: this.options.getContext?.(subagentId) ?? null,
      slashCommands: subagentId ? [] : (this.options.getSlashCommands?.() ?? []),
      questions,
      profiles: [],
    };
    return result;
  }

  private async messages(request: Extract<AgentApiRequest, { op: 'messages' }>): Promise<AgentWireMessagesResponse> {
    const entries = await this.options.readEntries(request.subagent);
    let runs = projectLegacySessionToAgentWire(entries, request.subagent ? { subagent: request.subagent } : {});
    if (request.after) {
      const index = runs.findIndex((run) => run.id === request.after);
      if (index !== -1) runs = runs.slice(index + 1);
    }
    if (request.before) {
      const index = runs.findIndex((run) => run.id === request.before);
      if (index !== -1) runs = runs.slice(0, index);
    }
    let hasMore = false;
    if (request.limit !== undefined && request.limit > 0) {
      const limit = Math.min(request.limit, 500);
      if (runs.length > limit) {
        hasMore = true;
        // `after` walks forward from a cursor, while the initial/older page returns the newest
        // slice. This keeps the common "load latest history" call bounded.
        runs = request.after ? runs.slice(0, limit) : runs.slice(-limit);
      }
    }
    runs = runs.map((run) => enrichRunPresentations(run));
    if (request.omitToolData) {
      runs = runs.map((run) => stripToolData(run));
    }
    return { runs, hasMore };
  }
}
