import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { configuration } from '@/configuration';
import { logger } from '@/ui/logger';
import { startLocalProxy, type LocalProxyHandle } from '@/daemon/proxy/httpProxy';
import { loadLocalRoutes } from '@/daemon/proxy/routes';
import type { ProxyRoute } from '@/daemon/proxy/transport';
import { startRelayClient, type RelayClientHandle } from '@/daemon/relay/relayClient';
import { serviceProxyPortFile } from './paths';

const MAX_PROXY_ROUTES = 256;

function readSavedPort(): number | undefined {
    try {
        const path = serviceProxyPortFile();
        if (!existsSync(path)) return undefined;
        const port = Number.parseInt(readFileSync(path, 'utf8').trim(), 10);
        return Number.isInteger(port) && port > 0 && port <= 65535 ? port : undefined;
    } catch {
        return undefined;
    }
}

function writeSavedPort(port: number): void {
    const path = serviceProxyPortFile();
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(path, `${port}\n`, { mode: 0o600 });
}

export class ServicesProxyRuntime {
    private readonly routes = new Map<string, ProxyRoute>();
    private relay: RelayClientHandle | null = null;
    private proxy: LocalProxyHandle | null = null;
    private routeProxies: LocalProxyHandle[] = [];
    private proxyPort = 0;
    private namedRoutes: string[] = [];

    get port(): number {
        return this.proxyPort;
    }

    get names(): string[] {
        return this.namedRoutes;
    }

    setProxyRoute(token: string, route: ProxyRoute | null): void {
        if (!route) {
            this.routes.delete(token);
            return;
        }
        this.routes.delete(token);
        this.routes.set(token, route);
        if (this.routes.size > MAX_PROXY_ROUTES) {
            const oldest = this.routes.keys().next().value;
            if (oldest !== undefined) this.routes.delete(oldest);
        }
    }

    replaceProxyRoutes(routes: Record<string, ProxyRoute>): void {
        this.routes.clear();
        for (const [token, route] of Object.entries(routes)) {
            if (token && route && typeof route === 'object') {
                this.routes.set(token, route);
            }
            if (this.routes.size >= MAX_PROXY_ROUTES) break;
        }
    }

    getProxyRoutes(): Record<string, ProxyRoute> {
        return Object.fromEntries(this.routes);
    }

    async start(machineKey: Uint8Array | null): Promise<void> {
        if (configuration.relayUrl && machineKey) {
            try {
                this.relay = startRelayClient({
                    relayUrl: configuration.relayUrl,
                    machineKey,
                    // Egress-only client never opens the control lane, so it cannot replace the
                    // daemon's relay connection. Daemon uses zero egress lanes.
                    lanPort: 0,
                    egressOnly: true,
                    egressLanes: 2,
                });
            } catch (error) {
                logger.warn('[services][proxy] failed to start relay egress client:', error);
                this.relay = null;
            }
        }

        const savedPort = readSavedPort();
        try {
            this.proxy = await startLocalProxy({
                getRoute: (token) => this.routes.get(token) ?? null,
                ...(savedPort ? { port: savedPort } : {}),
                relay: () => this.relay,
            });
        } catch (error) {
            if (!savedPort) throw error;
            logger.warn(`[services][proxy] could not rebind saved port ${savedPort}; allocating a new port`, error);
            this.proxy = await startLocalProxy({
                getRoute: (token) => this.routes.get(token) ?? null,
                relay: () => this.relay,
            });
        }
        this.proxyPort = this.proxy.port;
        writeSavedPort(this.proxyPort);
        logger.debug(`[services][proxy] session proxy listening on 127.0.0.1:${this.proxyPort}`);

        const named = loadLocalRoutes(join(configuration.happyHomeDir, 'proxy-routes.json'));
        for (const route of named) {
            try {
                const handle = await startLocalProxy({
                    fixedRoute: {
                        relayRoute: route.name,
                        viaRelay: true,
                        ...(route.only ? { only: route.only } : {}),
                        label: `route:${route.name}`,
                    },
                    port: route.port,
                    relay: () => this.relay,
                });
                this.routeProxies.push(handle);
                this.namedRoutes.push(route.name);
                logger.debug(`[services][proxy] named route "${route.name}" listening on 127.0.0.1:${route.port}`);
            } catch (error) {
                logger.warn(`[services][proxy] route "${route.name}" not started on port ${route.port}`, { error: String(error) });
            }
        }
    }

    async stop(): Promise<void> {
        for (const handle of this.routeProxies.splice(0)) {
            await handle.stop().catch(() => undefined);
        }
        if (this.proxy) {
            await this.proxy.stop().catch(() => undefined);
            this.proxy = null;
        }
        this.relay?.stop();
        this.relay = null;
    }
}
