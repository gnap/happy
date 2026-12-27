import {
    parseAgentWireKnownEvent,
    type AgentWireAgent,
    type AgentWireBlock,
    type AgentWireBootstrap,
    type AgentWireEventEnvelope,
    type AgentWireKnownEvent,
    type AgentWireMessage,
    type AgentWireQuestion,
    type AgentWireRun,
} from '@slopus/happy-wire';
import { AgentApiError, HappyAgentApiClient, type AgentApiSendBody } from './client';

/**
 * Availability of the Happy Harness Agent API for one session.
 *
 * `unsupported` is sticky for a target/address generation: the session stays on the legacy
 * protocol and renderer. `unavailable` is transient (network/daemon down) and keeps the last
 * loaded snapshot so an offline screen does not go blank.
 */
export type AgentApiAvailability = 'unknown' | 'available' | 'unsupported' | 'unavailable';

export type AgentApiSessionState = {
    sessionId: string;
    availability: AgentApiAvailability;
    bootstrap: AgentWireBootstrap | null;
    runs: AgentWireRun[];
    questions: Record<string, AgentWireQuestion>;
    loading: boolean;
    error: string | null;
    lastCursor: string | null;
    lastSyncedAt: number | null;
};

export function createAgentApiInitialState(sessionId: string): AgentApiSessionState {
    return {
        sessionId,
        availability: 'unknown',
        bootstrap: null,
        runs: [],
        questions: {},
        loading: false,
        error: null,
        lastCursor: null,
        lastSyncedAt: null,
    };
}

function cloneAgent(agent: AgentWireAgent): AgentWireAgent {
    return { ...agent };
}

/** Earliest snapshot cursor so events during the two reads replay rather than disappear. */
function isMainAgentEvent(state: AgentApiSessionState, agentId: unknown): boolean {
    const mainId = state.bootstrap?.agent.id;
    if (!mainId || typeof agentId !== 'string' || agentId.length === 0) return true;
    return agentId === mainId;
}

function snapshotCursor(bootstrapCursor: string | null | undefined, messagesCursor: string | null | undefined): string | null {
    if (!bootstrapCursor) return messagesCursor ?? null;
    if (!messagesCursor) return bootstrapCursor;
    if (/^\d+$/.test(bootstrapCursor) && /^\d+$/.test(messagesCursor)) {
        return String(Math.min(Number(bootstrapCursor), Number(messagesCursor)));
    }
    return messagesCursor;
}

function mergeRun(existing: AgentWireRun | undefined, incoming: AgentWireRun): AgentWireRun {
    if (!existing) return { ...incoming, messages: incoming.messages ? [...incoming.messages] : incoming.messages };
    return {
        ...existing,
        ...incoming,
        // A run update often omits (or sends an empty) message list; never wipe a loaded
        // transcript with it. A non-empty incoming list is authoritative.
        messages: incoming.messages !== undefined && incoming.messages !== null && incoming.messages.length > 0
            ? [...incoming.messages]
            : existing.messages,
    };
}

function upsertRun(runs: AgentWireRun[], incoming: AgentWireRun): AgentWireRun[] {
    const index = runs.findIndex((run) => run.id === incoming.id);
    if (index === -1) return [...runs, mergeRun(undefined, incoming)];
    const next = [...runs];
    next[index] = mergeRun(runs[index], incoming);
    return next;
}

function findRunIndexForMessage(runs: AgentWireRun[], message: AgentWireMessage, runId?: string | null): number {
    const candidate = runId ?? message.runId ?? null;
    if (candidate) {
        const index = runs.findIndex((run) => run.id === candidate);
        if (index !== -1) return index;
    }
    const containing = runs.findIndex((run) => run.messages?.some((item) => item.id === message.id));
    return containing;
}

function upsertMessage(
    runs: AgentWireRun[],
    message: AgentWireMessage,
    runId?: string | null,
    now = Date.now(),
): AgentWireRun[] {
    const originalIndex = findRunIndexForMessage(runs, message, runId);
    const targetId = originalIndex !== -1
        ? runs[originalIndex]!.id
        : (runId ?? message.runId ?? `run:${message.id}`);
    const withoutDuplicate = runs.map((run) => {
        if (!run.messages?.some((item) => item.id === message.id)) return run;
        return { ...run, messages: run.messages.filter((item) => item.id !== message.id) };
    });
    let targetIndex = withoutDuplicate.findIndex((run) => run.id === targetId);
    if (targetIndex === -1) {
        // A live event can arrive before its run snapshot. Keep the message in a synthetic run
        // so the renderer never drops streamed output; the later run.started merges by id.
        const synthetic: AgentWireRun = {
            id: targetId,
            status: 'running',
            startedAt: message.createdAt ?? now,
            messages: [],
        };
        targetIndex = withoutDuplicate.length;
        withoutDuplicate.push(synthetic);
    }
    const target = withoutDuplicate[targetIndex]!;
    const messages = [...(target.messages ?? [])];
    const messageIndex = messages.findIndex((item) => item.id === message.id);
    const nextMessage = messageIndex === -1 ? message : { ...messages[messageIndex], ...message };
    if (messageIndex === -1) messages.push(nextMessage);
    else messages[messageIndex] = nextMessage;
    const next = [...withoutDuplicate];
    next[targetIndex] = { ...target, messages };
    return next;
}

