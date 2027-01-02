import { createConnection, Socket } from 'node:net';
import { StringDecoder } from 'node:string_decoder';
import { join } from 'node:path';
import { homedir } from 'node:os';
import { logger } from '@/ui/logger';
import type { ProviderUsageObservation } from '@/usage/providerUsage';

const SOCKET_BASE = process.env.HAPPY_HOME_DIR || join(homedir(), '.happy');
const SOCKET_PATH = join(SOCKET_BASE, 'daemon.sock');
const RECONNECT_DELAY_MS = 1_000;
const HEARTBEAT_INTERVAL_MS = 5_000;

interface SessionSocketState {
    socket: Socket | null;
    heartbeatTimer: ReturnType<typeof setInterval> | null;
    reconnectTimer: ReturnType<typeof setTimeout> | null;
    stopped: boolean;
    /**
     * Fallback: if socket is unavailable, call this on each heartbeat tick
     * (e.g., send HTTP POST to daemon's /session-started).
     */
    onHeartbeatFallback: (() => void) | null;
    /**
     * Called when the daemon delivers a user message that arrived over the LAN. The session
     * handles it exactly as it would one from the server; from here the two channels are
     * indistinguishable.
     */
    onDeliver: ((payload: { sessionId: string; localId: string; content: string }) => void) | null;
    /** A control call forwarded by the daemon for this session to act on. */
    onRpc: ((rpc: { method: string; params?: string }) => unknown | Promise<unknown>) | null;
    /** A Happy Harness Agent API request forwarded by the daemon. */
    onAgentApi: ((request: unknown) => unknown | Promise<unknown>) | null;
    /** The current session state, read at every hello so a daemon restart gets a snapshot. */
    getPresence: (() => { thinking: boolean; thinkingAt: number; startedAt: number } | null) | null;
    /** In-flight profile-vault requests to the daemon, keyed by client request id. */
    profileRequests: Map<string, {
        resolve: (value: Record<string, unknown>) => void;
        timer: ReturnType<typeof setTimeout>;
    }>;
    /** In-flight memory-service requests to the daemon, keyed by client request id. */
    memoryRequests: Map<string, {
        resolve: (value: Record<string, unknown>) => void;
        timer: ReturnType<typeof setTimeout>;
    }>;
    onConnect: (() => void) | null;
    stop: () => void;
}

/**
 * The client whose socket the process-wide senders (`forwardSessionEventToDaemon`,
 * `reportLanDelivery`) write on. Per-client state rather than one module-level object: a process
 * can replace its socket client (a session swap calls stop() and start() back to back), and with a
 * shared `stopped` flag the old socket's `close` event arrived after the new client had cleared it,
 * saw "not stopped", and reconnected — leaving two clients alternating heartbeats on one timer and
 * timing out each other's connection every 12 seconds.
 */
let activeClient: SessionSocketState | null = null;

/**
 * The newest session state this process has mirrored, kept across a socket that is not open.
 *
 * The first agentState update — the one that declares `lanSocket` — usually happens before the
 * socket has finished connecting, and a daemon restart empties the daemon's own copy. Holding the
 * last snapshot here and replaying it on every connect is what makes the machine's roster carry
 * the session's capability regardless of either timing.
 */
let mirroredState: {
    id: string;
    metadata?: { version: number; value: string };
    agentState?: { version: number; value: string | null };
} | null = null;

function rememberMirroredState(event: Record<string, unknown>): void {
    const change = event as {
        id?: unknown;
        metadata?: { version: number; value: string };
        agentState?: { version: number; value: string | null };
    };
    if (typeof change.id !== 'string') return;
    const base = mirroredState && mirroredState.id === change.id ? mirroredState : { id: change.id };
    mirroredState = {
        ...base,
        ...(change.metadata ? { metadata: change.metadata } : {}),
        ...(change.agentState ? { agentState: change.agentState } : {}),
    };
}

