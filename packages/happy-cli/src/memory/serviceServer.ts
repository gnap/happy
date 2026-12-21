/**
 * The memory module's Unix socket server.
 *
 * It is hosted inside the merged local services process (`happy services serve`) and owns the
 * single writer for `~/.happy/memory.git`. Callers supply their own scope input; the server
 * resolves it, validates mutations, flushes Git, and broadcasts `memory.changed` to subscribers.
 */
import { chmodSync, existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { createServer, type Server, type Socket } from 'node:net';
import { dirname } from 'node:path';
import { logger } from '@/ui/logger';
import { handleMemoryRpc } from './daemon';
import { memoryServiceStatus, memoryServiceCreateEntity } from './operations';
import { memorySocketPath } from './servicePaths';
import type { MemoryScopeInput } from './scope';
import type { MemoryService } from './service';
import type { MemoryServiceClientMessage, MemoryServiceServerEvent } from './serviceProtocol';

function record(value: unknown): Record<string, unknown> | undefined {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
        ? value as Record<string, unknown>
        : undefined;
}

export type MemoryServiceServerHandle = {
    readonly socketPath: string;
    close: () => Promise<void>;
};

export async function startMemoryServiceServer(
    service: MemoryService,
    options: { socketPath?: string; syncIntervalMs?: number } = {},
): Promise<MemoryServiceServerHandle> {
    const socketPath = options.socketPath ?? memorySocketPath();
    mkdirSync(dirname(socketPath), { recursive: true, mode: 0o700 });
    try {
        if (existsSync(socketPath)) unlinkSync(socketPath);
    } catch {
        // listen() reports a socket another process owns
    }

    const subscribers = new Set<Socket>();
    const broadcast = (): void => {
        const event: MemoryServiceServerEvent = {
            t: 'memory.changed',
            revision: String(service.revision),
        };
        const line = `${JSON.stringify(event)}\n`;
        for (const socket of subscribers) {
            if (socket.destroyed) {
                subscribers.delete(socket);
                continue;
            }
            try { socket.write(line); } catch { subscribers.delete(socket); }
        }
    };

    let syncTimer: ReturnType<typeof setInterval> | null = null;
    let syncSoonTimer: ReturnType<typeof setTimeout> | null = null;
    const syncIntervalMs = options.syncIntervalMs ?? 30_000;
    let scheduleSyncSoon = (): void => {};
    if (syncIntervalMs > 0) {
        let syncInFlight = false;
        let syncRequested = false;
        let runSync = async (): Promise<void> => {};
        scheduleSyncSoon = (): void => {
            if (syncInFlight) {
                syncRequested = true;
                return;
            }
            if (syncSoonTimer) clearTimeout(syncSoonTimer);
            syncSoonTimer = setTimeout(() => {
                syncSoonTimer = null;
                void runSync();
            }, 500);
            syncSoonTimer.unref?.();
        };
        runSync = async (): Promise<void> => {
            if (syncInFlight) {
                syncRequested = true;
                return;
            }
            syncInFlight = true;
            const before = service.revision;
            try {
                await service.syncRemote();
            } catch (error) {
                logger.warn('[memory-service] remote sync failed:', error);
            } finally {
                syncInFlight = false;
                if (service.revision !== before) broadcast();
                if (syncRequested) {
                    syncRequested = false;
                    scheduleSyncSoon();
                }
            }
        };
        void runSync();
        syncTimer = setInterval(() => { void runSync(); }, syncIntervalMs);
        syncTimer.unref?.();
    }

    const handle = async (message: MemoryServiceClientMessage): Promise<{
        reply?: Record<string, unknown>;
        subscribe?: Socket;
    }> => {
        switch (message.type) {
            case 'status':
                return { reply: { ok: true, ...memoryServiceStatus(service, message.scope) } };
            case 'graph':
                return { reply: { ok: true, graph: service.graph({ truncated: message.truncated === true }) } };
            case 'entity': {
                const detail = service.entityDetail(message.entityId);
                if (!detail) return { reply: { ok: false, error: `Memory entity ${message.entityId} not found` } };
                return { reply: { ok: true, entity: detail } };
            }
            case 'journal': {
                const limit = typeof message.limit === 'number' && Number.isFinite(message.limit)
                    ? Math.max(1, Math.min(10_000, Math.floor(message.limit)))
                    : 50;
                const offset = typeof message.offset === 'number' && Number.isFinite(message.offset)
                    ? Math.max(0, Math.floor(message.offset))
                    : 0;
                const entries = service.repository.journalEntries().slice(offset, offset + limit);
                return { reply: { ok: true, limit, offset, entries } };
            }
            case 'createEntity': {
                const before = service.revision;
                const result = memoryServiceCreateEntity(service, {
                    scope: message.scope,
                    ...(message.key ? { key: message.key } : {}),
                    type: message.entityType,
                    name: message.name,
                    ...(message.source ? { source: message.source } : {}),
                });
                if (service.revision !== before) {
                    broadcast();
                    scheduleSyncSoon();
                }
                return { reply: result };
            }
            case 'request': {
                const rawRequest = message.request;
                const raw = record(rawRequest);
                const childAgentId = typeof raw?.childAgentId === 'string' && raw.childAgentId.trim()
                    ? raw.childAgentId.trim()
                    : undefined;
                let scopeInput: MemoryScopeInput = message.scope;
                if (childAgentId) {
                    const { sessionKey: _sessionKey, sessionName: _sessionName, parentSessionKey: _parent, ...rest } = scopeInput;
                    scopeInput = rest;
                }
                const before = service.revision;
                const result = await handleMemoryRpc({
                    service,
                    scope: scopeInput,
                    ...(childAgentId
                        ? { source: { kind: 'agent' as const, id: childAgentId } }
                        : message.source
                            ? { source: message.source }
                            : {}),
                }, rawRequest);
                const op = raw?.op;
                if (result.ok === true && (op === 'remember' || op === 'retract') && service.revision !== before) {
                    broadcast();
                    scheduleSyncSoon();
                }
                return { reply: result };
            }
            case 'sync': {
                const before = service.revision;
                try {
                    const result = await service.syncRemote();
                    if (service.revision !== before) broadcast();
                    return { reply: { ok: true, ...result } };
                } catch (error) {
                    if (service.revision !== before) broadcast();
                    return {
                        reply: {
                            ok: false,
                            error: error instanceof Error ? error.message : String(error),
                            revision: service.revision,
                        },
                    };
                }
            }
            case 'setRemote': {
                const before = service.revision;
                try {
                    const result = await service.configureRemote(message.url, message.branch);
                    if (service.revision !== before) broadcast();
                    return {
                        reply: {
                            ok: true,
                            configured: Boolean(message.url?.trim()),
                            ...result,
                        },
                    };
                } catch (error) {
                    if (service.revision !== before) broadcast();
                    return {
                        reply: {
                            ok: false,
                            error: error instanceof Error ? error.message : String(error),
                            revision: service.revision,
                        },
                    };
                }
            }
            case 'subscribe':
                return { subscribe: undefined as unknown as Socket };
            default:
                return { reply: { ok: false, error: `Unknown memory service message type: ${String((message as { type?: unknown }).type)}` } };
        }
    };

    const server: Server = createServer((socket) => {
        socket.setEncoding('utf8');
        let buffer = '';
        let subscribed = false;
        socket.on('error', () => { /* ignore */ });
        socket.on('close', () => subscribers.delete(socket));
        socket.on('data', (chunk: string) => {
            if (subscribed) return;
            buffer += chunk;
            const newline = buffer.indexOf('\n');
            if (newline === -1) {
                if (buffer.length > 4 * 1024 * 1024) socket.destroy();
                return;
            }
            const line = buffer.slice(0, newline);
            let parsed: MemoryServiceClientMessage;
            try {
                parsed = JSON.parse(line) as MemoryServiceClientMessage;
            } catch {
                socket.end(`${JSON.stringify({ ok: false, error: 'malformed memory service request' })}\n`);
                return;
            }
            if (parsed?.type === 'subscribe') {
                subscribed = true;
                subscribers.add(socket);
                socket.write(`${JSON.stringify({ t: 'memory.changed', revision: String(service.revision) })}\n`);
                return;
            }
            void handle(parsed)
                .then(({ reply }) => {
                    if (!socket.destroyed) {
                        socket.end(`${JSON.stringify(reply ?? { ok: false, error: 'empty memory response' })}\n`);
                    }
                })
                .catch((error) => {
                    if (!socket.destroyed) {
                        socket.end(`${JSON.stringify({ ok: false, error: error instanceof Error ? error.message : String(error) })}\n`);
                    }
                });
        });
    });

    await new Promise<void>((resolve, reject) => {
        const onError = (error: Error) => {
            server.removeListener('listening', onListening);
            reject(error);
        };
        const onListening = () => {
            server.removeListener('error', onError);
            resolve();
        };
        server.once('error', onError);
        server.once('listening', onListening);
        server.listen(socketPath);
    });
    chmodSync(socketPath, 0o600);

    return {
        socketPath,
        close: async () => {
            if (syncTimer) clearInterval(syncTimer);
            if (syncSoonTimer) clearTimeout(syncSoonTimer);
            for (const socket of subscribers) socket.destroy();
            subscribers.clear();
            await new Promise<void>((resolve) => server.close(() => resolve()));
            try {
                if (existsSync(socketPath)) unlinkSync(socketPath);
            } catch {
                // best effort
            }
            logger.debug('[memory-service] socket closed');
        },
    };
}
