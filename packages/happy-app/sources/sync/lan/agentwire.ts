/**
 * App-side reader for the Happy Harness-only AgentWire SSE path.
 *
 * The daemon serves this stream beside the legacy LAN socket, on its own path and with its own
 * framing:
 *
 *   GET <baseUrl>/agentwire/v1/sessions/:sessionId/events
 *
 * Direct LAN uses the same challenge-response guard as the rest of `/lan/...`; through the relay
 * the same path lives under `/r/<tag>/agentwire/...`. The bearer token is requested fresh for
 * each connection attempt because a stream outlives the daemon's short token lifetime.
 *
 * What travels is the same session update/ephemeral payloads the machine's legacy socket carries;
 * AgentWire changes the transport, not the message reducer. That is what lets only happy-agent
 * sessions use this path, with the legacy socket remaining the fallback and the write transport.
 */
import { Utf8StreamDecoder } from '../../utils/utf8StreamDecoder';

export const AGENTWIRE_SSE_FEATURE = 'agentwire-sse';
export const AGENTWIRE_SSE_PROTOCOL = 'agentwire-sse-v1';

export type AgentWireFetch = (input: string, init?: RequestInit) => Promise<Response>;

export type AgentWireReady = {
    v: 1;
    protocol: string;
    sessionId: string;
    cursor: number;
    resumed: boolean;
    reason?: string;
};

export type AgentWireStreamEvent = {
    event: 'update' | 'ephemeral';
    payload: unknown;
};

export type AgentWireStreamState =
    /** A connection attempt is in flight. */
    | 'connecting'
    /** The stream handshake completed; events are flowing. */
    | 'live'
    /** Waiting to reconnect, with the legacy socket serving as fallback meanwhile. */
    | 'retrying'
    /** This endpoint/daemon does not speak the protocol; the caller should keep the legacy path. */
    | 'unsupported'
    /** Closed by the App. */
    | 'closed';

export type SseFrame = {
    event: string;
    data: string;
    id?: string;
    retry?: number;
};

/**
 * Incremental `text/event-stream` parser.
 *
 * Kept pure and transport-free so chunk boundaries, CRLF, comments, multi-line data and the
 * retry-only handshake frame can be tested without a socket or a timer. Event ids are emitted only
 * on the frames that carried them: the consumer keeps the last id it saw, because snapshot frames
 * arrive without one and must not erase the cursor.
 */
export class SseParser {
    private lineBuffer = '';
    private pendingCR = false;
    private eventName = '';
    private dataLines: string[] = [];
    private frameId: string | undefined;
    private frameRetry: number | undefined;
    private sawField = false;

    /** The last `retry:` value the server suggested, in milliseconds. */
    suggestedRetryMs: number | undefined;

    feed(chunk: string): SseFrame[] {
        let text = chunk;
        if (this.pendingCR) {
            // A CR at the end of the previous chunk is one line break; consume the LF that may
            // belong to it, but still terminate the line before the new text.
            if (text.startsWith('\n')) {
                text = text.slice(1);
            }
            text = '\n' + text;
            this.pendingCR = false;
        }
        if (text.endsWith('\r')) {
            this.pendingCR = true;
            text = text.slice(0, -1);
        }
        text = text.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
        this.lineBuffer += text;

        const frames: SseFrame[] = [];
        for (;;) {
            const newline = this.lineBuffer.indexOf('\n');
            if (newline === -1) {
                break;
            }
            const line = this.lineBuffer.slice(0, newline);
            this.lineBuffer = this.lineBuffer.slice(newline + 1);
            const frame = this.acceptLine(line);
            if (frame) {
                frames.push(frame);
            }
        }
        return frames;
    }

