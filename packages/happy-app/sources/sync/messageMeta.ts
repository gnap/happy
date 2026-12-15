import type { Session } from './storageTypes';
import type { PermissionModeKey } from '@/components/PermissionModeSelector';
import type { AIBackendProfile } from './settings';
import { getProfileEnvironmentVariables, validateProfileForAgent } from './settings';
import { agentKindFromFlavor, getBuiltInProfile } from './profileUtils';
import {
    getRigModels,
    getRigPermissionModes,
    getRigReasoningLevels,
    getRigReasoningSelection,
    getRigSelectedModelPair,
    getRigSelectedServiceTier,
    getRigServiceTiers,
    getRigSelectedPermissionMode,
    isRigMetadata,
    normalizeRigPermissionMode,
    parseRigModelKey,
    rigModelKey,
} from './rigMetadata';

function isSandboxEnabled(metadata: Session['metadata'] | null | undefined): boolean {
    const sandbox = metadata?.sandbox;
    return !!sandbox && typeof sandbox === 'object' && (sandbox as { enabled?: unknown }).enabled === true;
}

export function resolveProfileById(
    profileId: string | null | undefined,
    customProfiles: AIBackendProfile[],
): AIBackendProfile | null {
    if (!profileId) {
        return null;
    }
    return customProfiles.find((p) => p.id === profileId) ?? getBuiltInProfile(profileId);
}

export function resolveMessageProfileEnv(
    session: Pick<Session, 'profileId'> & {
        metadata?: { flavor?: string | null; client?: { id?: string } | null } | null;
    },
    customProfiles: AIBackendProfile[],
): Record<string, string> | undefined {
    if (isRigMetadata(session.metadata)) {
        return undefined;
    }
    const profile = profileForSession(session, customProfiles);
    if (!profile) {
        return undefined;
    }
    const env = getProfileEnvironmentVariables(profile);
    return Object.keys(env).length > 0 ? env : undefined;
}

/**
 * The profile a message should carry settings from, or null when this session's agent is not one
 * the profile supports.
 *
 * The picker filters by agent, but a stored id can outlive that choice: the profile may be edited
 * after the session was created, or a session's agent may differ from the one it was created for.
 * A profile that is not for this agent must not leak its environment into the message — that is
 * what sent a Codex-only profile's CODEX_HOME to a Claude session.
 */
function profileForSession(
    session: Pick<Session, 'profileId'> & {
        metadata?: { flavor?: string | null; client?: { id?: string } | null } | null;
    },
    customProfiles: AIBackendProfile[],
): AIBackendProfile | null {
    const profile = resolveProfileById(session.profileId, customProfiles);
    if (!profile) {
        return null;
    }
    const agent = agentKindFromFlavor(session.metadata?.flavor);
    if (agent && !validateProfileForAgent(profile, agent)) {
        return null;
    }
    return profile;
}

/**
 * The relay choice carried by every message for a profile-backed session.
 *
 * Sending it per message is what makes a profile edit take effect on the next turn without a
 * restart, and what restores the route when the daemon restarted under a live session. A session
 * with no profile has no hop, so it states no choice (undefined), which keeps whatever it has.
 *
 * A profile that does not opt in states `false` rather than staying silent: silence means "keep
 * the current route", which would let a relay choice outlive the profile that made it.
 */
export function resolveMessageProxyViaRelay(
    session: Pick<Session, 'profileId'> & {
        metadata?: { flavor?: string | null; client?: { id?: string } | null } | null;
    },
    customProfiles: AIBackendProfile[],
): boolean | undefined {
    if (isRigMetadata(session.metadata)) {
        return undefined;
    }
    const profile = profileForSession(session, customProfiles);
    if (!profile) {
        return undefined;
    }
    return profile.proxyViaRelay ?? false;
}

