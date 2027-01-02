import { chmodSync, existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { createServer, type Server } from 'node:net';
import { dirname } from 'node:path';
import { logger } from '@/ui/logger';
import type { ServicesControlResponse } from './controlProtocol';
import type { ProxyRoute } from '@/daemon/proxy/transport';
import type { LocalRoute } from '@/daemon/proxy/routes';
import type {
    CliProxyControlSurface,
    CliProxyProjectionRequest,
    CliProxyProjectionResult,
} from './cliProxyService';

export type ServicesControlServerHandle = {
    readonly socketPath: string;
    close: () => Promise<void>;
};

export type ServicesCliProxyControl = CliProxyControlSurface & {
    applyProjectedCodexAuths: (request: CliProxyProjectionRequest) => CliProxyProjectionResult;
};

function parseProjectionRequest(value: unknown): CliProxyProjectionRequest {
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
        throw new Error('projection request must be an object');
    }
    const raw = value as Record<string, unknown>;
    if (!Array.isArray(raw.files)) throw new Error('projection files must be a list');
    const files = raw.files.map((entry) => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
            throw new Error('projection file must be an object');
        }
        const file = entry as Record<string, unknown>;
        if (typeof file.fileName !== 'string' || typeof file.content !== 'string') {
            throw new Error('projection file must have string fileName and content');
        }
        return { fileName: file.fileName, content: file.content };
    });
    let preserveFileNames: string[] | undefined;
    if (raw.preserveFileNames !== undefined) {
        if (!Array.isArray(raw.preserveFileNames) || raw.preserveFileNames.some((name) => typeof name !== 'string')) {
            throw new Error('preserveFileNames must be a list of strings');
        }
        preserveFileNames = raw.preserveFileNames as string[];
    }
    return { files, ...(preserveFileNames ? { preserveFileNames } : {}) };
}

export async function startServicesControlServer(options: {
    socketPath: string;
    setProxyRoute: (token: string, route: ProxyRoute | null) => void;
    replaceProxyRoutes: (routes: Record<string, ProxyRoute>) => void;
    replaceNamedRoutes: (routes: LocalRoute[]) => Promise<string[]> | string[];
    getProxyRoutes: () => Record<string, ProxyRoute>;
    cliProxy?: ServicesCliProxyControl;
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
        let handled = false;
        socket.on('error', () => { /* ignore */ });
        socket.on('data', (chunk: string) => {
            if (handled) return;
            buffer += chunk;
            const newline = buffer.indexOf('\n');
            if (newline === -1) {
                if (buffer.length > 4 * 1024 * 1024) socket.destroy();
                return;
            }
            handled = true;
            const line = buffer.slice(0, newline);
            void (async () => {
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
                    } else if (parsed.type === 'replaceNamedRoutes') {
                        if (!Array.isArray(parsed.routes)) {
                            throw new Error('routes must be a list');
                        }
                        const routes: LocalRoute[] = parsed.routes.map((rawRoute) => {
                            if (!rawRoute || typeof rawRoute !== 'object' || Array.isArray(rawRoute)) {
                                throw new Error('route must be an object');
                            }
                            const raw = rawRoute as Record<string, unknown>;
                            if (typeof raw.name !== 'string' || !raw.name.trim()) {
                                throw new Error('route name is required');
                            }
                            if (typeof raw.port !== 'number' || !Number.isInteger(raw.port) || raw.port < 1 || raw.port > 65535) {
                                throw new Error('route port is invalid');
                            }
                            let only: string[] | undefined;
                            if (raw.only !== undefined) {
                                if (!Array.isArray(raw.only) || raw.only.some((host) => typeof host !== 'string')) {
                                    throw new Error('route only must be a list of strings');
                                }
                                only = raw.only as string[];
                            }
                            return {
                                name: raw.name.trim(),
                                port: raw.port,
                                ...(only ? { only } : {}),
                            };
                        });
                        const namedRoutes = await options.replaceNamedRoutes(routes);
                        response = { ok: true, namedRoutes };
                    } else if (parsed.type === 'getProxyRoutes') {
                        response = { ok: true, routes: options.getProxyRoutes() };
                    } else if (parsed.type === 'cliProxyStatus') {
                        if (!options.cliProxy) throw new Error('CLI proxy module is unavailable');
                        response = { ok: true, service: await options.cliProxy.status() };
                    } else if (parsed.type === 'cliProxyStart') {
                        if (!options.cliProxy) throw new Error('CLI proxy module is unavailable');
                        response = { ok: true, action: await options.cliProxy.start() };
                    } else if (parsed.type === 'cliProxyStop') {
                        if (!options.cliProxy) throw new Error('CLI proxy module is unavailable');
                        response = { ok: true, action: await options.cliProxy.stop() };
                    } else if (parsed.type === 'cliProxyRestart') {
                        if (!options.cliProxy) throw new Error('CLI proxy module is unavailable');
                        response = { ok: true, action: await options.cliProxy.restart() };
                    } else if (parsed.type === 'cliProxyUpdateConfig') {
                        if (!options.cliProxy) throw new Error('CLI proxy module is unavailable');
                        if (!parsed.patch || typeof parsed.patch !== 'object' || Array.isArray(parsed.patch)) {
                            throw new Error('patch must be an object');
                        }
                        const patch = parsed.patch as Record<string, unknown>;
                        response = {
                            ok: true,
                            action: await options.cliProxy.updateConfig({
                                ...(patch.port !== undefined ? { port: patch.port } : {}),
                                ...(patch.host !== undefined ? { host: patch.host } : {}),
                            }),
                        };
                    } else if (parsed.type === 'cliProxyCreateKey') {
                        if (!options.cliProxy) throw new Error('CLI proxy module is unavailable');
                        if (parsed.label !== undefined && typeof parsed.label !== 'string') {
                            throw new Error('label must be a string');
                        }
                        response = {
                            ok: true,
                            keyResult: await options.cliProxy.createKey(parsed.label as string | undefined),
                        };
                    } else if (parsed.type === 'cliProxyRevokeKey') {
                        if (!options.cliProxy) throw new Error('CLI proxy module is unavailable');
                        if (typeof parsed.keyId !== 'string' || !parsed.keyId.trim()) {
                            throw new Error('keyId is required');
                        }
                        response = {
                            ok: true,
                            action: await options.cliProxy.revokeKey(parsed.keyId),
                        };
                    } else if (parsed.type === 'replaceCliProxyCodexAuths') {
                        if (!options.cliProxy) throw new Error('CLI proxy module is unavailable');
                        response = {
                            ok: true,
                            projection: options.cliProxy.applyProjectedCodexAuths(parseProjectionRequest(parsed.request)),
                        };
                    } else {
                        throw new Error(`unknown services control message: ${String(parsed.type)}`);
                    }
                } catch (error) {
                    response = { ok: false, error: error instanceof Error ? error.message : String(error) };
                }
                if (!socket.destroyed) socket.end(`${JSON.stringify(response)}\n`);
            })();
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
