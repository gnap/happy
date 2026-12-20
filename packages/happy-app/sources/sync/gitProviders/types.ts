/** Supported external Git providers whose SSH public keys the App can manage. */

export type GitProviderId = 'github' | 'bitbucket';

export type GitHubConnection = {
    readonly provider: 'github';
    readonly login: string;
    readonly userId: number;
    readonly avatarUrl?: string | null;
    readonly token: string;
    /** Refresh token returned by GitHub when expiring user tokens are enabled. */
    readonly refreshToken?: string;
    /** Access-token expiry (epoch ms); absent for non-expiring tokens. */
    readonly tokenExpiresAt?: number;
    readonly refreshTokenExpiresAt?: number;
    readonly scopes: readonly string[];
    readonly connectedAt: number;
    readonly lastVerifiedAt: number;
};

export type BitbucketConnection = {
    readonly provider: 'bitbucket';
    readonly email: string;
    readonly accountId: string;
    readonly displayName: string;
    readonly token: string;
    readonly connectedAt: number;
    readonly lastVerifiedAt: number;
};

export type GitProviderConnection = GitHubConnection | BitbucketConnection;

export const GIT_PROVIDER_DOC_SCHEMA_VERSION = 1;

export const GIT_PROVIDER_LOGICAL_KEY: Record<GitProviderId, string> = {
    github: 'git-provider.github',
    bitbucket: 'git-provider.bitbucket',
};

export type GitProviderDocument = {
    readonly schemaVersion: typeof GIT_PROVIDER_DOC_SCHEMA_VERSION;
    readonly connection: GitProviderConnection | null;
};

export class GitProviderApiError extends Error {
    constructor(
        message: string,
        readonly status: number,
        readonly provider: GitProviderId,
        readonly body?: string,
    ) {
        super(message);
        this.name = 'GitProviderApiError';
    }
}
