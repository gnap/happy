import type { A2AInboxMessage, A2AInboxState } from '@/api/types';
import { pruneA2AInboxState, resolveA2AInboxRetentionSettings } from './inboxRetention';
import { isFullA2AInboxState, isServerA2AInboxSnapshot } from './inboxServer';

export { pruneA2AInboxState, resolveA2AInboxRetentionSettings } from './inboxRetention';
export {
  pruneA2AInboxSnapshots,
  resolveA2AInboxSnapshotRetention,
  writeA2AInboxSnapshot,
} from './inboxSnapshot';
export { loadLocalA2AInbox, localA2AInboxPath, saveLocalA2AInbox } from './inboxPersistence';
export {
  extractLegacyInboxFromAgentState,
  isFullA2AInboxState,
  isServerA2AInboxSnapshot,
  toServerA2AInboxSnapshot,
} from './inboxServer';

function cloneMessage(message: A2AInboxMessage): A2AInboxMessage {
  return { ...message };
}

export function cloneA2AInboxState(inbox: A2AInboxState | null | undefined): A2AInboxState {
  return {
    messages: Array.isArray(inbox?.messages) ? inbox!.messages.map(cloneMessage) : [],
    consumedTriggerIds: inbox?.consumedTriggerIds?.slice(),
  };
}

export function upsertA2AInboxMessage(
  inbox: A2AInboxState | null | undefined,
  message: A2AInboxMessage,
): A2AInboxState {
  const next = cloneA2AInboxState(inbox);
  const existingIndex = next.messages.findIndex((item) => item.id === message.id);
  if (existingIndex === -1) {
    next.messages.push({
      ...cloneMessage(message),
      readAt: message.readAt ?? null,
    });
    return pruneA2AInboxState(next);
  }

  const existing = next.messages[existingIndex];
  next.messages[existingIndex] = {
    ...existing,
    ...message,
    readAt: existing.readAt != null ? existing.readAt : (message.readAt ?? null),
  };
  return pruneA2AInboxState(next);
}

export function mergeA2AInboxState(
  current: A2AInboxState | null | undefined,
  incoming: A2AInboxState | null | undefined,
): A2AInboxState {
  const next = cloneA2AInboxState(current);
  for (const message of cloneA2AInboxState(incoming).messages) {
    const existingIndex = next.messages.findIndex((item) => item.id === message.id);
    if (existingIndex === -1) {
      next.messages.push({
        ...cloneMessage(message),
        readAt: message.readAt ?? null,
      });
      continue;
    }

    const existing = next.messages[existingIndex];
    next.messages[existingIndex] = {
      ...existing,
      ...message,
      // Keep local unread rows unread even if server agentState has readAt set.
      readAt: existing.readAt != null ? existing.readAt : null,
    };
  }
  return next;
}

export function markA2AInboxMessageRead(
  inbox: A2AInboxState | null | undefined,
  id: string,
  readAt: number = Date.now(),
): A2AInboxState {
  const next = cloneA2AInboxState(inbox);
  const existing = next.messages.find((item) => item.id === id);
  if (!existing) {
    return next;
  }

  existing.readAt = existing.readAt ?? readAt;
  const settings = resolveA2AInboxRetentionSettings();
  return pruneA2AInboxState(next, settings.dropReadOnMark ? { removeAllRead: true } : undefined);
}

export function markA2AInboxMessagesRead(
  inbox: A2AInboxState | null | undefined,
  ids: string[],
  readAt: number = Date.now(),
): A2AInboxState {
  const next = cloneA2AInboxState(inbox);
  const idsSet = new Set(ids);
  for (const message of next.messages) {
    if (idsSet.has(message.id)) {
      message.readAt = message.readAt ?? readAt;
    }
  }
  const settings = resolveA2AInboxRetentionSettings();
  return pruneA2AInboxState(next, settings.dropReadOnMark ? { removeAllRead: true } : undefined);
}

