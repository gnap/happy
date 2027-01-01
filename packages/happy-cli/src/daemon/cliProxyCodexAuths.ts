/**
 * Profile-managed Codex OAuth projection for the local services CLI proxy.
 *
 * The profile vault is the only source of which Codex accounts the proxy should expose. The
 * projection writes access-token-only CLIProxyAPI auth files: Happy's account store remains the
 * sole owner of the rotating refresh token and performs every refresh under its normal lease and
 * CAS path. Several profiles may reference one Codex account; they collapse to one projected auth
 * whose priority is the earliest profile position.
 */

import { createHash } from 'node:crypto';
import { join } from 'node:path';
import {
    codexAccessTokenExpiresAt,
    codexAccountIdOfAuth,
    codexAuthEmailAndPlan,
    parseCodexAuthJson,
    type CodexAuthDotJson,
} from '@/codex/codexAuthStore';
import { loadLocalRoutes } from '@/daemon/proxy/routes';

export type CliProxyProfile = {
    id: string;
    name: string;
    compatibility?: Record<string, boolean>;
    environmentVariables?: Record<string, string>;
    proxyRoute?: string;
};

export type CliProxyProfileVaultSnapshot = {
    profiles: readonly CliProxyProfile[];
};

export type CliProxyProfileCodexAccount = {
    accountId: string;
    /** Highest-priority profile name that references this account. */
    label: string;
    /** CLIProxyAPI numeric priority: higher wins. */
    priority: number;
    profileIds: string[];
    profileNames: string[];
    /** Named route or "direct" inherited from the highest-priority profile. */
    proxyRoute?: string;
};

const PROFILE_DIRECT_ROUTE = 'direct';

export type CliProxyProfileProxy =
    | { kind: 'none' }
    | { kind: 'direct' }
    | { kind: 'proxy'; proxyUrl: string }
    | { kind: 'unavailable'; routeName: string };

const PROJECTED_CODEX_FILE_PATTERN = /^happy-codex-[a-f0-9]{24}\.json$/;

function trimmed(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined;
    const result = value.trim();
    return result.length > 0 ? result : undefined;
}

/** The egress route a profile selected, whether stored as the profile field or the env alias. */
export function profileProxyRoute(profile: Pick<CliProxyProfile, 'proxyRoute' | 'environmentVariables'>): string | undefined {
    return trimmed(profile.proxyRoute) ?? trimmed(profile.environmentVariables?.HAPPY_PROXY_ROUTE);
}

/**
 * Resolve a profile's route to the loopback URL CLIProxyAPI should use for that account.
 *
 * Named routes are fixed local listeners owned by the services proxy; `direct` maps to
 * CLIProxyAPI's explicit direct sentinel. A named route this machine does not serve is
 * unavailable and the caller must fail closed rather than project a credential that would leave
 * directly.
 */
