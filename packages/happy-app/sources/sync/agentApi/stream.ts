import { agentWireEventEnvelopeSchema, type AgentWireEventEnvelope } from '@slopus/happy-wire';
import { SseParser, isAgentWireUnsupportedStatus } from '../lan/agentwire';
import { Utf8StreamDecoder } from '../../utils/utf8StreamDecoder';
import { agentApiEventsUrl, type AgentApiFetch } from './client';

/**
 * SSE reader for the official Happy Harness Agent API event stream (`/v0/events/stream`).
 *
 * The daemon writes one shared AgentWire event envelope per `data:` frame, with `id:` matching the
 * envelope's `cursor`. The App subscribes with `agentId` scoped to one `happy-agent` session and
 * resumes through `Last-Event-ID`; when the daemon or relay predates the path, the stream reports
 * `unsupported` so the caller stays on the legacy session channel.
 */
export type AgentApiStreamState =
    | 'connecting'
    | 'live'
    | 'retrying'
    | 'unsupported'
    | 'closed';

export type AgentApiEventStreamOptions = {
    baseUrl: string;
    agentId: string;
    machineKey: Uint8Array;
    fetchImpl: AgentApiFetch;
    getToken: (baseUrl: string, machineKey: Uint8Array) => Promise<{ token: string }>;
    invalidateToken: (baseUrl: string) => void;
    clientVersion?: string;
    onEvent?: (event: AgentWireEventEnvelope) => void;
    onState?: (state: AgentApiStreamState) => void;
    /** Fired when a stream becomes live; `reconnected` means it had been live before. */
    onLive?: (reconnected: boolean) => void;
    onUnsupported?: (reason: string) => void;
    /** Event cursor from the bootstrap/messages snapshot, so the first connection replays the gap. */
    initialCursor?: string | null;
    log?: (message: string) => void;
    connectTimeoutMs?: number;
    idleTimeoutMs?: number;
    /**
     * How long a live stream may go without a single byte before the foreground watchdog forces
     * a fresh attempt. The daemon sends a keepalive every 15s, so missing two of them means the
     * socket is stuck even if an abort has not settled yet.
     */
    staleTimeoutMs?: number;
    reconnectMinMs?: number;
    reconnectMaxMs?: number;
};

const DEFAULT_CONNECT_TIMEOUT_MS = 15_000;
const DEFAULT_IDLE_TIMEOUT_MS = 45_000;
const DEFAULT_STALE_TIMEOUT_MS = 35_000;
const DEFAULT_RECONNECT_MIN_MS = 2_000;
const DEFAULT_RECONNECT_MAX_MS = 30_000;
/** Slack before the watchdog overrides timers that may be frozen or an abort that never settles. */
const MAINTENANCE_GRACE_MS = 5_000;

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
    (timer as unknown as { unref?: () => void }).unref?.();
}

async function discardResponse(response: Response): Promise<void> {
    try {
        await response.body?.cancel();
    } catch {
        // The body is already gone or unsupported; nothing to release.
    }
}

async function readErrorSnippet(response: Response): Promise<string> {
    try {
        const text = await response.text();
        return text.trim().slice(0, 200);
    } catch {
        return '';
    }
}

export function agentApiStreamUrl(baseUrl: string, agentId: string): string {
    return `${agentApiEventsUrl(baseUrl)}?agentId=${encodeURIComponent(agentId)}`;
}

export class AgentApiEventStream {
    private state: AgentApiStreamState = 'connecting';
    private closed = false;
    private closedByUser = false;
    private everLive = false;
    private lastCursor: string | null = null;
    private attempt = 0;
    /** Every connection attempt gets a generation so an aborted old one cannot retry over it. */
    private attemptSeq = 0;
    private abortController: AbortController | null = null;
    private reader: ReadableStreamDefaultReader<Uint8Array> | null = null;
    private retryTimer: ReturnType<typeof setTimeout> | null = null;
    private connectTimer: ReturnType<typeof setTimeout> | null = null;
    private idleTimer: ReturnType<typeof setTimeout> | null = null;
    /** Last byte received on the current stream, including comment-only keepalives. */
    private lastByteAt: number | null = null;
    private liveSince: number | null = null;
    private lastEventAt: number | null = null;
    private attemptStartedAt: number | null = null;
    private retryDueAt: number | null = null;
    private maintenanceResets = 0;
    private lastMaintenanceResetAt: number | null = null;

