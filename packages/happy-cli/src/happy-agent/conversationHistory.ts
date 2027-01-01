/**
 * Durable public conversation history and provider-switch handoff excerpts.
 *
 * The existing session log is the durable public history: it survives provider switches, is what
 * the Agent API projects, and is not tied to any provider's private session state. This adapter
 * reads that log without copying it, filters out non-conversational records, and builds the
 * bounded handoff context injected into a fresh provider session after an incompatible switch.
 */

import {
    projectLegacySessionToAgentWire,
    type AgentWireBlock,
    type AgentWireMessage,
    type LegacySessionProjectionEntry,
} from '@slopus/happy-wire';

export type PublicHistoryRole = 'user' | 'agent';

export type PublicHistoryMessage = {
    readonly id: string;
    readonly role: PublicHistoryRole;
    readonly text: string;
    readonly createdAt: number;
};

export type HistoryExcerpt = {
    readonly text: string;
    readonly messageCount: number;
    readonly firstAt: number | null;
    readonly lastAt: number | null;
    readonly head: readonly PublicHistoryMessage[];
    readonly recent: readonly PublicHistoryMessage[];
};

export type HistoryPage = {
    readonly messages: readonly PublicHistoryMessage[];
    readonly nextCursor: string | null;
    readonly total: number;
};

export type HistorySearchResult = {
    readonly matches: readonly { readonly message: PublicHistoryMessage; readonly snippet: string }[];
    readonly total: number;
};

export interface ConversationHistory {
    readExcerpt(
        agentId: string,
        budgetChars: number,
        options?: { excludeMessageIds?: readonly string[] },
    ): Promise<HistoryExcerpt>;
    readPage(agentId: string, cursor?: string, limit?: number): Promise<HistoryPage>;
    search(agentId: string, query: string, limit?: number): Promise<HistorySearchResult>;
}

export type ConversationHistorySource = () => Promise<readonly LegacySessionProjectionEntry[]>;

export const HANDOFF_HEAD_MESSAGES = 4;
export const HANDOFF_RECENT_MESSAGES = 8;
export const HANDOFF_MESSAGE_CHAR_LIMIT = 1_500;
export const HANDOFF_TOTAL_CHAR_BUDGET = 32_000;

function truncateText(text: string, limit: number): string {
    if (text.length <= limit) return text;
    return `${text.slice(0, Math.max(0, limit - 18))}…[truncated ${text.length - Math.max(0, limit - 18)} chars]`;
}

function summaryJson(value: unknown): string {
    if (typeof value === 'string') return value;
    try {
        return JSON.stringify(value);
    } catch {
        return String(value);
    }
}

export function publicHistoryTextFromBlocks(blocks: readonly AgentWireBlock[]): string {
    const parts: string[] = [];
    for (const block of blocks) {
        if (block.type === 'text') {
            const text = block.text.trim();
            if (text.length > 0) parts.push(text);
            continue;
        }
        if (block.type === 'tool_call') {
            const args = block.arguments === undefined ? '' : ` ${truncateText(summaryJson(block.arguments), 300)}`;
            const status = block.status ? ` (${block.status})` : '';
            let line = `[tool ${block.name}${status}]${args}`;
            if (block.status === 'completed' && block.result !== undefined) {
                line += ` -> ${truncateText(summaryJson(block.result), 500)}`;
            }
            parts.push(line);
            continue;
        }
        if (block.type === 'image') {
            parts.push('[image attachment]');
            continue;
        }
        if (block.type === 'file') {
            parts.push(`[file attachment: ${block.name}]`);
            continue;
        }
        // Compaction/tool status blocks and other structural records are not conversational text.
    }
    return parts.join('\n').trim();
}

function historyMessagesFromProjection(entries: readonly LegacySessionProjectionEntry[]): PublicHistoryMessage[] {
    const runs = projectLegacySessionToAgentWire(entries);
    const messages: PublicHistoryMessage[] = [];
    for (const run of runs) {
        for (const message of run.messages ?? []) {
            if (message.role !== 'user' && message.role !== 'agent') continue;
            const text = publicHistoryTextFromBlocks(message.content ?? []);
            if (text.length === 0) continue;
            messages.push({
                id: message.id,
                role: message.role,
                text,
                createdAt: message.createdAt,
            });
        }
    }
    // Projection keeps chronological run order; de-duplicate any same-id records that slipped
    // through a log mirror and keep the newest copy.
    const byId = new Map<string, PublicHistoryMessage>();
    for (const message of messages) byId.set(message.id, message);
    return [...byId.values()].sort((left, right) => left.createdAt - right.createdAt || left.id.localeCompare(right.id));
}

function excerptFromMessages(
    all: readonly PublicHistoryMessage[],
    budgetChars: number,
    excludeMessageIds?: readonly string[],
): HistoryExcerpt {
    const excluded = new Set(excludeMessageIds ?? []);
    const messages = all.filter((message) => !excluded.has(message.id));
    const messageCount = messages.length;
    const firstAt = messages[0]?.createdAt ?? null;
    const lastAt = messages[messages.length - 1]?.createdAt ?? null;
    const head = messages.slice(0, HANDOFF_HEAD_MESSAGES);
    const recent = messages.slice(Math.max(0, messages.length - HANDOFF_RECENT_MESSAGES));
    const lines: string[] = [];
    let used = 0;
    const append = (message: PublicHistoryMessage, prefix: string): boolean => {
        const line = `${prefix}${truncateText(message.text, HANDOFF_MESSAGE_CHAR_LIMIT)}`;
        if (used + line.length + 2 > budgetChars) return false;
        lines.push(line);
        used += line.length + 2;
        return true;
    };
    for (let index = 0; index < head.length; index += 1) {
        if (!append(head[index]!, `[head ${index + 1} ${head[index]!.role}] `)) break;
    }
    const headIds = new Set(head.map((message) => message.id));
    const recentOnly = recent.filter((message) => !headIds.has(message.id));
    for (let index = 0; index < recentOnly.length; index += 1) {
        if (!append(recentOnly[index]!, `[recent ${index + 1} ${recentOnly[index]!.role}] `)) break;
    }
    return {
        text: lines.join('\n'),
        messageCount,
        firstAt,
        lastAt,
        head,
        recent,
    };
}