export function resolveMessageModeMeta(
    session: Pick<Session, 'permissionMode' | 'modelMode' | 'maxMode' | 'thinkingLevel' | 'serviceTier' | 'metadata' | 'sandboxIsolation'>,
): {
    permissionMode: PermissionModeKey;
    model: string | null;
    modelProviderId?: string;
    maxMode?: boolean;
    effort?: string;
    serviceTier?: string | null;
    sandboxIsolation?: string;
} {
    if (isRigMetadata(session.metadata)) {
        // Happy Agent's picker key is `providerId:modelId`; the message carries the pair as two
        // fields. A local pick that is still in the catalog wins, otherwise the daemon's own
        // selection (draft, then last accepted turn) is what the session is already running.
        const local = parseRigModelKey(session.modelMode);
        const localIsListed = !!local
            && getRigModels(session.metadata).some((model) => model.key === session.modelMode);
        const pair = (local && (localIsListed || getRigModels(session.metadata).length === 0))
            ? local
            : getRigSelectedModelPair(session.metadata);
        const modelKey = pair ? rigModelKey(pair.providerId, pair.modelId) : undefined;

        // A model with no levels has no effort selection; never send one it does not offer.
        const levels = getRigReasoningLevels(session.metadata, modelKey);
        const localEffort = session.thinkingLevel;
        const effort = localEffort && levels.includes(localEffort)
            ? localEffort
            : getRigReasoningSelection(session.metadata, modelKey);

        const serviceTiers = getRigServiceTiers(session.metadata, modelKey);
        let serviceTier: string | null | undefined;
        if (serviceTiers.length > 0) {
            const localTier = session.serviceTier;
            if (localTier === null) {
                serviceTier = null;
            } else if (typeof localTier === 'string' && serviceTiers.includes(localTier)) {
                serviceTier = localTier;
            } else {
                serviceTier = getRigSelectedServiceTier(session.metadata, modelKey) ?? null;
            }
        }

        const offered = getRigPermissionModes(session.metadata).map((mode) => mode.key);
        const candidate = normalizeRigPermissionMode(session.permissionMode)
            ?? getRigSelectedPermissionMode(session.metadata);
        const permissionMode = candidate && (offered.length === 0 || offered.includes(candidate))
            ? candidate
            : (offered[0] ?? 'auto');

        return {
            permissionMode,
            model: pair?.modelId ?? null,
            ...(pair ? { modelProviderId: pair.providerId } : {}),
            ...(effort !== undefined ? { effort } : {}),
            ...(serviceTier !== undefined ? { serviceTier } : {}),
        };
    }

    // Explicit local choice (including 'off') takes priority over stale metadata.
    // This ensures toggling sandbox off immediately affects the permission mode
    // on the next message, even before the CLI processes the metadata update.
    const sandboxEnabled = session.sandboxIsolation != null
        ? session.sandboxIsolation !== 'off'
        : isSandboxEnabled(session.metadata);
    const permissionMode: PermissionModeKey =
        session.permissionMode && session.permissionMode !== 'default'
            ? session.permissionMode
            : (sandboxEnabled ? 'bypassPermissions' : 'default');

    const modelMode = session.modelMode || 'default';
    // When no explicit model is selected, resolve to the effective model from metadata
    // so the CLI's mode hash stays stable across turns (no spurious process restart).
    const model = modelMode !== 'default'
        ? modelMode
        : (session.metadata?.currentModelCode?.trim() || null);

    const maxMode =
        session.maxMode !== undefined && session.maxMode !== null
            ? session.maxMode
            : session.metadata?.currentMaxMode;

    // Resolve effort from persistent local thinkingLevel (explicit user choice).
    // 'auto' and null mean "let the CLI default" — don't send effort.
    const effort =
        session.thinkingLevel && session.thinkingLevel !== 'auto'
            ? session.thinkingLevel
            : undefined;

    // Sandbox isolation: explicit local choice only (not metadata fallback).
    // Local preference is sent with the message; CLI updates metadata,
    // which becomes the source of truth after the turn ends.
    // Must include 'off' explicitly — otherwise the CLI never sees the disable.
    const sandboxIsolation =
        session.sandboxIsolation != null
            ? session.sandboxIsolation
            : undefined;

    return {
        permissionMode,
        model,
        ...(maxMode !== undefined ? { maxMode } : {}),
        ...(effort !== undefined ? { effort } : {}),
        ...(sandboxIsolation !== undefined ? { sandboxIsolation } : {}),
    };
}
