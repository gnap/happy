import type { AgentWirePermissionMode } from '@slopus/happy-wire';
import type { Session } from './storageTypes';
import type { PermissionModeKey } from '@/components/PermissionModeSelector';
import type { AIBackendProfile } from './settings';
import { getProfileEnvironmentVariables, validateProfileForAgent } from './settings';
import { agentKindFromFlavor, getBuiltInProfile } from './profileUtils';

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
        metadata?: { flavor?: string | null } | null;
    },
    customProfiles: AIBackendProfile[],
): Record<string, string> | undefined {
    const profile = profileForSession(session, customProfiles);
    if (!profile) {
        return undefined;
    }
    const env = getProfileEnvironmentVariables(profile);
    return Object.keys(env).length > 0 ? env : undefined;
}

/**
 * The environment a restarted process boots with. It carries the profile id the spawn path
 * expects (`HAPPY_INITIAL_PROFILE_ID`) so the new process publishes and uses the same profile
 * before any new message arrives. Without it a restart came back as "No profile".
 */
export function resolveRestartProfileEnv(
    session: Pick<Session, 'profileId'> & {
        metadata?: { flavor?: string | null } | null;
    },
    customProfiles: AIBackendProfile[],
): Record<string, string> | undefined {
    const profile = profileForSession(session, customProfiles);
    if (!profile) {
        return undefined;
    }
    return {
        ...getProfileEnvironmentVariables(profile),
        HAPPY_INITIAL_PROFILE_ID: profile.id,
    };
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
        metadata?: { flavor?: string | null } | null;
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
        metadata?: { flavor?: string | null } | null;
    },
    customProfiles: AIBackendProfile[],
): boolean | undefined {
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

    // Happy Agent's `default` is a real tier meaning "the profile model" (like Opus/Sol), so it
    // must be sent explicitly; for the other harnesses it means "no explicit choice" and falls back
    // to the current effective model so the CLI's mode hash stays stable across turns.
    const explicitDefaultTier = session.modelMode === 'default'
        && session.metadata?.flavor === 'happy-agent';
    const model = session.modelMode && (session.modelMode !== 'default' || explicitDefaultTier)
        ? session.modelMode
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

/** Map the App's permission selector keys onto the official AgentWire mode enum. */
export function permissionModeToAgentWire(mode: string | null | undefined): AgentWirePermissionMode {
    switch (mode) {
        case 'plan':
        case 'read-only':
        case 'read_only':
            return 'read_only';
        case 'acceptEdits':
        case 'workspace-write':
        case 'workspace_write':
            return 'workspace_write';
        case 'bypassPermissions':
        case 'yolo':
        case 'force':
        case 'full_access':
            return 'full_access';
        default:
            return 'auto';
    }
}