function send(socket: Socket, msg: Record<string, unknown>): void {
    if (socket.readyState === 'open') {
        socket.write(JSON.stringify(msg) + '\n');
    }
}

/**
 * Newest live usage reading per profile. Like mirroredState this survives a socket that is not
 * open yet: an inference can report its limits before the daemon socket finishes connecting, and
 * replaying the last reading on connect lets the usage cache catch up without another probe.
 */
const mirroredProviderUsage = new Map<string, ProviderUsageObservation>();
const MAX_MIRRORED_PROVIDER_USAGE = 32;

function rememberProviderUsage(observation: ProviderUsageObservation): void {
    const key = `${observation.harness}\0${observation.profileId}`;
    mirroredProviderUsage.delete(key);
    mirroredProviderUsage.set(key, observation);
    if (mirroredProviderUsage.size <= MAX_MIRRORED_PROVIDER_USAGE) return;
    const oldest = mirroredProviderUsage.keys().next().value;
    if (typeof oldest === 'string') mirroredProviderUsage.delete(oldest);
}

function startHeartbeat(client: SessionSocketState, socket: Socket): void {
    if (client.heartbeatTimer) clearInterval(client.heartbeatTimer);
    client.heartbeatTimer = setInterval(() => {
        if (socket.readyState === 'open') {
            send(socket, { type: 'heartbeat' });
        }
        // Also invoke fallback if socket dropped
        if (client.onHeartbeatFallback && socket.readyState !== 'open') {
            client.onHeartbeatFallback();
        }
    }, HEARTBEAT_INTERVAL_MS);
}

