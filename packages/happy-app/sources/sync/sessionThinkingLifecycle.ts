/**
 * Derive session.thinking updates from durable message payloads (turn-start / turn-end, Codex task_*).
 * Ephemeral session-alive can be dropped (volatile); lifecycle messages must clear stuck thinking in the App.
 */
type SessionEv = { t?: string; text?: string };

function readNestedLifecycleEvent(rawContent: {
    content?: {
        type?: string;
        data?: {
            type?: string;
            ev?: SessionEv;
        };
        ev?: SessionEv;
    };
}): SessionEv | null {
    const contentType = rawContent.content?.type;
    if (contentType !== 'session') {
        return null;
    }
    return rawContent.content?.data?.ev ?? rawContent.content?.ev ?? null;
}

/** CLI sendSessionProtocolMessage: { role: 'session', content: SessionEnvelope }. */
function readFlatSessionEnvelopeEvent(rawContent: {
    role?: string;
    content?: SessionEv | { ev?: SessionEv };
}): SessionEv | null {
    if (rawContent.role !== 'session' || !rawContent.content || typeof rawContent.content !== 'object') {
        return null;
    }
    const inner = rawContent.content as SessionEv & { ev?: SessionEv };
    if (inner.ev && typeof inner.ev === 'object') {
        return inner.ev;
    }
    if (typeof inner.t === 'string') {
        return inner;
    }
    return null;
}

function isSummarizingServiceEvent(ev: SessionEv | null): boolean {
    if (!ev || ev.t !== 'service' || typeof ev.text !== 'string') {
        return false;
    }
    return /\b(?:summariz|compress)/i.test(ev.text);
}

function readSessionLifecycleContext(rawContent: unknown): {
    contentType?: string;
    dataType?: string;
    lifecycleEv: SessionEv | null;
    sessionEventType?: string;
} {
    if (!rawContent || typeof rawContent !== 'object') {
        return { lifecycleEv: null };
    }

    const content = rawContent as {
        role?: string;
        content?: {
            type?: string;
            data?: {
                type?: string;
                ev?: SessionEv;
            };
            ev?: SessionEv;
            t?: string;
            text?: string;
        };
    };

    const lifecycleEv = readNestedLifecycleEvent(content) ?? readFlatSessionEnvelopeEvent(content);
    return {
        contentType: content.content?.type,
        dataType: content.content?.data?.type,
        lifecycleEv,
        sessionEventType:
            lifecycleEv?.t ??
            content.content?.data?.ev?.t ??
            content.content?.ev?.t,
    };
}

/**
 * Whether a finish boundary may end the turn the App currently believes is live.
 *
 * A reconnect replay can deliver an old ready/turn-end after a newer turn has started. That
 * boundary is not about the live turn, so applying it would clear a working session. A boundary
 * with no timestamp has no ordering evidence and keeps the historical behavior.
 */
export function thinkingBoundaryApplies(
    patch: { thinking: boolean } | null,
    boundaryAt: number | undefined,
    currentThinkingAt: number,
): boolean {
    if (!patch || patch.thinking) return true;
    if (boundaryAt === undefined) return true;
    return currentThinkingAt <= boundaryAt;
}

/**
 * Whether a boundary is not older than the last one this session applied.
 *
 * A late turn-start from a backlog can arrive after the turn-end that closed it. Ordering the
 * boundary against the live turn only protects the false direction; a turn-start has to be
 * compared with the whole boundary sequence, or it resurrects a finished turn.
 */
export function thinkingBoundaryIsNewer(
    at: number | undefined,
    lastAppliedAt: number | undefined,
): boolean {
    if (at === undefined || lastAppliedAt === undefined) return true;
    return at >= lastAppliedAt;
}

/** The thinking state a session has applied, with the two ordering watermarks. */
export type ThinkingBoundaryState = {
    thinking: boolean;
    thinkingAt: number;
    /** Envelope time of the newest turn-start or turn-end applied. */
    lastBoundaryAt?: number;
    /** Envelope time of the newest turn-end applied. */
    lastEndAt?: number;
};

/**
 * The state after applying one boundary, or null when the boundary is stale.
 *
 * Two different orderings matter. `lastBoundaryAt` makes the whole boundary sequence monotonic,
 * which stops a late turn-start from reopening a turn that already ended. `thinkingAt` protects
 * the other direction: an old ready must not close a turn that started after it.
 */
export function nextThinkingBoundaryState(
    state: ThinkingBoundaryState,
    patch: { thinking: boolean },
    at: number | undefined,
): ThinkingBoundaryState | null {
    if (!thinkingBoundaryIsNewer(at, state.lastBoundaryAt)) return null;
    if (!thinkingBoundaryApplies(patch, at, state.thinkingAt)) return null;
    const next: ThinkingBoundaryState = {
        thinking: patch.thinking,
        thinkingAt: patch.thinking ? (at ?? state.thinkingAt) : 0,
        lastBoundaryAt: at ?? state.lastBoundaryAt,
    };
    const lastEndAt = !patch.thinking && at !== undefined ? at : state.lastEndAt;
    if (lastEndAt !== undefined) next.lastEndAt = lastEndAt;
    return next;
}

