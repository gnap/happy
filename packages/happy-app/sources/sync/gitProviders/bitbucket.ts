/**
 * Bitbucket Cloud App-side connection and SSH public-key API.
 *
 * Bitbucket Cloud has no PKCE OAuth public-client flow and its OAuth consumer scopes do not expose
 * SSH-key management cleanly. The App therefore accepts a scoped Atlassian API token (the replacement
 * for app passwords), stores it only in the encrypted provider document, and uses Basic auth with
 * the Atlassian account email.
 */
import { encodeBase64 } from '@/encryption/base64';
import { GitProviderApiError, type BitbucketConnection } from './types';

export const BITBUCKET_API_BASE = 'https://api.bitbucket.org/2.0';

export type BitbucketFetch = typeof fetch;

export type BitbucketAccount = {
    readonly accountId: string;
    readonly uuid?: string;
    readonly displayName: string;
    readonly username?: string;
};

export type BitbucketSshKey = {
    readonly id: string;
    readonly key: string;
    readonly label: string;
    readonly comment?: string;
    readonly fingerprint?: string;
    readonly createdAt?: string;
    readonly lastUsed?: string;
    readonly expiresOn?: string;
};

type JsonRecord = Record<string, unknown>;

function isRecord(value: unknown): value is JsonRecord {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function basicAuth(email: string, token: string): string {
    const bytes = new TextEncoder().encode(`${email}:${token}`);
    return `Basic ${encodeBase64(bytes)}`;
}

function headers(email: string, token: string): Record<string, string> {
    return {
        Accept: 'application/json',
        Authorization: basicAuth(email, token),
    };
}

async function errorFrom(response: Response, message: string): Promise<GitProviderApiError> {
    const body = await response.text().catch(() => '');
    let detail = '';
    try {
        const parsed = JSON.parse(body) as JsonRecord;
        if (typeof parsed.message === 'string') detail = parsed.message;
        else if (isRecord(parsed.error) && typeof parsed.error.message === 'string') {
            detail = parsed.error.message;
        }
    } catch {
        detail = body.slice(0, 200);
    }
    return new GitProviderApiError(detail || message, response.status, 'bitbucket', body);
}

/** Resolve an API token to the Atlassian/Bitbucket account it authorizes. */
export async function fetchBitbucketAccount(options: {
    email: string;
    token: string;
    fetch?: BitbucketFetch;
}): Promise<BitbucketAccount> {
    const fetcher = options.fetch ?? fetch;
    const response = await fetcher(`${BITBUCKET_API_BASE}/user`, {
        headers: headers(options.email, options.token),
    });
    if (!response.ok) throw await errorFrom(response, 'Could not verify Bitbucket API token');
    const data = await response.json() as JsonRecord;
    const accountId = typeof data.account_id === 'string'
        ? data.account_id
        : typeof data.uuid === 'string' ? data.uuid : undefined;
    if (!accountId) throw new GitProviderApiError('Bitbucket returned an invalid account', response.status, 'bitbucket');
    return {
        accountId,
        uuid: typeof data.uuid === 'string' ? data.uuid : undefined,
        displayName: typeof data.display_name === 'string'
            ? data.display_name
            : typeof data.username === 'string' ? data.username : accountId,
        username: typeof data.username === 'string' ? data.username : undefined,
    };
}

export async function connectBitbucketToken(options: {
    email: string;
    token: string;
    fetch?: BitbucketFetch;
    now?: number;
}): Promise<BitbucketConnection> {
    const account = await fetchBitbucketAccount(options);
    const now = options.now ?? Date.now();
    return {
        provider: 'bitbucket',
        email: options.email,
        accountId: account.accountId,
        displayName: account.displayName,
        token: options.token,
        connectedAt: now,
        lastVerifiedAt: now,
    };
}

function selectedUser(accountId: string): string {
    return accountId.startsWith('{') ? accountId : encodeURIComponent(accountId);
}

export async function listBitbucketSshKeys(options: {
    email: string;
    token: string;
    accountId: string;
    fetch?: BitbucketFetch;
}): Promise<BitbucketSshKey[]> {
    const fetcher = options.fetch ?? fetch;
    const keys: BitbucketSshKey[] = [];
    let url: string | null = `${BITBUCKET_API_BASE}/users/${selectedUser(options.accountId)}/ssh-keys?pagelen=100`;
    while (url) {
        const response = await fetcher(url, { headers: headers(options.email, options.token) });
        if (!response.ok) throw await errorFrom(response, 'Could not list Bitbucket SSH keys');
        const data = await response.json() as JsonRecord;
        const values = Array.isArray(data.values) ? data.values : [];
        for (const item of values) {
            if (!isRecord(item) || typeof item.key !== 'string') continue;
            const id = typeof item.id === 'string' && item.id.length > 0
                ? item.id
                : typeof item.uuid === 'string' ? item.uuid : undefined;
            if (!id) continue;
            keys.push({
                id,
                key: item.key,
                label: typeof item.label === 'string' ? item.label : '',
                comment: typeof item.comment === 'string' ? item.comment : undefined,
                fingerprint: typeof item.fingerprint === 'string' ? item.fingerprint : undefined,
                createdAt: typeof item.created_on === 'string' ? item.created_on : undefined,
                lastUsed: typeof item.last_used === 'string' ? item.last_used : undefined,
                expiresOn: typeof item.expires_on === 'string' ? item.expires_on : undefined,
            });
        }
        url = typeof data.next === 'string' && data.next.length > 0 ? data.next : null;
    }
    return keys;
}

export async function addBitbucketSshKey(options: {
    email: string;
    token: string;
    accountId: string;
    key: string;
    label: string;
    fetch?: BitbucketFetch;
}): Promise<BitbucketSshKey> {
    const fetcher = options.fetch ?? fetch;
    const response = await fetcher(`${BITBUCKET_API_BASE}/users/${selectedUser(options.accountId)}/ssh-keys`, {
        method: 'POST',
        headers: { ...headers(options.email, options.token), 'Content-Type': 'application/json' },
        body: JSON.stringify({ key: options.key, label: options.label }),
    });
    if (!response.ok) throw await errorFrom(response, 'Could not add Bitbucket SSH key');
    const data = await response.json() as JsonRecord;
    const id = typeof data.id === 'string' && data.id.length > 0
        ? data.id
        : typeof data.uuid === 'string' ? data.uuid : undefined;
    if (!id || typeof data.key !== 'string') {
        throw new GitProviderApiError('Bitbucket returned an invalid SSH key', response.status, 'bitbucket');
    }
    return {
        id,
        key: data.key,
        label: typeof data.label === 'string' ? data.label : options.label,
        comment: typeof data.comment === 'string' ? data.comment : undefined,
        fingerprint: typeof data.fingerprint === 'string' ? data.fingerprint : undefined,
        createdAt: typeof data.created_on === 'string' ? data.created_on : undefined,
        lastUsed: typeof data.last_used === 'string' ? data.last_used : undefined,
        expiresOn: typeof data.expires_on === 'string' ? data.expires_on : undefined,
    };
}

export async function deleteBitbucketSshKey(options: {
    email: string;
    token: string;
    accountId: string;
    id: string;
    fetch?: BitbucketFetch;
}): Promise<void> {
    const fetcher = options.fetch ?? fetch;
    const response = await fetcher(
        `${BITBUCKET_API_BASE}/users/${selectedUser(options.accountId)}/ssh-keys/${encodeURIComponent(options.id)}`,
        {
            method: 'DELETE',
            headers: headers(options.email, options.token),
        },
    );
    if (response.status === 404) return;
    if (!response.ok) throw await errorFrom(response, 'Could not delete Bitbucket SSH key');
}
