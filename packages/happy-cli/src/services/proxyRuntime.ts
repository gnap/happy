import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { configuration } from '@/configuration';
import { logger } from '@/ui/logger';
import { startLocalProxy, type LocalProxyHandle } from '@/daemon/proxy/httpProxy';
import { loadLocalRoutes, type LocalRoute } from '@/daemon/proxy/routes';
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
    private namedRouteHandles = new Map<string, { route: LocalRoute; handle: LocalProxyHandle }>();
    private namedRoutesQueue: Promise<unknown> = Promise.resolve();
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
        await this.replaceNamedRoutes(named);
    }

    /**
     * Reconcile the fixed-port named route listeners with the route list the daemon fetched.
     *
     * Unchanged routes keep their existing listener (and so their port never blinks under a
     * running session); removed or re-scoped routes are stopped; new ones are started. Serialized
     * so two overlapping reconciles cannot race to bind the same port.
     */
    replaceNamedRoutes(routes: LocalRoute[]): Promise<string[]> {
        const run = this.namedRoutesQueue
            .catch(() => undefined)
            .then(() => this.applyNamedRoutes(routes));
        this.namedRoutesQueue = run.catch(() => undefined);
        return run;
    }

    private async applyNamedRoutes(routes: LocalRoute[]): Promise<string[]> {
        const desired: LocalRoute[] = [];
        const seenNames = new Set<string>();
        const seenPorts = new Set<number>();
        for (const route of routes) {
            if (!route || typeof route.name !== 'string') continue;
            const name = route.name.trim();
            if (!name || seenNames.has(name)) continue;
            if (!Number.isInteger(route.port) || route.port < 1 || route.port > 65535 || seenPorts.has(route.port)) continue;
            let only: string[] | undefined;
            if (route.only !== undefined) {
                if (!Array.isArray(route.only)) continue;
                only = route.only.filter((host): host is string => typeof host === 'string' && host.trim().length > 0).map((host) => host.trim());
                if (only.length === 0) only = undefined;
            }
            seenNames.add(name);
            seenPorts.add(route.port);
            desired.push({ name, port: route.port, ...(only ? { only } : {}) });
        }

        for (const [name, entry] of [...this.namedRouteHandles]) {
            const match = desired.find((route) => route.name === name);
            const same = match
                && match.port === entry.route.port
                && (match.only?.length ?? 0) === (entry.route.only?.length ?? 0)
                && (match.only ?? []).every((host, index) => host === entry.route.only?.[index]);
            if (same) continue;
            await entry.handle.stop().catch(() => undefined);
            this.namedRouteHandles.delete(name);
            logger.debug(`[services][proxy] named route "${name}" stopped`);
        }

        for (const route of desired) {
            if (this.namedRouteHandles.has(route.name)) continue;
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
                this.namedRouteHandles.set(route.name, { route, handle });
                logger.debug(`[services][proxy] named route "${route.name}" listening on 127.0.0.1:${route.port}`);
            } catch (error) {
                logger.warn(`[services][proxy] route "${route.name}" not started on port ${route.port}`, { error: String(error) });
            }
        }

        this.namedRoutes = desired
            .filter((route) => this.namedRouteHandles.has(route.name))
            .map((route) => route.name);
        return this.namedRoutes;
    }

    async stop(): Promise<void> {
        await this.namedRoutesQueue.catch(() => undefined);
        for (const entry of [...this.namedRouteHandles.values()]) {
            await entry.handle.stop().catch(() => undefined);
        }
        this.namedRouteHandles.clear();
        this.namedRoutes = [];
        if (this.proxy) {
            await this.proxy.stop().catch(() => undefined);
            this.proxy = null;
        }
        this.relay?.stop();
        this.relay = null;
    }
}