    private acceptLine(line: string): SseFrame | null {
        if (line === '') {
            return this.flush();
        }
        if (line.startsWith(':')) {
            // A comment, including the daemon's 15s `: keepalive`.
            return null;
        }
        const colon = line.indexOf(':');
        const field = colon === -1 ? line : line.slice(0, colon);
        let value = colon === -1 ? '' : line.slice(colon + 1);
        if (value.startsWith(' ')) {
            value = value.slice(1);
        }

        if (field === 'event') {
            this.eventName = value;
            this.sawField = true;
        } else if (field === 'data') {
            this.dataLines.push(value);
            this.sawField = true;
        } else if (field === 'id') {
            // The SSE spec ignores ids containing NUL; applying that here keeps a malformed peer
            // from producing a header that the daemon itself would reject on reconnect.
            if (!value.includes('\u0000')) {
                this.frameId = value;
                this.sawField = true;
            }
        } else if (field === 'retry') {
            if (/^\d+$/.test(value)) {
                const retry = Number(value);
                this.suggestedRetryMs = retry;
                this.frameRetry = retry;
            }
        }
        return null;
    }

    private flush(): SseFrame | null {
        if (!this.sawField) {
            // A retry-only block (the handshake sends `retry: 2000\n\n`) or comment-only block has
            // no event to dispatch; its retry value was already captured for the transport, and it
            // must not ride on the next event that happens to arrive in the same chunk.
            this.frameRetry = undefined;
            return null;
        }
        const frame: SseFrame = {
            event: this.eventName || 'message',
            data: this.dataLines.join('\n'),
            ...(this.frameId !== undefined ? { id: this.frameId } : {}),
            ...(this.frameRetry !== undefined ? { retry: this.frameRetry } : {}),
        };
        this.eventName = '';
        this.dataLines = [];
        this.frameId = undefined;
        this.frameRetry = undefined;
        this.sawField = false;
        return frame;
    }
}

export function parseAgentWireReady(data: string): AgentWireReady | null {
    let parsed: unknown;
    try {
        parsed = JSON.parse(data);
    } catch {
        return null;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return null;
    }
    const record = parsed as Record<string, unknown>;
    if (
        record.v !== 1
        || record.protocol !== AGENTWIRE_SSE_PROTOCOL
        || typeof record.sessionId !== 'string'
        || record.sessionId.length === 0
        || typeof record.cursor !== 'number'
        || !Number.isFinite(record.cursor)
        || typeof record.resumed !== 'boolean'
    ) {
        return null;
    }
    return {
        v: 1,
        protocol: record.protocol,
        sessionId: record.sessionId,
        cursor: record.cursor,
        resumed: record.resumed,
        ...(typeof record.reason === 'string' ? { reason: record.reason } : {}),
    };
}

export function agentWireEventsUrl(baseUrl: string, sessionId: string): string {
    return `${baseUrl.replace(/\/+$/, '')}/agentwire/v1/sessions/${encodeURIComponent(sessionId)}/events`;
}

/**
 * The session a legacy daemon payload is about.
 *
 * Used to keep the legacy socket from applying a second copy of a session event while the
 * per-session AgentWire stream is live. The outer update's `id` is a per-machine frame counter
 * (`lan-123`), not a session id, so body fields are checked before any top-level id.
 */
export function daemonPayloadSessionId(payload: unknown): string | null {
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
        return null;
    }
    const record = payload as Record<string, unknown>;
    if (typeof record.sessionId === 'string' && record.sessionId.length > 0) {
        return record.sessionId;
    }
    const body = record.body;
    if (body && typeof body === 'object' && !Array.isArray(body)) {
        const inner = body as Record<string, unknown>;
        if (typeof inner.id === 'string' && inner.id.length > 0) {
            return inner.id;
        }
        if (inner.t === 'new-message' && typeof inner.sid === 'string' && inner.sid.length > 0) {
            return inner.sid;
        }
    }
    // Ephemeral frames have the session id at the top level beside their type (`activity`,
    // `usage`). Updates also have a top-level id, but it is the machine frame id, so this only
    // applies to frames that declare an ephemeral type.
    if (typeof record.type === 'string' && typeof record.id === 'string' && record.id.length > 0) {
        return record.id;
    }
    return null;
}

export function isAgentWireUnsupportedStatus(status: number): boolean {
    return status === 400
        || status === 403
        || status === 404
        || status === 405
        || status === 426
        || status === 501;
}