function connect(client: SessionSocketState, helloPayload: Record<string, unknown>): Socket {
    const socket = createConnection(SOCKET_PATH);

    socket.on('connect', () => {
        if (client.stopped) {
            socket.end();
            return;
        }
        logger.debug('[UNIX CLIENT] Connected to daemon');
        client.socket = socket;
        if (client.reconnectTimer) { clearTimeout(client.reconnectTimer); client.reconnectTimer = null; }
        // State rides on the hello: the daemon may have just restarted with an empty mirror,
        // and this is the only thing that would otherwise wait for the next turn transition.
        send(socket, { type: 'hello', ...helloPayload, presence: client.getPresence?.() ?? null });
        // The newest metadata/agentState this process has, replayed right behind the hello. The
        // declaring update usually precedes this connection, and a daemon restart loses its mirror.
        if (mirroredState) {
            send(socket, { type: 'session-event', event: { t: 'update-session', ...mirroredState } });
        }
        for (const observation of mirroredProviderUsage.values()) {
            send(socket, { type: 'provider-usage', providerUsage: observation });
        }
        startHeartbeat(client, socket);
        client.onConnect?.();
    });

    // Decodes across chunk boundaries, and buffers partial lines. `toString('utf8')` tears a
    // multi-byte character in half when a frame straddles two chunks, and splitting without
    // buffering hands a half-line to `JSON.parse` — either way the frame is lost, which for a
    // delivered user message means a message that silently never arrives.
    const decoder = new StringDecoder('utf8');
    let buf = '';
    socket.on('data', (data: Buffer) => {
        buf += decoder.write(data);
        const lines = buf.split('\n');
        buf = lines.pop() ?? '';
        for (const line of lines) {
            if (!line.trim()) {
                continue;
            }
            try {
                const msg = JSON.parse(line);
                if (msg.type === 'stop') {
                    logger.debug('[UNIX CLIENT] Received stop command from daemon');
                    socket.end();
                    process.exit(0);
                }
                if (msg.type === 'rpc' && msg.rpc) {
                    // A call the daemon took in over its own API and is forwarding: abort a turn,
                    // answer a permission request, or one of the session's request/response RPCs.
                    // Handled off the socket callback for the same reason a delivery is — a slow
                    // handler must not stall the heartbeat. When the daemon attached an id it is
                    // waiting for the handler's answer, so send it back over the same socket; an
                    // older daemon sends no id and gets no reply.
                    const rpc = msg.rpc as { method: string; params?: string };
                    const rpcId = typeof msg.rpcId === 'string' ? msg.rpcId : undefined;
                    setTimeout(() => {
                        let answer: Promise<unknown>;
                        try {
                            answer = Promise.resolve(client.onRpc?.(rpc));
                        } catch (error) {
                            answer = Promise.reject(error);
                        }
                        if (!rpcId) {
                            void answer.catch(() => undefined);
                            return;
                        }
                        void answer.then(
                            (result) => send(socket, { type: 'rpc-result', rpcId, ok: true, result }),
                            (error) => send(socket, {
                                type: 'rpc-result',
                                rpcId,
                                ok: false,
                                error: error instanceof Error ? error.message : String(error),
                            }),
                        );
                    }, 0);
                }
                if (msg.type === 'agent-api' && msg.request) {
                    const requestId = typeof msg.requestId === 'string' ? msg.requestId : undefined;
                    setTimeout(() => {
                        let answer: Promise<unknown>;
                        try {
                            answer = Promise.resolve(client.onAgentApi?.(msg.request));
                        } catch (error) {
                            answer = Promise.reject(error);
                        }
                        if (!requestId) {
                            void answer.catch(() => undefined);
                            return;
                        }
                        void answer.then(
                            (value) => {
                                // The session handler answers an AgentApiResponse ({ok,result|error});
                                // the transport frame carries those fields itself. Wrapping that
                                // response under `result` again made every daemon call see
                                // `{ok:true,result:{ok:true,result:...}}` instead of the payload.
                                const record = value && typeof value === 'object' && !Array.isArray(value)
                                    ? value as Record<string, unknown>
                                    : null;
                                if (record && typeof record.ok === 'boolean') {
                                    if (record.ok === true) {
                                        send(socket, {
                                            type: 'agent-api-result',
                                            requestId,
                                            ok: true,
                                            ...(record.result !== undefined ? { result: record.result } : {}),
                                        });
                                    } else {
                                        send(socket, {
                                            type: 'agent-api-result',
                                            requestId,
                                            ok: false,
                                            error: typeof record.error === 'string' ? record.error : 'agent api failed',
                                            ...(typeof record.reason === 'string' ? { reason: record.reason } : {}),
                                        });
                                    }
                                    return;
                                }
                                send(socket, { type: 'agent-api-result', requestId, ok: true, result: value });
                            },
                            (error) => send(socket, {
                                type: 'agent-api-result',
                                requestId,
                                ok: false,
                                error: error instanceof Error ? error.message : String(error),
                                reason: 'error',
                            }),
                        );
                    }, 0);
                }
                if (msg.type === 'deliver' && msg.deliver) {
                    // A user message the daemon took in over its LAN API. Handled off the socket
                    // callback so a slow handler cannot stall the heartbeat.
                    const deliver = msg.deliver as { sessionId: string; localId: string; content: string };
                    setTimeout(() => client.onDeliver?.(deliver), 0);
                }
                if (msg.type === 'profile-response' && typeof msg.requestId === 'string') {
                    const pending = client.profileRequests.get(msg.requestId);
                    if (pending) {
                        client.profileRequests.delete(msg.requestId);
                        clearTimeout(pending.timer);
                        pending.resolve(msg as Record<string, unknown>);
                    }
                }
                if (msg.type === 'memory-response' && typeof msg.requestId === 'string') {
                    const pending = client.memoryRequests.get(msg.requestId);
                    if (pending) {
                        client.memoryRequests.delete(msg.requestId);
                        clearTimeout(pending.timer);
                        const { type: _type, requestId: _requestId, ...body } = msg as Record<string, unknown>;
                        pending.resolve(body);
                    }
                }
            } catch { /* ignore */ }
        }
    });

    socket.on('error', (err: NodeJS.ErrnoException) => {
        if (err.code === 'ENOENT' || err.code === 'ECONNREFUSED') {
            logger.debug('[UNIX CLIENT] Daemon socket not available, will retry');
        } else {
            logger.debug(`[UNIX CLIENT] Socket error: ${err.message}`);
        }
    });

    socket.on('close', () => {
        logger.debug('[UNIX CLIENT] Disconnected from daemon');
        if (client.socket === socket) {
            client.socket = null;
        }
        if (client.heartbeatTimer) { clearInterval(client.heartbeatTimer); client.heartbeatTimer = null; }
        for (const pending of client.profileRequests.values()) {
            clearTimeout(pending.timer);
            pending.resolve({ ok: false, error: 'daemon socket disconnected' });
        }
        client.profileRequests.clear();
        for (const pending of client.memoryRequests.values()) {
            clearTimeout(pending.timer);
            pending.resolve({ ok: false, error: 'daemon socket disconnected' });
        }
        client.memoryRequests.clear();
        // Reconnect after delay. Checked against this client, not a process-wide flag: a replaced
        // client is stopped for good.
        if (!client.stopped) {
            client.reconnectTimer = setTimeout(() => {
                if (!client.stopped) connect(client, helloPayload);
            }, RECONNECT_DELAY_MS);
        }
    });

    return socket;
}

