/**
 * Client for the local memory service Unix socket.
 *
 * Each ordinary call opens a short connection, sends one JSON line and awaits one JSON line
 * reply. Subscription is a long-lived connection that receives `memory.changed` events and
 * reconnects with backoff when the service restarts.
 */
import { createConnection, type Socket } from 'node:net';
import { logger } from '@/ui/logger';
import { memorySocketPath } from './servicePaths';
import type { MemoryServiceClientMessage, MemoryServiceServerEvent } from './serviceProtocol';

export async function callMemoryService(
    message: MemoryServiceClientMessage,
    timeoutMs = 10_000,
    socketPath: string = memorySocketPath(),
): Promise<Record<string, unknown> | null> {
    return await new Promise((resolve) => {
        let settled = false;
        const finish = (value: Record<string, unknown> | null) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            try { socket.destroy(); } catch { /* ignore */ }
            resolve(value);
        };
        const timer = setTimeout(() => finish(null), timeoutMs);
        const socket = createConnection(socketPath);
        let buffer = '';
        socket.setEncoding('utf8');
        socket.on('connect', () => {
            try {
                socket.write(`${JSON.stringify(message)}\n`);
            } catch {
                finish(null);
            }
        });
        socket.on('data', (chunk: string) => {
            buffer += chunk;
            const newline = buffer.indexOf('\n');
            if (newline === -1) return;
            const line = buffer.slice(0, newline);
            try {
                const parsed = JSON.parse(line) as unknown;
                finish(parsed && typeof parsed === 'object' && !Array.isArray(parsed)
                    ? parsed as Record<string, unknown>
                    : null);
            } catch {
                finish(null);
            }
        });
        socket.on('error', () => finish(null));
        socket.on('close', () => finish(null));
    });
}

export function subscribeMemoryChanges(
    onRevision: (revision: string) => void,
    options: { socketPath?: string } = {},
): { stop: () => void } {
    let stopped = false;
    let socket: Socket | null = null;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let backoffMs = 1_000;

    const connect = (): void => {
        if (stopped) return;
        socket = createConnection(options.socketPath ?? memorySocketPath());
        let buffer = '';
        socket.setEncoding('utf8');
        socket.on('connect', () => {
            backoffMs = 1_000;
            try {
                socket?.write(`${JSON.stringify({ type: 'subscribe' })}\n`);
            } catch {
                socket?.destroy();
            }
        });
        socket.on('data', (chunk: string) => {
            buffer += chunk;
            for (;;) {
                const newline = buffer.indexOf('\n');
                if (newline === -1) return;
                const line = buffer.slice(0, newline);
                buffer = buffer.slice(newline + 1);
                try {
                    const event = JSON.parse(line) as Partial<MemoryServiceServerEvent>;
                    if (event.t === 'memory.changed' && typeof event.revision === 'string') {
                        onRevision(event.revision);
                    }
                } catch {
                    // malformed event line: ignore
                }
            }
        });
        socket.on('error', () => { /* close handles reconnect */ });
        socket.on('close', () => {
            socket = null;
            if (stopped) return;
            const delay = backoffMs;
            backoffMs = Math.min(backoffMs * 2, 30_000);
            timer = setTimeout(connect, delay);
        });
    };

    connect();
    return {
        stop: () => {
            stopped = true;
            if (timer) clearTimeout(timer);
            timer = null;
            socket?.destroy();
            socket = null;
        },
    };
}

export function logMemoryServiceUnavailable(error?: unknown): void {
    if (error) logger.debug('[memory-service] request failed:', error);
}
