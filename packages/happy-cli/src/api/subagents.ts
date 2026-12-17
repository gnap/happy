/**
 * The session's canonical sub-agent list.
 *
 * A sub-agent used to be visible only as a background-task summary, while its transcript was
 * addressed by an id the session-protocol mapper invented. The two never met: the badge could
 * show a sub-agent whose page had no idea which stream it belonged to. This registry is the one
 * place that joins them.
 *
 * Envelopes carrying `subagent` create/update the record and supply the stream id; the provider's
 * task summaries supply the readable fields (description, agent type, status) by `taskCall`. The
 * registry publishes the merged list into `agentState.subagents`, and the log entry writer mirrors
 * the same metadata beside the ciphertext so a daemon can list a sub-agent after the process that
 * ran it is gone.
 */

import type { SessionEnvelope } from '@slopus/happy-wire';
import type { SubagentState, SubagentStatus } from './types';

export type SubagentPatch = Partial<Pick<SubagentState, 'taskCall' | 'agentType' | 'description' | 'status' | 'prompt' | 'startModel' | 'model'>>;

/** Map a provider's own vocabulary onto the list's stable statuses. */
export function normalizeSubagentStatus(status: string | undefined): SubagentStatus {
    switch ((status ?? '').toLowerCase()) {
        case 'completed':
        case 'complete':
        case 'done':
        case 'success':
        case 'succeeded':
            return 'completed';
        case 'failed':
        case 'error':
        case 'errored':
            return 'failed';
        case 'interrupted':
        case 'stopped':
        case 'cancelled':
        case 'canceled':
        case 'aborted':
        case 'killed':
            return 'interrupted';
        case 'pending':
        case 'queued':
            return 'pending';
        case 'paused':
        case 'suspended':
        case 'idle':
            return 'paused';
        case 'running':
        case 'in_progress':
        case 'starting':
            return 'running';
        default:
            return 'running';
    }
}

/** A status after which the child is no longer executing: completed, failed or interrupted. */
export function isTerminalSubagentStatus(status: SubagentStatus | undefined): boolean {
    return status === 'completed' || status === 'failed' || status === 'interrupted';
}

/**
 * Reconcile sub-agent records loaded from a previous process. A sub-agent that was still marked
 * running cannot still be running in a fresh session process, so it becomes interrupted; settled
 * records are kept as history.
 */
export function reconcileSubagentRecords(
    records: readonly SubagentState[] | undefined,
    now: number = Date.now(),
): SubagentState[] {
    return (records ?? []).map((record) => (
        record.status === 'running'
            ? { ...record, status: 'interrupted', updatedAt: now }
            : record
    ));
}

function same(a: SubagentState | undefined, b: SubagentState): boolean {
    return a !== undefined
        && a.taskCall === b.taskCall
        && a.agentType === b.agentType
        && a.description === b.description
        && a.status === b.status
        && a.startedAt === b.startedAt
        && a.prompt === b.prompt
        && a.startModel === b.startModel
        && a.model === b.model;
}

/** Settled records kept in the live list; the daemon's log still carries the older streams. */
const MAX_SETTLED_SUBAGENTS = 100;

export class SubagentRegistry {
    private records = new Map<string, SubagentState>();
    /**
     * Metadata that arrived before the stream id did. `taskCall` is the only key the provider's
     * task summary and the session-protocol envelope share, so it is what the two are joined on.
     */
    private pendingByTaskCall = new Map<string, SubagentPatch>();
    /** Metadata keyed by stream id that arrived before the first envelope for that stream. */
    private pendingById = new Map<string, SubagentPatch>();
    private listener: ((subagents: SubagentState[]) => void) | null = null;
    private published = '';

    setListener(listener: (subagents: SubagentState[]) => void): void {
        this.listener = listener;
        this.publish(true);
    }

    /**
     * Bring persisted records into a fresh registry before it starts publishing.
     *
     * A restarted process keeps the previous process's sub-agent history in agentState. The
     * registry starts empty, so without this the first new envelope's listener attach would
     * publish `[]` and erase that history from the session.
     */
    hydrate(records: readonly SubagentState[] | undefined): void {
        for (const record of records ?? []) {
            if (!this.records.has(record.id)) {
                this.records.set(record.id, { ...record });
            }
        }
    }

    /** Observe an outgoing session-protocol envelope; sub-agent streams are what carry an id. */
    observeEnvelope(envelope: SessionEnvelope): void {
        const id = envelope.subagent;
        if (!id) return;
        const taskCall = envelope.taskCall;
        const existing = this.records.get(id);
        const pending = taskCall === undefined ? undefined : this.pendingByTaskCall.get(taskCall);
        if (pending !== undefined && taskCall !== undefined) {
            this.pendingByTaskCall.delete(taskCall);
        }
        const pendingId = this.pendingById.get(id);
        if (pendingId !== undefined) {
            this.pendingById.delete(id);
        }
        // Both parks may hold different fields: the provider's task summary is keyed by task call,
        // while a Claude transcript's prompt/model arrive by stream id before the first envelope.
        const parked: SubagentPatch = { ...(pendingId ?? {}), ...(pending ?? {}) };

        const stopped = envelope.ev.t === 'stop';
        const starting = envelope.ev.t === 'start';
        const status: SubagentStatus = stopped
            ? (existing?.status === 'failed' || existing?.status === 'interrupted'
                ? existing.status
                : 'completed')
            : starting
                ? 'running'
                : (parked.status ?? existing?.status ?? 'running');
        const description = parked.description
            ?? (existing?.description !== undefined && existing.description.length > 0
                ? existing.description
                : (taskCall ?? id));
        const taskCallValue = parked.taskCall ?? existing?.taskCall ?? taskCall;
        const agentType = parked.agentType ?? existing?.agentType;
        const prompt = parked.prompt ?? existing?.prompt;
        const startModel = parked.startModel ?? existing?.startModel;
        const model = parked.model ?? existing?.model;
        const next: SubagentState = {
            id,
            ...(taskCallValue !== undefined ? { taskCall: taskCallValue } : {}),
            ...(agentType !== undefined ? { agentType } : {}),
            ...(prompt !== undefined ? { prompt } : {}),
            ...(startModel !== undefined ? { startModel } : {}),
            ...(model !== undefined ? { model } : {}),
            description,
            status,
            startedAt: existing?.startedAt ?? envelope.time ?? Date.now(),
            updatedAt: existing?.updatedAt ?? envelope.time ?? Date.now(),
        };
        if (same(existing, next)) return;
        this.records.set(id, { ...next, updatedAt: Date.now() });
        this.publish();
    }