/**
 * Connect to the daemon's Unix socket for real-time IPC.
 * Falls back to periodic HTTP webhook calls if socket is unavailable.
 *
 * @param helloPayload - sent as { type: 'hello', ...payload } on connection.
 * @param heartbeatFallback - called periodically when socket is disconnected
 *   (e.g., to send HTTP POST to daemon's /session-started).
 */
export function startUnixSocketClient(
    helloPayload: Record<string, unknown>,
    heartbeatFallback?: () => void,
    onDeliver?: (payload: { sessionId: string; localId: string; content: string }) => void,
    /** Forwarded calls: the same handlers the server's rpc-call reaches. */
    onRpc?: (rpc: { method: string; params?: string }) => unknown | Promise<unknown>,
    getPresence?: () => { thinking: boolean; thinkingAt: number; startedAt: number } | null,
    onConnect?: () => void,
    onAgentApi?: (request: unknown) => unknown | Promise<unknown>,
): () => void {
    // Stop a previous client if one is still active: two clients in one process would otherwise
    // fight over the daemon's heartbeat timeout.
    activeClient?.stop();

    const client: SessionSocketState = {
        socket: null,
        heartbeatTimer: null,
        reconnectTimer: null,
        stopped: false,
        onHeartbeatFallback: heartbeatFallback ?? null,
        onDeliver: onDeliver ?? null,
        onRpc: onRpc ?? null,
        onAgentApi: onAgentApi ?? null,
        getPresence: getPresence ?? null,
        profileRequests: new Map(),
        memoryRequests: new Map(),
        onConnect: onConnect ?? null,
        stop: () => {
            if (client.stopped) {
                return;
            }
            client.stopped = true;
            if (client.socket) {
                send(client.socket, { type: 'goodbye' });
                client.socket.end();
                client.socket = null;
            }
            if (client.heartbeatTimer) { clearInterval(client.heartbeatTimer); client.heartbeatTimer = null; }
            if (client.reconnectTimer) { clearTimeout(client.reconnectTimer); client.reconnectTimer = null; }
            for (const pending of client.profileRequests.values()) {
                clearTimeout(pending.timer);
                pending.resolve({ ok: false, error: 'daemon socket stopped' });
            }
            client.profileRequests.clear();
            for (const pending of client.memoryRequests.values()) {
                clearTimeout(pending.timer);
                pending.resolve({ ok: false, error: 'daemon socket stopped' });
            }
            client.memoryRequests.clear();
            if (activeClient === client) {
                activeClient = null;
            }
        },
    };
    activeClient = client;
    connect(client, helloPayload);

    return client.stop;
}

