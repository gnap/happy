import { configuration } from '@/configuration';
import { decrypt, decodeBase64 } from '@/api/encryption';
import { readCredentials } from '@/persistence';
import { readDaemonSessionKey } from './sendA2aMessage';
import { readSessionLogPage } from '@/api/sessionLog';
import { logger } from '@/ui/logger';
import type { VaultProfile } from './profileVault';
import { stripProfileManagedEnv } from '@/utils/profileEnv';

/**
 * Result returned to the spawn path. environmentVariables is the resolved env
 * map the App sent on the matching user message; profileId identifies which
 * profile it came from. Both are null when no recoverable profile is found.
 */
export interface SessionProfileMeta {
    profileId: string | null;
    environmentVariables: Record<string, string> | null;
    /**
     * The profile's relay/direct choice for its proxy hop, or null when the message did not carry
     * one. Null lets the spawn path keep its default instead of turning "unknown" into "direct".
     */
    proxyViaRelay: boolean | null;
    /** Smart Profile group selected by the App, when the last turn used one. */
    smartProfileId?: string | null;
    /** Requested tier for the Smart Profile group, from the message's model. */
    smartProfileTier?: string | null;
}

/**
 * Prefer the current profile from the daemon vault when restarting or respawning a session.
 *
 * Recovery from the last user message carries an older environment: profile edits (including
 * newly published provider login references) happen while the session is idle. The profile id
 * still names the current profile, so the vault's environment is the authoritative copy. A caller
 * that supplied an environment directly has no profileId and keeps its own values.
 */
export function recoverProfileWithVault(
    profile: SessionProfileMeta | { profileId?: string | null; smartProfileId?: string | null; smartProfileTier?: string | null; profileEnvFallback?: boolean; environmentVariables?: Record<string, string>; proxyViaRelay?: boolean } | null,
    lookupVaultProfile: (profileId: string) => VaultProfile | null,
): SessionProfileMeta | null {
    if (!profile) return null;
    const hasExplicitProfileId = 'profileId' in profile && profile.profileId !== undefined;
    const hasFallbackFlag = 'profileEnvFallback' in profile && profile.profileEnvFallback === true;
    const smartFields = {
        ...(profile.smartProfileId !== undefined ? { smartProfileId: profile.smartProfileId } : {}),
        ...(profile.smartProfileTier !== undefined ? { smartProfileTier: profile.smartProfileTier } : {}),
    };
    const carriedProfileId = profile.environmentVariables?.HAPPY_INITIAL_PROFILE_ID?.trim();
    const profileId = hasExplicitProfileId
        ? (profile.profileId ?? null)
        : (carriedProfileId ? carriedProfileId : null);
    // An explicit null (the App's "No Profile") clears the selection; do not recover a profile
    // from an older message or environment.
    if (hasExplicitProfileId && profileId === null && !hasFallbackFlag) {
        return {
            profileId: null,
            environmentVariables: profile.environmentVariables ?? null,
            proxyViaRelay: profile.proxyViaRelay ?? null,
            ...smartFields,
        };
    }
    const preferCallerEnv = hasFallbackFlag && profile.environmentVariables !== undefined;
    const vault = profileId && !preferCallerEnv ? lookupVaultProfile(profileId) : null;
    if (!vault) {
        return {
            profileId,
            environmentVariables: profile.environmentVariables ?? null,
            proxyViaRelay: profile.proxyViaRelay ?? null,
            ...smartFields,
        };
    }
    return {
        profileId,
        // Vault env is raw template form; spawnSession expands it from the daemon environment.
        environmentVariables: {
            ...stripProfileManagedEnv(profile.environmentVariables ?? {}),
            ...vault.environmentVariables,
            HAPPY_INITIAL_PROFILE_ID: profileId!,
        },
        proxyViaRelay: vault.proxyViaRelay ?? profile.proxyViaRelay ?? null,
        ...smartFields,
    };
}

type RawMessage = {
    id: string;
    seq: number;
    content: { t: string; c?: string } | null;
    createdAt: number;
};

