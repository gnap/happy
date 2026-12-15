import type { Session } from '@/sync/storageTypes';
import type { AIBackendProfile } from '@/sync/settings';
import type { SpawnSessionOptions } from '@/sync/ops';
import type { NewSessionAgentType } from '@/sync/persistence';
import type { NewSessionData } from '@/utils/tempDataStore';
import { getProfileEnvironmentVariables, validateProfileForAgent } from '@/sync/settings';
import { resolveMessageModeMeta, resolveProfileById } from '@/sync/messageMeta';
import { isRigMetadata, rigModelKey } from '@/sync/rigMetadata';
import { resolveAbsolutePath } from '@/utils/pathUtils';

export type SessionSandboxIsolation = 'off' | 'strict' | 'workspace' | 'custom';

export interface SessionSiblingSnapshot {
    machineId: string;
    directory: string;
    agentType: NewSessionAgentType;
    permissionMode: string;
    model: string | null;
    modelProviderId?: string;
    modelModeKey: string | null;
    maxMode?: boolean;
    effort?: string;
    sandboxIsolation: SessionSandboxIsolation;
    profileId: string | null;
}

function agentTypeOfSession(session: Session): NewSessionAgentType {
    if (isRigMetadata(session.metadata)) {
        return 'rig';
    }
    switch (session.metadata?.flavor) {
        case 'codex':
            return 'codex';
        case 'cursor':
            return 'cursor';
        case 'cursor-acp':
        case 'acp-cursor':
            return 'cursor-acp';
        case 'gemini':
            return 'gemini';
        case 'agy':
            return 'agy';
        case 'claude':
        default:
            return 'claude';
    }
}

function sandboxIsolationOfSession(session: Session): SessionSandboxIsolation {
    const metadata = session.metadata;
    const sandbox = metadata?.sandbox && typeof metadata.sandbox === 'object'
        ? metadata.sandbox as Record<string, unknown>
        : null;
    const raw = session.sandboxIsolation
        ?? metadata?.currentSandboxIsolation
        ?? (sandbox?.enabled === true ? sandbox.sessionIsolation : undefined)
        ?? 'off';
    return raw === 'strict' || raw === 'workspace' || raw === 'custom' ? raw : 'off';
}

/** The configuration of an existing chat, read as the input for a sibling chat. */
export function sessionSiblingSnapshot(session: Session): SessionSiblingSnapshot {
    const metadata = session.metadata;
    const machineId = metadata?.machineId?.trim() ?? '';
    const rawPath = metadata?.path?.trim() ?? '';
    const directory = rawPath ? resolveAbsolutePath(rawPath, metadata?.homeDir) : '';
    const agentType = agentTypeOfSession(session);
    const mode = resolveMessageModeMeta(session);
    const rig = agentType === 'rig';
    const modelModeKey = rig
        ? (mode.modelProviderId && mode.model
            ? rigModelKey(mode.modelProviderId, mode.model)
            : session.modelMode ?? null)
        : (session.modelMode && session.modelMode !== 'default'
            ? session.modelMode
            : mode.model ?? null);

    return {
        machineId,
        directory,
        agentType,
        permissionMode: mode.permissionMode,
        model: mode.model,
        ...(mode.modelProviderId ? { modelProviderId: mode.modelProviderId } : {}),
        modelModeKey,
        ...(mode.maxMode !== undefined ? { maxMode: mode.maxMode } : {}),
        ...(mode.effort !== undefined ? { effort: mode.effort } : {}),
        sandboxIsolation: sandboxIsolationOfSession(session),
        profileId: session.profileId ?? null,
    };
}

/**
 * A spawn request that reproduces a chat's configuration in the same checkout.
 *
 * The directory is the chat's own (a worktree chat gets another chat in that
 * worktree), and CLI profile env, sandbox, cursor initial modes and Happy
 * Agent's catalog selection all travel with the request the way the composer
 * sends them.
 */
export function buildSiblingSpawnOptions(
    session: Session,
    profiles: readonly AIBackendProfile[],
): SpawnSessionOptions {
    const snapshot = sessionSiblingSnapshot(session);
    if (!snapshot.machineId) {
        throw new Error('Session has no machine');
    }
    if (!snapshot.directory) {
        throw new Error('Session has no directory');
    }
    const agent = snapshot.agentType;
    if (agent === 'rig') {
        return {
            machineId: snapshot.machineId,
            directory: snapshot.directory,
            agent: 'rig',
            ...(snapshot.modelProviderId ? { providerId: snapshot.modelProviderId } : {}),
            ...(snapshot.model ? { modelId: snapshot.model } : {}),
            ...(snapshot.effort ? { effort: snapshot.effort } : {}),
            permissionMode: snapshot.permissionMode,
        };
    }

    const profile = resolveProfileById(snapshot.profileId, [...profiles]);
    let environmentVariables: Record<string, string> | undefined;
    let proxyViaRelay: boolean | undefined;
    if (profile && snapshot.profileId && validateProfileForAgent(profile, agent)) {
        environmentVariables = {
            ...getProfileEnvironmentVariables(profile),
            HAPPY_INITIAL_PROFILE_ID: snapshot.profileId,
        };
        proxyViaRelay = profile.proxyViaRelay ?? false;
    }
    if (agent === 'cursor' || agent === 'cursor-acp') {
        environmentVariables = {
            ...environmentVariables,
            HAPPY_CURSOR_INITIAL_PERMISSION_MODE: snapshot.permissionMode,
            ...(snapshot.model ? { HAPPY_CURSOR_INITIAL_MODEL: snapshot.model } : {}),
            HAPPY_CURSOR_INITIAL_MAX_MODE: snapshot.maxMode ? '1' : '0',
        };
    }
    const sandboxConfig = snapshot.sandboxIsolation !== 'off'
        ? { enabled: true, sessionIsolation: snapshot.sandboxIsolation }
        : undefined;

    return {
        machineId: snapshot.machineId,
        directory: snapshot.directory,
        agent,
        ...(environmentVariables ? { environmentVariables } : {}),
        ...(proxyViaRelay !== undefined ? { proxyViaRelay } : {}),
        ...(sandboxConfig ? { sandboxConfig } : {}),
    };
}

/** The composer's prefilled state for the same checkout and configuration. */
export function buildComposerDataFromSession(session: Session): NewSessionData {
    const snapshot = sessionSiblingSnapshot(session);
    return {
        ...(snapshot.machineId ? { machineId: snapshot.machineId } : {}),
        ...(snapshot.directory ? { path: snapshot.directory } : {}),
        agentType: snapshot.agentType,
        sessionType: 'simple',
        permissionMode: snapshot.permissionMode,
        modelMode: snapshot.modelModeKey,
        ...(snapshot.maxMode !== undefined ? { maxMode: snapshot.maxMode } : {}),
        sandboxIsolation: snapshot.agentType === 'rig' ? 'off' : snapshot.sandboxIsolation,
        profileId: snapshot.agentType === 'rig' ? null : snapshot.profileId,
    };
}
