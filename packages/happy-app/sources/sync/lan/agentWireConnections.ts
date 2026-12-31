import {
    AgentWireStream,
    type AgentWireFetch,
    type AgentWireReady,
    type AgentWireStreamEvent,
    type AgentWireStreamOptions,
    type AgentWireStreamState,
} from './agentwire';
import type { DaemonRoute } from './types';

/**
 * What one session needs for the Happy Harness-only AgentWire stream.
 *
 * The stream is per session, unlike the machine-wide legacy socket. The App follows the
 * conversation on screen with it and leaves every other session on the existing channel — the
 * same split the official clients use, and the one that keeps the daemon's stream cap bounded by
 * what a person is actually looking at.
 */
export type AgentWireTarget = {
    /** The App row's id, used as the stable key in this manager and in the stream path. */
    sessionId: string;
    machineId: string;
    route: DaemonRoute;
    baseUrl: string;
    machineKey: Uint8Array;
};

export type AgentWireConnectionsDeps = {
    fetchImpl: AgentWireFetch;
    getToken: (baseUrl: string, machineKey: Uint8Array) => Promise<{ token: string }>;
    invalidateToken: (baseUrl: string) => void;
    clientVersion?: string;
    onUpdate: (target: AgentWireTarget, payload: unknown) => void;
    onEphemeral: (target: AgentWireTarget, payload: unknown) => void;
    onReady: (target: AgentWireTarget, ready: AgentWireReady, reconnected: boolean) => void;
    /** Fired only when the session's live status changes, not for every reconnect state. */
    onLiveChange: (sessionId: string, live: boolean, target: AgentWireTarget) => void;
    onUnsupported?: (target: AgentWireTarget, reason: string) => void;
    /** The cooldown for a capability refusal has passed; reconcile may try this session again. */
    onRetryWanted?: (sessionId: string) => void;
    log?: (message: string) => void;
    /** How long a daemon/relay is considered incapable before trying this session again. */
    cooldownMs?: number;
    streamOptions?: Partial<Pick<
        AgentWireStreamOptions,
        'connectTimeoutMs' | 'readyTimeoutMs' | 'idleTimeoutMs' | 'reconnectMinMs' | 'reconnectMaxMs'
    >>;
    /** Test seam: replaces the SSE client while keeping the connection policy under test. */
    createStream?: (options: AgentWireStreamOptions) => AgentWireStreamLike;
};

export type AgentWireStreamLike = {
    start: () => void;
    close: () => void;
    reconnectNow: () => void;
    /** Foreground liveness check; optional so test doubles can stay minimal. */
    maintainConnection?: (now?: number) => boolean;
    getDiagnostics?: () => unknown;
};

type StreamEntry = {
    target: AgentWireTarget;
    key: string;
    stream: AgentWireStreamLike;
    live: boolean;
};

type BlockedEntry = {
    key: string;
    until: number;
    timer: ReturnType<typeof setTimeout>;
};

const DEFAULT_COOLDOWN_MS = 60_000;

function unrefTimer(timer: ReturnType<typeof setTimeout>): void {
    (timer as unknown as { unref?: () => void }).unref?.();
}

export function agentWireTargetKey(target: AgentWireTarget): string {
    return `${target.sessionId}\u0000${target.machineId}\u0000${target.route}\u0000${target.baseUrl}`;
}

/**
 * Owns the per-session AgentWire streams, the same way `DaemonConnections` owns the machine-wide
 * legacy sockets: callers say which session is on AgentWire, and this makes that true.
 *
 * - The stream follows the desired target; moving address/route closes the old one before opening
 *   the next, so two transports never feed the same session as "live".
 * - A stream's own reconnect loop handles transient loss; `live` goes false immediately so the
 *   caller's legacy socket resumes delivering while the stream recovers.
 * - A non-retryable capability answer (old daemon/relay) puts the target in a cooldown. The legacy
 *   socket stays the channel, and the task is retried later without disturbing the session.
 */
export class AgentWireConnections {
    private desired = new Map<string, AgentWireTarget>();
    private streams = new Map<string, StreamEntry>();
    private blocked = new Map<string, BlockedEntry>();

    constructor(private readonly deps: AgentWireConnectionsDeps) {}

    /** Make the held streams exactly the listed sessions. Idempotent per target key. */
    wantOnly(targets: readonly AgentWireTarget[]): void {
        const wanted = new Map(targets.map((target) => [target.sessionId, target]));

        for (const [sessionId, current] of [...this.desired]) {
            const next = wanted.get(sessionId);
            if (!next || agentWireTargetKey(next) !== agentWireTargetKey(current)) {
                this.desired.delete(sessionId);
                this.closeStream(sessionId, next ? 'route or address changed' : 'no longer wanted');
                this.clearBlocked(sessionId);
            }
        }

        for (const target of targets) {
            const key = agentWireTargetKey(target);
            this.desired.set(target.sessionId, target);

            const blocked = this.blocked.get(target.sessionId);
            if (blocked) {
                if (blocked.key === key && blocked.until > Date.now()) {
                    continue;
                }
                this.clearBlocked(target.sessionId);
            }

            if (this.streams.has(target.sessionId)) {
                continue;
            }
            this.start(target);
        }
    }

    /** Whether this session's AgentWire stream is open and has completed its handshake. */
    isLive(sessionId: string): boolean {
        return this.streams.get(sessionId)?.live === true;
    }

    liveSessionIds(): string[] {
        return [...this.streams.values()].filter((entry) => entry.live).map((entry) => entry.target.sessionId);
    }

