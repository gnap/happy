import type { ChannelDriver } from '../channels/types';
import type { DaemonRoute, SessionChannel } from '../lan/types';
import type { AgentApiSendEndpoint } from './client';
import type { AgentApiTarget } from './controller';

/** A daemon address the Happy Harness Agent API can be reached at, over one of this device's channels. */
export type AgentApiEndpoint = {
    channel: Exclude<SessionChannel, 'server'>;
    route: DaemonRoute;
    baseUrl: string;
};

/**
 * The daemon addresses a Happy Harness session's Agent API can be used at, best first.
 *
 * The Agent API is served by the daemon beside its legacy LAN protocol, and through the relay
 * under the same base URL; the server carries neither, so it is never an endpoint here and a
 * session whose *channel* resolves to the server is not thereby unreachable for the Agent API.
 *
 * That separation is the point. The Agent API targets (the live stream, the snapshot, the send
 * path) used to be derived from the single channel the session-reach resolver picked, so when the
 * resolver said "the server" — a relay route the App only derived from the machine key, a
 * per-machine relay stream that happened to be reconnecting, or the "nothing reachable" fallback —
 * the target became null and a send that could have worked over the relay was never attempted.
 * Reads did not have that coupling: they walk the same drivers' endpoint candidates, which is
 * what this function exposes to the Agent API side, so reading and writing agree.
 *
 * The drivers are asked in the device's channel order, and each driver's endpoints come back in
 * its own order: proven addresses first, demoted ones left out until their backoff expires. The
 * driver `accepts` the operation only when it has at least one candidate, so an address nothing
 * can offer is not invented here.
 */
export function orderedAgentApiEndpoints(args: {
    drivers: readonly ChannelDriver[];
    machineId: string;
    now?: number;
    /**
     * A manual channel pin (`channelOverride`): the person chose the channel, so the Agent API
     * uses that channel's driver and no other. Pinning `server` yields no endpoint at all —
     * the server serves no `/v0`, and the pin is not quietly overruled by falling back to a
     * daemon channel that happens to be up (see `describeAgentApiNoTarget`).
     */
    pinnedChannel?: SessionChannel | null;
}): AgentApiEndpoint[] {
    const pinned = args.pinnedChannel ?? null;
    if (pinned === 'server') {
        return [];
    }
    const now = args.now ?? Date.now();
    const candidates: Array<{ endpoint: AgentApiEndpoint; reachable: boolean; order: number }> = [];
    let order = 0;
    for (const driver of args.drivers) {
        if (driver.channel === 'server') {
            continue;
        }
        if (pinned !== null && driver.channel !== pinned) {
            continue;
        }
        if (!driver.supports('send')) {
            continue;
        }
        if (!driver.accepts('send', args.machineId, now)) {
            continue;
        }
        // A channel can offer an address the machine published about itself without that address
        // ever having answered this device. The relay's directory entry, or a LAN discovery, is a
        // reachability observation; a published address alone is only a claim. Rank the channels
        // that have something to show for themselves ahead of a claim, while keeping the device's
        // channel priority among equals. The Agent API has no per-read endpoint fallback on the
        // stream, so opening the controller on an untried, unreachable LAN claim made the whole
        // session look unavailable even while its relay route was carrying it.
        const reachable = driver.machine(args.machineId, now)?.reachable === true;
        for (const endpoint of driver.endpoints(args.machineId, now)) {
            if (endpoint.kind !== 'address') {
                continue;
            }
            candidates.push({
                endpoint: { channel: driver.channel, route: endpoint.route, baseUrl: endpoint.baseUrl },
                reachable,
                order: order++,
            });
        }
    }
    // One entry per address: the same relay URL reached through a socket and through the published
    // route is one place, and trying it twice would only double a timeout. Sorting before dedupe
    // also lets a reachable claim win over a duplicate unreachable one.
    candidates.sort((a, b) => Number(b.reachable) - Number(a.reachable) || a.order - b.order);
    const seen = new Set<string>();
    const endpoints: AgentApiEndpoint[] = [];
    for (const candidate of candidates) {
        if (seen.has(candidate.endpoint.baseUrl)) {
            continue;
        }
        seen.add(candidate.endpoint.baseUrl);
        endpoints.push(candidate.endpoint);
    }
    return endpoints;
}

/**
 * The controller target and ordered send endpoints built from one resolved endpoint list.
 *
 * The first endpoint is the controller's primary address (its snapshot load and live stream);
 * every endpoint is a send candidate in order. `onResult` reports each send attempt's verdict so
 * the caller can record it in the address health, the same way a read's verdict is recorded.
 */
export function agentApiTargetsFromEndpoints(args: {
    sessionId: string;
    agentId: string;
    machineId: string;
    machineKey: Uint8Array;
    endpoints: readonly AgentApiEndpoint[];
    onResult?: (route: DaemonRoute, baseUrl: string, ok: boolean) => void;
}): { target: AgentApiTarget; sendEndpoints: AgentApiSendEndpoint[] } | null {
    const primary = args.endpoints[0];
    if (!primary) return null;
    const sendEndpoints: AgentApiSendEndpoint[] = args.endpoints.map((endpoint) => ({
        baseUrl: endpoint.baseUrl,
        route: endpoint.route,
        ...(args.onResult ? { onResult: (ok: boolean) => args.onResult?.(endpoint.route, endpoint.baseUrl, ok) } : {}),
    }));
    return {
        target: {
            sessionId: args.sessionId,
            agentId: args.agentId,
            machineId: args.machineId,
            route: primary.route,
            baseUrl: primary.baseUrl,
            sendEndpoints,
            machineKey: args.machineKey,
        },
        sendEndpoints,
    };
}

/**
 * Why a Happy Harness send has no daemon address, in the caller's own words.
 *
 * A pin to the server says so plainly rather than complaining about an address: the person
 * chose that channel, and the Agent API has no server-side route for the pin to point at.
 */
export function describeAgentApiNoTarget(args: {
    channel: SessionChannel;
    reason: string;
    machineId?: string;
    hasKey: boolean;
    lanSocket: boolean;
    endpointCount: number;
    pinned?: SessionChannel | null;
}): string {
    const facts = `channel=${args.channel}, reason=${args.reason}, machine=${args.machineId ? args.machineId.slice(0, 8) : 'none'}, key=${args.hasKey ? 'yes' : 'no'}, lanSocket=${args.lanSocket ? 'yes' : 'no'}, endpoints=${args.endpointCount}, pinned=${args.pinned ?? 'no'}`;
    return args.pinned === 'server'
        ? `Pinned to server, which the Agent API cannot use (${facts})`
        : `No daemon address for the Happy Harness Agent API (${facts})`;
}
