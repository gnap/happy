import { describe, expect, it, vi } from 'vitest';

vi.mock('@/hooks/useAccountDocument', () => ({ useAccountDocument: vi.fn() }));

import { buildGitProviderDocument, decodeGitProviderDocument } from './store';

describe('git provider document decoding', () => {
    it('accepts refresh metadata on GitHub connection documents', () => {
        const connection = {
            provider: 'github' as const,
            login: 'octocat',
            userId: 42,
            token: 'ghu_test',
            refreshToken: 'ghr_test',
            tokenExpiresAt: 1000,
            refreshTokenExpiresAt: 2000,
            scopes: ['read:user'],
            connectedAt: 1,
            lastVerifiedAt: 1,
        };
        const decoded = decodeGitProviderDocument('github', buildGitProviderDocument(connection));
        expect(decoded).toEqual({
            kind: 'ok',
            document: { schemaVersion: 1, connection },
            connection,
        });
    });

    it('rejects malformed refresh metadata', () => {
        const decoded = decodeGitProviderDocument('github', {
            schemaVersion: 1,
            connection: {
                provider: 'github',
                login: 'octocat',
                userId: 42,
                token: 'ghu_test',
                refreshToken: '',
                tokenExpiresAt: 'soon',
                scopes: ['read:user'],
                connectedAt: 1,
                lastVerifiedAt: 1,
            },
        });
        expect(decoded.kind).toBe('invalid');
    });
});
