import { canEncodeRelayRequestBody } from '../lan/relayHub';

/**
 * The App's transport seam for reaching a daemon.
 *
 * Protocol code (LAN reads, Agent API, AgentWire, SSE streams) asks for an HTTP request through
 * this layer instead of calling the global fetch directly. The layer decides which physical
 * transport carries a `/r/<tag>/...` URL:
 *
 * - a relay hub that negotiated hub HTTP / hub stream carries it over the one `/client`
 *   WebSocket (the same connection, heartbeat, generation and reset as the machine sockets);
 * - an older relay, a direct LAN URL, or a body shape the hub cannot encode falls back to the
 *   direct fetch implementation.
 *
 * Fallback is only for compatibility with a relay that did not advertise the capability. Once a
 * hub advertises it, a disconnected hub is an error, not a reason to open a second direct
 * connection behind the selected channel's back.
 */
export type TransportFetch = (input: string, init?: RequestInit) => Promise<Response>;

export interface RelayTransportHub {
    getOrigin(): string;
    matchesOrigin(origin: string): boolean;
    supportsHttp(): boolean;
    supportsHttpStream(): boolean;
    isConnected(): boolean;
    fetchHttp(tag: string, path: string, init?: RequestInit): Promise<Response>;
    openHttpStream(tag: string, path: string, init?: RequestInit): Promise<Response>;
}

export type RelayRouteUrl = {
    origin: string;
    tag: string;
    path: string;
};

export function parseRelayRouteUrl(input: string): RelayRouteUrl | null {
    let url: URL;
    try {
        url = new URL(input);
    } catch {
        return null;
    }
    const match = /^\/r\/([^/]+)(\/.*)?$/.exec(url.pathname);
    if (!match) return null;
    return {
        origin: url.origin,
        tag: decodeURIComponent(match[1]!),
        path: (match[2] ?? '/') + url.search,
    };
}

function headerValue(headers: HeadersInit | undefined, name: string): string | null {
    if (!headers) return null;
    const wanted = name.toLowerCase();
    if (typeof Headers !== 'undefined' && headers instanceof Headers) {
        return headers.get(name);
    }
    if (Array.isArray(headers)) {
        const found = headers.find(([key]) => String(key).toLowerCase() === wanted);
        return found ? String(found[1]) : null;
    }
    for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
        if (key.toLowerCase() === wanted && value !== undefined && value !== null) return String(value);
    }
    return null;
}

function wantsEventStream(init: RequestInit | undefined): boolean {
    const accept = headerValue(init?.headers, 'accept') ?? '';
    return accept.toLowerCase().includes('text/event-stream');
}

let activeRelayHub: RelayTransportHub | null = null;

/**
 * Register the single relay hub for this App. Sync owns the hub's lifetime; protocol modules only
 * need the active transport while making a request.
 */
export function setActiveRelayTransport(hub: RelayTransportHub | null): void {
    activeRelayHub = hub;
}

export function clearActiveRelayTransport(hub?: RelayTransportHub): void {
    if (!hub || activeRelayHub === hub) {
        activeRelayHub = null;
    }
}

export function getActiveRelayTransport(): RelayTransportHub | null {
    return activeRelayHub;
}

/** Test seam: module state must not leak between specs. */
export function resetActiveRelayTransportForTests(): void {
    activeRelayHub = null;
}

export function fetchThroughDaemonTransport(
    input: string,
    init: RequestInit = {},
    directFetch: TransportFetch = (url, requestInit) => fetch(url, requestInit),
): Promise<Response> {
    const route = parseRelayRouteUrl(input);
    const hub = activeRelayHub;
    if (!route || !hub || !hub.matchesOrigin(route.origin)) {
        return directFetch(input, init);
    }
    if (wantsEventStream(init)) {
        if (!hub.supportsHttpStream() || !canEncodeRelayRequestBody(init.body)) {
            return directFetch(input, init);
        }
        // If the hub advertised streaming it is the selected transport. A disconnected hub must
        // fail and retry rather than opening a second direct SSE connection.
        return hub.openHttpStream(route.tag, route.path, init);
    }
    if (!hub.supportsHttp() || !canEncodeRelayRequestBody(init.body)) {
        return directFetch(input, init);
    }
    return hub.fetchHttp(route.tag, route.path, init);
}

/** Wrap a direct fetch (global fetch, expo/fetch, a test fake) with the active hub transport. */
export function createTransportFetch(directFetch: TransportFetch): TransportFetch {
    return (input, init) => fetchThroughDaemonTransport(input, init, directFetch);
}