export type AgentWireStreamOptions = {
    baseUrl: string;
    sessionId: string;
    machineKey: Uint8Array;
    fetchImpl: AgentWireFetch;
    getToken: (baseUrl: string, machineKey: Uint8Array) => Promise<{ token: string }>;
    invalidateToken: (baseUrl: string) => void;
    clientVersion?: string;
    onEvent?: (event: AgentWireStreamEvent) => void;
    /** `reconnected` is true if this stream had reached live before and is recovering now. */
    onReady?: (ready: AgentWireReady, reconnected: boolean) => void;
    onState?: (state: AgentWireStreamState) => void;
    onUnsupported?: (reason: string) => void;
    log?: (message: string) => void;
    connectTimeoutMs?: number;
    readyTimeoutMs?: number;
    idleTimeoutMs?: number;
    /** How long a live stream may go without a byte before the foreground watchdog forces a reset. */
    staleTimeoutMs?: number;
    reconnectMinMs?: number;
    reconnectMaxMs?: number;
};

const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
const DEFAULT_READY_TIMEOUT_MS = 10_000;
const DEFAULT_IDLE_TIMEOUT_MS = 45_000;
const DEFAULT_STALE_TIMEOUT_MS = 35_000;
const DEFAULT_RECONNECT_MIN_MS = 2_000;
const DEFAULT_RECONNECT_MAX_MS = 30_000;
const MAINTENANCE_GRACE_MS = 5_000;
const RELAY_FEATURE_TTL_MS = 60_000;
const RELAY_HEALTH_TIMEOUT_MS = 5_000;

type RelayCapability = 'supported' | 'unsupported' | 'unavailable';

/** Cached `/health.features` answer per relay origin, so a session open does not probe twice. */
const relayCapabilityCache = new Map<string, { supported: boolean; expiresAt: number }>();

/** Test seam: the capability cache is module state and must not leak across relay tests. */
export function resetAgentWireRelayCapabilityCacheForTests(): void {
    relayCapabilityCache.clear();
}

/** `https://host/r/<tag>` → `https://host`; null for a direct LAN base URL. */
function relayOriginFor(baseUrl: string): string | null {
    const match = /^(https?:\/\/[^/]+)\/r\/[0-9a-f]{32}\/?$/.exec(baseUrl.replace(/\/+$/, ''));
    return match ? match[1] : null;
}

/**
 * Ask a relay whether it advertises AgentWire SSE before opening a stream.
 *
 * The relay enforces the same capability on `/agentwire/...` (501 when the daemon or relay lacks
 * it), but checking `/health` first keeps an old deployment from receiving a stream attempt every
 * time a session opens. Direct LAN has no relay to ask and skips this.
 */
async function relayCapabilityFor(
    baseUrl: string,
    fetchImpl: AgentWireFetch,
    signal: AbortSignal | undefined,
): Promise<RelayCapability> {
    const origin = relayOriginFor(baseUrl);
    if (!origin) {
        return 'supported';
    }
    const cached = relayCapabilityCache.get(origin);
    if (cached && cached.expiresAt > Date.now()) {
        return cached.supported ? 'supported' : 'unsupported';
    }

    const controller = new AbortController();
    const onAbort = () => controller.abort();
    if (signal) {
        if (signal.aborted) {
            controller.abort();
        } else {
            signal.addEventListener('abort', onAbort, { once: true });
        }
    }
    const timer = setTimeout(() => controller.abort(), RELAY_HEALTH_TIMEOUT_MS);
    unrefTimer(timer);
    try {
        const response = await fetchImpl(`${origin}/health`, {
            method: 'GET',
            headers: { accept: 'application/json' },
            signal: controller.signal,
        });
        if (!response.ok) {
            if (response.status >= 500) {
                return 'unavailable';
            }
            const capability: RelayCapability = 'unsupported';
            relayCapabilityCache.set(origin, {
                supported: false,
                expiresAt: Date.now() + RELAY_FEATURE_TTL_MS,
            });
            return capability;
        }
        let parsed: unknown;
        try {
            parsed = JSON.parse(await response.text());
        } catch {
            return 'unsupported';
        }
        const features = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            ? (parsed as { features?: unknown }).features
            : undefined;
        const supported = Array.isArray(features) && features.includes(AGENTWIRE_SSE_FEATURE);
        relayCapabilityCache.set(origin, {
            supported,
            expiresAt: Date.now() + RELAY_FEATURE_TTL_MS,
        });
        return supported ? 'supported' : 'unsupported';
    } catch {
        // A transport failure says nothing about capability; let the ordinary backoff retry it.
        return 'unavailable';
    } finally {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
    }
}

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
    (timer as unknown as { unref?: () => void }).unref?.();
}