/**
 * Whether a presence frame's thinking=true is older than a turn-end the transcript already has.
 *
 * Presence and the transcript are two writers of one fact. The transcript is authoritative for
 * ordering because it carries the producer's envelope time; a presence frame that arrives later
 * can still describe a turn that ended earlier.
 */
/** Whether a presence `thinking=false` frame predates the turn it would clear. */
export function isStalePresenceIdle(
    activeAt: number | undefined,
    turnStartedAt: number | undefined,
): boolean {
    return activeAt !== undefined
        && turnStartedAt !== undefined
        && activeAt > 0
        && turnStartedAt > 0
        && activeAt < turnStartedAt - 1_000;
}

export function isStalePresenceThinking(
    thinking: boolean,
    thinkingAt: number | undefined,
    lastEndAt: number | undefined,
): boolean {
    return thinking
        && lastEndAt !== undefined
        && thinkingAt !== undefined
        && thinkingAt > 0
        && thinkingAt < lastEndAt;
}

export type NormalizedThinkingBoundary = {
    thinking: boolean;
    /** The envelope's own time, which is the only clock that orders two channels' deliveries. */
    at: number;
};

/**
 * The turn boundary a normalized message carries, for channels that deliver messages without
 * their original envelope (the daemon's log arrives already decrypted and normalized).
 *
 * A `ready` event is both the legacy process-ready signal and a turn-end; either way it is the
 * durable statement that the turn is over, subject to the same time ordering as the raw path.
 */
export function thinkingBoundaryFromMessage(message: {
    kind?: string;
    createdAt?: number;
    event?: { type?: string };
}): NormalizedThinkingBoundary | null {
    if (message.kind !== 'agent-event' || typeof message.createdAt !== 'number' || !message.event) {
        return null;
    }
    if (message.event.type === 'turn-start') {
        return { thinking: true, at: message.createdAt };
    }
    if (message.event.type === 'ready') {
        return { thinking: false, at: message.createdAt };
    }
    return null;
}

/** True when durable message is a session-protocol turn-start (used for ephemeral grace window). */
export function isSessionTurnStartMessageContent(rawContent: unknown): boolean {
    return readSessionLifecycleContext(rawContent).sessionEventType === 'turn-start';
}

/**
 * The envelope's own author. A text event says whether the model produced it or the person did.
 *
 * A session-protocol record wraps the envelope either flat (`content.role`) or one level deeper
 * (`content.data.role` for lifecycle frames); both are the same author.
 */
function sessionEnvelopeRole(rawContent: unknown): string | undefined {
    if (!rawContent || typeof rawContent !== 'object') {
        return undefined;
    }
    const outer = (rawContent as { role?: unknown; content?: unknown }).content;
    if (!outer || typeof outer !== 'object') {
        return typeof (rawContent as { role?: unknown }).role === 'string'
            ? (rawContent as { role: string }).role
            : undefined;
    }
    const content = outer as { role?: unknown; data?: { role?: unknown } };
    if (typeof content.role === 'string') return content.role;
    if (typeof content.data?.role === 'string') return content.data.role;
    const topRole = (rawContent as { role?: unknown }).role;
    return typeof topRole === 'string' ? topRole : undefined;
}

/**
 * The thinking frames a durable message carries.
 *
 * Thinking is not a state that is true until something flips it: the model starts generating
 * (turn-start, a tool result) and stops the moment it produces text or a tool call. Every
 * boundary below is one of those events, so a lost presence frame cannot leave the flag stuck —
 * the next durable event moves it. A tool call is the model's **output**, so it ends thinking;
 * the result coming back is what starts the next generation.
 */
export function getSessionThinkingPatchFromMessageContent(
    rawContent: unknown,
): { thinking: boolean } | null {
    const { contentType, dataType, lifecycleEv, sessionEventType } = readSessionLifecycleContext(rawContent);
    if (!contentType && !dataType && !sessionEventType) {
        return null;
    }
    const role = sessionEnvelopeRole(rawContent);

    const isTaskComplete =
        ((contentType === 'acp' || contentType === 'codex' || contentType === 'cursor') &&
            (dataType === 'task_complete' || dataType === 'turn_aborted')) ||
        sessionEventType === 'turn-end' ||
        // The model produced something; from here the tools (or the reader) own the turn until
        // the result comes back.
        sessionEventType === 'tool-call-start' ||
        (sessionEventType === 'text' && role === 'agent') ||
        // A legacy `ready` event (what Claude, Codex and Cursor emit when the process can accept
        // work) is the same durable boundary as a turn-end for thinking purposes.
        (contentType === 'event' && dataType === 'ready');

    const isTaskStarted =
        ((contentType === 'acp' || contentType === 'codex' || contentType === 'cursor') &&
            dataType === 'task_started') ||
        sessionEventType === 'turn-start' ||
        // The result is back in the model's hands; it is generating the next step.
        sessionEventType === 'tool-call-end' ||
        isSummarizingServiceEvent(lifecycleEv);

    if (isTaskComplete) {
        return { thinking: false };
    }
    if (isTaskStarted) {
        return { thinking: true };
    }
    return null;
}