    constructor(private readonly options: AgentApiEventStreamOptions) {
        this.lastCursor = options.initialCursor ?? null;
    }

    /** What the foreground watchdog and Network Diagnostics need to tell a stuck stream from a healthy one. */
    getDiagnostics(): {
        state: AgentApiStreamState;
        cursor: string | null;
        attemptSeq: number;
        attemptStartedAt: number | null;
        retryDueAt: number | null;
        liveSince: number | null;
        lastByteAt: number | null;
        lastEventAt: number | null;
        maintenanceResets: number;
        lastMaintenanceResetAt: number | null;
    } {
        return {
            state: this.state,
            cursor: this.lastCursor,
            attemptSeq: this.attemptSeq,
            attemptStartedAt: this.attemptStartedAt,
            retryDueAt: this.retryDueAt,
            liveSince: this.liveSince,
            lastByteAt: this.lastByteAt,
            lastEventAt: this.lastEventAt,
            maintenanceResets: this.maintenanceResets,
            lastMaintenanceResetAt: this.lastMaintenanceResetAt,
        };
    }

    /**
     * Foreground liveness check. A black-holed TCP stream can stay "live" with an abort that never
     * settles, or sit in connecting/retrying after the JS timers were frozen. The watchdog bound
     * this explicitly instead of trusting those timers.
     *
     * Returns true when a fresh attempt was forced.
     */
    maintainConnection(now = Date.now()): boolean {
        if (this.closedByUser || this.state === 'closed' || this.state === 'unsupported') {
            return false;
        }
        if (this.state === 'live') {
            const reference = this.lastByteAt ?? this.liveSince;
            const staleAfter = this.options.staleTimeoutMs ?? DEFAULT_STALE_TIMEOUT_MS;
            if (reference !== null && now - reference >= staleAfter) {
                this.forceMaintenanceReset(`stream silent for ${Math.round(now - reference)}ms`);
                return true;
            }
            return false;
        }
        if (this.state === 'connecting') {
            const connectTimeout = this.options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS;
            if (this.attemptStartedAt !== null && now - this.attemptStartedAt >= connectTimeout + MAINTENANCE_GRACE_MS) {
                this.forceMaintenanceReset(`stream still connecting after ${Math.round(now - this.attemptStartedAt)}ms`);
                return true;
            }
            return false;
        }
        if (this.state === 'retrying') {
            if (this.retryDueAt !== null && now - this.retryDueAt >= MAINTENANCE_GRACE_MS) {
                this.forceMaintenanceReset(`retry overdue by ${Math.round(now - this.retryDueAt)}ms`);
                return true;
            }
        }
        return false;
    }

    private forceMaintenanceReset(reason: string): void {
        this.maintenanceResets += 1;
        this.lastMaintenanceResetAt = Date.now();
        this.options.log?.(`[agent-api] ${reason}; forcing fresh stream`);
        this.reconnectNow();
    }

    start(): void {
        if (this.closedByUser) return;
        this.closed = false;
        this.beginAttempt();
    }

    private isCurrent(seq: number): boolean {
        return !this.closedByUser && seq === this.attemptSeq;
    }

    private beginAttempt(): void {
        if (this.closedByUser) return;
        this.clearTimers();
        this.attemptSeq += 1;
        const seq = this.attemptSeq;
        this.attemptStartedAt = Date.now();
        this.retryDueAt = null;
        this.lastByteAt = null;
        this.liveSince = null;
        this.setState('connecting');
        void this.connectOnce(seq).catch((error) => {
            if (!this.isCurrent(seq)) return;
            this.clearConnectTimer();
            this.scheduleRetry(error instanceof Error ? error.message : String(error), seq);
        });
    }

