/**
 * GitHub App-side OAuth Device Flow and SSH public-key API.
 *
 * Device Flow is a public-client flow: the App needs only the OAuth App's client_id (no client
 * secret). The resulting token is stored only in the encrypted provider document, never on the
 * legacy Happy server profile connection.
 */
import { GitProviderApiError, type GitHubConnection } from './types';

export const GITHUB_API_BASE = 'https://api.github.com';
export const GITHUB_DEVICE_CODE_URL = 'https://github.com/login/device/code';
export const GITHUB_ACCESS_TOKEN_URL = 'https://github.com/login/oauth/access_token';
export const GITHUB_DEVICE_VERIFICATION_URL = 'https://github.com/login/device';

export const GITHUB_CONNECTION_SCOPES = ['read:user', 'admin:public_key'] as const;

/**
 * Public OAuth App client id used for Device Flow (no client secret).
 *
 * This is an identifier, not a secret: it ships in every App bundle and is sent to GitHub in the
 * device-flow request. The built-in default keeps dev (Metro/Tauri) and release/OTA builds working
 * without per-environment env vars; `EXPO_PUBLIC_GITHUB_OAUTH_CLIENT_ID` and
 * `extra.app.githubOAuthClientId` still override it for other deployments.
 */
export const DEFAULT_GITHUB_OAUTH_CLIENT_ID = 'Ov23li30WA2TO7gPzF21';

export function githubDeviceFlowClientId(): string | null {
    const fromEnv = typeof process !== 'undefined' ? process.env?.EXPO_PUBLIC_GITHUB_OAUTH_CLIENT_ID : undefined;
    let configured: unknown = typeof fromEnv === 'string' ? fromEnv : undefined;
    if (typeof configured !== 'string' || configured.trim().length === 0) {
        // Expo builds carry the public client id in extra.app as well; prefer it when Metro did
        // not inline the EXPO_PUBLIC variable in an embedded/testflight bundle.
        try {
            const appConfig = require('@/config') as { config?: { githubOAuthClientId?: unknown } };
            configured = appConfig.config?.githubOAuthClientId;
        } catch { /* fall through */ }
    }
    if (typeof configured !== 'string' || configured.trim().length === 0) {
        return DEFAULT_GITHUB_OAUTH_CLIENT_ID;
    }
    const trimmed = configured.trim();
    return trimmed.length > 0 ? trimmed : null;
}

/** Bound every provider HTTP request so a blocked network never leaves the UI spinning forever. */
async function requestWithTimeout(
    fetcher: GitHubFetch,
    input: RequestInfo | URL,
    init: RequestInit = {},
    timeoutMs = 15_000,
): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
        return await fetcher(input, { ...init, signal: controller.signal });
    } catch (error) {
        if (controller.signal.aborted) {
            throw new GitProviderApiError('GitHub request timed out', 408, 'github');
        }
        throw error;
    } finally {
        clearTimeout(timer);
    }
}

export type GitHubFetch = typeof fetch;

