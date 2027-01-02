/**
 * The relay's named egress routes, read by the daemon.
 *
 * The list is global: any recognized account (or, for a daemon that holds no account signing
 * secret, its registered relay identity) sees the same names. What a name stands for stays on the
 * relay; this side only needs the names so it can reconcile `proxy-routes.json` and ask local
 * services to serve them.
 */
import nacl from 'tweetnacl';
import { deriveRelayIdentity } from './identity';

export const ROUTES_READ_PREFIX = 'happy-relay-v1.routes.get';
export const ROUTES_READ_TIMEOUT_MS = 8_000;

export function routesReadMessage(at: number): string {
    return [ROUTES_READ_PREFIX, String(at)].join('\n');
}

/** The relay's HTTP origin, given the `ws(s)://` URL the daemon dials for its control lane. */
export function relayHttpOrigin(relayUrl: string): string {
    const url = new URL(relayUrl);
    if (url.protocol === 'ws:') url.protocol = 'http:';
    else if (url.protocol === 'wss:') url.protocol = 'https:';
    return url.toString().replace(/\/+$/, '');
}

export async function fetchRelayRoutes(options: {
    relayUrl: string;
    machineKey: Uint8Array;
    fetch?: typeof fetch;
    now?: number;
    timeoutMs?: number;
}): Promise<string[]> {
    const identity = deriveRelayIdentity(options.machineKey);
    const at = options.now ?? Date.now();
    const signature = nacl.sign.detached(
        new TextEncoder().encode(routesReadMessage(at)),
        identity.secretKey,
    );
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), options.timeoutMs ?? ROUTES_READ_TIMEOUT_MS);
    (timer as unknown as { unref?: () => void }).unref?.();
    const fetcher = options.fetch ?? fetch;
    try {
        const response = await fetcher(`${relayHttpOrigin(options.relayUrl)}/routes`, {
            headers: {
                accept: 'application/json',
                'x-happy-daemon-pub': Buffer.from(identity.publicKey).toString('base64'),
                'x-happy-daemon-at': String(at),
                'x-happy-daemon-sig': Buffer.from(signature).toString('base64'),
            },
            signal: controller.signal,
        });
        if (!response.ok) {
            throw new Error(`relay routes answered ${response.status}`);
        }
        const parsed = await response.json() as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('relay routes returned a malformed body');
        }
        const routes = (parsed as { routes?: unknown }).routes;
        if (!Array.isArray(routes) || routes.some((name) => typeof name !== 'string')) {
            throw new Error('relay routes returned a malformed list');
        }
        return [...new Set(routes.map((name) => name.trim()).filter(Boolean))]
            .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    } finally {
        clearTimeout(timer);
    }
}
