import { chmodSync, existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { dirname } from 'node:path';
import { logger } from '@/ui/logger';
import type { ServicesControlResponse } from './controlProtocol';
import type { ProxyRoute } from '@/daemon/proxy/transport';

export type ServicesControlServerHandle = {
    readonly socketPath: string;
    close: () => Promise<void>;
};

export async function startServicesControlServer(options: {
    socketPath: string;
    setProxyRoute: (token: string, route: ProxyRoute | null) => void;
    replaceProxyRoutes: (routes: Record<string, ProxyRoute>) => void;
    getProxyRoutes: () => Record<string, ProxyRoute>;
}): Promise<ServicesControlServerHandle> {
    mkdirSync(dirname(options.socketPath), { recursive: true, mode: 0o700 });
    try {
        if (existsSync(options.socketPath)) unlinkSync(options.socketPath);
    } catch {
        // listen reports the error
    }
    const server: Server = createServer((socket) => {
        socket.setEncoding('utf8');
        let buffer = '';
        socket.on('error', () => { /* ignore */ });
        socket.on('data', (chunk: string) => {
            buffer += chunk;
            const newline = buffer.indexOf('\n');
            if (newline === -1) {
                if (buffer.length > 4 * 1024 * 1024) socket.destroy();
                return;
            }
            const line = buffer.slice(0, newline);
            let response: ServicesControlResponse;
            try {
                const parsed = JSON.parse(line) as Record<string, unknown>;
                if (parsed.type === 'setProxyRoute') {
                    if (typeof parsed.token !== 'string' || !parsed.token.trim()) {
                        throw new Error('token is required');
                    }
                    const route = parsed.route;
                    if (route !== null && (typeof route !== 'object' || Array.isArray(route))) {
                        throw new Error('route must be an object or null');
                    }
                    options.setProxyRoute(parsed.token.trim(), route as ProxyRoute | null);
                    response = { ok: true };
                } else if (parsed.type === 'replaceProxyRoutes') {
                    if (!parsed.routes || typeof parsed.routes !== 'object' || Array.isArray(parsed.routes)) {
                        throw new Error('routes must be an object');
                    }
                    options.replaceProxyRoutes(parsed.routes as Record<string, ProxyRoute>);
                    response = { ok: true };
                } else if (parsed.type === 'getProxyRoutes') {
                    response = { ok: true, routes: options.getProxyRoutes() };
                } else {
                    throw new Error(`unknown services control message: ${String(parsed.type)}`);
                }
            } catch (error) {
                response = { ok: false, error: error instanceof Error ? error.message : String(error) };
            }
            if (!socket.destroyed) socket.end(`${JSON.stringify(response)}\n`);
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
        server.listen(options.socketPath);
    });
    chmodSync(options.socketPath, 0o600);
    return {
        socketPath: options.socketPath,
        close: async () => {
            await new Promise<void>((resolve) => server.close(() => resolve()));
            try { if (existsSync(options.socketPath)) unlinkSync(options.socketPath); } catch { /* best effort */ }
            logger.debug('[services] control socket closed');
        },
    };
}