/**
 * Forwards one server-shaped update body to the daemon, for it to mirror onto its LAN socket.
 *
 * Fire-and-forget on purpose: the LAN channel is a *mirror*, so a frame lost here must never
 * affect the session's own path to the server, which is the one that actually delivers work. A
 * reader that misses a frame catches up from the session log on its next read.
 *
 * Returns false when there is no daemon socket — the session still runs, just without a mirror.
 */
export function forwardSessionEventToDaemon(event: Record<string, unknown>): boolean {
    // A state change is a snapshot, not a fire-and-forget notification: the newest one is kept
    // even when there is no socket, and replayed when one opens (see on 'connect').
    if (event.t === 'update-session') {
        rememberMirroredState(event);
    }
    // Logged at each exit so a silent drop is distinguishable from a call that never happened —
    // `send` swallows a socket that is not open, so without this the two look identical.
    const socket = activeClient?.socket ?? null;
    if (!socket) {
        logger.debug(`[UNIX CLIENT] forward ${String(event.t)} skipped: no socket`);
        return false;
    }
    if (socket.readyState !== 'open') {
        logger.debug(`[UNIX CLIENT] forward ${String(event.t)} skipped: socket state ${socket.readyState}`);
        return false;
    }
    // No log on the success path: this runs once per incoming update, and the volume would bury
    // the skips above, which are the ones worth seeing.
    send(socket, { type: 'session-event', event });
    return true;
}

/**
 * Forwards one Happy Harness Agent API event to the daemon's new API SSE fanout.
 *
 * Events are live-only and intentionally not buffered across a socket outage: the Agent API's
 * `/messages` endpoint remains the durable history, and clients resync from it when a stream
 * reconnects.
 */
export function forwardAgentApiEventToDaemon(event: Record<string, unknown>): boolean {
    const socket = activeClient?.socket ?? null;
    if (!socket || socket.readyState !== 'open') {
        return false;
    }
    send(socket, { type: 'agent-api-event', event });
    return true;
}

/**
 * Forwards a live provider account-usage reading to the daemon's usage cache.
 *
 * Fire-and-forget like the other mirrors: usage reporting sits beside inference and must never
 * affect a turn. The newest reading per profile is replayed when a daemon socket opens.
 */
export function forwardProviderUsageToDaemon(observation: ProviderUsageObservation): boolean {
    rememberProviderUsage(observation);
    const socket = activeClient?.socket ?? null;
    if (!socket || socket.readyState !== 'open') {
        return false;
    }
    send(socket, { type: 'provider-usage', providerUsage: observation });
    return true;
}

export function __resetUnixSocketClientMirrorsForTest(): void {
    mirroredState = null;
    mirroredProviderUsage.clear();
}

/**
 * Reports whether a LAN-delivered user message actually landed.
 *
 * The App marks a message sent the moment it writes it, so without this the daemon has no way to
 * tell a message that arrived and was routed from one that arrived and was dropped — and the App
 * cannot tell either. Only the session can say, because only the session knows whether the message
 * reached the agent.
 */
export function reportLanDelivery(localId: string, delivered: boolean): void {
    const socket = activeClient?.socket ?? null;
    if (!socket || socket.readyState !== 'open') {
        return;
    }
    send(socket, { type: 'lan-delivered', localId, delivered });
}

export type DaemonProfileSummary = {
    id: string;
    name: string;
    compatibility?: Record<string, boolean>;
};

export type DaemonResolvedProfile = DaemonProfileSummary & {
    environmentVariables: Record<string, string>;
    proxyRoute?: string;
    proxyViaRelay?: boolean;
};