export function getA2AUnreadCount(inbox: A2AInboxState | null | undefined): number {
  return cloneA2AInboxState(inbox).messages.filter((message) => !message.readAt).length;
}

/** Peek whether the inbox still has messages the model has not consumed via MCP. */
export function hasUnreadA2AInboxMessages(inbox: A2AInboxState | null | undefined): boolean {
  return getA2AUnreadCount(inbox) > 0;
}

/** True when an inbox turn may end successfully (all messages marked read / dropped). */
export function isA2AInboxTurnConsumed(inbox: A2AInboxState | null | undefined): boolean {
  return !hasUnreadA2AInboxMessages(inbox);
}

/** Read unreadCount from server agentState (snapshot or legacy full inbox). */
export function getServerA2AUnreadCount(
  agentState: { a2aInbox?: unknown } | null | undefined,
): number | undefined {
  const raw = agentState?.a2aInbox;
  if (isServerA2AInboxSnapshot(raw)) {
    return raw.unreadCount;
  }
  if (isFullA2AInboxState(raw)) {
    return getA2AUnreadCount(raw);
  }
  return undefined;
}

/**
 * Whether to enqueue an inbox turn.
 * When server unreadCount is still 0 (sync debounce), allow fresh local rows;
 * suppress only ghost rows whose trigger ids were already consumed.
 */
export function shouldScheduleA2AInboxTurn(
  localInbox: A2AInboxState | null | undefined,
  serverUnreadCount: number | undefined,
  options?: { consumedTriggerIds?: ReadonlySet<string> },
): boolean {
  if (!hasUnreadA2AInboxMessages(localInbox)) {
    return false;
  }
  if (serverUnreadCount !== 0) {
    return true;
  }
  const unread = listA2AInboxMessages(localInbox, { unreadOnly: true });
  const consumed = options?.consumedTriggerIds;
  if (!consumed || consumed.size === 0) {
    return unread.length > 0;
  }
  return unread.some((message) => !consumed.has(message.id));
}

export function listA2AInboxMessages(
  inbox: A2AInboxState | null | undefined,
  options?: { unreadOnly?: boolean; limit?: number },
): A2AInboxMessage[] {
  const unreadOnly = options?.unreadOnly === true;
  const limit = typeof options?.limit === 'number' && options.limit > 0 ? Math.floor(options.limit) : undefined;
  const items = cloneA2AInboxState(inbox).messages
    .filter((message) => (unreadOnly ? !message.readAt : true))
    .sort((left, right) => right.createdAt - left.createdAt);
  return limit === undefined ? items : items.slice(0, limit);
}

export function buildA2AInboxNotification(unreadCount: number): string {
  const suffix = unreadCount > 1 ? ` (${unreadCount} unread)` : unreadCount === 1 ? ' (1 unread)' : '';
  return `A2A inbox${suffix}.`;
}

/** Default Task model slug for A2A inbox drain (verified via cursor-agent Task tool). */
export const DEFAULT_A2A_INBOX_TASK_MODEL = 'composer-2.5-fast';

/** Override via CURSOR_A2A_INBOX_TASK_MODEL. */
export function resolveA2AInboxTaskModel(): string {
  const fromEnv = process.env.CURSOR_A2A_INBOX_TASK_MODEL?.trim();
  return fromEnv || DEFAULT_A2A_INBOX_TASK_MODEL;
}

/** Default model alias for Claude Code Agent inbox sub-agent. */
export const DEFAULT_A2A_INBOX_CLAUDE_AGENT_MODEL = 'sonnet';

/** Override via CLAUDE_A2A_INBOX_AGENT_MODEL (accepts "haiku", "sonnet", "opus", or a full model ID). */
export function resolveA2AInboxClaudeAgentModel(): string {
  const fromEnv = process.env.CLAUDE_A2A_INBOX_AGENT_MODEL?.trim();
  return fromEnv || DEFAULT_A2A_INBOX_CLAUDE_AGENT_MODEL;
}

