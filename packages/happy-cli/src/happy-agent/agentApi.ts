import { randomUUID } from 'node:crypto';
import {
  projectLegacySessionToAgentWire,
  type AgentWireAgent,
  type AgentWireBootstrap,
  type AgentWireContextUsage,
  type AgentWireMessagesResponse,
  type AgentWireMode,
  type AgentWireQuestion,
  type AgentWireRun,
  type AgentWireSlashCommand,
  type LegacySessionProjectionEntry,
} from '@slopus/happy-wire';
import { collapseSessionLogEntries, readSessionLogPage, type SessionLogEntry } from '@/api/sessionLog';
import { decodeBase64, decrypt } from '@/api/encryption';
import type { MessageMeta, UserMessage } from '@/api/types';
import type { AgentApiRequest, AgentApiResponse } from '@/daemon/agentApiTypes';

export type HappyHarnessAgentApiOptions = {
  sessionId: string;
  workspaceId: string;
  getTitle?: () => string | null;
  getMode: () => AgentWireMode;
  isWorking: () => boolean;
  getSubagents?: () => AgentWireAgent[];
  getContext?: () => AgentWireContextUsage | null;
  getSlashCommands?: () => AgentWireSlashCommand[];
  getQuestions?: () => AgentWireQuestion[];
  answerQuestion?: (questionId: string, answers: Record<string, string[]>) => Promise<AgentWireQuestion>;
  readEntries: (subagent?: string) => Promise<LegacySessionProjectionEntry[]>;
  deliverUserMessage: (message: UserMessage) => Promise<void>;
  abort: () => Promise<void>;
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

function userMessageFromSendBody(input: unknown): UserMessage | null {
  const body = asRecord(input) as SendBody | null;
  if (!body) return null;
  const text = typeof body.text === 'string' ? body.text : '';
  const fileBlocks: Extract<UserMessage['content'], { type: 'content' }>['blocks'] = [];
  const textParts: string[] = [];
  if (Array.isArray(body.content)) {
    body.content.forEach((raw, index) => {
      const block = asRecord(raw);
      if (!block) return;
      if (block.type === 'text' && typeof block.text === 'string') {
        textParts.push(block.text);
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
  if (fileBlocks.length === 0 && combinedText.length === 0) return null;

  const content: UserMessage['content'] = fileBlocks.length === 0
    ? { type: 'text', text: combinedText }
    : {
        type: 'content',
        blocks: [
          ...(combinedText.length > 0 ? [{ type: 'text' as const, text: combinedText }] : []),
          ...fileBlocks,
        ],
      };
  const mode = asRecord(body.mode);
  const meta: MessageMeta & { steering?: boolean } = {};
  if (mode) {
    if (typeof mode.modelId === 'string') meta.model = mode.modelId;
    if (typeof mode.effort === 'string') meta.effort = mode.effort;
    const permissionMode = appPermissionMode(mode.permissionMode);
    if (permissionMode) meta.permissionMode = permissionMode;
  }
  if (body.delivery === 'steer') meta.steering = true;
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
  const maxPages = options.maxPages ?? 20;
  for (let pageIndex = 0; pageIndex < maxPages; pageIndex += 1) {
    const page = readSessionLogPage({
      tag: options.tag,
      site: options.site,
      before,
      maxEntries: 500,
    });
    if (page.entries.length === 0) break;
    entries.unshift(...page.entries);
    if (!page.hasOlder) break;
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

  constructor(private readonly options: HappyHarnessAgentApiOptions) {
    this.now = options.now ?? Date.now;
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
      case 'send': {
        const message = userMessageFromSendBody(request.body);
        if (!message) {
          return { ok: false, error: 'send requires text or content blocks', reason: 'invalid' };
        }
        try {
          await this.options.deliverUserMessage(message);
          return { ok: true, result: {} };
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error), reason: 'error' };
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
          const question = await this.options.answerQuestion(parsed.questionId, parsed.answers);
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
          await this.options.abort();
          return { ok: true, result: {} };
        } catch (error) {
          return { ok: false, error: error instanceof Error ? error.message : String(error), reason: 'error' };
        }
      default:
        return { ok: false, error: 'unknown agent api operation', reason: 'invalid' };
    }
  }

  private bootstrap(subagentId?: string): AgentWireBootstrap | null {
    const now = this.now();
    const questions = subagentId ? [] : (this.options.getQuestions?.() ?? []);
    let agent: AgentWireAgent;
    if (subagentId) {
      const child = this.options.getSubagents?.().find((candidate) => candidate.id === subagentId);
      if (!child) return null;
      agent = {
        ...child,
        parentAgentId: child.parentAgentId ?? this.options.sessionId,
        canSendMessages: false,
        pendingQuestionId: null,
        updatedAt: child.updatedAt ?? now,
      };
    } else {
      agent = {
        id: this.options.sessionId,
        workspaceId: this.options.workspaceId,
        parentAgentId: null,
        title: this.options.getTitle?.() ?? null,
        status: this.options.isWorking() ? 'working' : 'idle',
        pendingQuestionId: questions[0]?.id ?? null,
        canSendMessages: true,
        updatedAt: now,
      };
    }
    return {
      agent,
      mode: this.options.getMode(),
      draft: null,
      pending: [],
      subagents: subagentId ? [] : (this.options.getSubagents?.() ?? []),
      context: this.options.getContext?.() ?? null,
      slashCommands: subagentId ? [] : (this.options.getSlashCommands?.() ?? []),
      questions,
    };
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
    if (request.omitToolData) {
      runs = runs.map((run) => stripToolData(run));
    }
    return { runs, hasMore };
  }
}
