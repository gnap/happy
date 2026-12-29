import type { AgentState } from '@/sync/storageTypes';
import type { LanSubagentSummary } from '@/sync/lan/types';
import { sameModelName } from './modelIdentity';

export type SubagentRecord = NonNullable<AgentState['subagents']>[number];

/**
 * One sub-agent as the UI shows it.
 *
 * The canonical record (`agentState.subagents`) names the child and its lifecycle; the machine's
 * stream listing adds how much of its log exists, and answers for streams the provider never put
 * in the canonical list. Either side may be missing, and the row is still real — the joins here
 * tolerate both so the rail, the agents page and the chat page agree on one row per id.
 */
export type SubagentInfo = {
    id: string;
    description?: string;
    agentType?: string;
    /** The task prompt that started it, when the CLI published one in agentState. */
    prompt?: string;
    /** The model it started on (requested or inherited from the parent). */
    startModel?: string;
    /** The latest actual model the provider reported running it. */
    model?: string;
    status?: string;
    taskCall?: string;
    startedAt?: number;
    updatedAt?: number;
    entries?: number;
    /** The owning machine's log holds a stream for this id. */
    hasStream: boolean;
};

function text(...values: Array<string | undefined>): string | undefined {
    for (const value of values) {
        const trimmed = value?.trim();
        if (trimmed) {
            return trimmed;
        }
    }
    return undefined;
}

/**
 * Join the canonical sub-agent records with the machine's stream listing by id.
 *
 * A canonical record wins on identity and lifecycle (it is what the session itself publishes);
 * the stream listing fills metadata the record lacks and contributes streams with no record.
 * Ordered by start time, then id, so rows do not jump when one side of the join arrives late.
 */
/**
 * Fill sub-agent rows missing from the legacy `agentState.subagents` with the Agent API bootstrap's
 * live list. The bootstrap list is derived from the same canonical records, so it is a safe
 * fallback when a client has not received the legacy state update yet; legacy fields stay
 * authoritative whenever a record is already present.
 */
export function mergeAgentApiSubagents(
    records: readonly SubagentRecord[] | null | undefined,
    wireAgents: readonly {
        id: string;
        title?: string | null;
        status?: string;
        startModel?: unknown;
        model?: unknown;
        updatedAt?: number | null;
        [key: string]: unknown;
    }[] | null | undefined,
): SubagentRecord[] | undefined {
    if (!wireAgents || wireAgents.length === 0) return records ? [...records] : undefined;
    const rows = new Map((records ?? []).map((record) => [record.id, record]));
    for (const agent of wireAgents) {
        if (rows.has(agent.id)) continue;
        const status = agent.status?.toLowerCase();
        const mappedStatus: SubagentRecord['status'] = status === 'working' || status === 'running'
            || status === 'in_progress' || status === 'starting'
            ? 'running'
            : status === 'failed' || status === 'error'
                ? 'failed'
                : status === 'interrupted' || status === 'stopped' || status === 'killed'
                    || status === 'cancelled'
                    ? 'interrupted'
                    : status === 'pending' || status === 'queued'
                        ? 'pending'
                        : status === 'paused' || status === 'suspended'
                            ? 'paused'
                            : 'completed';
        const updatedAt = typeof agent.updatedAt === 'number' ? agent.updatedAt : Date.now();
        const startedAt = typeof agent.startedAt === 'number' ? agent.startedAt : updatedAt;
        rows.set(agent.id, {
            id: agent.id,
            description: typeof agent.title === 'string' && agent.title.trim().length > 0
                ? agent.title
                : agent.id,
            status: mappedStatus,
            startedAt,
            updatedAt,
            ...(typeof agent.startModel === 'string' ? { startModel: agent.startModel } : {}),
            ...(typeof agent.model === 'string' ? { model: agent.model } : {}),
        });
    }
    return [...rows.values()];
}

