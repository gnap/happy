import type { AgentState } from '@/sync/storageTypes';
import type { LanSubagentSummary } from '@/sync/lan/types';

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
        rows.push({
            id: stream.subagent,
            description: text(stream.description),
            agentType: text(stream.agentType),
            model: text(stream.model),
            status: text(stream.status),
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
 * Whether a sub-agent is still live work — the group the activity rail features. Statuses outside
 * the lifecycle vocabulary are not assumed active; stream-only rows without a status are history.
 */
export function isActiveSubagentStatus(status: string | undefined): boolean {
    switch ((status ?? '').toLowerCase()) {
        case 'running':
        case 'queued':
        case 'pending':
        case 'starting':
        case 'idle':
        case 'suspended':
        case 'in_progress':
            return true;
        default:
            return false;
    }
}

/** Live sub-agents first (oldest first), then finished history newest first, like the desktop panel. */
export function groupSubagentsByActivity(rows: readonly SubagentInfo[]): {
    active: SubagentInfo[];
    finished: SubagentInfo[];
} {
    const active = rows
        .filter((row) => isActiveSubagentStatus(row.status))
        .sort((a, b) => (a.startedAt ?? 0) - (b.startedAt ?? 0) || a.id.localeCompare(b.id));
    const finished = rows
        .filter((row) => !isActiveSubagentStatus(row.status))
        .sort((a, b) => (
            (b.updatedAt ?? b.startedAt ?? 0) - (a.updatedAt ?? a.startedAt ?? 0)
            || a.id.localeCompare(b.id)
        ));
    return { active, finished };
}

export type SubagentStatusKey =
    | 'session.subagentStatusRunning'
    | 'session.subagentStatusCompleted'
    | 'session.subagentStatusFailed'
    | 'session.subagentStatusInterrupted';

/** The label key for a lifecycle status a provider reported; unknown statuses stay unlabelled. */
export function subagentStatusKey(status: string | undefined): SubagentStatusKey | undefined {
    switch (status) {
        case 'running': return 'session.subagentStatusRunning';
        case 'completed': return 'session.subagentStatusCompleted';
        case 'failed': return 'session.subagentStatusFailed';
        case 'interrupted': return 'session.subagentStatusInterrupted';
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
