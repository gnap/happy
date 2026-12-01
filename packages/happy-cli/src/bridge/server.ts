/**
 * The bridge's two listeners and the protocol they serve.
 *
 * One loopback HTTP server carries bus traffic: peer registration, the peer list, sends and turn
 * events. One Unix-socket server (0600) carries the control interface the CLI uses. Both share
 * the same registry and store, and both are deliberately small: the bridge routes and records, it
 * never talks to a model or to the server.
 *
 * Sessions prove themselves with a token minted at registration, so the loopback port cannot be
 * used to impersonate a session by guessing its peer id. The control socket relies on filesystem
 * permissions instead, exactly like a 0600 config file.
 */

import { chmodSync, existsSync, unlinkSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { randomUUID } from 'node:crypto';
import { z, ZodError } from 'zod';
import { logger } from '@/ui/logger';
import { SessionRegistry } from './registry';
import { BridgeStore } from './store';
import type {
    BridgeMessage,
    BridgePeerView,
    BridgeStatus,
    RegisteredSession,
} from './types';

const MAX_BODY_BYTES = 64 * 1024;
const DELIVERY_TIMEOUT_MS = 10_000;

export type BridgeServerDeps = {
    store: BridgeStore;
    version: string;
    /** The control interface reports where the bridge actually listens. */
    describe: () => { port: number; startedAt: number };
};

export type BridgeServerHandle = {
    port: number;
    socketPath: string;
    registry: SessionRegistry;
    close: () => Promise<void>;
};

class HttpError extends Error {
    constructor(
        readonly status: number,
        message: string,
        readonly code?: string,
    ) {
        super(message);
    }
}

const registerBody = z.object({
    peerId: z.string().min(1),
    agent: z.enum(['claude', 'codex', 'cursor', 'gemini']),
    pid: z.number().int().positive(),
    threadId: z.string().min(1).optional(),
    directory: z.string().min(1).optional(),
    inboundUrl: z.string().url(),
}).refine((value) => value.agent !== 'codex' || typeof value.threadId === 'string', {
    message: 'a codex registration needs a threadId',
});

const unregisterBody = z.object({
    peerId: z.string().min(1),
    token: z.string().min(1),
});

const sendBody = z.object({
    fromPeerId: z.string().min(1),
    token: z.string().min(1),
    toPeerId: z.string().min(1).optional(),
    text: z.string().min(1).max(32_000),
    replyTo: z.string().min(1).optional(),
});

const eventBody = z.object({
    msgId: z.string().min(1),
    type: z.enum(['turn_started', 'turn_completed', 'failed']),
    threadId: z.string().min(1).optional(),
    turnId: z.string().min(1).optional(),
    error: z.string().optional(),
});

type Handler = (req: IncomingMessage, res: ServerResponse) => Promise<void>;

type FullDeps = BridgeServerDeps & { registry: SessionRegistry };

/**
 * Starts both listeners. The loopback port is chosen by the OS; the control socket takes the
 * caller's path and is chmodded 0600 after it is bound.
 */
export async function startBridgeServer(
    deps: BridgeServerDeps,
    options: { port?: number; socketPath: string },
): Promise<BridgeServerHandle> {
    const registry = new SessionRegistry();
    const full: FullDeps = { ...deps, registry };

    const api = createServer((req, res) => {
        void serve((request, response) => handleApi(request, response, full), req, res);
    });
    await listenTcp(api, options.port ?? 0);
    const port = (api.address() as AddressInfo).port;

    if (existsSync(options.socketPath)) unlinkSync(options.socketPath);
    const control = createServer((req, res) => {
        void serve((request, response) => handleControl(request, response, full), req, res);
    });
    await listenSocket(control, options.socketPath);
    chmodSync(options.socketPath, 0o600);

    logger.info(`[bridge] api listening on 127.0.0.1:${port}; control ${options.socketPath}`);

    return {
        port,
        socketPath: options.socketPath,
        registry,
        close: async () => {
            api.closeAllConnections?.();
            control.closeAllConnections?.();
            await Promise.all([closeServer(api), closeServer(control)]);
            try {
                if (existsSync(options.socketPath)) unlinkSync(options.socketPath);
            } catch {
                // The socket is best-effort cleanup; a stale path is removed on the next start.
            }
        },
    };
}

function peerView(session: RegisteredSession, alive: boolean): BridgePeerView {
    return {
        peerId: session.peerId,
        agent: session.agent,
        pid: session.pid,
        ...(session.directory ? { directory: session.directory } : {}),
        ...(session.threadId ? { threadId: session.threadId } : {}),
        registeredAt: session.registeredAt,
        alive,
    };
}

async function handleApi(req: IncomingMessage, res: ServerResponse, deps: FullDeps): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://bridge.invalid');
    const method = req.method ?? 'GET';

    if (method === 'GET' && url.pathname === '/health') {
        return sendJson(res, 200, {
            ok: true,
            peers: deps.registry.listLive().length,
            messages: deps.store.messageCount(),
        });
    }

    if (method === 'POST' && url.pathname === '/peers/register') {
        const body = registerBody.parse(await readBody(req));
        const session = deps.registry.register(body);
        logger.info(`[bridge] peer registered: ${body.agent} ${body.peerId} pid=${body.pid}${body.threadId ? ` thread=${body.threadId}` : ''}${body.directory ? ` dir=${body.directory}` : ''}`);
        return sendJson(res, 200, { inboundToken: session.token });
    }

    if (method === 'POST' && url.pathname === '/peers/unregister') {
        const body = unregisterBody.parse(await readBody(req));
        if (!deps.registry.unregister(body.peerId, body.token)) {
            throw new HttpError(401, 'unknown peer or bad token');
        }
        logger.info(`[bridge] peer unregistered: ${body.peerId}`);
        return sendJson(res, 200, { ok: true });
    }

    if (method === 'GET' && url.pathname === '/peers') {
        const token = req.headers['x-bridge-token'];
        const caller = typeof token === 'string' ? deps.registry.getLiveByToken(token) : null;
        if (!caller) {
            throw new HttpError(401, 'unknown peer or bad token');
        }
        const peers = deps.registry.listLive()
            .filter((session) => session.peerId !== caller.peerId)
            .map((session) => peerView(session, true));
        return sendJson(res, 200, { peers });
    }

    if (method === 'POST' && url.pathname === '/send') {
        return handleSend(req, res, deps);
    }

    const events = /^\/peers\/([^/]+)\/events$/.exec(url.pathname);
    if (method === 'POST' && events) {
        return handleEvent(req, res, deps, decodeURIComponent(events[1]));
    }

    throw new HttpError(404, 'not found');
}