async function discardResponse(response: Response): Promise<void> {
    try {
        await response.body?.cancel();
    } catch {
        // The peer already closed it.
    }
}

async function readErrorSnippet(response: Response): Promise<string> {
    try {
        const text = (await response.text()).replace(/\s+/g, ' ').trim();
        return text.slice(0, 200);
    } catch {
        return '';
    }
}

/**
 * One session's SSE stream, including reconnects, `Last-Event-ID` resumption and heartbeat
 * liveness.
 *
 * The stream reconnects itself for as long as it is wanted. A non-retryable answer (an old daemon
 * or relay) is reported once through `onUnsupported` so the caller can fall back to the legacy
 * socket instead of spinning against a capability that is not there.
 */
export class AgentWireStream {
    private started = false;
    private stopped = false;
    private attemptSeq = 0;
    private attempt = 0;
    private state: AgentWireStreamState = 'connecting';
    private everLive = false;
    private lastEventId: string | undefined;
    private abortController: AbortController | null = null;
    private reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    private retryTimer: ReturnType<typeof setTimeout> | null = null;
    private connectTimer: ReturnType<typeof setTimeout> | null = null;
    private readyTimer: ReturnType<typeof setTimeout> | null = null;
    private idleTimer: ReturnType<typeof setTimeout> | null = null;
    private serverClosed = false;
    private lastByteAt: number | null = null;
    private liveSince: number | null = null;
    private liveEventAt: number | null = null;
    private attemptStartedAt: number | null = null;
    private retryDueAt: number | null = null;
    private maintenanceResets = 0;
    private lastMaintenanceResetAt: number | null = null;

    constructor(private readonly options: AgentWireStreamOptions) {}

    getDiagnostics(): {
        state: AgentWireStreamState;
        cursor: string | undefined;
        attemptSeq: number;
        attemptStartedAt: number | null;
        retryDueAt: number | null;
        liveSince: number | null;
        lastByteAt: number | null;
        liveEventAt: number | null;
        maintenanceResets: number;
        lastMaintenanceResetAt: number | null;
    } {
        return {
            state: this.state,
            cursor: this.lastEventId,
            attemptSeq: this.attemptSeq,
            attemptStartedAt: this.attemptStartedAt,
            retryDueAt: this.retryDueAt,
            liveSince: this.liveSince,
            lastByteAt: this.lastByteAt,
            liveEventAt: this.liveEventAt,
            maintenanceResets: this.maintenanceResets,
            lastMaintenanceResetAt: this.lastMaintenanceResetAt,
        };
    }

    start(): void {
        if (this.started || this.stopped) {
            return;
        }
        this.started = true;
        this.beginAttempt();
    }

