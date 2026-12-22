/**
 * The relay's named egress routes, read by the App.
 *
 * The list is global — every recognized account sees the same names. It is authenticated with the
 * account signing key (the same read-proof shape the vault and Codex document reads use), not with
 * a per-account query: what a name stands for, including its hop credentials, never leaves the relay.
 */
import { encodeBase64 } from '@/encryption/base64';
import { fetchWithTimeout } from '@/utils/fetchWithTimeout';
import { appVaultCrypto, type VaultCrypto } from './profileVault';

export const ROUTES_READ_PREFIX = 'happy-relay-v1.routes.get';
export const ROUTES_READ_TIMEOUT_MS = 8_000;

/** Canonical bytes an account signs to read the relay's route list. */
export function routesReadMessage(at: number): string {
    return [ROUTES_READ_PREFIX, String(at)].join('\n');
}

export async function fetchRelayRoutes(options: {
    relayUrl: string;
    accountSigningSecret: Uint8Array;
    crypto?: VaultCrypto;
    fetch?: typeof fetch;
    now?: number;
    timeoutMs?: number;
}): Promise<string[]> {
    const crypto = options.crypto ?? appVaultCrypto();
    const sign = crypto.signKeyPairFromSeed(options.accountSigningSecret);
    const at = options.now ?? Date.now();
    const signature = crypto.signDetached(
        new TextEncoder().encode(routesReadMessage(at)),
        sign.secretKey,
    );
    const url = `${options.relayUrl.replace(/\/+$/, '')}/routes`;
    const init: RequestInit = {
        headers: {
            accept: 'application/json',
            'x-happy-account-pub': encodeBase64(sign.publicKey),
            'x-happy-account-at': String(at),
            'x-happy-account-sig': encodeBase64(signature),
        },
    };
    const response = options.fetch
        ? await options.fetch(url, init)
        : await fetchWithTimeout(url, init, options.timeoutMs ?? ROUTES_READ_TIMEOUT_MS);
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
    return [...new Set(routes.map((name) => name.trim()).filter(Boolean))].sort();
}