async function handleSend(req: IncomingMessage, res: ServerResponse, deps: FullDeps): Promise<void> {
    const body = sendBody.parse(await readBody(req));
    const sender = deps.registry.getLive(body.fromPeerId);
    if (!sender || sender.token !== body.token) {
        throw new HttpError(401, 'unknown peer or bad token');
    }

    const targetPeerId = resolveTargetPeerId(deps, sender, body);
    // Registered first, alive second: a peer whose process is gone is a different answer from a
    // peer id that was never on the bus.
    const registered = deps.registry.get(targetPeerId);
    if (!registered) {
        throw new HttpError(404, `no peer ${targetPeerId} on this bridge`, 'unknown_target');
    }
    const target = deps.registry.getLive(targetPeerId);
    if (!target) {
        throw new HttpError(409, `peer ${targetPeerId} is not attached to the bridge`, 'peer_offline');
    }

    const message = deps.store.createMessage({
        msgId: randomUUID(),
        fromPeerId: sender.peerId,
        fromAgent: sender.agent,
        toPeerId: target.peerId,
        toAgent: target.agent,
        ...(body.replyTo ? { replyTo: body.replyTo } : {}),
        ...(target.threadId ? { threadId: target.threadId } : {}),
        text: body.text,
    });

    const delivery = await deliverTurn(target, message, sender.directory);
    if (delivery.ok) {
        deps.store.updateMessage(message.msgId, { status: 'injected' });
        if (body.replyTo) markReplied(deps.store, body.replyTo, sender);
        logger.info(`[bridge] ${message.fromAgent} ${message.fromPeerId} → ${message.toAgent} ${message.toPeerId} ${message.msgId} injected${message.replyTo ? ` (reply to ${message.replyTo})` : ''}`);
        return sendJson(res, 200, { msgId: message.msgId, status: 'injected' });
    }

    deps.store.updateMessage(message.msgId, { status: 'failed', error: delivery.error });
    logger.warn(`[bridge] ${message.fromAgent} ${message.fromPeerId} → ${message.toAgent} ${message.toPeerId} ${message.msgId} failed: ${delivery.error}`);
    return sendJson(res, 200, { msgId: message.msgId, status: 'failed', error: delivery.error });
}