function deleteMessage(runs: AgentWireRun[], messageId: string): AgentWireRun[] {
    let changed = false;
    const next = runs.map((run) => {
        if (!run.messages?.some((item) => item.id === messageId)) return run;
        changed = true;
        return { ...run, messages: run.messages.filter((item) => item.id !== messageId) };
    });
    return changed ? next : runs;
}

function applyDelta(
    state: AgentApiSessionState,
    event: Extract<AgentWireKnownEvent, { type: 'message.delta' }>,
): AgentApiSessionState {
    const payload = event.payload;
    let runs = state.runs;
    const existing = runs.flatMap((run) => run.messages ?? []).find((message) => message.id === payload.messageId);
    if (!existing) {
        const createdAt = Date.now();
        const content: AgentWireBlock[] = [{ type: 'text', text: payload.append }];
        const message: AgentWireMessage = {
            id: payload.messageId,
            role: 'agent',
            createdAt,
            metadata: {},
            content,
            ...(payload.runId ? { runId: payload.runId } : {}),
        } as AgentWireMessage;
        return { ...state, runs: upsertMessage(runs, message, payload.runId, createdAt) };
    }
    const nextContent = [...existing.content];
    const current = nextContent[payload.blockIndex];
    const nextBlock = current && (current.type === 'text' || current.type === 'reasoning')
        ? (() => {
            const offset = payload.offset;
            const text = current.text;
            const nextText = offset <= text.length
                ? `${text.slice(0, offset)}${payload.append}${text.slice(offset)}`
                : `${text}${payload.append}`;
            return { ...current, text: nextText } as AgentWireBlock;
        })()
        : ({ type: 'text', text: payload.append } as AgentWireBlock);
    nextContent[payload.blockIndex] = nextBlock;
    return {
        ...state,
        runs: upsertMessage(runs, { ...existing, content: nextContent }, payload.runId ?? existing.runId),
    };
}