export function mergeSubagents(
    records: readonly SubagentRecord[] | null | undefined,
    streams: readonly LanSubagentSummary[] | null | undefined,
): SubagentInfo[] {
    const streamById = new Map((streams ?? []).map((stream) => [stream.subagent, stream]));
    const recordIds = new Set((records ?? []).map((record) => record.id));
    const rows: SubagentInfo[] = [];

    for (const record of records ?? []) {
        const stream = streamById.get(record.id);
        rows.push({
            id: record.id,
            description: text(record.description, stream?.description),
            agentType: text(record.agentType, stream?.agentType),
            prompt: text(record.prompt),
            startModel: text(record.startModel, stream?.startModel),
            model: text(record.model, stream?.model),
            status: text(record.status, stream?.status),
            taskCall: text(record.taskCall, stream?.taskCall),
            startedAt: record.startedAt ?? stream?.firstAt,
            updatedAt: record.updatedAt ?? stream?.lastAt,
            entries: stream?.entries,
            hasStream: stream !== undefined,
        });
    }

    for (const stream of streams ?? []) {
        if (recordIds.has(stream.subagent)) {
            continue;
        }
        // A stream with no canonical record is history: its log entries only carry the status
        // written at the time, and a background child that finished without another entry still
        // looks `running` there. Trusting that snapshot put old completed streams in the active
        // group; only a terminal status from the log is real evidence of what happened.
        const streamStatus = text(stream.status);
        const terminal = streamStatus !== undefined
            && ['completed', 'failed', 'interrupted', 'killed', 'stopped'].includes(streamStatus.toLowerCase());
        rows.push({
            id: stream.subagent,
            description: text(stream.description),
            agentType: text(stream.agentType),
            startModel: text(stream.startModel),
            model: text(stream.model),
            status: terminal ? streamStatus : undefined,
            taskCall: text(stream.taskCall),
            startedAt: stream.firstAt,
            updatedAt: stream.lastAt,
            entries: stream.entries,
            hasStream: true,
        });
    }

    return rows.sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0) || a.id.localeCompare(b.id));
}

/**
 * Whether a sub-agent is executing right now. Only the provider's live state counts: a paused,
 * pending or finished child is not running, and showing it in the active group made the rail say
 * "Running · N" for agents that were doing nothing. Unknown/stream-only rows are history.
 */
export function isActiveSubagentStatus(status: string | undefined): boolean {
    return (status ?? '').toLowerCase() === 'running';
}

/** Not executing, but not finished either: queued for its first turn or suspended between turns. */
export function isWaitingSubagentStatus(status: string | undefined): boolean {
    switch ((status ?? '').toLowerCase()) {
        case 'pending':
        case 'queued':
        case 'paused':
        case 'suspended':
            return true;
        default:
            return false;
    }
}

/** Running first, then waiting (not executing, not finished), then finished history newest first. */
export function groupSubagentsByActivity(rows: readonly SubagentInfo[]): {
    active: SubagentInfo[];
    waiting: SubagentInfo[];
    finished: SubagentInfo[];
} {
    const active = rows
        .filter((row) => isActiveSubagentStatus(row.status))
        .sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0) || a.id.localeCompare(b.id));
    const waiting = rows
        .filter((row) => !isActiveSubagentStatus(row.status) && isWaitingSubagentStatus(row.status))
        .sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0) || a.id.localeCompare(b.id));
    const finished = rows
        .filter((row) => !isActiveSubagentStatus(row.status) && !isWaitingSubagentStatus(row.status))
        .sort((a, b) => (
            (b.updatedAt ?? b.startedAt ?? 0) - (a.updatedAt ?? a.startedAt ?? 0)
            || a.id.localeCompare(b.id)
        ));
    return { active, waiting, finished };
}

/**
 * The prompt of the tool call that spawned a sub-agent, for records written before the CLI
 * published `prompt` beside the sub-agent (or by a provider whose card already carries it).
 *
 * Searches the reduced transcript tree because a card may be nested under a parent tool row.
 */