/** Task tool-call args for App display (model slug is always set for inbox turns). */
export function buildA2AInboxTaskToolArgs(args: Record<string, unknown> | undefined): Record<string, unknown> {
  return {
    ...(args ?? {}),
    model: resolveA2AInboxTaskModel(),
  };
}

/** Task tool card title shown in the App (replaces CLI-emitted fake A2A cards). */
export function buildA2AInboxTaskTitle(unreadCount: number): string {
  if (unreadCount <= 0) {
    return 'A2A inbox';
  }
  if (unreadCount === 1) {
    return 'A2A inbox (1 unread)';
  }
  return `A2A inbox (${unreadCount} unread)`;
}

function normalizeInboxPreviewText(text: string): string {
  return text.replace(/\s+/g, ' ').trim().slice(0, 120);
}

export function buildA2AInboxNotificationWithPreview(
  inbox: A2AInboxState | null | undefined,
  maxItems: number = 3,
): string {
  const unreadCount = getA2AUnreadCount(inbox);
  const messages = listA2AInboxMessages(inbox, { unreadOnly: true, limit: maxItems });
  const suffix = unreadCount > 1 ? ` (${unreadCount} unread)` : unreadCount === 1 ? ' (1 unread)' : '';
  const summary = messages.length === 0
    ? ''
    : ` ${messages.map((message, index) => {
        const label = message.title?.trim() || `message ${index + 1}`;
        return `${index + 1}. ${normalizeInboxPreviewText(`${label}: ${message.text}`)}`;
      }).join(' | ')}`;
  return `A2A inbox${suffix}.${summary}`;
}

export function buildA2ATurnPrompt(notification: string, snapshotPath?: string, unreadCount?: number): string {
  const count = typeof unreadCount === 'number' && unreadCount > 0 ? unreadCount : 1;
  const stacked = count > 1;
  const taskTitle = buildA2AInboxTaskTitle(count);
  const taskModel = resolveA2AInboxTaskModel();
  const inboxMcpSteps = [
    'Call Happy MCP list_a2a_messages with unreadOnly=true.',
    'For each unread id: read_a2a_message, then mark_a2a_message_read (or mark_a2a_messages_read in one batch).',
    'Each returned message includes a truncated text preview and a bodyFile absolute path; only when textTruncated is true and you need the full content, read bodyFile with the file tool.',
    'Return only a concise combined summary for the main agent; do not paste full inbox bodies unless asked.',
  ].join(' ');
  const subagentPrompt = stacked
    ? `There are ${count} unread A2A inbox messages. ${inboxMcpSteps}`
    : `There is 1 unread A2A inbox message. ${inboxMcpSteps}`;
  return [
    notification,
    snapshotPath ? `Snapshot (debug only, prefer MCP over file): ${snapshotPath}` : null,
    'This is an A2A inbox turn. Do not read or mark inbox messages yourself in the main agent.',
    'Delegate inbox work to cursor-agent built-in Task subagent(s), not Happy spawn_subagent.',
    `Spawn one Task (or a small parallel batch) with Task tool model exactly "${taskModel}" (required; not auto, not the session model).`,
    `Set the Task description (card title) exactly to: ${taskTitle}`,
    `Task prompt: ${subagentPrompt}`,
    'Output discipline (main agent): before the Task tool call, send no user-visible text — no preamble, plan, status, or reasoning.',
    'After the Task completes, if any inbox message ids were not marked read, call mark_a2a_messages_read for them before your user-visible reply.',
    'Your only user-visible reply is a short introduction of the Task result (one combined summary).',
    'Do not mention inbox turns, MCP, Task delegation, or that you spawned a subagent; do not repeat the Task prompt or raw tool output.',
    'Happy inbox MCP tools (list/read/mark) work during this inbox turn and inside the Task subagent while the Task tool is running.',
    'If Happy MCP inbox tools fail in the Task, read the snapshot JSON file and return message ids; the main agent will mark them read after the Task.',
    'Do not leave unread inbox messages for a later turn.',
  ].filter((line): line is string => line !== null && line.length > 0).join(' ');
}