function profileFromMeta(meta: unknown, source: string): SessionProfileMeta | null {
    if (!meta || typeof meta !== 'object') return null;
    const record = meta as Record<string, unknown>;
    const hasProfileId = Object.prototype.hasOwnProperty.call(meta, 'profileId');
    const hasSmartProfileId = Object.prototype.hasOwnProperty.call(meta, 'smartProfileId');
    if (!hasProfileId && !hasSmartProfileId) return null;
    const profileId = hasProfileId ? ((record.profileId as string | null | undefined) ?? null) : null;
    const smartProfileId = hasSmartProfileId
        ? (typeof record.smartProfileId === 'string' && record.smartProfileId.trim()
            ? record.smartProfileId.trim()
            : null)
        : undefined;
    const envVars = record.environmentVariables as Record<string, string> | undefined;
    const environmentVariables = envVars && Object.keys(envVars).length > 0 ? envVars : null;
    const viaRelay = record.proxyViaRelay;
    const proxyViaRelay = typeof viaRelay === 'boolean' ? viaRelay : null;
    const smartProfileTier = smartProfileId && typeof record.model === 'string'
        ? record.model
        : undefined;
    if (profileId === null && environmentVariables === null && !smartProfileId) return null;
    logger.debug(
        `[DAEMON RUN] fetchSessionProfileMeta: recovered profileId=${profileId ?? 'null'} `
        + `smartProfileId=${smartProfileId ?? '(none)'} `
        + `envKeys=${environmentVariables ? Object.keys(environmentVariables).join(',') : '(none)'} `
        + `proxyViaRelay=${proxyViaRelay === null ? '(unset)' : proxyViaRelay} `
        + `from ${source}`,
    );
    return {
        profileId,
        environmentVariables,
        proxyViaRelay,
        ...(smartProfileId !== undefined ? { smartProfileId } : {}),
        ...(smartProfileTier !== undefined ? { smartProfileTier } : {}),
    };
}

/**
 * Hard ceiling on the whole lookup, enforced by the caller racing this against a timer and
 * by the request's own abort signal.
 *
 * This runs on the critical path of a user-initiated restart, and its result is only a
 * best-effort recovery of the App's profile: a null answer is already handled by spawning
 * with the daemon's baseline env. So there is nothing to gain by waiting, and a lot to lose —
 * on a stalled server the request can outlive the axios `timeout`, which does not cover DNS
 * resolution or connection setup, and a restart that never returns has no cure short of
 * restarting the daemon.
 */
export const PROFILE_META_DEADLINE_MS = 5_000;

/**
 * Walk the most-recent messages of `sessionId` (server returns newest first),
 * decrypt with the daemon-held session key, and return the latest user message's
 * `meta.profileId` + `meta.environmentVariables`. Used by restart-session so the
 * respawned process can apply the same profile env as the live App, instead of
 * starting bare and only learning the profile from the first new user message.
 */