    close(): void {
        this.closedByUser = true;
        this.closed = true;
        this.attemptSeq += 1;
        this.clearTimers();
        this.cancelActiveReader();
        this.abortController?.abort();
        this.abortController = null;
        this.setState('closed');
    }

    /** Force a fresh connection; the last cursor is retained for replay. */
    reconnectNow(): void {
        if (this.closedByUser) return;
        // Abort the connection being replaced and advance the generation first: its cancellation
        // rejection must not schedule a retry that fights the fresh connection. Reader cancellation
        // is fire-and-forget; a native stream whose abort never settles must not delay the fresh one.
        this.attemptSeq += 1;
        this.clearTimers();
        this.cancelActiveReader();
        this.abortController?.abort();
        this.abortController = null;
        this.attempt = 0;
        this.beginAttempt();
    }

    /**
     * Cancel the active body reader without leaving its Promise unhandled.
     *
     * Expo's fetch errors the response stream when its AbortSignal fires. Cancelling a reader on
     * an already-errored stream rejects with that stored AbortError, so a bare
     * `void reader.cancel()` reported one uncaught rejection per stream close. Cancel before
     * aborting the request, and swallow a late rejection in either case.
     */
    private cancelActiveReader(): void {
        const reader = this.reader;
        this.reader = null;
        if (!reader) return;
        try {
            void reader.cancel().catch(() => { /* stream already errored or closed */ });
        } catch {
            /* already closed */
        }
    }

    private get lastEventId(): string | null {
        return this.lastCursor;
    }

    private setState(next: AgentApiStreamState): void {
        if (this.state === next) return;
        this.state = next;
        this.options.onState?.(next);
    }

    private clearConnectTimer(): void {
        if (this.connectTimer !== null) {
            clearTimeout(this.connectTimer);
            this.connectTimer = null;
        }
    }

    private clearIdleTimer(): void {
        if (this.idleTimer !== null) {
            clearTimeout(this.idleTimer);
            this.idleTimer = null;
        }
    }

    private clearTimers(): void {
        this.clearConnectTimer();
        this.clearIdleTimer();
        if (this.retryTimer !== null) {
            clearTimeout(this.retryTimer);
            this.retryTimer = null;
        }
    }

    private armConnectTimeout(controller: AbortController): void {
        this.clearConnectTimer();
        this.connectTimer = setTimeout(() => controller.abort(), this.options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS);
        unrefTimer(this.connectTimer);
    }

    private armIdleTimeout(controller: AbortController): void {
        this.clearIdleTimer();
        this.idleTimer = setTimeout(() => controller.abort(), this.options.idleTimeoutMs ?? DEFAULT_IDLE_TIMEOUT_MS);
        unrefTimer(this.idleTimer);
    }

    private scheduleRetry(reason: string | undefined, seq: number): void {
        if (!this.isCurrent(seq)) return;
        this.setState('retrying');
        const min = this.options.reconnectMinMs ?? DEFAULT_RECONNECT_MIN_MS;
        const max = this.options.reconnectMaxMs ?? DEFAULT_RECONNECT_MAX_MS;
        const delay = Math.min(max, min * 2 ** Math.min(this.attempt, 8));
        this.attempt += 1;
        this.retryDueAt = Date.now() + delay;
        this.options.log?.(`[agent-api] ${reason ?? 'stream lost'}; retrying in ${delay}ms`);
        if (this.retryTimer !== null) clearTimeout(this.retryTimer);
        this.retryTimer = setTimeout(() => {
            this.retryTimer = null;
            if (this.isCurrent(seq)) this.beginAttempt();
        }, delay);
        unrefTimer(this.retryTimer);
    }

    private handleUnsupported(reason: string, seq: number): void {
        if (!this.isCurrent(seq)) return;
        this.closed = true;
        this.attemptSeq += 1;
        this.clearTimers();
        this.cancelActiveReader();
        this.abortController?.abort();
        this.abortController = null;
        this.setState('unsupported');
        this.options.log?.(`[agent-api] stream unsupported: ${reason}`);
        this.options.onUnsupported?.(reason);
    }