/** Happy harness inbox turn: native Happy tools read and mark the inbox directly. */
export function buildA2ATurnPromptForHappy(
  notification: string,
  snapshotPath?: string,
  unreadCount?: number,
): string {
  const count = typeof unreadCount === 'number' && unreadCount > 0 ? unreadCount : 1;
  return [
    notification,
    snapshotPath ? `Snapshot (debug only, prefer the inbox tools): ${snapshotPath}` : null,
    'This is an A2A inbox turn. Handle the unread messages with the Happy A2A inbox tools.',
    'Call list_a2a_messages with unreadOnly=true.',
    `There ${count === 1 ? 'is 1 unread message' : `are ${count} unread messages`}.`,
    'For each unread id: call read_a2a_message, then mark_a2a_message_read (or mark_a2a_messages_read in one batch).',
    'Each message includes a truncated preview and a bodyFile path; read bodyFile with read_file only when textTruncated is true and you need the full content.',
    'Return one concise combined summary for the person; do not paste full inbox bodies unless asked.',
    'Do not leave unread inbox messages for a later turn.',
  ].filter((line): line is string => line !== null && line.length > 0).join(' ');
}

/** Claude Code inbox turn: delegate to a claude sub-agent so the main agent's large context
 *  does not bury the inbox notification. The sub-agent runs with a fresh context and handles
 *  all MCP read/mark calls; the main agent only spawns it and surfaces the summary. */
export function buildA2ATurnPromptForClaude(
  notification: string,
  snapshotPath?: string,
  unreadCount?: number,
): string {
  const count = typeof unreadCount === 'number' && unreadCount > 0 ? unreadCount : 1;
  const stacked = count > 1;
  const agentModel = resolveA2AInboxClaudeAgentModel();
  const inboxMcpSteps = [
    'Call mcp__happy__list_a2a_messages with unreadOnly=true.',
    'For each unread id: mcp__happy__read_a2a_message, then mcp__happy__mark_a2a_message_read (or mcp__happy__mark_a2a_messages_read in one batch).',
    'Each returned message includes a truncated text preview and a bodyFile absolute path; only when textTruncated is true and you need the full content, Read bodyFile with the agent file tool.',
    'Return only a concise combined summary; do not paste full inbox bodies unless asked.',
  ].join(' ');
  const subagentPrompt = stacked
    ? `There are ${count} unread A2A inbox messages. ${inboxMcpSteps}`
    : `There is 1 unread A2A inbox message. ${inboxMcpSteps}`;
  return [
    notification,
    snapshotPath ? `Snapshot (debug only, prefer MCP over file): ${snapshotPath}` : null,
    'This is an A2A inbox turn. Do not read or mark inbox messages yourself in the main agent.',
    'Do NOT call mcp__happy__change_title during this inbox turn.',
    `Delegate inbox work to a Claude sub-agent using the Agent tool with model: "${agentModel}".`,
    `Agent prompt: ${subagentPrompt}`,
    'Output discipline (main agent): before the Agent tool call, send no user-visible text — no preamble, plan, status, or reasoning.',
    'After the Agent completes, if any inbox message ids were not marked read, call mcp__happy__mark_a2a_messages_read for them before your user-visible reply.',
    'Your only user-visible reply is a short introduction of the Agent result (one combined summary).',
    'Do not mention inbox turns, MCP, or that you spawned a sub-agent.',
    'Happy inbox MCP tools (mcp__happy__list/read/mark_a2a_*) work during this inbox turn and inside the Agent sub-agent while it is running.',
    'If Happy MCP inbox tools fail in the Agent, read the snapshot JSON file and return message ids; the main agent will mark them read after.',
    'Do not leave unread inbox messages for a later turn.',
  ].filter((line): line is string => line !== null && line.length > 0).join(' ');
}
