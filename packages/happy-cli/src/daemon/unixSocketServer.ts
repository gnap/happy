import { createServer, Server, Socket } from 'node:net';
import { StringDecoder } from 'node:string_decoder';
import { unlinkSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import { logger } from '@/ui/logger';
import type { AgentApiRequest, AgentApiResponse } from './agentApiTypes';

export interface DaemonSocketMessage {
    type: 'hello' | 'heartbeat' | 'goodbye' | 'session-event' | 'agent-api-event' | 'lan-delivered' | 'profile-request' | 'profile-response' | 'memory-request' | 'memory-response' | 'rpc-result' | 'agent-api' | 'agent-api-result' | 'provider-usage';
    sessionId?: string;
    pid?: number;
    sessionTag?: string;
    /** The public lineage name; the stable wire address for a local-first session. */
    sessionUid?: string;
    /** The server id once the server has named the session; absent while creation is local-first. */
    serverSessionId?: string;
    /** True while this session exists without a server id. */
    localFirst?: boolean;
    /** The process has built its real server client; the daemon must not mirror state for it. */
    adopted?: boolean;
    metadata?: Record<string, unknown>;
    /** Current turn state at the moment of the hello, so a restarted daemon has a snapshot. */
    presence?: { thinking: boolean; thinkingAt: number; startedAt: number } | null;
    /**
     * A server-shaped update body the session just received, forwarded so the daemon can mirror it
     * onto the LAN socket. Only the body: the daemon re-wraps it in the same `update` envelope the
     * server uses, which is what makes the LAN channel protocol-transparent to the App.
     */
    event?: Record<string, unknown>;
    /** For `lan-delivered`: which message, and whether the session routed it. */
    localId?: string;
    delivered?: boolean;
    /** For `profile-request` / `profile-response` and agent-api: one request/answer pair over the session socket. */
    requestId?: string;
    /** For `memory-request`: the operation payload handled by the daemon's memory service. */
    request?: unknown;
    /** For `provider-usage`: a live account-usage reading reported by the session provider. */
    providerUsage?: unknown;
    /** For `rpc` / `rpc-result`: one forwarded session RPC and its encrypted result. */
    rpcId?: string;
    result?: unknown;
    method?: string;
    profileId?: string;
    /** Smart Profile selection request fields, carried on profile-request. */
    smartProfileId?: string;
    harness?: string;
    tier?: string | null;
    currentProfileId?: string | null;
    selectionMode?: 'human' | 'auto';
    ok?: boolean;
    /** Agent API refusal reason carried with `agent-api-result` failures. */
    reason?: string;
    profiles?: unknown;
    profile?: unknown;
    error?: string;
}

interface SessionSocketState {
    sessionId: string | null;
    sessionTag: string | null;
    pid: number | null;
}

export type SessionRegistrationHandler = (
    socket: Socket,
    msg: DaemonSocketMessage,
) => void;

export type SessionDisconnectHandler = (
    sessionId: string | null,
) => void;

/**
 * A session forwarding one of its own server-shaped updates, so the daemon can mirror it onto the
 * LAN socket. The daemon does not otherwise see session traffic — the session talks to the server
 * directly — which is why this leg has to exist for a LAN socket to carry live messages at all.
 */
export type SessionEventHandler = (
    sessionId: string | null,
    event: Record<string, unknown>,
) => void;

/**
 * A session reporting whether a LAN-delivered user message reached it. The daemon relays this to
 * the App, which otherwise has no way to tell a delivered message from a dropped one.
 */
export type LanDeliveryHandler = (
    sessionId: string | null,
    localId: string,
    delivered: boolean,
) => void;

/** A Happy Harness session forwarding one new Agent API event for the daemon SSE stream. */
export type AgentApiEventHandler = (
    sessionId: string | null,
    event: Record<string, unknown>,
) => void;

/** A session forwarding an account-level usage reading reported during inference. */
export type ProviderUsageHandler = (
    sessionId: string | null,
    observation: unknown,
) => void;

const SOCKET_BASE = process.env.HAPPY_HOME_DIR || join(homedir(), '.happy');
const SOCKET_PATH = join(SOCKET_BASE, 'daemon.sock');
const HEARTBEAT_TIMEOUT_MS = 12_000; // 12s without heartbeat = dead (2x heartbeat interval)

/**
 * Start Unix Domain Socket server for daemon ↔ session IPC.
 * Sessions connect and register via { type: 'hello' } messages.
 * Heartbeat-based liveness detection replaces periodic HTTP webhook polling.
 */
export function startUnixSocketServer(callbacks: {
    onSessionHello: SessionRegistrationHandler;
    onSessionDisconnect: SessionDisconnectHandler;
    onSessionEvent: SessionEventHandler;
    onLanDelivery: LanDeliveryHandler;
    /** Happy Harness Agent API live events (only happy-agent sessions send these). */
    onAgentApiEvent?: AgentApiEventHandler;
    /** Live account usage reported by a session provider (for the daemon's usage cache). */
    onProviderUsage?: ProviderUsageHandler;
    /** Resolve a profile-vault request for a registered session; answer travels back on the socket. */
    onProfileRequest?: (
        address: { sessionId: string | null; sessionTag: string | null },
        request: DaemonSocketMessage,
    ) => Promise<Record<string, unknown>> | Record<string, unknown>;
    /** Execute a memory-service request for a registered session; the answer travels back. */
    onMemoryRequest?: (
        address: { sessionId: string | null; sessionTag: string | null },
        request: DaemonSocketMessage,
    ) => Promise<Record<string, unknown>> | Record<string, unknown>;
}): {
    stop: () => Promise<void>;
    socketPath: string;
    isSessionConnected: (sessionId: string) => boolean;
    /** Delivers a message to a session's process. False when it holds no live socket. */
    sendToSession: (sessionId: string, message: Record<string, unknown>) => boolean;
    /**
     * Sends one session RPC over the daemon↔session socket and waits for the session's answer.
     *
     * The daemon is only the carrier: `params` and `result` stay the session's ciphertext. This
     * is the request/response counterpart of `sendToSession`, used by the LAN session RPC route.
     */
    requestSessionRpc: (
        sessionId: string,
        method: string,
        params: string,
        timeoutMs?: number,
    ) => Promise<{ ok: boolean; result?: unknown; error?: string; reason?: 'absent' | 'timeout' | 'error' }>;
    /** Sends one Happy Harness Agent API request to the live session process. */
    requestAgentApi: (
        sessionId: string,
        request: AgentApiRequest,
        timeoutMs?: number,
    ) => Promise<AgentApiResponse>;
} {
    /** Set of session IDs with active socket connections. Survives daemon restart gaps. */
    const connectedSessions = new Set<string>();
    /**
     * The sockets themselves, so the daemon can reach a session rather than only hear from it.
     * This is what lets a message that arrived over the daemon's LAN API — with the server
     * unreachable — still reach the session process that can act on it.
     */
    const sessionSockets = new Map<string, Socket[]>();
    const pendingRpc = new Map<string, {
        socket: Socket;
        resolve: (value: { ok: boolean; result?: unknown; error?: string; reason?: 'absent' | 'timeout' | 'error' }) => void;
        timer: ReturnType<typeof setTimeout>;
    }>();
    const pendingAgentApi = new Map<string, {
        socket: Socket;
        resolve: (value: AgentApiResponse) => void;
        timer: ReturnType<typeof setTimeout>;
    }>();
    const settlePendingForSocket = (socket: Socket, error: string) => {
        for (const [id, pending] of pendingRpc) {
            if (pending.socket !== socket) continue;
            pendingRpc.delete(id);
            clearTimeout(pending.timer);
            pending.resolve({ ok: false, error, reason: 'error' });
        }
        for (const [id, pending] of pendingAgentApi) {
            if (pending.socket !== socket) continue;
            pendingAgentApi.delete(id);
            clearTimeout(pending.timer);
            pending.resolve({ ok: false, error, reason: 'error' });
        }
    };
    const liveSocketFor = (sessionId: string): Socket | undefined =>
        [...(sessionSockets.get(sessionId) ?? [])].reverse().find((candidate) => !candidate.destroyed && candidate.writable);
    // Clean up stale socket file from previous daemon run
    if (existsSync(SOCKET_PATH)) {
        try { unlinkSync(SOCKET_PATH); } catch { /* ignore */ }
    }

    const server: Server = createServer((socket: Socket) => {
        const state: SessionSocketState = { sessionId: null, sessionTag: null, pid: null };
        let buf = '';
        // Decodes across chunk boundaries. `Buffer.toString('utf8')` tears a multi-byte character
        // in half when a frame straddles two chunks, and the replacement characters that produces
        // make the line unparseable — which dropped forwarded message frames (full of CJK) while
        // the small ASCII hello/heartbeat frames sailed through.
        const decoder = new StringDecoder('utf8');
        let heartbeatTimer: ReturnType<typeof setTimeout> | null = null;

        const resetHeartbeat = () => {
            if (heartbeatTimer) clearTimeout(heartbeatTimer);
            heartbeatTimer = setTimeout(() => {
                logger.debug(`[UNIX SOCKET] Heartbeat timeout for session ${state.sessionId ?? 'unknown'}`);
                socket.destroy();
            }, HEARTBEAT_TIMEOUT_MS);
        };

        socket.on('data', (data: Buffer) => {
            buf += decoder.write(data);
            const lines = buf.split('\n');
            buf = lines.pop() ?? ''; // keep incomplete line in buffer

            for (const line of lines) {
                if (!line.trim()) continue;
                let msg: DaemonSocketMessage;
                try {
                    msg = JSON.parse(line);
                } catch (error) {
                    // Head, tail and length, not a truncated head: a frame that was torn, doubled,
                    // or genuinely malformed all look identical in the first 80 characters, which
                    // is exactly what made the previous occurrence undiagnosable.
                    logger.debug(
                        `[UNIX SOCKET] Invalid JSON from session (${line.length} bytes, ${String(error)}):` +
                        ` head=${line.slice(0, 60)} … tail=${line.slice(-60)}`,
                    );
                    continue;
                }
                // Parsing and handling are caught separately: sharing one catch reported every
                // handler error as malformed JSON, and sent the reader looking at the bytes
                // instead of at the code. The frame is already known to be well-formed here.
                try {
                    switch (msg.type) {
                        case 'hello':
                            state.sessionId = msg.sessionId ?? null;
                            state.sessionTag = msg.sessionTag ?? null;
                            state.pid = msg.pid ?? null;
                            if (state.sessionId) {
                                connectedSessions.add(state.sessionId);
                                // A stack, newest last: two processes can claim one session id
                                // (a slow restart that lands after its replacement), and when the
                                // newer one dies the older, still-live one must become reachable again.
                                const open = (sessionSockets.get(state.sessionId) ?? []).filter((existing) => existing !== socket);
                                open.push(socket);
                                sessionSockets.set(state.sessionId, open);
                            }
                            logger.debug(`[UNIX SOCKET] Session ${msg.sessionId} registered (pid=${msg.pid})`);
                            callbacks.onSessionHello(socket, msg);
                            resetHeartbeat();
                            break;
                        case 'heartbeat':
                            resetHeartbeat();
                            break;
                        case 'session-event':
                            // Liveness is implied by the heartbeat, so this frame only carries the
                            // body; a malformed one is dropped rather than tearing down the socket.
                            // Only the drops are logged: this runs per incoming update, and the
                            // success path would bury the cases worth seeing.
                            if (!state.sessionId || !msg.event) {
                                logger.debug(
                                    `[UNIX SOCKET] session-event dropped: ${state.sessionId ? 'no event' : 'not registered'}`,
                                );
                            }
                            if (state.sessionId && msg.event) {
                                callbacks.onSessionEvent(state.sessionId, msg.event);
                            }
                            break;
                        case 'agent-api-event':
                            if (state.sessionId && msg.event && callbacks.onAgentApiEvent) {
                                callbacks.onAgentApiEvent(state.sessionId, msg.event);
                            }
                            break;
                        case 'provider-usage':
                            if (msg.providerUsage && callbacks.onProviderUsage) {
                                callbacks.onProviderUsage(state.sessionId, msg.providerUsage);
                            }
                            break;
                        case 'lan-delivered':
                            if (state.sessionId && typeof msg.localId === 'string') {
                                callbacks.onLanDelivery(state.sessionId, msg.localId, msg.delivered === true);
                            }
                            break;
                        case 'rpc-result': {
                            if (typeof msg.rpcId !== 'string') break;
                            const pending = pendingRpc.get(msg.rpcId);
                            if (!pending) break;
                            pendingRpc.delete(msg.rpcId);
                            clearTimeout(pending.timer);
                            pending.resolve(msg.ok === false
                                ? { ok: false, error: typeof msg.error === 'string' ? msg.error : 'session rpc failed', reason: 'error' }
                                : { ok: true, ...(msg.result !== undefined ? { result: msg.result } : {}) });
                            break;
                        }
                        case 'agent-api-result': {
                            if (typeof msg.requestId !== 'string') break;
                            const pending = pendingAgentApi.get(msg.requestId);
                            if (!pending) break;
                            pendingAgentApi.delete(msg.requestId);
                            clearTimeout(pending.timer);
                            const reason = msg.reason === 'absent' || msg.reason === 'conflict'
                                || msg.reason === 'forbidden' || msg.reason === 'timeout'
                                || msg.reason === 'unsupported'
                                || msg.reason === 'invalid' || msg.reason === 'error'
                                ? msg.reason
                                : 'error';
                            pending.resolve(msg.ok === false
                                ? { ok: false, error: typeof msg.error === 'string' ? msg.error : 'agent api failed', reason }
                                : { ok: true, ...(msg.result !== undefined ? { result: msg.result } : {}) });
                            break;
                        }
                        case 'profile-request': {
                            if (!state.sessionId || typeof msg.requestId !== 'string') break;
                            const reply = (body: Record<string, unknown>) => {
                                if (!socket.destroyed && socket.writable) {
                                    socket.write(`${JSON.stringify({ type: 'profile-response', requestId: msg.requestId, ...body })}\n`);
                                }
                            };
                            if (!callbacks.onProfileRequest) {
                                reply({ ok: false, error: 'profile vault is not available' });
                                break;
                            }
                            void Promise.resolve(callbacks.onProfileRequest({ sessionId: state.sessionId, sessionTag: state.sessionTag }, msg))
                                .then((body) => reply(body && typeof body === 'object' ? body : { ok: false, error: 'invalid profile response' }))
                                .catch((error) => reply({ ok: false, error: error instanceof Error ? error.message : String(error) }));
                            break;
                        }
                        case 'memory-request': {
                            if ((!state.sessionId && !state.sessionTag) || typeof msg.requestId !== 'string') break;
                            const reply = (body: Record<string, unknown>) => {
                                if (!socket.destroyed && socket.writable) {
                                    socket.write(`${JSON.stringify({ type: 'memory-response', requestId: msg.requestId, ...body })}\n`);
                                }
                            };
                            if (!callbacks.onMemoryRequest) {
                                reply({ ok: false, error: 'memory service is not available' });
                                break;
                            }
                            void Promise.resolve(callbacks.onMemoryRequest(
                                { sessionId: state.sessionId, sessionTag: state.sessionTag },
                                msg,
                            ))
                                .then((body) => reply(body && typeof body === 'object' ? body : { ok: false, error: 'invalid memory response' }))
                                .catch((error) => reply({ ok: false, error: error instanceof Error ? error.message : String(error) }));
                            break;
                        }
                        case 'goodbye':
                            logger.debug(`[UNIX SOCKET] Session ${state.sessionId} sent goodbye`);
                            if (heartbeatTimer) clearTimeout(heartbeatTimer);
                            socket.end();
                            break;
                    }
                } catch (error) {
                    logger.debug(
                        `[UNIX SOCKET] ${msg.type} frame from session ${state.sessionId ?? 'unknown'} failed to handle: ${String(error)}`,
                    );
                }
            }
        });

        socket.on('close', () => {
            if (heartbeatTimer) clearTimeout(heartbeatTimer);
            settlePendingForSocket(socket, 'session socket disconnected');
            if (state.sessionId) {
                const remaining = (sessionSockets.get(state.sessionId) ?? []).filter((existing) => existing !== socket && !existing.destroyed);
                if (remaining.length > 0) {
                    sessionSockets.set(state.sessionId, remaining);
                } else {
                    sessionSockets.delete(state.sessionId);
                    connectedSessions.delete(state.sessionId);
                }
            }
            logger.debug(`[UNIX SOCKET] Session ${state.sessionId} disconnected`);
            callbacks.onSessionDisconnect(state.sessionId);
        });

        socket.on('error', (err: Error) => {
            logger.debug(`[UNIX SOCKET] Session socket error: ${err.message}`);
            socket.destroy();
        });
    });

    server.listen(SOCKET_PATH, () => {
        logger.debug(`[UNIX SOCKET] Listening on ${SOCKET_PATH}`);
    });

    server.on('error', (err: Error) => {
        logger.debug(`[UNIX SOCKET] Server error: ${err.message}`);
    });

    return {
        socketPath: SOCKET_PATH,
        isSessionConnected: (sessionId: string) => connectedSessions.has(sessionId),
        sendToSession: (sessionId: string, message: Record<string, unknown>) => {
            // `writable` rather than just a lookup: a socket can linger after the peer is gone, and
            // reporting success for a write nobody receives would be worse than reporting failure.
            const socket = liveSocketFor(sessionId);
            if (!socket) {
                return false;
            }
            // Same newline-delimited framing the sessions use on the way in.
            socket.write(`${JSON.stringify(message)}\n`);
            return true;
        },
        requestSessionRpc: (sessionId, method, params, timeoutMs = 60_000) => {
            const socket = liveSocketFor(sessionId);
            if (!socket) {
                return Promise.resolve({ ok: false, error: 'no live session by that id on this machine', reason: 'absent' });
            }
            const rpcId = randomUUID();
            return new Promise((resolve) => {
                const timer = setTimeout(() => {
                    if (!pendingRpc.delete(rpcId)) return;
                    resolve({ ok: false, error: 'session rpc timed out', reason: 'timeout' });
                }, timeoutMs);
                timer.unref?.();
                pendingRpc.set(rpcId, { socket, resolve, timer });
                try {
                    socket.write(`${JSON.stringify({ type: 'rpc', rpcId, rpc: { method, params } })}\n`);
                } catch (error) {
                    pendingRpc.delete(rpcId);
                    clearTimeout(timer);
                    resolve({ ok: false, error: error instanceof Error ? error.message : String(error), reason: 'error' });
                }
            });
        },
        requestAgentApi: (sessionId, request, timeoutMs = 60_000) => {
            const socket = liveSocketFor(sessionId);
            if (!socket) {
                return Promise.resolve({ ok: false, error: 'no live session by that id on this machine', reason: 'absent' } as AgentApiResponse);
            }
            const requestId = randomUUID();
            return new Promise((resolve) => {
                const timer = setTimeout(() => {
                    if (!pendingAgentApi.delete(requestId)) return;
                    resolve({ ok: false, error: 'agent api request timed out', reason: 'timeout' });
                }, timeoutMs);
                timer.unref?.();
                pendingAgentApi.set(requestId, { socket, resolve, timer });
                try {
                    socket.write(`${JSON.stringify({ type: 'agent-api', requestId, request })}\n`);
                } catch (error) {
                    pendingAgentApi.delete(requestId);
                    clearTimeout(timer);
                    resolve({ ok: false, error: error instanceof Error ? error.message : String(error), reason: 'error' });
                }
            });
        },
        stop: async () => {
            return new Promise<void>((resolve) => {
                server.close(() => {
                    if (existsSync(SOCKET_PATH)) {
                        try { unlinkSync(SOCKET_PATH); } catch { /* ignore */ }
                    }
                    logger.debug('[UNIX SOCKET] Server stopped');
                    resolve();
                });
            });
        },
    };
}