    private async connectOnce(seq: number): Promise<void> {
        if (!this.isCurrent(seq)) return;
        this.clearTimers();
        const controller = new AbortController();
        this.abortController = controller;
        const url = agentApiStreamUrl(this.options.baseUrl, this.options.agentId);
        let credential = await this.options.getToken(this.options.baseUrl, this.options.machineKey);
        if (!this.isCurrent(seq)) return;
        const headers: Record<string, string> = {
            authorization: `Bearer ${credential.token}`,
            accept: 'text/event-stream',
            ...(this.options.clientVersion ? { 'x-happy-client-version': this.options.clientVersion } : {}),
            ...(this.lastEventId ? { 'last-event-id': this.lastEventId } : {}),
        };
        this.armConnectTimeout(controller);
        let response = await this.options.fetchImpl(url, { method: 'GET', headers, signal: controller.signal });
        this.clearConnectTimer();
        if (!this.isCurrent(seq)) {
            await discardResponse(response);
            return;
        }
        if (response.status === 401) {
            await discardResponse(response);
            this.options.invalidateToken(this.options.baseUrl);
            credential = await this.options.getToken(this.options.baseUrl, this.options.machineKey);
            if (!this.isCurrent(seq)) return;
            headers.authorization = `Bearer ${credential.token}`;
            this.armConnectTimeout(controller);
            response = await this.options.fetchImpl(url, { method: 'GET', headers, signal: controller.signal });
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
                this.handleUnsupported(`status ${status}${detail ? `: ${detail}` : ''}`, seq);
                return;
            }
            this.scheduleRetry(`stream answered ${status}`, seq);
            return;
        }
        const body = response.body;
        if (!body || typeof body.getReader !== 'function') {
            this.handleUnsupported('streaming response body is unavailable', seq);
            return;
        }
        const reader = body.getReader();
        if (!this.isCurrent(seq)) {
            try { await reader.cancel(); } catch { /* already closed */ }
            return;
        }
        this.reader = reader;
        this.attempt = 0;
        this.liveSince = Date.now();
        this.lastByteAt = this.liveSince;
        this.setState('live');
        const reconnected = this.everLive;
        this.everLive = true;
        this.options.onLive?.(reconnected);
        this.armIdleTimeout(controller);
        const parser = new SseParser();
        const decoder = new Utf8StreamDecoder();
        try {
            while (!this.closedByUser && !this.closed && this.isCurrent(seq)) {
                const { done, value } = await reader.read();
                if (this.closedByUser || !this.isCurrent(seq)) return;
                if (done) break;
                this.lastByteAt = Date.now();
                this.armIdleTimeout(controller);
                const frames = parser.feed(decoder.decode(value));
                for (const frame of frames) {
                    if (frame.event === 'close') {
                        this.closed = true;
                        break;
                    }
                    if (frame.event === 'ready') continue;
                    if (frame.id) this.lastCursor = frame.id;
                    let payload: unknown;
                    try {
                        payload = JSON.parse(frame.data);
                    } catch {
                        continue;
                    }
                    const parsed = agentWireEventEnvelopeSchema.safeParse(payload);
                    if (!parsed.success) continue;
                    this.lastEventAt = Date.now();
                    if (typeof parsed.data.cursor === 'string') {
                        this.lastCursor = parsed.data.cursor;
                    }
                    this.options.onEvent?.(parsed.data);
                }
                if (this.closed) break;
            }
        } catch (error) {
            if (this.closedByUser || !this.isCurrent(seq)) return;
            this.options.log?.(`[agent-api] stream read failed: ${error instanceof Error ? error.message : String(error)}`);
        } finally {
            if (this.reader === reader) this.reader = null;
            try { await reader.cancel(); } catch { /* already closed */ }
            try { reader.releaseLock(); } catch { /* lock already released */ }
            if (this.abortController === controller) {
                this.abortController = null;
                this.clearIdleTimer();
            }
        }
        if (!this.isCurrent(seq)) return;
        this.closed = false;
        this.scheduleRetry('connection ended', seq);
    }
}
