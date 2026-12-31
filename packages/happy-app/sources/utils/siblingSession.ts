import type { Metadata, Session } from '@/sync/storageTypes';
import type { AIBackendProfile } from '@/sync/settings';
import type { SpawnSessionOptions } from '@/sync/ops';
import type { NewSessionAgentType } from '@/sync/persistence';
import type { NewSessionData } from '@/utils/tempDataStore';
import { getProfileEnvironmentVariables, validateProfileForAgent } from '@/sync/settings';
import { resolveMessageModeMeta, resolveProfileById } from '@/sync/messageMeta';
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
    smartProfileId: string | null;
}

function agentTypeOfSession(session: Session): NewSessionAgentType {
    switch (session.metadata?.flavor) {
        case 'codex':
            return 'codex';
        case 'cursor':
            return 'cursor';
        case 'cursor-acp':
        case 'acp-cursor':
            return 'cursor';
        case 'gemini':
            return 'gemini';
        case 'agy':
            return 'agy';
        case 'happy-agent':
            return 'happy-agent';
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
    const modelModeKey = session.modelMode && session.modelMode !== 'default'
        ? session.modelMode
        : mode.model ?? null;
    const metadataPermission = metadata?.currentOperatingModeCode?.trim();
    const permissionMode = session.permissionMode && session.permissionMode !== 'default'
        ? session.permissionMode
        : metadataPermission && metadataPermission !== 'default'
            ? metadataPermission
            : mode.permissionMode;
    const maxMode = mode.maxMode ?? metadata?.currentMaxMode;
    const effort = mode.effort ?? metadata?.currentEffort;

    return {
        machineId,
        directory,
        agentType,
        permissionMode,
        model: mode.model,
        ...(mode.modelProviderId ? { modelProviderId: mode.modelProviderId } : {}),
        modelModeKey,
        ...(maxMode !== undefined ? { maxMode } : {}),
        ...(effort !== undefined ? { effort } : {}),
        sandboxIsolation: sandboxIsolationOfSession(session),
        profileId: session.profileId ?? metadata?.profileId ?? null,
        smartProfileId: session.smartProfileId ?? metadata?.currentSmartProfileId ?? null,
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
    smartProfiles: readonly import('@/sync/settings').SmartProfileGroup[] = [],
): SpawnSessionOptions {
    const snapshot = sessionSiblingSnapshot(session);
    if (!snapshot.machineId) {
        throw new Error('Session has no machine');
    }
    if (!snapshot.directory) {
        throw new Error('Session has no directory');
    }
    const agent = snapshot.agentType;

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
    if (agent === 'cursor') {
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

    const metadata = session.metadata;
    const seedMetadata: Partial<Metadata> = {
        ...(metadata?.projectPath ? { projectPath: metadata.projectPath } : {}),
        ...(metadata?.branchName ? { branchName: metadata.branchName } : {}),
        ...(metadata?.isWorktree !== undefined ? { isWorktree: metadata.isWorktree } : {}),
        ...(metadata?.homeDir ? { homeDir: metadata.homeDir } : {}),
        ...(metadata?.worktreeBranch ? { worktreeBranch: metadata.worktreeBranch } : {}),
        ...(metadata?.gitBranch ? { gitBranch: metadata.gitBranch } : {}),
        ...(metadata?.project ? { project: metadata.project } : {}),
        ...(metadata?.workspace ? { workspace: metadata.workspace } : {}),
        ...(metadata?.profileId !== undefined ? { profileId: metadata.profileId } : {}),
        ...(snapshot.profileId !== null ? { profileId: snapshot.profileId } : {}),
        ...(snapshot.smartProfileId
            && smartProfiles.some((group) => group.id === snapshot.smartProfileId && group.enabled !== false)
            ? { currentSmartProfileId: snapshot.smartProfileId }
            : {}),
        ...(metadata?.models ? { models: metadata.models } : {}),
        ...(metadata?.operatingModes ? { operatingModes: metadata.operatingModes } : {}),
        ...(metadata?.thoughtLevels ? { thoughtLevels: metadata.thoughtLevels } : {}),
        ...(metadata?.sandbox !== undefined ? { sandbox: metadata.sandbox } : {}),
        ...(metadata?.dangerouslySkipPermissions !== undefined
            ? { dangerouslySkipPermissions: metadata.dangerouslySkipPermissions }
            : {}),
    };

    return {
        machineId: snapshot.machineId,
        directory: snapshot.directory,
        agent,
        profileId: snapshot.profileId,
        ...(snapshot.smartProfileId && smartProfiles.some((group) => group.id === snapshot.smartProfileId && group.enabled !== false)
            ? { smartProfileId: snapshot.smartProfileId, smartProfileTier: snapshot.model ?? null }
            : {}),
        ...(environmentVariables ? { environmentVariables } : {}),
        ...(proxyViaRelay !== undefined ? { proxyViaRelay } : {}),
        ...(sandboxConfig ? { sandboxConfig } : {}),
        seed: {
            metadata: seedMetadata,
            permissionMode: snapshot.permissionMode,
            ...(snapshot.modelModeKey ? { modelMode: snapshot.modelModeKey } : {}),
            ...(snapshot.maxMode !== undefined ? { maxMode: snapshot.maxMode } : {}),
            ...(snapshot.effort !== undefined ? { thinkingLevel: snapshot.effort } : {}),
            ...(session.serviceTier !== undefined ? { serviceTier: session.serviceTier } : {}),
            ...(snapshot.profileId !== null ? { profileId: snapshot.profileId } : {}),
            ...(snapshot.smartProfileId && smartProfiles.some((group) => group.id === snapshot.smartProfileId && group.enabled !== false)
                ? { smartProfileId: snapshot.smartProfileId }
                : {}),
            sandboxIsolation: snapshot.sandboxIsolation,
        },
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
        sandboxIsolation: snapshot.sandboxIsolation,
        profileId: snapshot.profileId,
        smartProfileId: snapshot.smartProfileId,
    };
}


/**
 * A chat that is being started beside another one, while its row is still in flight.
 *
 * `baseline` is the checkout's tabs at the moment `+` was pressed. When a tab outside that set
 * appears, the real chat has arrived and the placeholder must give way to it rather than sit
 * beside it as a second, spinning tab. `targets` are the names the spawn answer published for
 * the same row (uid, tag, server id), so the placeholder retires even if the row was already
 * listed under one of them before the answer came back.
 */
export interface PendingSiblingStart {
    baseline: readonly string[];
    targets: readonly string[];
}

type SiblingSessionIdentity = Pick<Session, 'id'>
    & Partial<Pick<Session, 'sessionUid' | 'daemonTag' | 'serverSessionId'>>;

/** Whether a row is one the spawn answer named, under any of its identities. */
export function sessionMatchesSiblingTargets(
    session: SiblingSessionIdentity,
    targets: readonly string[],
): boolean {
    return targets.some((target) => target.length > 0 && (
        session.id === target
        || session.sessionUid === target
        || session.daemonTag === target
        || session.serverSessionId === target
    ));
}

/** Whether the pending placeholder has a real tab to stand down for. */
export function pendingSiblingResolved(
    pending: PendingSiblingStart | null | undefined,
    sessions: readonly SiblingSessionIdentity[],
): boolean {
    if (!pending) return false;
    const baseline = new Set(pending.baseline);
    return sessions.some((session) => (
        sessionMatchesSiblingTargets(session, pending.targets)
        || (pending.baseline.length > 0 && !baseline.has(session.id))
    ));
}

/**
 * The row a spawn answer produced, from the sessions the App holds.
 *
 * The answer's names are tried first. Some daemons answer before their roster has the new row, and
 * some rows are folded under a uid while the answer carries the server's name; the checkout's
 * previous tab ids and the source's checkout keep a late arrival from being mistaken for another
 * chat.
 */
export function findSpawnedSiblingSession(
    sessions: readonly Session[],
    pending: PendingSiblingStart,
    source: Pick<Session, 'id' | 'metadata'>,
    notBefore?: number,
): Session | undefined {
    const byIdentity = sessions.find((session) => sessionMatchesSiblingTargets(session, pending.targets));
    if (byIdentity) return byIdentity;
    const known = new Set(pending.baseline);
    known.add(source.id);
    const machineId = source.metadata?.machineId;
    const path = source.metadata?.path;
    if (!machineId || !path) return undefined;
    return sessions.find((session) => (
        !known.has(session.id)
        && session.metadata?.machineId === machineId
        && session.metadata?.path === path
        && (notBefore === undefined || (session.createdAt ?? 0) >= notBefore)
    ));
}