export function findSubagentPrompt(
    messages: readonly {
        kind: string;
        tool?: { callId?: string; input?: unknown };
        children?: readonly unknown[];
    }[],
    taskCall: string | undefined,
): string | undefined {
    if (!taskCall) return undefined;
    for (const message of messages) {
        if (message.kind === 'tool-call' && message.tool) {
            if (message.tool.callId === taskCall) {
                const input = message.tool.input;
                if (input && typeof input === 'object' && !Array.isArray(input)) {
                    const prompt = (input as { prompt?: unknown }).prompt;
                    if (typeof prompt === 'string' && prompt.trim().length > 0) {
                        return prompt;
                    }
                }
            }
            if (Array.isArray(message.children) && message.children.length > 0) {
                const nested = findSubagentPrompt(message.children as typeof messages, taskCall);
                if (nested !== undefined) return nested;
            }
        }
    }
    return undefined;
}

/**
 * Whether two model names describe the same model.
 *
 * A launch request may be an alias (`sonnet`), include a provider prefix, carry a dated suffix,
 * or differ only in the optional `[1m]` tag from the provider's reported name. Anything else is a
 * real change — the model that answered is not the one the child started on.
 */
export function sameSubagentModel(a: string, b: string): boolean {
    return sameModelName(a, b);
}

/**
 * What the UI draws for a sub-agent's model, and whether it moved since launch.
 *
 * The label is the actual provider-reported model when known, otherwise the startup model.
 * `fallback` is present only when both are known and disagree (aliases aside).
 */
export function resolveSubagentModel(info: Pick<SubagentInfo, 'model' | 'startModel'>): {
    label?: string;
    fallback?: { from: string; to: string };
} {
    const model = text(info.model);
    const startModel = text(info.startModel);
    const label = model ?? startModel;
    if (model !== undefined && startModel !== undefined && !sameSubagentModel(startModel, model)) {
        return { label, fallback: { from: startModel, to: model } };
    }
    return { label };
}

export type SubagentStatusKey =
    | 'session.subagentStatusPending'
    | 'session.subagentStatusRunning'
    | 'session.subagentStatusPaused'
    | 'session.subagentStatusCompleted'
    | 'session.subagentStatusFailed'
    | 'session.subagentStatusInterrupted';

/** The label key for a lifecycle status a provider reported; unknown statuses stay unlabelled. */
export function subagentStatusKey(status: string | undefined): SubagentStatusKey | undefined {
    switch (status) {
        case 'pending':
        case 'queued': return 'session.subagentStatusPending';
        case 'running': return 'session.subagentStatusRunning';
        case 'paused':
        case 'suspended': return 'session.subagentStatusPaused';
        case 'completed': return 'session.subagentStatusCompleted';
        case 'failed': return 'session.subagentStatusFailed';
        case 'interrupted':
        case 'killed':
        case 'stopped': return 'session.subagentStatusInterrupted';
        default: return undefined;
    }
}

/** How long a sub-agent ran, in the same compact units as a settled turn. */
export function formatSubagentDuration(ms: number): string {
    const seconds = Math.max(0, Math.floor(ms / 1000));
    if (seconds < 60) return `${seconds}s`;
    if (seconds < 3600) return `${Math.floor(seconds / 60)}m ${seconds % 60}s`;
    return `${Math.floor(seconds / 3600)}h ${Math.floor(seconds / 60) % 60}m`;
}

/** Elapsed time from the representative fields, or undefined when there is no clock to show. */
export function subagentElapsedMs(
    info: Pick<SubagentInfo, 'status' | 'startedAt' | 'updatedAt'>,
    now: number,
): number | undefined {
    if (info.startedAt === undefined) {
        return undefined;
    }
    if (info.status === 'running') {
        return Math.max(0, now - info.startedAt);
    }
    if (info.updatedAt !== undefined && info.updatedAt >= info.startedAt) {
        return info.updatedAt - info.startedAt;
    }
    return undefined;
}