export async function fetchSessionProfileMeta(
    sessionId: string,
    site?: string,
    tag?: string,
): Promise<SessionProfileMeta | null> {
    const credentials = await readCredentials();
    if (!credentials) {
        logger.debug('[DAEMON RUN] fetchSessionProfileMeta: no credentials');
        return null;
    }
    const sessionKey = await readDaemonSessionKey(sessionId);
    if (!sessionKey) {
        logger.debug(`[DAEMON RUN] fetchSessionProfileMeta: no session key for ${sessionId}`);
        return null;
    }

    // Local-first: the daemon's own session log is the durable transcript and is already on
    // disk. Recover the App profile from it before asking the server, so a slow or unreachable
    // server does not spawn a happy-agent session without its provider env.
    if (tag) {
        let before: string | undefined;
        let fallback: SessionProfileMeta | null = null;
        for (let page = 0; page < 20; page += 1) {
            const result = readSessionLogPage({
                tag,
                site,
                ...(before === undefined ? {} : { before }),
                maxBytes: 1024 * 1024,
                maxEntries: 2000,
            });
            // `readSessionLogPage` returns each page oldest-first. Recovery needs the newest
            // profile the session actually ran with — after a mid-session profile switch the
            // newest message names the current provider env, and picking an older one would
            // rebuild the wrong provider and make Agent Base reset the conversation on resume.
            for (let index = result.entries.length - 1; index >= 0; index -= 1) {
                const entry = result.entries[index]!;
                if (entry.dir !== 'in') continue;
                let body: unknown;
                try {
                    body = decrypt(sessionKey, credentials.encryption.type, decodeBase64(entry.c));
                } catch {
                    continue;
                }
                const meta = body && typeof body === 'object' ? (body as { meta?: unknown }).meta : undefined;
                const profile = profileFromMeta(meta, `local log entry ${entry.id}`);
                if (profile) {
                    if (profile.environmentVariables !== null || profile.smartProfileId) {
                        if (fallback === null || (fallback.profileId === null && !fallback.smartProfileId)
                            || profile.profileId === fallback.profileId
                            || (profile.smartProfileId && profile.smartProfileId === fallback.smartProfileId)) {
                            return profile;
                        }
                    }
                    if (fallback === null) fallback = profile;
                    continue;
                }
                if (meta && typeof meta === 'object' && Object.prototype.hasOwnProperty.call(meta, 'profileId') && fallback === null) {
                    const profileId = (meta as { profileId?: string | null }).profileId ?? null;
                    const envVars = (meta as { environmentVariables?: Record<string, string> }).environmentVariables;
                    const environmentVariables = envVars && Object.keys(envVars).length > 0 ? envVars : null;
                    const viaRelay = (meta as { proxyViaRelay?: unknown }).proxyViaRelay;
                    const proxyViaRelay = typeof viaRelay === 'boolean' ? viaRelay : null;
                    fallback = { profileId, environmentVariables, proxyViaRelay };
                }
            }
            if (!result.hasOlder || !result.older || result.older === before) break;
            before = result.older;
        }
        if (fallback) return fallback;
    }

    let data: { messages?: RawMessage[] };
    try {
        // Native fetch rather than axios's node adapter: under the bun runtime the daemon
        // actually runs on, axios's https request can hang until the abort signal fires.
        const response = await fetch(
            `${configuration.serverUrl}/v1/sessions/${encodeURIComponent(sessionId)}/messages`,
            {
                headers: {
                    Authorization: `Bearer ${credentials.token}`,
                },
                signal: AbortSignal.timeout(PROFILE_META_DEADLINE_MS),
            },
        );
        if (!response.ok) {
            throw new Error(`HTTP ${response.status}`);
        }
        data = await response.json() as { messages?: RawMessage[] };
    } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.debug(`[DAEMON RUN] fetchSessionProfileMeta: GET messages failed for ${sessionId}: ${message}`);
        return null;
    }

    const messages = Array.isArray(data?.messages) ? data.messages : [];
    // Server returns newest first (createdAt desc); walk in order. A message sent without a
    // profile context (profileId null, no env) is not the last profile the session ran with:
    // keep walking to the newest message that actually names a profile or carries env. Older
    // messages still hold the App's profile env after a client sends a bare/interactive message.
    let fallback: SessionProfileMeta | null = null;
    for (const message of messages) {
        if (message.content?.t !== 'encrypted' || !message.content.c) continue;
        let body: unknown;
        try {
            body = decrypt(sessionKey, credentials.encryption.type, decodeBase64(message.content.c));
        } catch {
            continue;
        }
        if (!body || typeof body !== 'object') continue;
        const meta = (body as { meta?: unknown }).meta;
        const profile = profileFromMeta(meta, `message seq=${message.seq}`);
        if (profile) {
            if (profile.environmentVariables !== null || profile.smartProfileId) {
                if (fallback === null || (fallback.profileId === null && !fallback.smartProfileId)
                    || profile.profileId === fallback.profileId
                    || (profile.smartProfileId && profile.smartProfileId === fallback.smartProfileId)) {
                    return profile;
                }
            }
            if (fallback === null) fallback = profile;
            continue;
        }
        if (fallback === null && meta && typeof meta === 'object' && Object.prototype.hasOwnProperty.call(meta, 'profileId')) {
            const profileId = (meta as { profileId?: string | null }).profileId ?? null;
            const envVars = (meta as { environmentVariables?: Record<string, string> }).environmentVariables;
            const environmentVariables = envVars && Object.keys(envVars).length > 0 ? envVars : null;
            const viaRelay = (meta as { proxyViaRelay?: unknown }).proxyViaRelay;
            const proxyViaRelay = typeof viaRelay === 'boolean' ? viaRelay : null;
            fallback = { profileId, environmentVariables, proxyViaRelay };
        }
    }
    if (fallback !== null) {
        logger.debug(
            `[DAEMON RUN] fetchSessionProfileMeta: recovered fallback profileId=${fallback.profileId ?? 'null'} smartProfileId=${fallback.smartProfileId ?? '(none)'} `
            + `envKeys=${fallback.environmentVariables ? Object.keys(fallback.environmentVariables).join(',') : '(none)'} `
            + `proxyViaRelay=${fallback.proxyViaRelay === null ? '(unset)' : fallback.proxyViaRelay}`,
        );
        return fallback;
    }
    logger.debug(`[DAEMON RUN] fetchSessionProfileMeta: no message with profileId meta in ${messages.length} recent message(s)`);
    return null;
}