/**
 * Who this send is for.
 *
 * A reply names the message it answers, and that message names its sender — the sender is the
 * only party a reply can go to, which is the whole reason a reply does not need `to`. A new
 * message names its target. Asking for both is allowed only when they agree.
 */
function resolveTargetPeerId(
    deps: FullDeps,
    sender: RegisteredSession,
    body: z.infer<typeof sendBody>,
): string {
    if (body.replyTo) {
        const original = deps.store.getMessage(body.replyTo);
        if (!original) {
            throw new HttpError(404, `no bridge message ${body.replyTo}`, 'unknown_message');
        }
        if (original.toPeerId !== sender.peerId) {
            throw new HttpError(403, 'that message was not addressed to this session', 'not_your_message');
        }
        if (body.toPeerId && body.toPeerId !== original.fromPeerId) {
            throw new HttpError(400, 'reply_to and to name different peers', 'conflicting_target');
        }
        return original.fromPeerId;
    }

    if (!body.toPeerId) {
        throw new HttpError(400, 'send_to_peer needs a target: use to=<peerId>, or reply_to=<message id>', 'no_target');
    }
    if (body.toPeerId === sender.peerId) {
        throw new HttpError(400, 'a session cannot send to itself', 'self_target');
    }
    return body.toPeerId;
}

async function handleEvent(
    req: IncomingMessage,
    res: ServerResponse,
    deps: FullDeps,
    peerId: string,
): Promise<void> {
    const token = req.headers['x-bridge-token'];
    const session = deps.registry.getLive(peerId);
    if (!session || typeof token !== 'string' || session.token !== token) {
        throw new HttpError(401, 'unknown peer or bad token');
    }

    const body = eventBody.parse(await readBody(req));
    const message = deps.store.getMessage(body.msgId);
    if (!message) {
        throw new HttpError(404, 'unknown message');
    }
    if (message.toPeerId !== session.peerId) {
        throw new HttpError(403, 'message was not addressed to this session');
    }

    if (body.type === 'failed') {
        if (message.status !== 'replied') {
            deps.store.updateMessage(message.msgId, {
                status: 'failed',
                error: body.error ?? 'target reported failure',
                ...(body.turnId ? { turnId: body.turnId } : {}),
            });
        }
        return sendJson(res, 200, { ok: true });
    }

    if (body.type === 'turn_started') {
        if (message.status === 'accepted' || message.status === 'injected' || message.status === 'running') {
            deps.store.updateMessage(message.msgId, {
                status: 'running',
                ...(body.turnId ? { turnId: body.turnId } : {}),
                ...(body.threadId ? { threadId: body.threadId } : {}),
            });
        }
        return sendJson(res, 200, { ok: true });
    }

    // turn_completed: the target ran the turn. It may still choose to reply through the bridge,
    // so the message stays `running` and the completion is recorded as a timestamp.
    if (message.status !== 'failed' && message.status !== 'replied') {
        deps.store.updateMessage(message.msgId, {
            status: 'running',
            turnCompletedAt: Date.now(),
            ...(body.turnId ? { turnId: body.turnId } : {}),
            ...(body.threadId ? { threadId: body.threadId } : {}),
        });
    }
    return sendJson(res, 200, { ok: true });
}

async function handleControl(req: IncomingMessage, res: ServerResponse, deps: FullDeps): Promise<void> {
    const url = new URL(req.url ?? '/', 'http://bridge.invalid');
    const method = req.method ?? 'GET';

    if (method === 'GET' && url.pathname === '/status') {
        const { port, startedAt } = deps.describe();
        const status: BridgeStatus = {
            ok: true,
            pid: process.pid,
            port,
            startedAt,
            version: deps.version,
            peers: deps.registry.list().map((session) => peerView(session, deps.registry.isAlive(session.pid))),
            messages: deps.store.messageCount(),
        };
        return sendJson(res, 200, status);
    }

    if (method === 'GET' && url.pathname === '/peers') {
        return sendJson(res, 200, { peers: deps.registry.listLive().map((session) => peerView(session, true)) });
    }

    if (method === 'GET' && url.pathname === '/messages') {
        return sendJson(res, 200, { messages: deps.store.listMessages(parseLimit(url.searchParams.get('limit'))) });
    }

    throw new HttpError(404, 'not found');
}