    /**
     * Enrich a record by its stream id.
     *
     * The session-protocol mapper knows the id before the child's first envelope is published
     * (the parent Task/Agent tool call names it), so metadata can arrive first and is parked
     * until `observeEnvelope` creates the record.
     */
    updateById(id: string, patch: SubagentPatch): void {
        if (!id) return;
        const existing = this.records.get(id);
        if (existing === undefined) {
            this.pendingById.set(id, { ...(this.pendingById.get(id) ?? {}), ...patch });
            return;
        }
        // Prompt and startModel describe how the child was launched and never change; model is
        // the provider's latest report and may move after a fallback.
        const prompt = existing.prompt ?? patch.prompt;
        const startModel = existing.startModel ?? patch.startModel;
        const model = patch.model ?? existing.model;
        const next: SubagentState = {
            ...existing,
            ...patch,
            ...(prompt !== undefined ? { prompt } : {}),
            ...(startModel !== undefined ? { startModel } : {}),
            ...(model !== undefined ? { model } : {}),
            updatedAt: Date.now(),
        };
        if (!same(existing, next)) {
            this.records.set(id, next);
            this.publish();
        }
    }

    /**
     * Enrich the record for a provider task call.
     *
     * The stream id is not known until the first envelope, so a summary that arrives first is
     * parked here and picked up by `observeEnvelope`.
     */
    updateByTaskCall(taskCall: string | undefined, patch: SubagentPatch, options?: { onlyIfActive?: boolean }): void {
        if (!taskCall) return;
        let matched = false;
        for (const [id, record] of this.records) {
            if (record.taskCall !== taskCall) continue;
            matched = true;
            const effective = options?.onlyIfActive
                && patch.status === 'completed'
                && record.status !== 'running'
                ? { ...patch, status: record.status }
                : patch;
            const next: SubagentState = { ...record, ...effective, updatedAt: Date.now() };
            if (!same(record, next)) {
                this.records.set(id, next);
                this.publish();
            }
        }
        if (matched) return;
        const prior = this.pendingByTaskCall.get(taskCall) ?? {};
        this.pendingByTaskCall.set(taskCall, { ...prior, ...patch });
    }

    /** Records already bound to one provider task call, for callers mirroring its lifecycle. */
    listByTaskCall(taskCall: string | undefined): SubagentState[] {
        if (!taskCall) return [];
        return [...this.records.values()].filter((record) => record.taskCall === taskCall);
    }

    /** Providers that know a sub-agent without a session-protocol envelope (Codex collab calls). */
    upsert(record: SubagentState): void {
        const existing = this.records.get(record.id);
        const next: SubagentState = {
            ...existing,
            ...record,
            description: record.description.length > 0 ? record.description : (existing?.description ?? record.id),
            startedAt: existing?.startedAt ?? record.startedAt,
            updatedAt: Date.now(),
        };
        if (same(existing, next)) return;
        this.records.set(record.id, next);
        this.publish();
    }

    list(): SubagentState[] {
        // Running agents are unbounded only by the provider; settled ones are history the daemon
        // already keeps. Bounding the live copy keeps agentState small in a long session.
        const settled = [...this.records.values()]
            .filter((record) => record.status !== 'running')
            .sort((a, b) => a.startedAt - b.startedAt);
        for (const old of settled.slice(0, Math.max(0, settled.length - MAX_SETTLED_SUBAGENTS))) {
            this.records.delete(old.id);
        }
        return [...this.records.values()].sort((a, b) => a.startedAt - b.startedAt || a.id.localeCompare(b.id));
    }

    /** The plaintext metadata written beside a log entry, when it belongs to a sub-agent. */
    logMetadata(subagent: string | undefined): Pick<SubagentState, 'description' | 'agentType' | 'status' | 'model' | 'startModel'> | undefined {
        const record = subagent === undefined ? undefined : this.records.get(subagent);
        if (!record) return undefined;
        return {
            description: record.description,
            ...(record.agentType !== undefined ? { agentType: record.agentType } : {}),
            status: record.status,
            ...(record.startModel !== undefined ? { startModel: record.startModel } : {}),
            ...(record.model !== undefined ? { model: record.model } : {}),
        };
    }

    clear(): void {
        const hadRecords = this.records.size > 0 || this.pendingByTaskCall.size > 0 || this.pendingById.size > 0;
        this.pendingByTaskCall.clear();
        this.pendingById.clear();
        this.records.clear();
        // An empty list is still worth publishing when the server may hold a previous process's
        // records; a second clear after that is not.
        if (hadRecords || this.published !== '[]') {
            this.publish(true);
        }
    }

    private publish(force = false): void {
        if (!this.listener) return;
        const list = this.list();
        const json = JSON.stringify(list);
        if (!force && json === this.published) return;
        this.published = json;
        this.listener(list);
    }
}