    /**
     * Hard foreground liveness check: replace a live-but-silent stream without waiting for an
     * abort or a frozen JS timer to settle. Returns true when a fresh attempt was forced.
     */
    maintainConnection(now = Date.now()): boolean {
        if (this.stopped) {
            return false;
        }
        if (this.state === 'live') {
            const reference = this.lastByteAt ?? this.liveSince;
            const staleAfter = this.options.staleTimeoutMs ?? DEFAULT_STALE_TIMEOUT_MS;
            if (reference !== null && now - reference >= staleAfter) {
                this.maintenanceResets += 1;
                this.lastMaintenanceResetAt = Date.now();
                this.options.log?.(`[agentwire] stream silent for ${Math.round(now - reference)}ms; forcing fresh reconnect`);
                this.reconnectNow();
                return true;
            }
            return false;
        }
        if (this.state === 'connecting') {
            const budget = (this.options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS)
                + (this.options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS)
                + RELAY_HEALTH_TIMEOUT_MS
                + MAINTENANCE_GRACE_MS;
            if (this.attemptStartedAt !== null && now - this.attemptStartedAt >= budget) {
                this.maintenanceResets += 1;
                this.lastMaintenanceResetAt = Date.now();
                this.options.log?.(`[agentwire] stream still connecting after ${Math.round(now - this.attemptStartedAt)}ms; forcing fresh reconnect`);
                this.reconnectNow();
                return true;
            }
            return false;
        }
        if (this.state === 'retrying') {
            if (this.retryDueAt !== null && now - this.retryDueAt >= MAINTENANCE_GRACE_MS) {
                this.maintenanceResets += 1;
                this.lastMaintenanceResetAt = Date.now();
                this.options.log?.('[agentwire] retry overdue; forcing fresh reconnect');
                this.reconnectNow();
                return true;
            }
        }
        return false;
    }

    close(): void {
        if (this.stopped) {
            return;
        }
        this.stopWithState('closed');
    }

    /**
     * Drop whatever connection is open and reconnect now, keeping the cursor so the daemon can
     * replay the gap. Used after an App suspension or a network change, where the stream may read
     * as open while carrying nothing.
     */
    reconnectNow(): void {
        if (this.stopped) {
            return;
        }
        this.attemptSeq += 1;
        this.clearAttemptTimers();
        this.clearRetryTimer();
        const controller = this.abortController;
        const reader = this.reader;
        this.abortController = null;
        this.reader = null;
        controller?.abort();
        if (reader) {
            try { void reader.cancel().catch(() => undefined); } catch { /* already closed */ }
        }
        this.schedule(0, undefined, 'connecting');
    }

    private stopWithState(state: 'closed' | 'unsupported'): void {
        this.stopped = true;
        this.attemptSeq += 1;
        this.clearAttemptTimers();
        this.clearRetryTimer();
        this.abortController?.abort();
        this.abortController = null;
        this.reader = null;
        this.setState(state);
    }

    private handleUnsupported(reason: string): void {
        if (this.stopped) {
            return;
        }
        this.stopWithState('unsupported');
        this.options.onUnsupported?.(reason);
    }

    private isCurrent(seq: number): boolean {
        return !this.stopped && seq === this.attemptSeq;
    }

    private setState(next: AgentWireStreamState): void {
        if (this.state === next) {
            return;
        }
        this.state = next;
        this.options.onState?.(next);
    }

    private beginAttempt(): void {
        if (this.stopped) {
            return;
        }
        this.clearAttemptTimers();
        this.attemptSeq += 1;
        const seq = this.attemptSeq;
        this.attemptStartedAt = Date.now();
        this.retryDueAt = null;
        this.lastByteAt = null;
        this.liveSince = null;
        this.setState('connecting');
        void this.connectOnce(seq);
    }

    private schedule(delayMs: number, reason: string | undefined, state: AgentWireStreamState): void {
        if (this.stopped) {
            return;
        }
        this.clearRetryTimer();
        this.setState(state);
        if (delayMs <= 0) {
            this.beginAttempt();
            return;
        }
        if (reason) {
            this.options.log?.(`[agentwire] ${reason}; retrying in ${delayMs}ms`);
        }
        this.retryDueAt = Date.now() + delayMs;
        this.retryTimer = setTimeout(() => {
            this.retryTimer = null;
            this.beginAttempt();
        }, delayMs);
        unrefTimer(this.retryTimer);
    }

    private scheduleRetry(reason: string | undefined): void {
        if (this.stopped) {
            return;
        }
        const min = this.options.reconnectMinMs ?? DEFAULT_RECONNECT_MIN_MS;
        const max = this.options.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS;
        const delay = Math.min(max, min * 2 ** Math.min(this.attempt, 5));
        this.attempt += 1;
        this.schedule(delay, reason, 'retrying');
    }

