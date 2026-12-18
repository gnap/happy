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
    type BitbucketConnection,
    type GitHubConnection,
    type GitProviderConnection,
    type GitProviderDocument,
    type GitProviderId,
} from './types';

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

export function useGitProviderConnection(provider: GitProviderId) {
    const document = useAccountDocument(GIT_PROVIDER_LOGICAL_KEY[provider]);
    const decoded = React.useMemo<DecodedGitProviderDocument>(() => {
        if (!document.entry.loaded) return { kind: 'empty' };
        return decodeGitProviderDocument(provider, document.entry.payload);
    }, [provider, document.entry.loaded, document.entry.payload]);

    const connection = decoded.kind === 'ok' ? decoded.connection : null;
    const saveConnection = React.useCallback(async (next: GitProviderConnection | null) => {
        return await document.save(buildGitProviderDocument(next));
    }, [document.save]);

    return {
        ...document,
        decoding: decoded,
        connection,
        saveConnection,
    };
}
