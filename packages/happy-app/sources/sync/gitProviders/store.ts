/**
 * Git provider connection documents stored in the encrypted account document store.
 *
 * GitHub and Bitbucket each own one independent document, so their versions, pending writes and
 * payload sizes never couple to each other or to future encrypted account features.
 */
import * as React from 'react';
import { useAccountDocument } from '@/hooks/useAccountDocument';
import {
    GIT_PROVIDER_DOC_SCHEMA_VERSION,
    GIT_PROVIDER_LOGICAL_KEY,
    GitProviderApiError,
    type BitbucketConnection,
    type GitHubConnection,
    type GitProviderConnection,
    type GitProviderDocument,
    type GitProviderId,
} from './types';
import {
    canRefreshGitHubConnection,
    githubDeviceFlowClientId,
    githubTokenNeedsRefresh,
    refreshGitHubConnection,
} from './github';
import {
    newRefreshLeaseId,
    refreshGitHubConnectionCoordinated,
    refreshIdForToken,
} from './refreshLease';

export type DecodedGitProviderDocument =
    | { readonly kind: 'empty' }
    | { readonly kind: 'ok'; readonly document: GitProviderDocument; readonly connection: GitProviderConnection | null }
    | { readonly kind: 'invalid'; readonly reason: string };

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function validTimestamp(value: unknown): value is number {
    return typeof value === 'number' && Number.isFinite(value);
}

function validGitHubConnection(value: unknown): value is GitHubConnection {
    if (!isRecord(value) || value.provider !== 'github') return false;
    return (
        typeof value.login === 'string' && value.login.length > 0
        && typeof value.userId === 'number' && Number.isFinite(value.userId)
        && typeof value.token === 'string' && value.token.length > 0
        && (value.refreshToken === undefined || (typeof value.refreshToken === 'string' && value.refreshToken.length > 0))
        && (value.tokenExpiresAt === undefined || validTimestamp(value.tokenExpiresAt))
        && (value.refreshTokenExpiresAt === undefined || validTimestamp(value.refreshTokenExpiresAt))
        && Array.isArray(value.scopes) && value.scopes.every((scope) => typeof scope === 'string')
        && validTimestamp(value.connectedAt)
        && validTimestamp(value.lastVerifiedAt)
        && (value.avatarUrl === undefined || value.avatarUrl === null || typeof value.avatarUrl === 'string')
    );
}

function validBitbucketConnection(value: unknown): value is BitbucketConnection {
    if (!isRecord(value) || value.provider !== 'bitbucket') return false;
    return (
        typeof value.email === 'string' && value.email.length > 0
        && typeof value.accountId === 'string' && value.accountId.length > 0
        && typeof value.displayName === 'string'
        && typeof value.token === 'string' && value.token.length > 0
        && validTimestamp(value.connectedAt)
        && validTimestamp(value.lastVerifiedAt)
    );
}

export function decodeGitProviderDocument(
    provider: GitProviderId,
    payload: unknown,
): DecodedGitProviderDocument {
    if (payload === null || payload === undefined) return { kind: 'empty' };
    if (!isRecord(payload)) return { kind: 'invalid', reason: 'Document is not an object' };
    if (payload.schemaVersion !== GIT_PROVIDER_DOC_SCHEMA_VERSION) {
        return { kind: 'invalid', reason: `Unsupported document schema ${String(payload.schemaVersion)}` };
    }
    const connection = payload.connection;
    if (connection === null) {
        return {
            kind: 'ok',
            document: { schemaVersion: GIT_PROVIDER_DOC_SCHEMA_VERSION, connection: null },
            connection: null,
        };
    }
    if (provider === 'github') {
        if (!validGitHubConnection(connection)) {
            return { kind: 'invalid', reason: 'Invalid GitHub connection document' };
        }
        return {
            kind: 'ok',
            document: { schemaVersion: GIT_PROVIDER_DOC_SCHEMA_VERSION, connection },
            connection,
        };
    }
    if (!validBitbucketConnection(connection)) {
        return { kind: 'invalid', reason: 'Invalid Bitbucket connection document' };
    }
    return {
        kind: 'ok',
        document: { schemaVersion: GIT_PROVIDER_DOC_SCHEMA_VERSION, connection },
        connection,
    };
}

export function buildGitProviderDocument(
    connection: GitProviderConnection | null,
): GitProviderDocument {
    return { schemaVersion: GIT_PROVIDER_DOC_SCHEMA_VERSION, connection };
}

/**
 * Successful refreshes keyed by the spent refresh token. GitHub refresh tokens are single-use,
 * so concurrent callers (for example two mounted hooks reading the same document) must share one
 * request rather than replay a rotated token.
 */
const refreshFlights = new Map<string, Promise<GitHubConnection | null>>();