function applyKnownEvent(
    state: AgentApiSessionState,
    event: AgentWireKnownEvent,
): AgentApiSessionState {
    const cursor = typeof event.cursor === 'string' ? event.cursor : state.lastCursor;
    switch (event.type) {
        case 'message.created':
        case 'message.updated':
        case 'message.partial': {
            if (!isMainAgentEvent(state, event.payload.agentId)) return { ...state, lastCursor: cursor };
            const { message, runId } = event.payload;
            const nextMessage = (message.runId ?? runId) ? { ...message, ...(message.runId ? {} : { runId: runId ?? null }) } : message;
            return { ...state, runs: upsertMessage(state.runs, nextMessage, runId), lastCursor: cursor };
        }
        case 'message.deleted':
            return { ...state, runs: deleteMessage(state.runs, event.payload.messageId), lastCursor: cursor };
        case 'message.delta':
            if (!isMainAgentEvent(state, event.payload.agentId)) return { ...state, lastCursor: cursor };
            return { ...applyDelta(state, event), lastCursor: cursor };
        case 'run.started': {
            if (!isMainAgentEvent(state, event.payload.agentId)) return { ...state, lastCursor: cursor };
            const run = event.payload.run;
            const accepted = event.payload.acceptedMessageIds;
            let runs = upsertRun(state.runs, run);
            if (accepted && accepted.length > 0) {
                const acceptedSet = new Set(accepted);
                const drained = new Set<string>();
                runs = runs.map((candidate) => {
                    if (candidate.id === run.id) return candidate;
                    const own = candidate.messages ?? [];
                    const held = own.filter((message) => acceptedSet.has(message.id));
                    if (held.length === 0) return candidate;
                    const remaining = own.filter((message) => !acceptedSet.has(message.id));
                    if (remaining.length === 0) drained.add(candidate.id);
                    return { ...candidate, messages: remaining };
                });
                // A synthetic run created only to hold a message that has now moved into the
                // real run must not linger as an empty row in the transcript.
                if (drained.size > 0) runs = runs.filter((candidate) => !drained.has(candidate.id));
                const target = runs.find((candidate) => candidate.id === run.id)!;
                const existingIds = new Set((target.messages ?? []).map((message) => message.id));
                const held = state.runs
                    .flatMap((candidate) => candidate.messages ?? [])
                    .filter((message) => acceptedSet.has(message.id) && !existingIds.has(message.id))
                    .map((message) => ({ ...message, runId: run.id }));
                if (held.length > 0) {
                    runs = upsertRun(runs, { ...target, messages: [...(target.messages ?? []), ...held] });
                }
            }
            return { ...state, runs, lastCursor: cursor };
        }
        case 'run.boundary': {
            if (!isMainAgentEvent(state, event.payload.agentId)) return { ...state, lastCursor: cursor };
            let runs = upsertRun(state.runs, event.payload.startedRun);
            if (event.payload.finishedRun) {
                runs = upsertRun(runs, event.payload.finishedRun);
            }
            return { ...state, runs, lastCursor: cursor };
        }
        case 'run.finished':
            if (!isMainAgentEvent(state, event.payload.agentId)) return { ...state, lastCursor: cursor };
            return { ...state, runs: upsertRun(state.runs, event.payload.run), lastCursor: cursor };
        case 'agent.created': {
            if (!state.bootstrap) return { ...state, lastCursor: cursor };
            const agent = cloneAgent(event.payload.agent);
            if (agent.id === state.bootstrap.agent.id) {
                return { ...state, bootstrap: { ...state.bootstrap, agent }, lastCursor: cursor };
            }
            const subagents = state.bootstrap.subagents ? [...state.bootstrap.subagents] : [];
            const index = subagents.findIndex((item) => item.id === agent.id);
            if (index === -1) subagents.push(agent);
            else subagents[index] = agent;
            return { ...state, bootstrap: { ...state.bootstrap, subagents }, lastCursor: cursor };
        }
        case 'agent.updated': {
            if (!state.bootstrap) return { ...state, lastCursor: cursor };
            const changes = event.payload.changes;
            const agentId = event.payload.agentId ?? state.sessionId;
            const modeChange = changes.mode;
            const nextBootstrap: AgentWireBootstrap = { ...state.bootstrap };
            if (modeChange && typeof modeChange === 'object') {
                nextBootstrap.mode = modeChange as AgentWireBootstrap['mode'];
            }
            const applyChanges = (agent: AgentWireAgent): AgentWireAgent => {
                const { mode: _mode, ...rest } = changes;
                return { ...agent, ...rest };
            };
            if (agentId === state.bootstrap.agent.id || !event.payload.agentId) {
                nextBootstrap.agent = applyChanges(state.bootstrap.agent);
            }
            if (nextBootstrap.subagents) {
                nextBootstrap.subagents = nextBootstrap.subagents.map((agent) =>
                    agent.id === agentId ? applyChanges(agent) : agent,
                );
            }
            return { ...state, bootstrap: nextBootstrap, lastCursor: cursor };
        }
        case 'agent.context.updated':
            if (!state.bootstrap) return { ...state, lastCursor: cursor };
            return {
                ...state,
                bootstrap: { ...state.bootstrap, context: event.payload.context },
                lastCursor: cursor,
            };
        case 'agent.draft.updated':
            if (!state.bootstrap) return { ...state, lastCursor: cursor };
            return {
                ...state,
                bootstrap: { ...state.bootstrap, draft: event.payload.draft ?? null },
                lastCursor: cursor,
            };
        case 'agent.slash_commands.updated':
            if (!state.bootstrap) return { ...state, lastCursor: cursor };
            return {
                ...state,
                bootstrap: { ...state.bootstrap, slashCommands: event.payload.slashCommands },
                lastCursor: cursor,
            };
        case 'question.created': {
            if (!isMainAgentEvent(state, event.payload.question.agentId)) return { ...state, lastCursor: cursor };
            return {
                ...state,
                questions: { ...state.questions, [event.payload.question.id]: event.payload.question },
                lastCursor: cursor,
            };
        }
        case 'question.updated': {
            const existing = state.questions[event.payload.questionId];
            if (!existing) return { ...state, lastCursor: cursor };
            const changes = event.payload.changes;
            return {
                ...state,
                questions: {
                    ...state.questions,
                    [event.payload.questionId]: {
                        ...existing,
                        ...(changes.status !== undefined ? { status: changes.status } : {}),
                        ...(changes.answers !== undefined ? { answers: changes.answers } : {}),
                    },
                },
                lastCursor: cursor,
            };
        }
        default:
            return { ...state, lastCursor: cursor };
    }
}

/**
 * Apply one Agent API event envelope. Unknown future event types and malformed payloads are
 * ignored (the cursor still advances), matching the shared contract's forward-compatible rule.
 */
export function reduceAgentApiEvent(
    state: AgentApiSessionState,
    envelope: AgentWireEventEnvelope,
): AgentApiSessionState {
    const known = parseAgentWireKnownEvent(envelope);
    if (!known) {
        return typeof envelope.cursor === 'string'
            ? { ...state, lastCursor: envelope.cursor }
            : state;
    }
    return applyKnownEvent(state, known);
}