/** Session-log backed history adapter. Reads lazily on each call and never copies the log. */
export function createConversationHistory(source: ConversationHistorySource): ConversationHistory {
    const messages = async (): Promise<PublicHistoryMessage[]> => historyMessagesFromProjection(await source());
    return {
        async readExcerpt(_agentId, budgetChars, options) {
            return excerptFromMessages(await messages(), budgetChars, options?.excludeMessageIds);
        },
        async readPage(_agentId, cursor, limit = 20) {
            const all = await messages();
            const parsed = cursor === undefined ? 0 : Number.parseInt(cursor, 10);
            const start = Number.isFinite(parsed) ? Math.max(0, Math.min(all.length, parsed)) : 0;
            const bounded = Math.max(1, Math.min(100, Math.floor(limit)));
            const slice = all.slice(start, start + bounded);
            const next = start + slice.length < all.length ? String(start + slice.length) : null;
            return { messages: slice, nextCursor: next, total: all.length };
        },
        async search(_agentId, query, limit = 20) {
            const needle = query.trim().toLowerCase();
            if (needle.length === 0) return { matches: [], total: 0 };
            const all = await messages();
            const found = all.filter((message) => message.text.toLowerCase().includes(needle));
            const max = Math.max(1, Math.min(100, Math.floor(limit)));
            return {
                matches: found.slice(0, max).map((message) => {
                    const at = message.text.toLowerCase().indexOf(needle);
                    const start = Math.max(0, at - 120);
                    const end = Math.min(message.text.length, at + needle.length + 240);
                    return {
                        message,
                        snippet: `${start > 0 ? '…' : ''}${message.text.slice(start, end)}${end < message.text.length ? '…' : ''}`,
                    };
                }),
                total: found.length,
            };
        },
    };
}

export type HandoffKind = 'model-switch' | 'profile-reset' | 'context-reset';

export type HandoffRouteSummary = {
    readonly providerId?: string | null;
    readonly providerType?: string | null;
    readonly profileId?: string | null;
    readonly modelId?: string | null;
};

const HANDOFF_TAGS: Record<HandoffKind, string> = {
    'model-switch': 'model-switch-history-context',
    'profile-reset': 'profile-reset-history-context',
    'context-reset': 'context-reset-history-context',
};

function routeSummary(route: HandoffRouteSummary): string {
    return [
        route.providerId ? `provider=${route.providerId}` : '',
        route.providerType ? `type=${route.providerType}` : '',
        route.profileId ? `profile=${route.profileId}` : '',
        route.modelId ? `model=${route.modelId}` : '',
    ].filter(Boolean).join(', ') || 'unknown';
}

/**
 * Build the provider-neutral internal handoff prompt inserted as the fresh context seed.
 *
 * The output is bounded to `budgetChars` characters (including tags) and never includes a full
 * unbounded transcript. The provider only sees this seed; user-visible history stays in the log.
 */
export function buildHandoffContext(input: {
    readonly kind: HandoffKind;
    readonly from: HandoffRouteSummary;
    readonly to: HandoffRouteSummary;
    readonly excerpt: HistoryExcerpt;
    readonly budgetChars?: number;
    readonly historyToolName?: string;
}): string {
    const tag = HANDOFF_TAGS[input.kind];
    const budget = Math.max(1_000, input.budgetChars ?? HANDOFF_TOTAL_CHAR_BUDGET);
    const toolName = input.historyToolName ?? 'read_agent_history';
    const header = [
        `You are continuing an existing conversation after a ${input.kind === 'model-switch' ? 'provider/model switch' : input.kind === 'profile-reset' ? 'profile reset' : 'context reset'}.`,
        `Previous route: ${routeSummary(input.from)}`,
        `New route: ${routeSummary(input.to)}`,
        'Before acting, investigate the existing history below; do not repeat completed work or undo earlier decisions.',
        `When you need more detail, call the ${toolName} tool to search or page through the complete durable conversation history.`,
        'The excerpts are summaries of the durable public conversation history, not raw provider protocol traffic or hidden reasoning. Tool calls are summarized and long outputs are truncated.',
        `History stats: ${input.excerpt.messageCount} message(s)` +
            `${input.excerpt.firstAt !== null ? `, from ${new Date(input.excerpt.firstAt).toISOString()}` : ''}` +
            `${input.excerpt.lastAt !== null ? ` to ${new Date(input.excerpt.lastAt).toISOString()}` : ''}.`,
    ].join('\n');
    const open = `<${tag}>\n${header}\n`;
    const close = `\n</${tag}>`;
    const room = Math.max(0, budget - open.length - close.length);
    const excerpts = input.excerpt.text.length > room
        ? input.excerpt.text.slice(0, Math.max(0, room - 18)) + (room > 18 ? '…[excerpt truncated]' : '')
        : input.excerpt.text;
    const body = excerpts.length > 0 ? `\n${excerpts}` : '\n[No excerpt was available; use read_agent_history to inspect the durable history.]';
    return `${open}${body}${close}`;
}