function refreshConnectionOnce(
    connection: GitHubConnection,
    run: () => Promise<GitHubConnection | null>,
): Promise<GitHubConnection | null> {
    const key = `${connection.userId}:${connection.refreshToken ?? ''}`;
    const existing = refreshFlights.get(key);
    if (existing) return existing;
    if (refreshFlights.size >= 32) {
        const oldest = refreshFlights.keys().next().value;
        if (oldest !== undefined) refreshFlights.delete(oldest);
    }
    const flight = run();
    refreshFlights.set(key, flight);
    flight.catch(() => {
        if (refreshFlights.get(key) === flight) refreshFlights.delete(key);
    });
    return flight;
}

export function useGitProviderConnection(provider: GitProviderId) {
    const document = useAccountDocument(GIT_PROVIDER_LOGICAL_KEY[provider]);
    const decoded = React.useMemo<DecodedGitProviderDocument>(() => {
        if (!document.entry.loaded) return { kind: 'empty' };
        return decodeGitProviderDocument(provider, document.entry.payload);
    }, [provider, document.entry.loaded, document.entry.payload]);

    const connection = decoded.kind === 'ok' ? decoded.connection : null;
    const connectionRef = React.useRef<GitProviderConnection | null>(connection);
    connectionRef.current = connection;
    const saveRef = React.useRef(document.save);
    saveRef.current = document.save;
    const contextRef = React.useRef(document.context);
    contextRef.current = document.context;
    const relayUrlRef = React.useRef(document.relayUrl);
    relayUrlRef.current = document.relayUrl;
    const refreshDocumentRef = React.useRef(document.refresh);
    refreshDocumentRef.current = document.refresh;
    const getEntryRef = React.useRef(document.getEntry);
    getEntryRef.current = document.getEntry;
    const saveConnection = React.useCallback(async (next: GitProviderConnection | null) => {
        return await document.save(buildGitProviderDocument(next));
    }, [document.save]);

    const ensureConnection = React.useCallback(async (options: { force?: boolean } = {}): Promise<GitProviderConnection | null> => {
        const current = connectionRef.current;
        if (!current) return null;
        if (current.provider !== 'github') return current;
        const clientId = githubDeviceFlowClientId();
        const canRefresh = canRefreshGitHubConnection(current) && !!clientId;
        if (!options.force) {
            if (!githubTokenNeedsRefresh(current)) return current;
            if (!canRefresh) {
                throw new GitProviderApiError('GitHub sign-in expired. Authorize GitHub again.', 401, 'github');
            }
        } else if (!canRefresh) {
            // A forced refresh after a 401 cannot help a manual/non-refreshable token; let the
            // caller surface the original provider error.
            return current;
        }
        const next = await refreshConnectionOnce(current, async () => {
            const save = async (refreshed: GitHubConnection) => {
                await saveRef.current(buildGitProviderDocument(refreshed));
            };
            const context = contextRef.current;
            const relayUrl = relayUrlRef.current;
            if (context && relayUrl) {
                const refreshId = await refreshIdForToken(current.refreshToken!, context.accountSigningSecret);
                return await refreshGitHubConnectionCoordinated({
                    connection: current,
                    clientId: clientId!,
                    vaultId: context.vaultId,
                    accountSigningSecret: context.accountSigningSecret,
                    relayUrl,
                    refreshId,
                    leaseId: newRefreshLeaseId(),
                    refreshDocument: () => refreshDocumentRef.current(),
                    getLatestConnection: () => {
                        const entry = getEntryRef.current();
                        const decoded = decodeGitProviderDocument('github', entry.payload);
                        if (decoded.kind === 'ok' && decoded.connection?.provider === 'github') {
                            return decoded.connection;
                        }
                        if (entry.loaded) return null;
                        const latest = connectionRef.current;
                        return latest?.provider === 'github' ? latest : null;
                    },
                    save,
                });
            }
            const refreshed = await refreshGitHubConnection({
                connection: current,
                clientId: clientId!,
                force: true,
            });
            await save(refreshed);
            return refreshed;
        });
        if (next) connectionRef.current = next;
        return next;
    }, []);

    const withConnection = React.useCallback(<T,>(run: (connection: GitProviderConnection) => Promise<T>): Promise<T> => {
        const initial = connectionRef.current;
        if (!initial) {
            return Promise.reject(new GitProviderApiError('Not connected', 401, provider));
        }
        return (async () => {
            const fresh = await ensureConnection();
            if (!fresh) throw new GitProviderApiError('Not connected', 401, provider);
            try {
                return await run(fresh);
            } catch (error) {
                if (
                    fresh.provider === 'github'
                    && error instanceof GitProviderApiError
                    && error.status === 401
                    && canRefreshGitHubConnection(fresh)
                    && githubDeviceFlowClientId()
                ) {
                    const refreshed = await ensureConnection({ force: true });
                    if (refreshed) return await run(refreshed);
                }
                throw error;
            }
        })();
    }, [ensureConnection, provider]);

    return {
        ...document,
        decoding: decoded,
        connection,
        saveConnection,
        ensureConnection,
        withConnection,
    };
}