/** Posts one turn to the target's adapter. A refusal is a failed message, not a bridge error. */
async function deliverTurn(
    target: RegisteredSession,
    message: BridgeMessage,
    fromDirectory: string | undefined,
): Promise<{ ok: boolean; error?: string }> {
    const url = `${target.inboundUrl.replace(/\/+$/, '')}/bridge/turn`;
    try {
        const response = await fetch(url, {
            method: 'POST',
            headers: {
                'content-type': 'application/json',
                'x-bridge-token': target.token,
            },
            body: JSON.stringify({
                msgId: message.msgId,
                from: {
                    peerId: message.fromPeerId,
                    agent: message.fromAgent,
                    ...(fromDirectory ? { directory: fromDirectory } : {}),
                },
                ...(message.replyTo ? { replyTo: message.replyTo } : {}),
                text: message.text,
            }),
            signal: AbortSignal.timeout(DELIVERY_TIMEOUT_MS),
        });
        if (!response.ok) {
            return { ok: false, error: `adapter answered HTTP ${response.status}` };
        }
        return { ok: true };
    } catch (error) {
        return { ok: false, error: error instanceof Error ? error.message : String(error) };
    }
}

/** A reply is an answer to a specific message, from the session that message was addressed to. */
function markReplied(store: BridgeStore, replyTo: string, replier: RegisteredSession): void {
    const original = store.getMessage(replyTo);
    if (!original || original.toPeerId !== replier.peerId) return;
    if (original.status === 'replied') return;
    store.updateMessage(original.msgId, { status: 'replied' });
}

async function readBody(req: IncomingMessage): Promise<unknown> {
    const chunks: Buffer[] = [];
    let size = 0;
    for await (const chunk of req) {
        size += chunk.length;
        if (size > MAX_BODY_BYTES) {
            throw new HttpError(413, 'body too large');
        }
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const raw = Buffer.concat(chunks).toString('utf8').trim();
    if (!raw) return {};
    try {
        return JSON.parse(raw);
    } catch {
        throw new HttpError(400, 'invalid JSON');
    }
}

function parseLimit(raw: string | null): number {
    const parsed = Number.parseInt(raw ?? '50', 10);
    if (!Number.isFinite(parsed)) return 50;
    return Math.min(Math.max(parsed, 1), 500);
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
    if (res.headersSent) return;
    const text = JSON.stringify(body);
    res.writeHead(status, {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(text),
    });
    res.end(text);
}

async function serve(handler: Handler, req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
        await handler(req, res);
    } catch (error) {
        if (res.headersSent) return;
        if (error instanceof HttpError) {
            sendJson(res, error.status, { error: error.message, ...(error.code ? { code: error.code } : {}) });
            return;
        }
        if (error instanceof ZodError) {
            sendJson(res, 400, {
                error: error.issues.map((issue) => `${issue.path.join('.') || 'body'}: ${issue.message}`).join('; '),
            });
            return;
        }
        logger.warn(`[bridge] request failed: ${req.method} ${req.url}`, { error: String(error) });
        sendJson(res, 500, { error: 'internal error' });
    }
}

function listenTcp(server: Server, port: number): Promise<void> {
    return new Promise((resolve, reject) => {
        const onError = (error: Error) => {
            server.off('listening', onListening);
            reject(error);
        };
        const onListening = () => {
            server.off('error', onError);
            resolve();
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(port, '127.0.0.1');
    });
}

function listenSocket(server: Server, path: string): Promise<void> {
    return new Promise((resolve, reject) => {
        const onError = (error: Error) => {
            server.off('listening', onListening);
            reject(error);
        };
        const onListening = () => {
            server.off('error', onError);
            resolve();
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(path);
    });
}

function closeServer(server: Server): Promise<void> {
    return new Promise((resolve) => server.close(() => resolve()));
}