function requestProfileFromDaemon(
    method: 'list' | 'resolve' | 'smart-select',
    profileId?: string,
    extra?: Record<string, unknown>,
    timeoutMs = 5_000,
): Promise<Record<string, unknown> | null> {
    const client = activeClient;
    const socket = client?.socket ?? null;
    if (!client || client.stopped || !socket || socket.readyState !== 'open') {
        return Promise.resolve(null);
    }
    const requestId = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    return new Promise((resolve) => {
        const timer = setTimeout(() => {
            client.profileRequests.delete(requestId);
            resolve(null);
        }, timeoutMs);
        client.profileRequests.set(requestId, { resolve: (value) => resolve(value), timer });
        try {
            send(socket, {
                type: 'profile-request',
                requestId,
                method,
                ...(profileId !== undefined ? { profileId } : {}),
                ...(extra ?? {}),
            });
        } catch {
            clearTimeout(timer);
            client.profileRequests.delete(requestId);
            resolve(null);
        }
    });
}

export async function listDaemonProfiles(): Promise<DaemonProfileSummary[] | null> {
    const reply = await requestProfileFromDaemon('list');
    if (!reply?.ok || !Array.isArray(reply.profiles)) return null;
    const profiles: DaemonProfileSummary[] = [];
    for (const item of reply.profiles) {
        if (!item || typeof item !== 'object') continue;
        const p = item as Record<string, unknown>;
        if (typeof p.id !== 'string' || typeof p.name !== 'string') continue;
        profiles.push({
            id: p.id,
            name: p.name,
            ...(p.compatibility && typeof p.compatibility === 'object' && !Array.isArray(p.compatibility)
                ? { compatibility: p.compatibility as Record<string, boolean> }
                : {}),
        });
    }
    return profiles;
}

export type DaemonSmartProfileSelection = {
    groupId: string;
    harness?: string;
    tier?: string | null;
    profile: DaemonResolvedProfile;
    reason: 'current' | 'usage';
    blocked: Array<{ profileId: string; reason: string; detail?: string }>;
};

export type DaemonSmartProfileSelectionReply =
    | { ok: true; selection: DaemonSmartProfileSelection }
    | {
        ok: false;
        error: string;
        blocked: Array<{ profileId: string; reason: string; detail?: string }>;
    };

export async function selectDaemonSmartProfileDetailed(options: {
    groupId: string;
    harness: string;
    tier?: string | null;
    currentProfileId?: string | null;
    mode?: 'human' | 'auto';
}): Promise<DaemonSmartProfileSelectionReply | null> {
    const reply = await requestProfileFromDaemon('smart-select', undefined, {
        smartProfileId: options.groupId,
        harness: options.harness,
        ...(options.tier !== undefined ? { tier: options.tier } : {}),
        ...(options.currentProfileId !== undefined ? { currentProfileId: options.currentProfileId } : {}),
        selectionMode: options.mode ?? 'human',
    }, 50_000);
    if (!reply) return null;
    const blocked = Array.isArray(reply.blocked)
        ? reply.blocked.filter((item): item is { profileId: string; reason: string; detail?: string } =>
            !!item && typeof item === 'object' && typeof (item as any).profileId === 'string' && typeof (item as any).reason === 'string')
        : [];
    if (!reply.ok || !reply.selection || typeof reply.selection !== 'object') {
        return {
            ok: false,
            error: typeof reply.error === 'string' ? reply.error : 'smart profile selection failed',
            blocked,
        };
    }
    const selection = reply.selection as Record<string, unknown>;
    const rawProfile = selection.profile;
    if (!rawProfile || typeof rawProfile !== 'object') return null;
    const p = rawProfile as Record<string, unknown>;
    if (typeof p.id !== 'string' || typeof p.name !== 'string' || !p.environmentVariables || typeof p.environmentVariables !== 'object') {
        return { ok: false, error: 'smart profile selection reply is malformed', blocked };
    }
    const environmentVariables: Record<string, string> = {};
    for (const [key, value] of Object.entries(p.environmentVariables as Record<string, unknown>)) {
        if (typeof value === 'string') environmentVariables[key] = value;
    }
    return {
        ok: true,
        selection: {
        groupId: typeof selection.groupId === 'string' ? selection.groupId : options.groupId,
        ...(typeof selection.harness === 'string' ? { harness: selection.harness } : {}),
        ...(typeof selection.tier === 'string' || selection.tier === null ? { tier: selection.tier as string | null } : {}),
        profile: {
            id: p.id,
            name: p.name,
            ...(p.compatibility && typeof p.compatibility === 'object' && !Array.isArray(p.compatibility)
                ? { compatibility: p.compatibility as Record<string, boolean> }
                : {}),
            environmentVariables,
            ...(typeof p.proxyRoute === 'string' ? { proxyRoute: p.proxyRoute } : {}),
            ...(typeof p.proxyViaRelay === 'boolean' ? { proxyViaRelay: p.proxyViaRelay } : {}),
        },
        reason: selection.reason === 'current' ? 'current' : 'usage',
        blocked: Array.isArray(selection.blocked)
            ? selection.blocked.filter((item): item is { profileId: string; reason: string; detail?: string } =>
                !!item && typeof item === 'object' && typeof (item as any).profileId === 'string' && typeof (item as any).reason === 'string')
            : [],
        },
    };
}

