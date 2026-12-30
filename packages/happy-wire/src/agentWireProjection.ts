import type { AgentWireBlock, AgentWireMessage, AgentWireRun } from './agentWire';

/**
 * Temporary compatibility projection from the legacy session log into the
 * Happy Harness Agent API model.
 *
 * The Happy Harness Agent API is the primary model for `happy-agent` sessions,
 * but existing sessions only have the legacy encrypted session envelope mirror
 * on disk. This projection lets the Agent API read those histories before the
 * harness starts writing its native AgentWire journal. It never runs for
 * non-Happy-Harness sessions, and the daemon/session path can replace it with
 * the native journal without changing the API contract.
 */
export type LegacySessionProjectionEntry = {
    id: string;
    localId?: string | null;
    /** Entry timestamp in milliseconds. */
    at: number;
    /** Plaintext sub-agent tag from the session log, when this entry belongs to a child. */
    subagent?: string | null;
    /** Decrypted message body: a legacy session record or a user message. */
    body: unknown;
};

type UnknownRecord = Record<string, unknown>;

function asRecord(value: unknown): UnknownRecord | null {
    return value && typeof value === 'object' && !Array.isArray(value)
        ? value as UnknownRecord
        : null;
}

function userMessageBlocks(body: UnknownRecord): AgentWireBlock[] {
    const content = asRecord(body.content);
    if (!content) return [];
    if (content.type === 'text' && typeof content.text === 'string') {
        return [{ type: 'text', text: content.text }];
    }
    if (content.type === 'content' && Array.isArray(content.blocks)) {
        const blocks: AgentWireBlock[] = [];
        for (const raw of content.blocks) {
            const block = asRecord(raw);
            if (!block) continue;
            if (block.type === 'text' && typeof block.text === 'string') {
                blocks.push({ type: 'text', text: block.text });
                continue;
            }
            if (block.type === 'tool_call_request' && typeof block.name === 'string') {
                const args = asRecord(block.arguments);
                blocks.push({
                    type: 'tool_call_request',
                    name: block.name,
                    ...(args ? { arguments: args } : {}),
                });
                continue;
            }
            if (block.type === 'file' && typeof block.name === 'string' && typeof block.mimeType === 'string') {
                const mime = block.mimeType;
                const data = typeof block.data === 'string' ? block.data : undefined;
                if (mime.toLowerCase().startsWith('image/') && data !== undefined) {
                    blocks.push({
                        type: 'image',
                        mimeType: mime,
                        data,
                        ...(typeof block.width === 'number' ? { width: block.width } : {}),
                        ...(typeof block.height === 'number' ? { height: block.height } : {}),
                    });
                } else {
                    blocks.push({
                        type: 'file',
                        attachment: typeof block.name === 'string' ? block.name : 'file',
                        name: block.name,
                        mimeType: mime,
                        ...(typeof block.size === 'number' ? { size: block.size } : {}),
                        ...(data !== undefined ? { data } : {}),
                    });
                }
            }
        }
        return blocks;
    }
    return [];
}

type LegacyEnvelope = {
    id: string;
    time: number;
    role: 'user' | 'agent';
    turn?: string;
    subagent?: string;
    ev: UnknownRecord;
};

function envelopeFromBody(body: UnknownRecord): LegacyEnvelope | null {
    if (body.role !== 'session') return null;
    const content = asRecord(body.content);
    if (!content) return null;
    const data = asRecord(content.data);
    const candidate = content.type === 'session' && data ? data : content;
    const ev = asRecord(candidate.ev);
    if (
        typeof candidate.id !== 'string'
        || typeof candidate.time !== 'number'
        || (candidate.role !== 'agent' && candidate.role !== 'user')
        || !ev
    ) {
        return null;
    }
    return {
        id: candidate.id,
        time: candidate.time,
        role: candidate.role,
        ...(typeof candidate.turn === 'string' ? { turn: candidate.turn } : {}),
        ...(typeof candidate.subagent === 'string' ? { subagent: candidate.subagent } : {}),
        ev,
    };
}

function resultIsError(result: unknown): boolean {
    const record = asRecord(result);
    return record?.isError === true;
}

function resultValue(result: unknown): unknown {
    const record = asRecord(result);
    if (record && record.isError === true && 'result' in record) return record.result;
    return result;
}