export function resolveProfileProxy(routeName: string | undefined, happyHomeDir: string): CliProxyProfileProxy {
    const route = trimmed(routeName);
    if (!route) return { kind: 'none' };
    if (route === PROFILE_DIRECT_ROUTE) return { kind: 'direct' };
    const localRoute = loadLocalRoutes(join(happyHomeDir, 'proxy-routes.json'))
        .find((entry) => entry.name === route);
    if (!localRoute) return { kind: 'unavailable', routeName: route };
    return { kind: 'proxy', proxyUrl: `http://127.0.0.1:${localRoute.port}` };
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The account id a profile env carries, supporting both the current and legacy forms. */
export function profileCodexAccountId(profile: Pick<CliProxyProfile, 'environmentVariables'>): string | undefined {
    const env = profile.environmentVariables ?? {};
    const explicit = trimmed(env.CODEX_AUTH_ACCOUNT_ID);
    if (explicit) return explicit;
    const encoded = trimmed(env.CODEX_AUTH_JSON);
    if (!encoded) return undefined;
    let raw: string;
    try {
        raw = Buffer.from(encoded, 'base64').toString('utf8');
    } catch {
        return undefined;
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(raw);
    } catch {
        return undefined;
    }
    if (isRecord(parsed)) {
        const reference = parsed.happyCodexAuthReference;
        if (isRecord(reference)) {
            const accountId = trimmed(reference.accountId);
            if (accountId) return accountId;
        }
    }
    const auth = parseCodexAuthJson(raw);
    return auth ? codexAccountIdOfAuth(auth) : undefined;
}

/** Whether the profile is allowed to run Codex at all (undefined compatibility stays eligible). */
export function profileSupportsCodex(profile: Pick<CliProxyProfile, 'compatibility'>): boolean {
    const compatibility = profile.compatibility;
    if (!compatibility || typeof compatibility !== 'object') return true;
    return compatibility.codex !== false;
}

/**
 * Select the union of Codex accounts referenced by compatible profiles, in profile order.
 *
 * Order is the priority order: the first account gets the highest numeric priority so
 * CLIProxyAPI's highest-priority tier uses it first. A later profile sharing an existing account
 * does not move or demote it.
 */
export function resolveProfileCodexAccounts(
    profiles: readonly CliProxyProfile[],
): CliProxyProfileCodexAccount[] {
    const byAccount = new Map<string, {
        accountId: string;
        proxyRoute?: string;
        profiles: Array<{ id: string; name: string }>;
    }>();
    for (const profile of profiles) {
        if (!profileSupportsCodex(profile)) continue;
        const accountId = profileCodexAccountId(profile);
        if (!accountId) continue;
        let entry = byAccount.get(accountId);
        if (!entry) {
            entry = { accountId, profiles: [] };
            const route = profileProxyRoute(profile);
            if (route) entry.proxyRoute = route;
            byAccount.set(accountId, entry);
        }
        const name = trimmed(profile.name) ?? trimmed(profile.id) ?? accountId;
        if (!entry.profiles.some((existing) => existing.id === profile.id)) {
            entry.profiles.push({ id: profile.id, name });
        }
    }
    const entries = Array.from(byAccount.values());
    const total = entries.length;
    return entries.map((entry, index) => ({
        accountId: entry.accountId,
        label: entry.profiles[0]?.name ?? entry.accountId,
        priority: total - index,
        profileIds: entry.profiles.map((profile) => profile.id),
        profileNames: entry.profiles.map((profile) => profile.name),
        ...(entry.proxyRoute ? { proxyRoute: entry.proxyRoute } : {}),
    }));
}

/** Stable managed filename for one account; hashed so ids cannot escape the auth directory. */
export function projectedCodexAuthFileName(accountId: string): string {
    const hash = createHash('sha256').update(accountId).digest('hex').slice(0, 24);
    return `happy-codex-${hash}.json`;
}

export function isProjectedCodexAuthFileName(name: string): boolean {
    return PROJECTED_CODEX_FILE_PATTERN.test(name);
}

/**
 * The CLIProxyAPI auth record for a profile-managed Codex account.
 *
 * Deliberately access-token-only: the refresh token stays in Happy's account store. The projected
 * record includes the metadata CLIProxyAPI needs to route and label the account, and omits any
 * other credential material such as OPENAI_API_KEY.
 */
export function buildProjectedCodexAuth(
    auth: CodexAuthDotJson,
    account: Pick<CliProxyProfileCodexAccount, 'accountId' | 'label' | 'priority'>,
    options: { proxyUrl?: string } = {},
): Record<string, unknown> | null {
    const accessToken = trimmed(auth.tokens?.access_token);
    if (!accessToken) return null;
    const expiresAt = codexAccessTokenExpiresAt(auth);
    const claims = codexAuthEmailAndPlan(auth);
    const accountId = trimmed(auth.tokens?.account_id) ?? codexAccountIdOfAuth(auth) ?? account.accountId;
    const idToken = trimmed(auth.tokens?.id_token);
    const lastRefresh = trimmed(auth.last_refresh);
    const record: Record<string, unknown> = {
        type: 'codex',
        label: account.label,
        priority: account.priority,
        access_token: accessToken,
        account_id: accountId,
    };
    if (idToken) record.id_token = idToken;
    if (lastRefresh) record.last_refresh = lastRefresh;
    if (options.proxyUrl) record.proxy_url = options.proxyUrl;
    if (expiresAt !== null) record.expired = new Date(expiresAt).toISOString();
    if (claims.email) record.email = claims.email;
    if (claims.planType) record.plan_type = claims.planType;
    return record;
}
