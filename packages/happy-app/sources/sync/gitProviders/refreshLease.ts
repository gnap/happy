/**
 * Relay-coordinated single-writer refresh for rotating GitHub refresh tokens.
 *
 * Each App keeps the encrypted connection document, but only the holder of a short relay lease
 * may spend the current refresh token. After acquiring, the holder re-reads the relay KV document
 * to make sure its refresh token is still current; after refreshing it saves the rotated pair via
 * the normal account-document CAS and releases the lease. Other Apps wait for the KV update.
 * The relay only sees an opaque refresh id (HMAC of the token), never the token itself.
 */
import { encodeBase64 } from '@/encryption/base64';
import { encodeHex } from '@/encryption/hex';
import { appVaultCrypto, type VaultCrypto } from '@/sync/profileVault';
import { accountSigningKey } from '@/sync/relayKv';
import { GitProviderApiError, type GitHubConnection, type GitProviderId } from './types';
import { refreshGitHubConnection } from './github';

export const REFRESH_LEASE_ACQUIRE_PREFIX = 'happy-refresh-lease-v1.acquire';
export const REFRESH_LEASE_RELEASE_PREFIX = 'happy-refresh-lease-v1.release';
export const REFRESH_ID_CONTEXT = 'happy-refresh-id-v1';

export function refreshLeaseAcquireMessage(parts: {
    vaultId: string;
    provider: GitProviderId;
    refreshId: string;
    leaseId: string;
    at: number;
}): string {
    return [
        REFRESH_LEASE_ACQUIRE_PREFIX,
        parts.vaultId,
        parts.provider,
        parts.refreshId,
        parts.leaseId,
        String(parts.at),
    ].join('\n');
}

export function refreshLeaseReleaseMessage(parts: {
    vaultId: string;
    provider: GitProviderId;
    refreshId: string;
    leaseId: string;
    at: number;
}): string {
    return [
        REFRESH_LEASE_RELEASE_PREFIX,
        parts.vaultId,
        parts.provider,
        parts.refreshId,
        parts.leaseId,
        String(parts.at),
    ].join('\n');
}

/** Stable opaque id for a refresh token; changes when the provider rotates the token. */
export async function refreshIdForToken(
    refreshToken: string,
    accountSigningSecret: Uint8Array,
    crypto: VaultCrypto = appVaultCrypto(),
): Promise<string> {
    const mac = await crypto.hmacSha256(
        accountSigningSecret,
        new TextEncoder().encode(`${REFRESH_ID_CONTEXT}\n${refreshToken}`),
    );
    return encodeHex(mac).toLowerCase();
}

export function newRefreshLeaseId(crypto: VaultCrypto = appVaultCrypto()): string {
    return encodeHex(crypto.randomBytes(16)).toLowerCase();
}

function signedHeaders(
    message: string,
    accountSigningSecret: Uint8Array,
    at: number,
    crypto: VaultCrypto,
): Record<string, string> {
    const pair = accountSigningKey(accountSigningSecret, crypto);
    const signature = crypto.signDetached(new TextEncoder().encode(message), pair.secretKey);
    return {
        Accept: 'application/json',
        'Content-Type': 'application/json',
        'x-happy-account-pub': encodeBase64(pair.publicKey),
        'x-happy-account-at': String(at),
        'x-happy-account-sig': encodeBase64(signature),
    };
}

export type RefreshLeaseAcquireResult =
    | { readonly kind: 'granted'; readonly expiresAt: number }
    | { readonly kind: 'held'; readonly expiresAt?: number }
    | { readonly kind: 'unsupported' }
    | { readonly kind: 'unauthorized' }
    | { readonly kind: 'failed'; readonly status?: number; readonly error?: string };

export async function acquireRefreshLease(options: {
    relayUrl: string;
    vaultId: string;
    accountSigningSecret: Uint8Array;
    provider: GitProviderId;
    refreshId: string;
    leaseId: string;
    fetch?: typeof fetch;
    now?: number;
    crypto?: VaultCrypto;
}): Promise<RefreshLeaseAcquireResult> {
    const crypto = options.crypto ?? appVaultCrypto();
    const at = options.now ?? Date.now();
    const fetcher = options.fetch ?? fetch;
    let response: Response;
    try {
        response = await fetcher(`${options.relayUrl.replace(/\/+$/, '')}/oauth/refresh/lease`, {
            method: 'POST',
            headers: signedHeaders(refreshLeaseAcquireMessage({
                vaultId: options.vaultId,
                provider: options.provider,
                refreshId: options.refreshId,
                leaseId: options.leaseId,
                at,
            }), options.accountSigningSecret, at, crypto),
            body: JSON.stringify({
                vaultId: options.vaultId,
                provider: options.provider,
                refreshId: options.refreshId,
                leaseId: options.leaseId,
            }),
        });
    } catch (error) {
        return { kind: 'failed', error: error instanceof Error ? error.message : String(error) };
    }
    if (response.status === 200) {
        try {
            const body = await response.json() as { expiresAt?: unknown };
            if (typeof body.expiresAt === 'number' && Number.isFinite(body.expiresAt)) {
                return { kind: 'granted', expiresAt: body.expiresAt };
            }
        } catch { /* fall through */ }
        return { kind: 'failed', status: response.status, error: 'invalid lease response' };
    }
    if (response.status === 409) {
        try {
            const body = await response.json() as { expiresAt?: unknown };
            return {
                kind: 'held',
                ...(typeof body.expiresAt === 'number' && Number.isFinite(body.expiresAt)
                    ? { expiresAt: body.expiresAt }
                    : {}),
            };
        } catch {
            return { kind: 'held' };
        }
    }
    if (response.status === 404) return { kind: 'unsupported' };
    if (response.status === 401 || response.status === 403) return { kind: 'unauthorized' };
    return { kind: 'failed', status: response.status, error: `Relay answered ${response.status}` };
}