function buildToolCallBlock(ev: Record<string, unknown>, status: 'running' | 'completed' | 'failed', result?: unknown): AgentWireBlock {
    const callId = typeof ev.call === 'string' ? ev.call : 'tool';
    const name = typeof ev.name === 'string' ? ev.name : 'tool';
    return {
        type: 'tool_call',
        id: callId,
        name,
        status,
        arguments: 'args' in ev ? ev.args : {},
        ...(result === undefined ? {} : { result }),
    };
}

export type LegacyAgentWireProjectionOptions = {
    /** Read one child agent's stream instead of the main conversation. */
    subagent?: string;
};

/**
 * Project decrypted legacy records into official AgentWire runs/messages.
 * Entries are expected oldest-first. The main projection omits sub-agent streams; passing
 * `subagent` projects that child agent's run ids with the same `turn:<subagent>:<turn>` shape
 * that the live Agent API event producer uses.
 */
export function projectLegacySessionToAgentWire(
    entries: readonly LegacySessionProjectionEntry[],
    options: LegacyAgentWireProjectionOptions = {},
): AgentWireRun[] {
    const runs: AgentWireRun[] = [];
    const runByKey = new Map<string, AgentWireRun>();
    const assistantByRun = new Map<string, AgentWireMessage>();
    const assistantSegmentByRun = new Map<string, number>();
    const pendingUserMessages: AgentWireMessage[] = [];
    // The open turn for this stream. A user prompt that arrives while a turn is running is
    // accepted by that same turn (steering, or a send consumed before it stops), so it belongs
    // in that run rather than in a trailing pending row.
    let activeRun: AgentWireRun | null = null;
    // The same user entry can exist twice in the log (local delivery and its server echo).
    // A duplicate after the turn start would otherwise sit in `standalone:pending` forever and
    // reappear at the end of every later transcript. Message ids identify the one copy.
    const seenUserMessageIds = new Set<string>();

    const ensureRun = (key: string, createdAt: number, init?: Partial<AgentWireRun>): AgentWireRun => {
        const existing = runByKey.get(key);
        if (existing) return existing;
        const run: AgentWireRun = {
            id: key,
            status: init?.status ?? 'running',
            startedAt: init?.startedAt ?? createdAt,
            ...(init?.endedAt !== undefined ? { endedAt: init.endedAt } : {}),
            ...(init?.reason !== undefined ? { reason: init.reason } : {}),
            ...(init?.kind !== undefined ? { kind: init.kind } : {}),
            messages: [],
        };
        runByKey.set(key, run);
        runs.push(run);
        return run;
    };

    const appendMessage = (run: AgentWireRun, message: AgentWireMessage): void => {
        if (!run.messages) run.messages = [];
        run.messages.push(message);
    };

    const ensureAssistant = (run: AgentWireRun, createdAt: number): AgentWireMessage => {
        const existing = assistantByRun.get(run.id);
        if (existing) return existing;
        const segment = (assistantSegmentByRun.get(run.id) ?? 0) + 1;
        assistantSegmentByRun.set(run.id, segment);
        const message = {
            id: segment === 1
                ? `turn:${run.id}:assistant`
                : `turn:${run.id}:assistant:${segment}`,
            role: 'agent',
            createdAt,
            metadata: {},
            content: [] as AgentWireBlock[],
            runId: run.id,
        } as AgentWireMessage;
        run.messages!.push(message);
        assistantByRun.set(run.id, message);
        return message;
    };

    const placeUserMessage = (message: AgentWireMessage): void => {
        if (seenUserMessageIds.has(message.id)) return;
        seenUserMessageIds.add(message.id);
        if (activeRun) {
            message.runId = activeRun.id;
            appendMessage(activeRun, message);
            // Later responses in the same turn must be a separate assistant message so the
            // steering prompt stays between the output before and after it.
            assistantByRun.delete(activeRun.id);
        } else {
            pendingUserMessages.push(message);
        }
    };

    const findToolCallBlock = (run: AgentWireRun, callId: string): Record<string, unknown> | undefined => {
        for (const message of run.messages ?? []) {
            if (message.role !== 'agent') continue;
            const block = message.content.find((candidate) =>
                candidate.type === 'tool_call' && candidate.id === callId,
            );
            if (block) return block as unknown as Record<string, unknown>;
        }
        return undefined;
    };

    for (const entry of entries) {
        const body = asRecord(entry.body);
        if (!body) continue;

        if (body.role === 'user') {
            if (options.subagent !== undefined) {
                if (entry.subagent !== options.subagent) continue;
            } else if (entry.subagent !== undefined && entry.subagent !== null) {
                continue;
            }
            const blocks = userMessageBlocks(body);
            if (blocks.length === 0) continue;
            const meta = asRecord(body.meta);
            placeUserMessage({
                id: entry.id,
                role: 'user',
                createdAt: entry.at,
                metadata: {},
                content: blocks,
                status: 'accepted',
                delivery: meta?.steering === true ? 'steer' : 'queue',
                mode: null,
                runId: null,
                profile: null,
            } as AgentWireMessage);
            continue;
        }

        const envelope = envelopeFromBody(body);
        if (!envelope) continue;
        if (options.subagent !== undefined) {
            if (envelope.subagent !== options.subagent) continue;
        } else if (envelope.subagent !== undefined) {
            continue;
        }
        const ev = envelope.ev;
        const turnKey = envelope.turn
            ? `turn:${options.subagent !== undefined ? `${options.subagent}:` : ''}${envelope.turn}`
            : null;

        if (ev.t === 'turn-start' && turnKey) {
            const run = ensureRun(turnKey, envelope.time, {
                status: 'running',
                startedAt: envelope.time,
                messages: [],
            });
            activeRun = run;
            for (const message of pendingUserMessages) {
                message.runId = run.id;
                appendMessage(run, message);
            }
            pendingUserMessages.length = 0;
            continue;
        }

        if (ev.t === 'text') {
            if (!turnKey) continue;
            const run = ensureRun(turnKey, envelope.time);
            const assistant = ensureAssistant(run, envelope.time);
            const blocks = assistant.content as Array<Record<string, unknown>>;
            const isReasoning = ev.thinking === true;
            const type = isReasoning ? 'reasoning' : 'text';
            const reset = ev.reset === true;
            if (reset) {
                assistant.content = blocks.filter((block) => block.type !== type) as AgentWireBlock[];
                continue;
            }
            if (typeof ev.text !== 'string' || ev.text.length === 0) continue;
            const last = assistant.content[assistant.content.length - 1] as Record<string, unknown> | undefined;
            if (last && last.type === type && typeof last.text === 'string') {
                last.text += ev.text;
            } else {
                assistant.content.push({ type, text: ev.text } as AgentWireBlock);
            }
            continue;
        }

        if (ev.t === 'tool-call-start') {
            if (!turnKey) continue;
            const run = ensureRun(turnKey, envelope.time);
            const assistant = ensureAssistant(run, envelope.time);
            const call = typeof ev.call === 'string' ? ev.call : '';
            const existing = assistant.content.find((block) => block.type === 'tool_call' && block.id === call);
            if (!existing) {
                assistant.content.push(buildToolCallBlock(ev, 'running'));
            }
            continue;
        }

        if (ev.t === 'tool-call-end') {
            if (!turnKey) continue;
            const run = ensureRun(turnKey, envelope.time);
            const call = typeof ev.call === 'string' ? ev.call : '';
            const block = findToolCallBlock(run, call);
            if (block) {
                const failed = resultIsError(ev.result);
                block.status = failed ? 'failed' : 'completed';
                block.result = resultValue(ev.result);
            } else {
                const assistant = ensureAssistant(run, envelope.time);
                assistant.content.push(buildToolCallBlock(ev, resultIsError(ev.result) ? 'failed' : 'completed', resultValue(ev.result)));
            }
            continue;
        }

        if (ev.t === 'compaction') {
            const compactionId = typeof ev.compactionId === 'string' ? ev.compactionId : `compaction:${entry.id}`;
            const messageId = `compaction:${compactionId}`;
            const block = {
                type: 'compaction',
                trigger: ev.trigger === 'manual' ? 'manual' : 'automatic',
                tokensBefore: typeof ev.tokensBefore === 'number' ? ev.tokensBefore : null,
                tokensAfter: typeof ev.tokensAfter === 'number' ? ev.tokensAfter : null,
                failureReason: typeof ev.failureReason === 'string' ? ev.failureReason : null,
                startedAt: typeof ev.startedAt === 'number' ? ev.startedAt : envelope.time,
                completedAt: typeof ev.completedAt === 'number' ? ev.completedAt : null,
                status: ev.status === 'failed' ? 'failed' : ev.status === 'cancelled' ? 'completed' : ev.status === 'running' ? 'running' : 'completed',
            };
            // Compaction state updates share an id; update the existing message when one exists.
            const existingRun = runs.find((run) => (run.messages ?? []).some((m) => m.id === messageId));
            if (existingRun) {
                const existing = existingRun.messages!.find((m) => m.id === messageId)!;
                existing.content = [block as AgentWireBlock];
                continue;
            }
            const run = turnKey ? ensureRun(turnKey, envelope.time) : ensureRun(`standalone:${messageId}`, envelope.time, {
                status: 'completed', kind: 'standalone', endedAt: envelope.time,
            });
            appendMessage(run, {
                id: messageId,
                role: 'service',
                createdAt: envelope.time,
                metadata: {},
                content: [block as AgentWireBlock],
                runId: run.id,
            } as AgentWireMessage);
            continue;
        }

        if (ev.t === 'service') {
            const text = typeof ev.text === 'string' ? ev.text : '';
            if (!text) continue;
            const run = turnKey ? ensureRun(turnKey, envelope.time) : ensureRun(`standalone:${entry.id}`, envelope.time, {
                status: 'completed', kind: 'standalone', endedAt: envelope.time,
            });
            const failure = asRecord(ev.failure);
            const message: AgentWireMessage = {
                id: entry.id,
                role: 'service',
                createdAt: envelope.time,
                metadata: {},
                content: [{ type: 'text', text }],
                runId: run.id,
                ...(failure ? {
                    failure: {
                        kind: typeof failure.kind === 'string' ? failure.kind : 'unknown',
                        message: text,
                        ...(typeof failure.providerId === 'string' ? { provider: { id: failure.providerId } } : {}),
                    },
                } : {}),
            } as AgentWireMessage;
            appendMessage(run, message);
            continue;
        }

        if (ev.t === 'turn-end' && turnKey) {
            const run = ensureRun(turnKey, envelope.time);
            if (activeRun?.id === run.id) activeRun = null;
            run.status = ev.status === 'failed' ? 'failed' : ev.status === 'cancelled' ? 'settled' : 'completed';
            run.endedAt = envelope.time;
            if (typeof ev.reason === 'string') run.reason = ev.reason;
            if (typeof ev.usage === 'object' && ev.usage !== null) {
                run.usage = ev.usage as Record<string, unknown>;
            }
            if (typeof ev.costUsd === 'number' && Number.isFinite(ev.costUsd)) {
                run.costUsd = ev.costUsd;
            }
            if (typeof ev.durationMs === 'number' && Number.isFinite(ev.durationMs)) {
                run.durationMs = Math.max(0, ev.durationMs);
            } else if (typeof run.startedAt === 'number' && envelope.time >= run.startedAt) {
                run.durationMs = envelope.time - run.startedAt;
            }
            if (typeof ev.contextUsage === 'object' && ev.contextUsage !== null) {
                run.contextUsage = ev.contextUsage as Record<string, unknown>;
            }
            continue;
        }

        if (ev.t === 'file') {
            // Session file events in a legacy mirror are attachments; expose them as user
            // file blocks so the new renderer can draw them once it owns rendering.
            const image = asRecord(ev.image);
            const block: AgentWireBlock = {
                type: 'file',
                attachment: typeof ev.ref === 'string' ? ev.ref : entry.id,
                name: typeof ev.name === 'string' ? ev.name : 'file',
                ...(typeof ev.mimeType === 'string' ? { mimeType: ev.mimeType } : {}),
                ...(typeof ev.size === 'number' ? { size: ev.size } : {}),
                ...(image && typeof image.width === 'number' ? { width: image.width } : {}),
                ...(image && typeof image.height === 'number' ? { height: image.height } : {}),
                ...(image && typeof image.thumbhash === 'string' ? { thumbhash: image.thumbhash } : {}),
            };
            placeUserMessage({
                id: entry.id,
                role: 'user',
                createdAt: envelope.time,
                metadata: {},
                content: [block],
                status: 'accepted',
                delivery: 'queue',
                mode: null,
                runId: null,
                profile: null,
            } as AgentWireMessage);
            continue;
        }
    }

    if (pendingUserMessages.length > 0) {
        const run = ensureRun('standalone:pending', pendingUserMessages[0]!.createdAt, {
            status: 'completed',
            kind: 'standalone',
            endedAt: pendingUserMessages[pendingUserMessages.length - 1]!.createdAt,
        });
        for (const message of pendingUserMessages) {
            message.runId = run.id;
            appendMessage(run, message);
        }
    }

    // Drop empty runs produced by an incomplete turn start, keeping real turns that failed before
    // producing content only when they carry a final status/reason.
    return runs.filter((run) => (run.messages?.length ?? 0) > 0 || run.status !== 'running');
}