    /** Drop and re-establish every active stream, preserving each stream's cursor. */
    reconnectNow(): void {
        for (const entry of this.streams.values()) {
            entry.stream.reconnectNow();
        }
    }

    /** Foreground liveness pass for every held AgentWire stream. */
    maintainConnection(now = Date.now()): void {
        for (const entry of this.streams.values()) {
            entry.stream.maintainConnection?.(now);
        }
    }

    /** Current stream state for Network Diagnostics. */
    getDiagnostics(): Array<{
        sessionId: string;
        machineId: string;
        route: DaemonRoute;
        baseUrl: string;
        live: boolean;
        stream: ReturnType<AgentWireStream['getDiagnostics']> | null;
    }> {
        return [...this.streams.values()].map((entry) => ({
            sessionId: entry.target.sessionId,
            machineId: entry.target.machineId,
            route: entry.target.route,
            baseUrl: entry.target.baseUrl,
            live: entry.live,
            stream: (entry.stream.getDiagnostics?.() as ReturnType<AgentWireStream['getDiagnostics']> | undefined) ?? null,
        }));
    }

    /** Stop following one session without changing the others. */
    forget(sessionId: string): void {
        this.desired.delete(sessionId);
        this.closeStream(sessionId, 'session removed');
        this.clearBlocked(sessionId);
    }

    closeAll(reason: string): void {
        for (const entry of this.streams.values()) {
            if (entry.live) {
                entry.live = false;
                this.deps.onLiveChange(entry.target.sessionId, false, entry.target);
            }
            entry.stream.close();
        }
        this.streams.clear();
        this.desired.clear();
        for (const blocked of this.blocked.values()) {
            clearTimeout(blocked.timer);
        }
        this.blocked.clear();
        this.deps.log?.(`[agentwire] closed all streams: ${reason}`);
    }

    private start(target: AgentWireTarget): void {
        const key = agentWireTargetKey(target);
        let stream: AgentWireStreamLike | undefined;
        let live = false;

        const options: AgentWireStreamOptions = {
            baseUrl: target.baseUrl,
            sessionId: target.sessionId,
            machineKey: target.machineKey,
            fetchImpl: this.deps.fetchImpl,
            getToken: this.deps.getToken,
            invalidateToken: this.deps.invalidateToken,
            clientVersion: this.deps.clientVersion,
            onEvent: (event: AgentWireStreamEvent) => {
                if (!stream || this.streams.get(target.sessionId)?.stream !== stream) {
                    return;
                }
                if (event.event === 'update') {
                    this.deps.onUpdate(target, event.payload);
                } else if (event.event === 'ephemeral') {
                    this.deps.onEphemeral(target, event.payload);
                }
            },
            onReady: (ready, reconnected) => {
                if (!stream || this.streams.get(target.sessionId)?.stream !== stream) {
                    return;
                }
                this.deps.onReady(target, ready, reconnected);
            },
            onState: (state: AgentWireStreamState) => {
                if (!stream || this.streams.get(target.sessionId)?.stream !== stream) {
                    return;
                }
                const nextLive = state === 'live';
                if (nextLive === live) {
                    return;
                }
                live = nextLive;
                const entry = this.streams.get(target.sessionId);
                if (entry) {
                    entry.live = nextLive;
                }
                this.deps.onLiveChange(target.sessionId, nextLive, target);
            },
            onUnsupported: (reason) => {
                const current = this.streams.get(target.sessionId);
                if (!stream || !current || current.stream !== stream) {
                    return;
                }
                this.streams.delete(target.sessionId);
                if (live) {
                    live = false;
                    this.deps.onLiveChange(target.sessionId, false, target);
                }
                this.block(target.sessionId, key);
                this.deps.onUnsupported?.(target, reason);
            },
            log: this.deps.log,
            ...(this.deps.streamOptions ?? {}),
        };

        stream = this.deps.createStream
            ? this.deps.createStream(options)
            : new AgentWireStream(options);
        const entry: StreamEntry = { target, key, stream, live: false };
        this.streams.set(target.sessionId, entry);
        this.deps.log?.(`[agentwire] opening session=${target.sessionId} route=${target.route} at ${target.baseUrl}`);
        stream.start();
    }

    private closeStream(sessionId: string, reason: string): void {
        const entry = this.streams.get(sessionId);
        if (!entry) {
            return;
        }
        this.streams.delete(sessionId);
        if (entry.live) {
            entry.live = false;
            this.deps.onLiveChange(sessionId, false, entry.target);
        }
        entry.stream.close();
        this.deps.log?.(`[agentwire] closing session=${sessionId}: ${reason}`);
    }

    private block(sessionId: string, key: string): void {
        this.clearBlocked(sessionId);
        const cooldownMs = this.deps.cooldownMs ?? DEFAULT_COOLDOWN_MS;
        const until = Date.now() + cooldownMs;
        const timer = setTimeout(() => {
            const current = this.blocked.get(sessionId);
            if (!current || current.key !== key) {
                return;
            }
            this.blocked.delete(sessionId);
            if (this.desired.has(sessionId)) {
                this.deps.onRetryWanted?.(sessionId);
            }
        }, cooldownMs);
        unrefTimer(timer);
        this.blocked.set(sessionId, { key, until, timer });
    }

    private clearBlocked(sessionId: string): void {
        const blocked = this.blocked.get(sessionId);
        if (!blocked) {
            return;
        }
        clearTimeout(blocked.timer);
        this.blocked.delete(sessionId);
    }
}
