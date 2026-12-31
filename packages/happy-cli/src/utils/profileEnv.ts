import { expandEnvironmentVariables } from '@/utils/expandEnvVars';

/** Env prefixes owned by AI backend profiles (cleared before applying profile vars). */
const PROFILE_MANAGED_PREFIXES = [
    'ANTHROPIC_',
    'CLAUDE_CODE_',
    'OPENAI_',
    'CODEX_',
    'AZURE_OPENAI_',
    'GEMINI_',
    'GOOGLE_GEMINI_',
    'AGY_',
    'TOGETHER_',
    'XAI_',
    'GROK_',
] as const;

/**
 * The profile the App selected when it spawned this session.
 *
 * It travels as an environment entry because that is the one spawn input both channels carry: the
 * LAN route and the server RPC both accept `environmentVariables`, while a dedicated spawn field
 * would have to be added to the server contract. Without it a new session shows no profile until
 * its first message arrives, which is exactly when the App looks for it.
 */
export const INITIAL_PROFILE_ENV = 'HAPPY_INITIAL_PROFILE_ID';

export function initialProfileIdFromEnv(): string | undefined {
    const value = process.env[INITIAL_PROFILE_ENV]?.trim();
    return value ? value : undefined;
}

/** The Smart Profile group the daemon selected for this session at spawn. */
export const INITIAL_SMART_PROFILE_ENV = 'HAPPY_INITIAL_SMART_PROFILE_ID';

export function initialSmartProfileIdFromEnv(): string | undefined {
    const value = process.env[INITIAL_SMART_PROFILE_ENV]?.trim();
    return value ? value : undefined;
}

export function isProfileManagedEnvKey(key: string): boolean {
    return PROFILE_MANAGED_PREFIXES.some((prefix) => key.startsWith(prefix));
}

/** Remove profile-managed keys so daemon/shell defaults do not leak through partial profile updates. */
export function stripProfileManagedEnv(
    env: NodeJS.ProcessEnv | Record<string, string | undefined>,
): Record<string, string> {
    const result: Record<string, string> = {};
    for (const [key, value] of Object.entries(env)) {
        if (value === undefined || isProfileManagedEnvKey(key)) {
            continue;
        }
        result[key] = value;
    }
    return result;
}

/**
 * Build an isolated child environment for a profile.
 *
 * Spawn layers (ACP, Claude Agent SDK, Codex) merge `{ ...process.env, ...profileEnv }`.
 * Merely omitting an inherited profile-managed key lets `process.env` supply it again, so the
 * main session's ANTHROPIC_* endpoint/auth/model aliases would override a child profile that
 * relies on OAuth or another credential. Mark inherited profile-owned keys explicitly unset
 * (Node drops undefined env entries at spawn) unless the profile itself supplies them.
 */
export function isolatedProfileEnv(
    inheritedEnv: NodeJS.ProcessEnv | Record<string, string | undefined>,
    profileEnv: Record<string, string>,
): NodeJS.ProcessEnv {
    const result: NodeJS.ProcessEnv = stripProfileManagedEnv(inheritedEnv);
    const profileOwned = new Set(Object.keys(inheritedEnv).filter(isProfileManagedEnvKey));
    profileOwned.add('HAPPY_PROXY_ROUTE');
    profileOwned.add('HAPPY_PROXY_VIA_RELAY');
    for (const key of profileOwned) {
        if (!Object.prototype.hasOwnProperty.call(profileEnv, key)) {
            result[key] = undefined;
        }
    }
    return { ...result, ...profileEnv };
}

/**
 * Merge spawn/profile env: strip managed keys from base, expand profile vars, overlay profile on top.
 */
export function mergeProfileIntoEnv(
    baseEnv: NodeJS.ProcessEnv | Record<string, string | undefined>,
    profileEnv: Record<string, string>,
    expandSource?: NodeJS.ProcessEnv | Record<string, string | undefined>,
): Record<string, string> {
    const expanded = expandEnvironmentVariables(profileEnv, expandSource ?? baseEnv);
    return { ...stripProfileManagedEnv(baseEnv), ...expanded };
}

/**
 * Apply profile env to the current process (per-turn), replacing prior managed keys.
 * Pass `expanded: true` when the caller already holds final values (e.g. resolved by the daemon
 * from the vault), so literal `$` sequences in a secret are not expanded a second time.
 */
export function applyProfileEnvToProcess(
    profileEnv: Record<string, string>,
    options?: { expanded?: boolean },
): void {
    for (const key of Object.keys(process.env)) {
        if (isProfileManagedEnvKey(key)) {
            delete process.env[key];
        }
    }
    const next = options?.expanded ? profileEnv : expandEnvironmentVariables(profileEnv, process.env);
    Object.assign(process.env, next);
}