export async function releaseRefreshLease(options: {
    relayUrl: string;
    vaultId: string;
    accountSigningSecret: Uint8Array;
    provider: GitProviderId;
    refreshId: string;
    leaseId: string;
    fetch?: typeof fetch;
    now?: number;
    crypto?: VaultCrypto;
}): Promise<boolean> {
    const crypto = options.crypto ?? appVaultCrypto();
    const at = options.now ?? Date.now();
    const fetcher = options.fetch ?? fetch;
    try {
        const response = await fetcher(`${options.relayUrl.replace(/\/+$/, '')}/oauth/refresh/release`, {
            method: 'POST',
            headers: signedHeaders(refreshLeaseReleaseMessage({
                vaultId: options.vaultId,
                provider: options.provider,
                refreshId: options.refreshId,
                leaseId: options.leaseId,
                at,
            }), options.accountSigningSecret, at, crypto),
            body: JSON.stringify({
                vaultId: options.vaultId,
                provider: options.provider,
                refreshId: options.refreshId,
                leaseId: options.leaseId,
            }),
        });
        if (!response.ok) return false;
        const body = await response.json() as { released?: unknown };
        return body.released === true;
    } catch {
        return false;
    }
}

export async function refreshGitHubConnectionCoordinated(options: {
    connection: GitHubConnection;
    clientId: string;
    vaultId: string;
    accountSigningSecret: Uint8Array;
    relayUrl: string;
    refreshId: string;
    leaseId: string;
    refreshDocument: () => Promise<void>;
    getLatestConnection: () => GitHubConnection | null;
    save: (connection: GitHubConnection) => Promise<void>;
    fetch?: typeof fetch;
    now?: () => number;
    wait?: (ms: number) => Promise<void>;
    crypto?: VaultCrypto;
}): Promise<GitHubConnection | null> {
    const now = options.now ?? Date.now;
    const wait = options.wait ?? ((ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms)));
    const deadline = now() + 35_000;
    let acquired = false;
    while (now() < deadline) {
        const result = await acquireRefreshLease({
            relayUrl: options.relayUrl,
            vaultId: options.vaultId,
            accountSigningSecret: options.accountSigningSecret,
            provider: 'github',
            refreshId: options.refreshId,
            leaseId: options.leaseId,
            fetch: options.fetch,
            now: now(),
            crypto: options.crypto,
        });
        if (result.kind === 'granted') {
            acquired = true;
            break;
        }
        if (result.kind === 'unsupported' || result.kind === 'failed') {
            // Old relay or no coordination endpoint: keep the old direct-refresh behavior so a
            // token is never left unusable during rollout.
            const refreshed = await refreshGitHubConnection({
                connection: options.connection,
                clientId: options.clientId,
                force: true,
                fetch: options.fetch,
            });
            await options.save(refreshed);
            return refreshed;
        }
        if (result.kind === 'unauthorized') {
            throw new GitProviderApiError('Relay refused the GitHub refresh lease.', 401, 'github');
        }
        await options.refreshDocument();
        const latest = options.getLatestConnection();
        if (!latest) return null;
        if (latest.refreshToken !== options.connection.refreshToken) return latest;
        await wait(500);
    }
    if (!acquired) {
        throw new GitProviderApiError(
            'GitHub token refresh is already in progress on another device. Try again.',
            409,
            'github',
        );
    }

    try {
        await options.refreshDocument();
        const latest = options.getLatestConnection();
        if (!latest) return null;
        if (latest.refreshToken !== options.connection.refreshToken) return latest;
        const refreshed = await refreshGitHubConnection({
            connection: latest,
            clientId: options.clientId,
            force: true,
            fetch: options.fetch,
        });
        await options.save(refreshed);
        return refreshed;
    } finally {
        await releaseRefreshLease({
            relayUrl: options.relayUrl,
            vaultId: options.vaultId,
            accountSigningSecret: options.accountSigningSecret,
            provider: 'github',
            refreshId: options.refreshId,
            leaseId: options.leaseId,
            fetch: options.fetch,
            now: now(),
            crypto: options.crypto,
        }).catch(() => false);
    }
}