export type AgentApiSessionStoreOptions = {
    sessionId: string;
    client: HappyAgentApiClient;
    now?: () => number;
};

/**
 * Per-session Agent API state. The store is deliberately independent of sync's legacy reducer:
 * Phase 2's Happy Harness renderer consumes it, while legacy sessions continue to use the old
 * model. Nothing here is constructed for a non-happy-agent session.
 */
export class AgentApiSessionStore {
    private state: AgentApiSessionState;
    private readonly listeners = new Set<() => void>();
    private readonly now: () => number;

    constructor(private readonly options: AgentApiSessionStoreOptions) {
        this.state = createAgentApiInitialState(options.sessionId);
        this.now = options.now ?? Date.now;
    }

    getState = (): AgentApiSessionState => this.state;

    subscribe = (listener: () => void): (() => void) => {
        this.listeners.add(listener);
        return () => { this.listeners.delete(listener); };
    };

    private setState(next: AgentApiSessionState): void {
        if (next === this.state) return;
        this.state = next;
        for (const listener of this.listeners) listener();
    }

    private markError(error: unknown): void {
        if (error instanceof AgentApiError && error.code === 'unsupported') {
            this.setState({
                ...this.state,
                availability: 'unsupported',
                loading: false,
                error: error.message,
            });
            return;
        }
        this.setState({
            ...this.state,
            availability: this.state.availability === 'unsupported' ? 'unsupported' : 'unavailable',
            loading: false,
            error: error instanceof Error ? error.message : String(error),
        });
    }

    /**
     * Probe and load the session's Agent API snapshot. Capability refusal is sticky; a transient
     * failure keeps any previously loaded snapshot for offline viewing.
     */
    async initialize(): Promise<AgentApiAvailability> {
        if (this.state.availability === 'unsupported') return 'unsupported';
        this.setState({ ...this.state, loading: true, error: null });
        try {
            await this.options.client.health();
            const [bootstrap, messages] = await Promise.all([
                this.options.client.bootstrap(this.options.sessionId),
                this.options.client.messages(this.options.sessionId, { limit: 50 }),
            ]);
            const questions: Record<string, AgentWireQuestion> = {};
            for (const question of bootstrap.questions ?? []) {
                questions[question.id] = question;
            }
            this.setState({
                ...this.state,
                availability: 'available',
                bootstrap,
                runs: messages.runs,
                questions,
                loading: false,
                error: null,
                lastCursor: snapshotCursor(bootstrap.cursor, messages.cursor) ?? this.state.lastCursor,
                lastSyncedAt: this.now(),
            });
            return 'available';
        } catch (error) {
            this.markError(error);
            return this.state.availability;
        }
    }

    async refreshMessages(limit = 50): Promise<void> {
        if (this.state.availability !== 'available') return;
        try {
            const messages = await this.options.client.messages(this.options.sessionId, { limit });
            this.setState({
                ...this.state,
                runs: messages.runs,
                lastCursor: messages.cursor ?? this.state.lastCursor,
                lastSyncedAt: this.now(),
                error: null,
            });
        } catch (error) {
            this.markError(error);
        }
    }

    async send(body: AgentApiSendBody): Promise<void> {
        if (this.state.availability !== 'available') {
            throw new AgentApiError('Happy Harness Agent API is not available', 'unsupported');
        }
        try {
            await this.options.client.send(this.options.sessionId, body);
        } catch (error) {
            this.markError(error);
            throw error;
        }
    }

    async answerQuestion(questionId: string, answers: Record<string, string[]>): Promise<void> {
        if (this.state.availability !== 'available') {
            throw new AgentApiError('Happy Harness Agent API is not available', 'unsupported');
        }
        try {
            const response = await this.options.client.answerQuestion(this.options.sessionId, questionId, answers);
            const existing = this.state.questions[questionId];
            if (!existing) return;
            const updated = response.question ?? {
                ...existing,
                status: 'answered',
                answers,
            };
            this.setState({
                ...this.state,
                questions: { ...this.state.questions, [questionId]: updated },
                error: null,
            });
        } catch (error) {
            this.markError(error);
            throw error;
        }
    }

    async abort(): Promise<void> {
        if (this.state.availability !== 'available') {
            throw new AgentApiError('Happy Harness Agent API is not available', 'unsupported');
        }
        try {
            await this.options.client.abort(this.options.sessionId);
        } catch (error) {
            this.markError(error);
            throw error;
        }
    }

    applyEvent(envelope: AgentWireEventEnvelope): void {
        const next = reduceAgentApiEvent(this.state, envelope);
        if (next !== this.state) this.setState(next);
    }

    reset(): void {
        this.setState(createAgentApiInitialState(this.options.sessionId));
    }
}
