/**
 * The machine's named relay routes: which route names this machine exposes, and on which local
 * port.
 *
 * The route itself — the SOCKS5 hop it stands for, and that hop's credentials — lives on the
 * relay and is never part of this file. What a machine owns is the port, because a port is a
 * machine-local fact: the relay has no business choosing one, and two machines may expose the
 * same route on different ports or not at all.
 *
 * The file is `$HAPPY_HOME_DIR/proxy-routes.json`. The daemon reconciles it against the relay's
 * route list and tells local services to add or remove listeners; an existing route keeps its port
 * so a running agent's proxy URL stays valid when another route is added or removed.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { logger } from '@/ui/logger';
import { configuration } from '@/configuration';

export type LocalRoute = {
    /** The route name, as the relay defines it. */
    name: string;
    /** The port this daemon listens on for this route. */
    port: number;
    /**
     * The hosts this route covers. Absent means every host: the listener is then a plain
     * "everything through here" proxy. Given, everything else is dialled from this machine — which
     * is what keeps an agent's paper fetches and web searches off a hop chosen for the model API.
     */
    only?: string[];
};

/**
 * Reads the file, skipping anything unusable.
 *
 * Malformed entries are dropped one by one rather than failing the daemon: a typo in one route
 * must not take the other routes — or the daemon itself — down with it. What is *not* tolerated is
 * silent reinterpretation: a name that cannot be used simply does not exist afterwards.
 */
export function loadLocalRoutes(filePath: string): LocalRoute[] {
    if (!existsSync(filePath)) return [];
    let parsed: unknown;
    try {
        parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    } catch (error) {
        logger.warn(`[route] ${filePath} is not valid JSON; no named routes will be served`, { error: String(error) });
        return [];
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        logger.warn(`[route] ${filePath} must be an object of route name -> port; no routes will be served`);
        return [];
    }
    const routes: LocalRoute[] = [];
    const usedPorts = new Set<number>();
    for (const [rawName, rawSpec] of Object.entries(parsed as Record<string, unknown>)) {
        const name = rawName.trim();
        if (!name) {
            logger.warn('[route] ignoring a route with an empty name');
            continue;
        }
        // Two shapes: `"name": 57315` for everything, or `"name": { "port": 57315, "only": [...] }`
        // to name the hosts the route is for.
        const spec = rawSpec && typeof rawSpec === 'object' && !Array.isArray(rawSpec)
            ? rawSpec as { port?: unknown; only?: unknown }
            : { port: rawSpec };
        const port = Number(spec.port);
        if (!Number.isInteger(port) || port < 1 || port > 65535) {
            logger.warn(`[route] ignoring "${name}": ${JSON.stringify(spec.port)} is not a port`);
            continue;
        }
        let only: string[] | undefined;
        if (spec.only !== undefined) {
            if (!Array.isArray(spec.only) || spec.only.some((host) => typeof host !== 'string' || host.trim().length === 0)) {
                logger.warn(`[route] ignoring "${name}": "only" must be a list of host names`);
                continue;
            }
            only = spec.only.map((host) => host.trim());
        }
        if (usedPorts.has(port)) {
            logger.warn(`[route] ignoring "${name}": port ${port} is already used by another route`);
            continue;
        }
        usedPorts.add(port);
        routes.push({ name, port, ...(only ? { only } : {}) });
    }
    return routes;
}

/** First port handed to a route this machine has not served before. */
export const FIRST_NAMED_ROUTE_PORT = 57316;

export type ReconcileLocalRoutesResult = {
    routes: LocalRoute[];
    /** Whether the file was (re)written because its contents no longer matched the relay's list. */
    changed: boolean;
};

function serializeLocalRoute(route: LocalRoute): number | { port: number; only: string[] } {
    return route.only ? { port: route.port, only: route.only } : route.port;
}

function sameRoutes(a: readonly LocalRoute[], b: readonly LocalRoute[]): boolean {
    if (a.length !== b.length) return false;
    return a.every((route, index) => {
        const other = b[index];
        return route.name === other.name
            && route.port === other.port
            && (route.only?.length ?? 0) === (other.only?.length ?? 0)
            && (route.only ?? []).every((host, hostIndex) => host === other.only?.[hostIndex]);
    });
}

/**
 * Bring the machine's route file in line with the route names the relay offers.
 *
 * Existing entries keep their port and host scope — those are machine-local choices the relay has
 * no opinion on. A name the relay added is assigned the next free port in the named-route range;
 * a name the relay dropped is removed, because the listener would only fail closed on every
 * request. The file is rewritten only when the result differs, so an unchanged relay answer does
 * not restart anything.
 */
export function reconcileLocalRoutes(
    filePath: string,
    offeredNames: readonly string[],
): ReconcileLocalRoutesResult {
    const existing = loadLocalRoutes(filePath);
    const desiredNames: string[] = [];
    for (const raw of offeredNames) {
        const name = typeof raw === 'string' ? raw.trim() : '';
        if (name && !desiredNames.includes(name)) desiredNames.push(name);
    }
    const existingByName = new Map(existing.map((route) => [route.name, route]));
    const usedPorts = new Set<number>();
    for (const name of desiredNames) {
        const held = existingByName.get(name);
        if (held) usedPorts.add(held.port);
    }
    const routes: LocalRoute[] = [];
    let candidatePort = FIRST_NAMED_ROUTE_PORT;
    for (const name of desiredNames) {
        const held = existingByName.get(name);
        if (held) {
            routes.push(held);
            continue;
        }
        while (usedPorts.has(candidatePort) && candidatePort <= 65535) {
            candidatePort += 1;
        }
        if (candidatePort > 65535) {
            logger.warn(`[route] no free port left for relay route "${name}"`);
            continue;
        }
        routes.push({ name, port: candidatePort });
        usedPorts.add(candidatePort);
        candidatePort += 1;
    }
    const changed = !sameRoutes(existing, routes);
    if (changed) {
        const body = Object.fromEntries(routes.map((route) => [route.name, serializeLocalRoute(route)]));
        mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
        const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
        writeFileSync(tmp, JSON.stringify(body, null, 2) + '\n', { encoding: 'utf8', mode: 0o600 });
        renameSync(tmp, filePath);
    }
    return { routes, changed };
}

/**
 * The route names this machine serves, for the machine metadata an App reads.
 *
 * Names only, and only when there is something to say: a machine that serves no routes publishes
 * nothing rather than an empty list, which keeps older App builds from having to understand a new
 * field just to learn there is nothing in it.
 */
export function localRouteNames(): string[] {
    return loadLocalRoutes(join(configuration.happyHomeDir, 'proxy-routes.json')).map((route) => route.name);
}