function isTauriRuntime(): boolean {
    return typeof window !== 'undefined'
        && (window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__ !== undefined;
}

/**
 * Default fetch for the github.com/login endpoints (device flow + token exchange + refresh).
 *
 * Those endpoints do not send CORS headers, so a plain fetch from the Tauri WebView is blocked
 * and surfaces as `TypeError: Load failed`. Tauri's HTTP plugin performs the request from Rust
 * instead (capability allows https://**); native RN fetch has no CORS and node/tests use plain
 * fetch. api.github.com supports CORS and keeps using the regular fetch.
 */
const fetchGitHubOAuth: GitHubFetch = async (input, init) => {
    if (isTauriRuntime()) {
        const { fetch: tauriFetch } = await import('@tauri-apps/plugin-http');
        return tauriFetch(input, init);
    }
    return fetch(input, init);
};

export type GitHubDeviceCode = {
    readonly deviceCode: string;
    readonly userCode: string;
    readonly verificationUri: string;
    readonly expiresIn: number;
    readonly interval: number;
};

export type GitHubDevicePoll =
    | {
        readonly kind: 'token';
        readonly token: string;
        readonly scopes: readonly string[];
        readonly refreshToken?: string;
        readonly expiresIn?: number;
        readonly refreshTokenExpiresIn?: number;
    }
    | { readonly kind: 'pending'; readonly interval?: number }
    | { readonly kind: 'slow-down'; readonly interval: number }
    | { readonly kind: 'expired' }
    | { readonly kind: 'denied' };

export type GitHubSshKey = {
    readonly id: number;
    readonly title: string;
    readonly key: string;
    readonly createdAt?: string;
    readonly readOnly?: boolean;
};

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function errorFrom(response: Response, provider: 'github', message: string): Promise<GitProviderApiError> {
    const body = await response.text().catch(() => '');
    let detail = '';
    try {
        const parsed = JSON.parse(body) as JsonRecord;
        if (typeof parsed.message === 'string') detail = parsed.message;
        else if (typeof parsed.error_description === 'string') detail = parsed.error_description;
        else if (typeof parsed.error === 'string') detail = parsed.error;
    } catch {
        detail = body.slice(0, 200);
    }
    return new GitProviderApiError(detail || message, response.status, provider, body);
}

function headers(token: string, accept = 'application/vnd.github+json'): Record<string, string> {
    return {
        Accept: accept,
        Authorization: `Bearer ${token}`,
        'X-GitHub-Api-Version': '2022-11-28',
    };
}

function formBody(values: Record<string, string>): string {
    const params = new URLSearchParams();
    for (const [key, value] of Object.entries(values)) params.set(key, value);
    return params.toString();
}

export async function startGitHubDeviceFlow(options: {
    clientId: string;
    scopes?: readonly string[];
    fetch?: GitHubFetch;
}): Promise<GitHubDeviceCode> {
    const fetcher = options.fetch ?? fetchGitHubOAuth;
    const response = await requestWithTimeout(fetcher, GITHUB_DEVICE_CODE_URL, {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
        body: formBody({
            client_id: options.clientId,
            scope: (options.scopes ?? GITHUB_CONNECTION_SCOPES).join(' '),
        }),
    });
    if (!response.ok) throw await errorFrom(response, 'github', 'Could not start GitHub device sign-in');
    const data = await response.json() as JsonRecord;
    if (typeof data.device_code !== 'string' || typeof data.user_code !== 'string'
        || typeof data.verification_uri !== 'string') {
        throw new GitProviderApiError('GitHub returned an invalid device code', response.status, 'github');
    }
    return {
        deviceCode: data.device_code,
        userCode: data.user_code,
        verificationUri: data.verification_uri,
        expiresIn: typeof data.expires_in === 'number' ? data.expires_in : 900,
        interval: typeof data.interval === 'number' ? data.interval : 5,
    };
}

export async function pollGitHubDeviceToken(options: {
    clientId: string;
    deviceCode: string;
    fetch?: GitHubFetch;
}): Promise<GitHubDevicePoll> {
    const fetcher = options.fetch ?? fetchGitHubOAuth;
    const response = await requestWithTimeout(fetcher, GITHUB_ACCESS_TOKEN_URL, {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
        body: formBody({
            client_id: options.clientId,
            device_code: options.deviceCode,
            grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
        }),
    });
    if (!response.ok) throw await errorFrom(response, 'github', 'Could not finish GitHub sign-in');
    const data = await response.json() as JsonRecord;
    if (typeof data.access_token === 'string' && data.access_token.length > 0) {
        return {
            kind: 'token',
            token: data.access_token,
            scopes: typeof data.scope === 'string'
                ? data.scope.split(/[,\s]+/).filter(Boolean)
                : [],
            ...(typeof data.refresh_token === 'string' && data.refresh_token.length > 0
                ? { refreshToken: data.refresh_token }
                : {}),
            ...(typeof data.expires_in === 'number' && Number.isFinite(data.expires_in)
                ? { expiresIn: data.expires_in }
                : {}),
            ...(typeof data.refresh_token_expires_in === 'number' && Number.isFinite(data.refresh_token_expires_in)
                ? { refreshTokenExpiresIn: data.refresh_token_expires_in }
                : {}),
        };
    }
    switch (data.error) {
        case 'authorization_pending':
            return { kind: 'pending' };
        case 'slow_down':
            return { kind: 'slow-down', interval: typeof data.interval === 'number' ? data.interval : 10 };
        case 'expired_token':
            return { kind: 'expired' };
        case 'access_denied':
            return { kind: 'denied' };
        default:
            throw new GitProviderApiError(
                typeof data.error_description === 'string'
                    ? data.error_description
                    : typeof data.error === 'string' ? data.error : 'GitHub device sign-in failed',
                response.status,
                'github',
            );
    }
}

export type GitHubViewer = {
    readonly id: number;
    readonly login: string;
    readonly name?: string;
    readonly avatarUrl?: string | null;
    readonly scopes: readonly string[];
};

export async function fetchGitHubViewer(options: {
    token: string;
    fetch?: GitHubFetch;
}): Promise<GitHubViewer> {
    const fetcher = options.fetch ?? fetch;
    const response = await requestWithTimeout(fetcher, `${GITHUB_API_BASE}/user`, { headers: headers(options.token) });
    if (!response.ok) throw await errorFrom(response, 'github', 'Could not read GitHub account');
    const data = await response.json() as JsonRecord;
    if (typeof data.id !== 'number' || typeof data.login !== 'string') {
        throw new GitProviderApiError('GitHub returned an invalid account', response.status, 'github');
    }
    const scopesHeader = response.headers.get('x-oauth-scopes') ?? '';
    return {
        id: data.id,
        login: data.login,
        name: typeof data.name === 'string' ? data.name : undefined,
        avatarUrl: typeof data.avatar_url === 'string' ? data.avatar_url : null,
        scopes: scopesHeader.split(',').map((item) => item.trim()).filter(Boolean),
    };
}

export async function connectGitHubToken(options: {
    token: string;
    refreshToken?: string;
    expiresIn?: number;
    refreshTokenExpiresIn?: number;
    fetch?: GitHubFetch;
    now?: number;
}): Promise<GitHubConnection> {
    const viewer = await fetchGitHubViewer({ token: options.token, fetch: options.fetch });
    const now = options.now ?? Date.now();
    return {
        provider: 'github',
        login: viewer.login,
        userId: viewer.id,
        avatarUrl: viewer.avatarUrl ?? null,
        token: options.token,
        ...(options.refreshToken ? { refreshToken: options.refreshToken } : {}),
        ...(options.expiresIn !== undefined ? { tokenExpiresAt: now + options.expiresIn * 1000 } : {}),
        ...(options.refreshTokenExpiresIn !== undefined
            ? { refreshTokenExpiresAt: now + options.refreshTokenExpiresIn * 1000 }
            : {}),
        scopes: viewer.scopes,
        connectedAt: now,
        lastVerifiedAt: now,
    };
}

export type GitHubRefreshedToken = {
    readonly token: string;
    readonly scopes?: readonly string[];
    readonly refreshToken?: string;
    readonly expiresIn?: number;
    readonly refreshTokenExpiresIn?: number;
};

/** Refresh a Device Flow access token without a client secret (allowed for device-flow tokens). */
export async function refreshGitHubToken(options: {
    clientId: string;
    refreshToken: string;
    fetch?: GitHubFetch;
}): Promise<GitHubRefreshedToken> {
    const fetcher = options.fetch ?? fetchGitHubOAuth;
    const response = await requestWithTimeout(fetcher, GITHUB_ACCESS_TOKEN_URL, {
        method: 'POST',
        headers: { Accept: 'application/json', 'Content-Type': 'application/x-www-form-urlencoded' },
        body: formBody({
            client_id: options.clientId,
            grant_type: 'refresh_token',
            refresh_token: options.refreshToken,
        }),
    });
    const data = await response.json().catch(() => ({})) as JsonRecord;
    if (!response.ok || (typeof data.error === 'string' && data.error.length > 0) || typeof data.access_token !== 'string') {
        const detail = typeof data.error_description === 'string'
            ? data.error_description
            : typeof data.error === 'string' ? data.error : 'Could not refresh GitHub sign-in';
        throw new GitProviderApiError(
            detail,
            response.ok && typeof data.error === 'string' ? 401 : response.status,
            'github',
            JSON.stringify(data),
        );
    }
    return {
        token: data.access_token,
        ...(typeof data.scope === 'string'
            ? { scopes: data.scope.split(/[,\s]+/).filter(Boolean) }
            : {}),
        ...(typeof data.refresh_token === 'string' && data.refresh_token.length > 0
            ? { refreshToken: data.refresh_token }
            : {}),
        ...(typeof data.expires_in === 'number' && Number.isFinite(data.expires_in)
            ? { expiresIn: data.expires_in }
            : {}),
        ...(typeof data.refresh_token_expires_in === 'number' && Number.isFinite(data.refresh_token_expires_in)
            ? { refreshTokenExpiresIn: data.refresh_token_expires_in }
            : {}),
    };
}

export function canRefreshGitHubConnection(connection: GitHubConnection): boolean {
    return typeof connection.refreshToken === 'string' && connection.refreshToken.length > 0;
}

export function githubTokenNeedsRefresh(
    connection: GitHubConnection,
    now: number = Date.now(),
    skewMs = 60_000,
): boolean {
    return connection.tokenExpiresAt !== undefined && now >= connection.tokenExpiresAt - skewMs;
}

/** Refresh a GitHub connection when its access token is near expiry (or `force` is set). */
export async function refreshGitHubConnection(options: {
    connection: GitHubConnection;
    clientId: string | null | undefined;
    fetch?: GitHubFetch;
    now?: number;
    force?: boolean;
}): Promise<GitHubConnection> {
    const now = options.now ?? Date.now();
    if (!options.force && !githubTokenNeedsRefresh(options.connection, now)) {
        return options.connection;
    }
    if (!options.clientId || !options.connection.refreshToken) {
        if (options.force) {
            throw new GitProviderApiError('GitHub sign-in expired. Authorize GitHub again.', 401, 'github');
        }
        return options.connection;
    }
    const refreshed = await refreshGitHubToken({
        clientId: options.clientId,
        refreshToken: options.connection.refreshToken,
        fetch: options.fetch,
    });
    const tokenExpiresAt = refreshed.expiresIn !== undefined ? now + refreshed.expiresIn * 1000 : undefined;
    const refreshTokenExpiresAt = refreshed.refreshTokenExpiresIn !== undefined
        ? now + refreshed.refreshTokenExpiresIn * 1000
        : undefined;
    return {
        provider: 'github',
        login: options.connection.login,
        userId: options.connection.userId,
        avatarUrl: options.connection.avatarUrl ?? null,
        token: refreshed.token,
        refreshToken: refreshed.refreshToken,
        tokenExpiresAt,
        refreshTokenExpiresAt,
        scopes: refreshed.scopes && refreshed.scopes.length > 0 ? refreshed.scopes : options.connection.scopes,
        connectedAt: options.connection.connectedAt,
        lastVerifiedAt: now,
    };
}

export async function listGitHubSshKeys(options: {
    token: string;
    fetch?: GitHubFetch;
}): Promise<GitHubSshKey[]> {
    const fetcher = options.fetch ?? fetch;
    const response = await requestWithTimeout(fetcher, `${GITHUB_API_BASE}/user/keys`, { headers: headers(options.token) });
    if (!response.ok) throw await errorFrom(response, 'github', 'Could not list GitHub SSH keys');
    const data = await response.json();
    if (!Array.isArray(data)) throw new GitProviderApiError('GitHub returned invalid SSH keys', response.status, 'github');
    return data.filter((item): item is JsonRecord => isRecord(item) && typeof item.id === 'number' && typeof item.key === 'string')
        .map((item) => ({
            id: item.id as number,
            title: typeof item.title === 'string' ? item.title : '',
            key: item.key as string,
            createdAt: typeof item.created_at === 'string' ? item.created_at : undefined,
            readOnly: item.read_only === true,
        }));
}

export async function addGitHubSshKey(options: {
    token: string;
    title: string;
    key: string;
    fetch?: GitHubFetch;
}): Promise<GitHubSshKey> {
    const fetcher = options.fetch ?? fetch;
    const response = await requestWithTimeout(fetcher, `${GITHUB_API_BASE}/user/keys`, {
        method: 'POST',
        headers: { ...headers(options.token), 'Content-Type': 'application/json' },
        body: JSON.stringify({ title: options.title, key: options.key }),
    });
    if (!response.ok) throw await errorFrom(response, 'github', 'Could not add GitHub SSH key');
    const data = await response.json() as JsonRecord;
    if (typeof data.id !== 'number' || typeof data.key !== 'string') {
        throw new GitProviderApiError('GitHub returned an invalid SSH key', response.status, 'github');
    }
    return {
        id: data.id,
        title: typeof data.title === 'string' ? data.title : options.title,
        key: data.key,
        createdAt: typeof data.created_at === 'string' ? data.created_at : undefined,
        readOnly: data.read_only === true,
    };
}

export async function deleteGitHubSshKey(options: {
    token: string;
    id: number;
    fetch?: GitHubFetch;
}): Promise<void> {
    const fetcher = options.fetch ?? fetch;
    const response = await requestWithTimeout(fetcher, `${GITHUB_API_BASE}/user/keys/${options.id}`, {
        method: 'DELETE',
        headers: headers(options.token),
    });
    if (response.status === 404) return;
    if (!response.ok) throw await errorFrom(response, 'github', 'Could not delete GitHub SSH key');
}