    private requestHeaders(token: string): Record<string, string> {
        const headers: Record<string, string> = {
            accept: 'text/event-stream',
            authorization: `Bearer ${token}`,
        };
        // Observation only, matching the rest of the LAN client. `cache-control` is deliberately
        // not sent: it is not in the daemon's CORS allow-list, and a browser preflight would
        // reject the whole stream. The daemon sets response headers itself.
        if (this.options.clientVersion) {
            headers['x-happy-client-version'] = this.options.clientVersion;
        }
        if (this.lastEventId) {
            headers['last-event-id'] = this.lastEventId;
        }
        return headers;
    }

    private armConnectTimeout(controller: AbortController): void {
        this.clearConnectTimer();
        this.connectTimer = setTimeout(
            () => controller.abort(),
            this.options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS,
        );
        unrefTimer(this.connectTimer);
    }

    private armReadyTimeout(controller: AbortController): void {
        this.clearReadyTimer();
        this.readyTimer = setTimeout(
            () => controller.abort(),
            this.options.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS,
        );
        unrefTimer(this.readyTimer);
    }

    private armIdleTimeout(controller: AbortController): void {
        this.clearIdleTimer();
        this.idleTimer = setTimeout(
            () => controller.abort(),
            this.options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS,
        );
        unrefTimer(this.idleTimer);
    }

    private clearConnectTimer(): void {
        if (this.connectTimer !== null) {
            clearTimeout(this.connectTimer);
            this.connectTimer = null;
        }
    }

    private clearReadyTimer(): void {
        if (this.readyTimer !== null) {
            clearTimeout(this.readyTimer);
            this.readyTimer = null;
        }
    }

    private clearIdleTimer(): void {
        if (this.idleTimer !== null) {
            clearTimeout(this.idleTimer);
            this.idleTimer = null;
        }
    }

    private clearRetryTimer(): void {
        if (this.retryTimer !== null) {
            clearTimeout(this.retryTimer);
            this.retryTimer = null;
        }
    }

    private clearAttemptTimers(): void {
        this.clearConnectTimer();
        this.clearReadyTimer();
        this.clearIdleTimer();
    }

