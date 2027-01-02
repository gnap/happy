/**
 * Provider plan-usage types shared with the daemon's `getProviderUsage` machine RPC.
 *
 * Only authenticated harness accounts are queried here: an API-key profile has no subscription
 * plan window, so it is not sent to a daemon at all. The daemon returns only readings that could
 * be shown; failures are omitted there rather than rendered as account errors.
 */
import { getProfileEnvironmentVariables, effectiveProfileAgent, type AIBackendProfile } from './settings';

export type ProviderHarness = 'codex' | 'agy' | 'claude' | 'grok';

export type ProviderUsageWindowKind = 'session' | 'week' | 'month' | 'other';

export type ProviderUsageWindow = {
    id: string;
    kind: ProviderUsageWindowKind;
    label?: string;
    scope?: string;
    usedPercent: number;
    resetsAt?: number;
    windowDurationMins?: number;
    capturedAt?: number;
};

export type ProviderUsageCredits = {
    hasCredits: boolean;
    unlimited: boolean;
    balance?: string | null;
};

export type ProviderDailyUsage = {
    date: string;
    tokens: number;
};

export type ProviderUsageEntry = {
    providerId: string;
    profileId?: string;
    harness: ProviderHarness;
    accountName?: string;
    planName?: string;
    exhausted?: boolean;
    windows: ProviderUsageWindow[];
    credits?: ProviderUsageCredits;
    dailyUsage?: ProviderDailyUsage[];
    refreshedAt: number;
};

export type ProviderUsageProfile = {
    profileId: string;
    harness: ProviderHarness;
    environmentVariables: Record<string, string>;
};

export type ProviderUsageRequest = {
    profiles: ProviderUsageProfile[];
};

export type ProviderUsageResponse = {
    providers: ProviderUsageEntry[];
};

/**
 * The profiles whose harness and credential are both known to be an authenticated account.
 *
 * Built-in profiles and API-key/endpoint profiles carry no `auth` block, so they are skipped.
 */
export function authenticatedProviderProfiles(profiles: readonly AIBackendProfile[] | undefined): ProviderUsageProfile[] {
    if (!profiles || profiles.length === 0) return [];
    const result: ProviderUsageProfile[] = [];
    for (const profile of profiles) {
        const agent = effectiveProfileAgent(profile);
        if (profile.codexConfig?.auth && (agent === 'codex' || agent === undefined)) {
            result.push({
                profileId: profile.id,
                harness: 'codex',
                environmentVariables: getProfileEnvironmentVariables(profile),
            });
            continue;
        }
        const environmentVariables = getProfileEnvironmentVariables(profile);
        if (
            profile.agyConfig?.auth
                ? (agent === 'agy' || agent === 'gemini' || agent === undefined)
                : (agent === 'agy' || agent === 'gemini')
        ) {
            const usesApiCredentials = Boolean(
                profile.agyConfig?.apiKey?.trim()
                || profile.agyConfig?.baseUrl?.trim()
                || environmentVariables.GEMINI_API_KEY?.trim()
                || environmentVariables.GOOGLE_GEMINI_BASE_URL?.trim()
                || environmentVariables.AGY_ADC_AUTH?.trim(),
            );
            // An Agy subscription is either a packaged Google login in the profile or the
            // machine's native Antigravity login (an Agy profile with only a route, no API key).
            if (profile.agyConfig?.auth || !usesApiCredentials) {
                result.push({
                    profileId: profile.id,
                    harness: 'agy',
                    environmentVariables,
                });
            }
            continue;
        }
        if (agent === 'grok') {
            // The daemon probes Grok's CLI OAuth session. API-key-only profiles are skipped:
            // they have no Grok plan window to report.
            const usesApiKey = Boolean(
                environmentVariables.XAI_API_KEY?.trim()
                || environmentVariables.GROK_API_KEY?.trim(),
            );
            if (!usesApiKey) {
                result.push({
                    profileId: profile.id,
                    harness: 'grok',
                    environmentVariables,
                });
            }
            continue;
        }
        if (agent === 'claude' || agent === undefined) {
            const oauthToken = environmentVariables.CLAUDE_CODE_OAUTH_TOKEN?.trim();
            const customBaseUrl = Boolean(
                profile.anthropicConfig?.baseUrl?.trim()
                || environmentVariables.ANTHROPIC_BASE_URL?.trim(),
            );
            const usesApiCredentials = Boolean(
                profile.anthropicConfig?.authToken?.trim()
                || customBaseUrl
                || environmentVariables.ANTHROPIC_AUTH_TOKEN?.trim()
                || environmentVariables.ANTHROPIC_API_KEY?.trim(),
            );
            // A Claude subscription is either an explicit setup/OAuth token or the machine's
            // native Claude Code login (the built-in profile with no API endpoint/credential).
            // The daemon only probes the official subscription endpoint, so an OAuth token paired
            // with a custom endpoint is not a probeable subscription (same rule as the CLI).
            if ((oauthToken && !customBaseUrl) || !usesApiCredentials) {
                result.push({
                    profileId: profile.id,
                    harness: 'claude',
                    environmentVariables,
                });
            }
        }
    }
    return result;
}


function hashProviderValue(input: string): string {
    let first = 0x811c9dc5;
    let second = 0x9e3779b9;
    for (let i = 0; i < input.length; i++) {
        const code = input.charCodeAt(i);
        first ^= code;
        first = Math.imul(first, 0x01000193);
        second ^= code;
        second = Math.imul(second, 0x85ebca6b);
    }
    return `${(first >>> 0).toString(36)}${(second >>> 0).toString(36)}`;
}

/**
 * A stable key for the profiles and credential material sent to a daemon. Effects use this rather
 * than the profiles array identity so unrelated machine/store updates cannot restart polling.
 */
export function providerProfileSignature(profiles: readonly ProviderUsageProfile[]): string {
    if (profiles.length === 0) return '';
    return profiles
        .map((profile) => {
            const env = Object.entries(profile.environmentVariables)
                .sort(([left], [right]) => left.localeCompare(right));
            return `${profile.profileId}:${profile.harness}:${hashProviderValue(JSON.stringify(env))}`;
        })
        .join('|');
}

export function mergeProviderUsageEntries(
    previous: readonly ProviderUsageEntry[],
    incoming: readonly ProviderUsageEntry[],
): ProviderUsageEntry[] {
    const byId = new Map<string, ProviderUsageEntry>();
    for (const entry of previous) {
        byId.set(entry.providerId, entry);
    }
    for (const entry of incoming) {
        const held = byId.get(entry.providerId);
        if (!held || entry.refreshedAt >= held.refreshedAt) {
            byId.set(entry.providerId, entry);
        }
    }
    return [...byId.values()];
}
