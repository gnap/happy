/**
 * The relay's named egress routes, exposed as an authenticated read API.
 *
 * The route list is global — one set of names for every recognized account; what a name stands
 * for (the SOCKS5 hop and its credentials) stays on the relay. Callers prove they are an account
 * with the same Ed25519 read-proof shape the vault/account-auth reads use, only not bound to a
 * per-account vault id.
 */
import nacl from 'tweetnacl';

export const ROUTES_READ_PREFIX = 'happy-relay-v1.routes.get';
export const ROUTES_READ_WINDOW_MS = 60_000;

/** Canonical bytes an account signs to read the route list. */
export function routesReadMessage(at: number): string {
    return [ROUTES_READ_PREFIX, String(at)].join('\n');
}

/** Verify an account's signature over a route-list read request. */
export function verifyRoutesReadProof(args: {
    at: number;
    publicKey: Uint8Array;
    signature: Uint8Array;
    now?: number;
    windowMs?: number;
}): boolean {
    if (!Number.isFinite(args.at)
        || args.publicKey.length !== nacl.sign.publicKeyLength
        || args.signature.length !== nacl.sign.signatureLength) {
        return false;
    }
    const now = args.now ?? Date.now();
    if (Math.abs(now - args.at) > (args.windowMs ?? ROUTES_READ_WINDOW_MS)) return false;
    try {
        return nacl.sign.detached.verify(
            new TextEncoder().encode(routesReadMessage(args.at)),
            args.signature,
            args.publicKey,
        );
    } catch {
        return false;
    }
}