    private async connectOnce(seq: number): Promise<void> {
        const controller = new AbortController();
        this.abortController = controller;
        try {
            const relayCapability = await relayCapabilityFor(
                this.options.baseUrl,
                this.options.fetchImpl,
                controller.signal,
            );
            if (!this.isCurrent(seq)) {
                return;
            }
            if (relayCapability === 'unsupported') {
                this.handleUnsupported('relay does not advertise agentwire-sse');
                return;
            }
            if (relayCapability === 'unavailable') {
                this.scheduleRetry('relay health check failed');
                return;
            }

            const url = agentWireEventsUrl(this.options.baseUrl, this.options.sessionId);
            let credential = await this.options.getToken(this.options.baseUrl, this.options.machineKey);
            if (!this.isCurrent(seq)) {
                return;
            }
            const headers = this.requestHeaders(credential.token);

            this.armConnectTimeout(controller);
            let response = await this.options.fetchImpl(url, {
                method: 'GET',
                headers,
                signal: controller.signal,
            });
            this.clearConnectTimer();

            if (!this.isCurrent(seq)) {
                await discardResponse(response);
                return;
            }

            if (response.status === 401) {
                // A daemon restarted since the token was minted rejects before the route runs.
                // One fresh credential is enough; a second refusal is retried on the backoff.
                await discardResponse(response);
                this.options.invalidateToken(this.options.baseUrl);
                credential = await this.options.getToken(this.options.baseUrl, this.options.machineKey);
                if (!this.isCurrent(seq)) {
                    return;
                }
                headers.authorization = `Bearer ${credential.token}`;
                this.armConnectTimeout(controller);
                response = await this.options.fetchImpl(url, {
                    method: 'GET',
                    headers,
                    signal: controller.signal,
                });
                this.clearConnectTimer();
                if (!this.isCurrent(seq)) {
                    await discardResponse(response);
                    return;
                }
            }

            if (!response.ok) {
                const status = response.status;
                const detail = await readErrorSnippet(response);
                if (isAgentWireUnsupportedStatus(status)) {
                    this.handleUnsupported(`status ${status}${detail ? `: ${detail}` : ''}`);
                    return;
                }
                this.scheduleRetry(`session ${this.options.sessionId} AgentWire endpoint answered ${status}`);
                return;
            }

            const body = response.body;
            if (!body || typeof body.getReader !== 'function') {
                // React Native's default fetch does not expose a streaming body; if the injected
                // streaming fetch still cannot, this build cannot hold an SSE stream and the
                // legacy socket remains the correct path.
                this.handleUnsupported('streaming response body is unavailable');
                return;
            }

            const reader = body.getReader();
            this.reader = reader;
            this.serverClosed = false;
            this.liveSince = Date.now();
            this.lastByteAt = this.liveSince;
            const parser = new SseParser();
            const decoder = new Utf8StreamDecoder();
            this.armReadyTimeout(controller);
            this.armIdleTimeout(controller);

            try {
                while (this.isCurrent(seq) && !this.serverClosed) {
                    const { done, value } = await reader.read();
                    if (!this.isCurrent(seq)) {
                        return;
                    }
                    if (done) {
                        break;
                    }
                    // Every chunk resets liveness, including comment-only keepalives.
                    this.lastByteAt = Date.now();
                    this.armIdleTimeout(controller);
                    if (!value) {
                        continue;
                    }
                    const text = decoder.decode(value);
                    if (!text) {
                        continue;
                    }
                    for (const frame of parser.feed(text)) {
                        if (!this.isCurrent(seq)) {
                            return;
                        }
                        if (frame.event === 'ready') {
                            const ready = parseAgentWireReady(frame.data);
                            if (!ready) {
                                this.handleUnsupported('unrecognized AgentWire ready frame');
                                return;
                            }
                            this.clearReadyTimer();
                            this.attempt = 0;
                            if (!ready.resumed) {
                                // A fresh snapshot (or an expired cursor) has no replay history to
                                // continue from; the next live event supplies the new cursor.
                                this.lastEventId = undefined;
                            }
                            const reconnected = this.everLive;
                            this.everLive = true;
                            this.setState('live');
                            this.options.onReady?.(ready, reconnected);
                            continue;
                        }

                        if (frame.id && /^\d+$/.test(frame.id)) {
                            this.lastEventId = frame.id;
                        }
                        this.liveEventAt = Date.now();

                        if (frame.event === 'close') {
                            this.serverClosed = true;
                            break;
                        }

                        if (frame.event === 'update' || frame.event === 'ephemeral') {
                            let payload: unknown;
                            try {
                                payload = JSON.parse(frame.data);
                            } catch {
                                this.options.log?.(
                                    `[agentwire] ignoring malformed ${frame.event} frame for session=${this.options.sessionId}`,
                                );
                                continue;
                            }
                            this.options.onEvent?.({ event: frame.event, payload });
                        }
                        // Unknown event names are additive by design: ignore them safely.
                    }
                }
            } finally {
                this.clearReadyTimer();
                this.clearIdleTimer();
                if (this.reader === reader) {
                    this.reader = null;
                }
                try {
                    void reader.cancel().catch(() => undefined);
                } catch {
                    // Already closed.
                }
                try {
                    reader.releaseLock();
                } catch {
                    // A cancel is still unwinding; the fetch abort below closes the socket.
                }
            }

            if (!this.isCurrent(seq)) {
                return;
            }
            if (this.state === 'live') {
                this.setState('retrying');
            }
            this.scheduleRetry(this.serverClosed ? 'daemon closed the stream' : 'stream ended');
        } catch (error) {
            if (!this.isCurrent(seq)) {
                return;
            }
            if (this.state === 'live') {
                this.setState('retrying');
            }
            this.scheduleRetry(error instanceof Error ? error.message : 'stream failed');
        } finally {
            this.clearAttemptTimers();
            if (this.abortController === controller) {
                this.abortController = null;
            }
        }
    }
}