export async function selectDaemonSmartProfile(options: {
    groupId: string;
    harness: string;
    tier?: string | null;
    currentProfileId?: string | null;
    mode?: 'human' | 'auto';
}): Promise<DaemonSmartProfileSelection | null> {
    const reply = await selectDaemonSmartProfileDetailed(options);
    return reply?.ok ? reply.selection : null;
}

export async function resolveDaemonProfile(profileId: string): Promise<DaemonResolvedProfile | null> {
    const reply = await requestProfileFromDaemon('resolve', profileId);
    if (!reply?.ok || !reply.profile || typeof reply.profile !== 'object') return null;
    const p = reply.profile as Record<string, unknown>;
    if (typeof p.id !== 'string' || typeof p.name !== 'string' || !p.environmentVariables || typeof p.environmentVariables !== 'object') {
        return null;
    }
    const environmentVariables: Record<string, string> = {};
    for (const [key, value] of Object.entries(p.environmentVariables as Record<string, unknown>)) {
        if (typeof value === 'string') environmentVariables[key] = value;
    }
    return {
        id: p.id,
        name: p.name,
        ...(p.compatibility && typeof p.compatibility === 'object' && !Array.isArray(p.compatibility)
            ? { compatibility: p.compatibility as Record<string, boolean> }
            : {}),
        environmentVariables,
        ...(typeof p.proxyRoute === 'string' ? { proxyRoute: p.proxyRoute } : {}),
        ...(typeof p.proxyViaRelay === 'boolean' ? { proxyViaRelay: p.proxyViaRelay } : {}),
    };
}

/**
 * Ask the daemon's memory service to execute one operation for this session.
 *
 * Returns null when no session socket is open (for example a terminal-started session); a daemon
 * that answered with an error resolves `{ ok: false, error }`.
 */
export async function requestDaemonMemory(
    request: Record<string, unknown>,
    timeoutMs = 10_000,
): Promise<Record<string, unknown> | null> {
    const client = activeClient;
    const socket = client?.socket ?? null;
    if (!client || client.stopped || !socket || socket.readyState !== 'open') {
        return null;
    }
    const requestId = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
    return new Promise((resolve) => {
        const timer = setTimeout(() => {
            client.memoryRequests.delete(requestId);
            resolve(null);
        }, timeoutMs);
        client.memoryRequests.set(requestId, { resolve: (value) => resolve(value), timer });
        try {
            send(socket, { type: 'memory-request', requestId, request });
        } catch {
            clearTimeout(timer);
            client.memoryRequests.delete(requestId);
            resolve(null);
        }
    });
}

/**
 * Check if daemon is reachable via Unix socket without registering.
 */
export function isDaemonReachable(): Promise<boolean> {
    return new Promise((resolve) => {
        const test = createConnection(SOCKET_PATH);
        test.on('connect', () => { test.end(); resolve(true); });
        test.on('error', () => resolve(false));
        setTimeout(() => { test.destroy(); resolve(false); }, 1_000);
    });
}
