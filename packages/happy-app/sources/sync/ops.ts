/**
 * Refuse an action this App cannot carry out on any channel it has switched on, saying why.
 *
 * The daemon's own API reads a session, takes a message for one, starts and restarts its process;
 * stopping the daemon and running things inside a session stay server-only. This predicate is for
 * the calls that do go through the server directly — `spawnSessionOnMachine` tries the machine's
 * channels first and reaches the server RPC only as the fallback. Asked before the attempt, so the
 * answer is about the channels rather than about a failure.
 */
function requireChannelFor(operation: ChannelOperation): void {
    const state = storage.getState();
    // The drivers' input names sessions; the channel-level operation question below does not read them.
    const drivers = channelDrivers({ ...state, sessions: getSessions() }, state.localSettings.channelPriority);
    if (!operationSupported(drivers, operation)) {
        throw new HappyError(t('errors.channelCannotServeAction'), false);
    }
}

/**
 * Session operations for remote procedure calls
 * Provides strictly typed functions for all session-related RPC operations
 */

import { apiSocket } from './apiSocket';
import { sync } from './sync';
import { getSession, getSessions, storage } from './storage';

/**
 * The server's name for a row.
 *
 * The UI holds a local-first session under its uid; server RPCs are addressed by the id the
 * server issued. A normal session has no separate id, so this is the row id unchanged.
 */
function serverSessionIdFor(sessionId: string): string {
    return getSession(sessionId)?.serverSessionId ?? sessionId;
}
import type { LanCapabilityError, LanRequirementsVerdict, LanRestartVerdict, LanSessionRequirement } from './lan/client';
import type { MachineMetadata, Metadata } from './storageTypes';
import { channelDrivers } from './channels/measure';
import { operationSupported } from './channels/resolve';
import type { ChannelOperation } from './channels/types';
import { HappyError } from '@/utils/errors';
import { t } from '@/text';

// Strict type definitions for all operations

// Permission operation types
interface SessionPermissionRequest {
    id: string;
    approved: boolean;
    reason?: string;
    mode?: 'default' | 'acceptEdits' | 'bypassPermissions' | 'plan';
    allowTools?: string[];
    decision?: 'approved' | 'approved_for_session' | 'denied' | 'abort';
    updatedInput?: Record<string, unknown>;
}

// Mode change operation types
interface SessionModeChangeRequest {
    to: 'remote' | 'local';
}

// Bash operation types
interface SessionBashRequest {
    command: string;
    cwd?: string;
    timeout?: number;
}

interface SessionBashResponse {
    success: boolean;
    stdout: string;
    stderr: string;
    exitCode: number;
    error?: string;
}

// Read file operation types
interface SessionReadFileRequest {
    path: string;
}

interface SessionReadFileResponse {
    success: boolean;
    content?: string; // base64 encoded
    error?: string;
}

// Write file operation types
interface SessionWriteFileRequest {
    path: string;
    content: string; // base64 encoded
    expectedHash?: string | null;
}

interface SessionWriteFileResponse {
    success: boolean;
    hash?: string;
    error?: string;
}

// List directory operation types
interface SessionListDirectoryRequest {
    path: string;
}

interface DirectoryEntry {
    name: string;
    type: 'file' | 'directory' | 'other';
    size?: number;
    modified?: number;
}

interface SessionListDirectoryResponse {
    success: boolean;
    entries?: DirectoryEntry[];
    error?: string;
}

// Directory tree operation types
interface SessionGetDirectoryTreeRequest {
    path: string;
    maxDepth: number;
}

interface TreeNode {
    name: string;
    path: string;
    type: 'file' | 'directory';
    size?: number;
    modified?: number;
    children?: TreeNode[];
}

interface SessionGetDirectoryTreeResponse {
    success: boolean;
    tree?: TreeNode;
    error?: string;
}

// Ripgrep operation types
interface SessionRipgrepRequest {
    args: string[];
    cwd?: string;
}

interface SessionRipgrepResponse {
    success: boolean;
    exitCode?: number;
    stdout?: string;
    stderr?: string;
    error?: string;
}

// Kill session operation types
interface SessionKillRequest {
    // No parameters needed
}

// Response types for spawn session
export type SpawnSessionResult =
    | { type: 'success'; sessionId: string }
    /**
     * The machine started the process but the server has not named the session yet. The caller
     * can open the row at `sessionUid` (or the private tag as a fallback); the server id arrives
     * later through the machine's sink.
     */
    | {
        type: 'accepted';
        ref: string;
        tag: string;
        sessionUid?: string;
        generation: number;
        phase: string;
        directory?: string;
        agent?: string;
        machineId?: string;
        createdAt?: number;
        homeDir?: string;
        projectPath?: string;
        branchName?: string;
        isWorktree?: boolean;
        profileId?: string;
        dataEncryptionKey?: string;
    }
    | { type: 'requestToApproveDirectoryCreation'; directory: string }
    /**
     * Happy Agent accepted the request but has not opened the session yet. Retry with the same
     * `clientRequestId`; the daemon answers the duplicate with the result it already has.
     */
    | { type: 'pending'; clientRequestId: string; retryAfterMs: number }
    | { type: 'error'; errorMessage: string; capabilityError?: LanCapabilityError };

// Options for spawning a session
export interface SpawnSessionOptions {
    machineId: string;
    directory: string;
    /**
     * One per create action, reused when the ask is repeated over another channel.
     *
     * The daemon answers a repeated id with the result it already has, so a lost LAN answer does
     * not turn into a second session when the server carries the fallback.
     */
    spawnRequestId?: string;
    approvedNewDirectoryCreation?: boolean;
    token?: string;
    agent?: 'codex' | 'claude' | 'cursor' | 'gemini' | 'agy' | 'grok' | 'happy-agent';
    /** Alternate spelling of `spawnRequestId`, kept for older callers. */
    clientRequestId?: string;
    /** The selected profile; the daemon resolves it from its vault. */
    profileId?: string | null;
    /** The selected Smart Profile group; the daemon resolves its concrete member. */
    smartProfileId?: string | null;
    /** Model tier requested with the Smart Profile group. */
    smartProfileTier?: string | null;
    /** True when `environmentVariables` carries a deliberate fallback rather than a legacy copy. */
    profileEnvFallback?: boolean;
    // Environment variables from AI backend profile
    // Accepts any environment variables - daemon will pass them to the agent process
    // Common variables include:
    // - ANTHROPIC_BASE_URL, ANTHROPIC_AUTH_TOKEN, ANTHROPIC_MODEL, ANTHROPIC_SMALL_FAST_MODEL
    // - OPENAI_API_KEY, OPENAI_BASE_URL, OPENAI_MODEL, OPENAI_API_TIMEOUT_MS
    // - AZURE_OPENAI_API_KEY, AZURE_OPENAI_ENDPOINT, AZURE_OPENAI_API_VERSION, AZURE_OPENAI_DEPLOYMENT_NAME
    // - TOGETHER_API_KEY, TOGETHER_MODEL
    // - TMUX_SESSION_NAME, TMUX_TMPDIR, TMUX_UPDATE_ENVIRONMENT
    // - API_TIMEOUT_MS, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC
    // - Custom variables (DEEPSEEK_*, Z_AI_*, etc.)
    environmentVariables?: Record<string, string>;
    /**
     * Send this profile's traffic through the relay, reaching its SOCKS5 hop first when the
     * environment names one. Omitted means the daemon's default (off).
     */
    proxyViaRelay?: boolean;
    /** Per-session sandbox config override (falls back to machine-global settings.json). */
    sandboxConfig?: { enabled?: boolean; sessionIsolation?: 'strict' | 'workspace' | 'custom'; workspaceRoot?: string; networkMode?: 'blocked' | 'allowed' | 'custom' };
    /**
     * Start the session in the user's desktop session, through Happy Sidecar.
     *
     * Only the sidecar can reach the login keychain; a daemon that boots before anyone logs in
     * cannot. Such a session waits for a desktop login instead of failing elsewhere.
     */
    requiresDesktop?: boolean;
    /**
     * App-local facts for the row created from the machine's accepted answer. Never sent to
     * the machine: a sibling start copies the checkout identity and the source chat's chosen
     * mode/model/profile here so the new tab is grouped and configured before its process
     * publishes metadata.
     */
    seed?: SpawnSeed;
}

export interface SpawnSeed {
    metadata?: Partial<Metadata>;
    permissionMode?: string;
    modelMode?: string;
    maxMode?: boolean;
    thinkingLevel?: string | null;
    serviceTier?: string | null;
    profileId?: string | null;
    smartProfileId?: string | null;
    sandboxIsolation?: string;
}

// Exported session operation functions

/**
 * Spawn a new remote session on a specific machine
 */
export async function machineSpawnNewSession(options: SpawnSessionOptions): Promise<SpawnSessionResult> {
    requireChannelFor('spawn');

    const {
        machineId, directory, approvedNewDirectoryCreation = false, token, agent,
        profileId, smartProfileId, smartProfileTier, profileEnvFallback, environmentVariables, proxyViaRelay, sandboxConfig,
        requiresDesktop, spawnRequestId, clientRequestId,
    } = options;

    try {
        const requestId = clientRequestId ?? spawnRequestId;
        const result = await apiSocket.machineRPC<SpawnSessionResult, {
            type: 'spawn-in-directory'
            directory: string
            approvedNewDirectoryCreation?: boolean,
            token?: string,
            agent?: 'codex' | 'claude' | 'cursor' | 'gemini' | 'agy' | 'grok' | 'happy-agent',
            profileId?: string | null;
            smartProfileId?: string | null;
            smartProfileTier?: string | null;
            profileEnvFallback?: boolean;
            environmentVariables?: Record<string, string>;
            proxyViaRelay?: boolean;
            sandboxConfig?: typeof sandboxConfig;
            requiresDesktop?: boolean;
            spawnRequestId?: string;
            clientRequestId?: string;
            expect?: 'accepted';
        }>(
            machineId,
            'spawn-happy-session',
            {
                type: 'spawn-in-directory',
                directory,
                approvedNewDirectoryCreation,
                token,
                agent,
                ...(profileId !== undefined ? { profileId } : {}),
                ...(smartProfileId !== undefined ? { smartProfileId } : {}),
                ...(smartProfileTier !== undefined ? { smartProfileTier } : {}),
                ...(profileEnvFallback ? { profileEnvFallback: true } : {}),
                environmentVariables,
                ...(proxyViaRelay !== undefined ? { proxyViaRelay } : {}),
                sandboxConfig,
                ...(requiresDesktop ? { requiresDesktop } : {}),
                ...(spawnRequestId ? { spawnRequestId } : {}),
                ...(requestId ? { clientRequestId: requestId } : {}),
                // The machine answers once a process exists; the row is seeded from that answer.
                expect: 'accepted',
            }
        );
        return result;
    } catch (error) {
        // Handle RPC errors
        return {
            type: 'error',
            errorMessage: error instanceof Error ? error.message : 'Failed to spawn session'
        };
    }
}

/**
 * Stop the daemon on a specific machine
 */
export async function machineStopDaemon(machineId: string): Promise<{ message: string }> {
    requireChannelFor('machineRpc');
    const result = await sync.machineRpc<{ message: string }, {}>(
        machineId,
        'stop-daemon',
        {}
    );
    return result;
}

/**
 * Execute a bash command on a specific machine
 */
export async function machineBash(
    machineId: string,
    command: string,
    cwd: string
): Promise<{
    success: boolean;
    stdout: string;
    stderr: string;
    exitCode: number;
}> {
    try {
        const result = await sync.machineRpc<{
            success: boolean;
            stdout: string;
            stderr: string;
            exitCode: number;
        }, {
            command: string;
            cwd: string;
        }>(
            machineId,
            'bash',
            { command, cwd }
        );
        return result;
    } catch (error) {
        return {
            success: false,
            stdout: '',
            stderr: error instanceof Error ? error.message : 'Unknown error',
            exitCode: -1
        };
    }
}

/**
 * Update machine metadata with optimistic concurrency control and automatic retry
 */
export async function machineUpdateMetadata(
    machineId: string,
    metadata: MachineMetadata,
    expectedVersion: number,
    maxRetries: number = 3
): Promise<{ version: number; metadata: string }> {
    let currentVersion = expectedVersion;
    let currentMetadata = { ...metadata };
    let retryCount = 0;

    const machineEncryption = sync.encryption.getMachineEncryption(machineId);
    if (!machineEncryption) {
        throw new Error(`Machine encryption not found for ${machineId}`);
    }

    while (retryCount < maxRetries) {
        const encryptedMetadata = await machineEncryption.encryptRaw(currentMetadata);

        const result = await sync.machineUpdateMetadata(
            machineId,
            encryptedMetadata,
            currentVersion,
        );

        if (result.result === 'success') {
            return {
                version: result.version!,
                metadata: result.metadata!
            };
        } else if (result.result === 'version-mismatch') {
            // Get the latest version and metadata from the response
            currentVersion = result.version!;
            const latestMetadata = await machineEncryption.decryptRaw(result.metadata!) as MachineMetadata;

            // Merge our changes with the latest metadata
            // Preserve the displayName we're trying to set, but use latest values for other fields
            currentMetadata = {
                ...latestMetadata,
                displayName: metadata.displayName // Keep our intended displayName change
            };

            retryCount++;

            // If we've exhausted retries, throw error
            if (retryCount >= maxRetries) {
                throw new Error(`Failed to update after ${maxRetries} retries due to version conflicts`);
            }

            // Otherwise, loop will retry with updated version and merged metadata
        } else {
            throw new Error(result.message || 'Failed to update machine metadata');
        }
    }

    throw new Error('Unexpected error in machineUpdateMetadata');
}

/**
 * Abort the current session operation
 */
/**
 * Hands a control call to the machine's own channel, and to the server only when it has none.
 *
 * The parameters are encrypted once, here, and then travel either way: the daemon cannot read them
 * and does not need to — it forwards them to the session, whose key opens them. So the two routes
 * are the same request down two paths.
 *
 * The distinction that matters is why the machine's channel did not carry it. "It has none" — no
 * channel answered, or none had the session — is what the server route is for. "It answered" is
 * not: a refusal is the machine saying no to this device, and asking the server is asking the same
 * machine by another road, or substituting a different action — which is how an abort that the
 * machine refused once came back as a killed process. A rejection is about the request itself,
 * which another road would be handed unchanged.
 */
async function sessionControl<T>(
    sessionId: string,
    method: 'abort' | 'permission',
    params: unknown,
): Promise<T> {
    // Every channel — including the server's RPC — is a candidate inside sync.sessionControl's
    // carry. There is no server fallback written outside the channel layer here.
    const outcome = await sync.sessionControl(sessionId, method, params);
    if (outcome.kind === 'done') {
        return undefined as T;
    }
    if (outcome.kind === 'refused') {
        // The machine answered. Nothing else carries this now: the caller is told what it
        // actually said, rather than a theory about why — the difference between a proof it
        // would not take and a session it does not have is a fix this App cannot pick for it.
        throw new Error(outcome.body
            ? `The machine refused this action (${outcome.status ?? 'refused'}): ${outcome.body}`
            : 'The machine refused this action. It needs the account to authorise it.');
    }
    if (outcome.kind === 'rejected') {
        // The request itself: a body over a route's limit, a shape the API will not parse.
        // Another channel would be handed the same bytes, so this is reported — not retried,
        // not substituted.
        throw new Error(`The machine rejected this request (${outcome.status}): ${outcome.body ?? 'no explanation'}`);
    }
    throw new Error('No enabled channel could deliver this action to the session.');
}

export async function sessionAbort(sessionId: string): Promise<void> {
    // Happy Harness sessions use the Agent API abort path when their daemon serves `/v0`.
    // Legacy sessions never have a controller and keep the original session RPC unchanged.
    const controller = sync.getAgentApiSession(sessionId);
    if (controller && controller.store.getState().availability === 'available') {
        try {
            const running = controller.store.getState().runs.find((run) => run.status === 'running');
            await controller.abort(running?.id);
            return;
        } catch {
            // Fall through to the legacy channel: the stop action must still work if the new
            // endpoint is temporarily unavailable.
        }
    }
    await sessionControl(sessionId, 'abort', {
        reason: `The user doesn't want to proceed with this tool use. The tool use was rejected (eg. if it was a file edit, the new_string was NOT written to the file). STOP what you are doing and wait for the user to tell you how to proceed.`
    });
}

/**
 * Allow a permission request
 */
export async function sessionAllow(sessionId: string, id: string, mode?: 'default' | 'acceptEdits' | 'bypassPermissions' | 'plan', allowedTools?: string[], decision?: 'approved' | 'approved_for_session', updatedInput?: Record<string, unknown>): Promise<void> {
    const request: SessionPermissionRequest = { id, approved: true, mode, allowTools: allowedTools, decision, updatedInput };
    await sessionControl(sessionId, 'permission', request);
}

/**
 * Deny a permission request
 */
export async function sessionDeny(sessionId: string, id: string, mode?: 'default' | 'acceptEdits' | 'bypassPermissions' | 'plan', allowedTools?: string[], decision?: 'denied' | 'abort'): Promise<void> {
    const request: SessionPermissionRequest = { id, approved: false, mode, allowTools: allowedTools, decision };
    await sessionControl(sessionId, 'permission', request);
}

/**
 * Answer a Happy Agent question (`agentState.communications`) through its `communication` RPC.
 * Answers are keyed by question id and carry the chosen labels in `options`, with any free-form
 * text in `custom`.
 */
export async function sessionAnswerCommunication(
    sessionId: string,
    id: string,
    answers: Record<string, { options?: string[]; custom?: string }>,
): Promise<void> {
    await sync.sessionRpc<void, unknown>(sessionId, 'communication', {
        id,
        answers,
        status: 'answered',
    });
}

/** Dismiss a Happy Agent question without answering it. */
export async function sessionDismissCommunication(sessionId: string, id: string): Promise<void> {
    await sync.sessionRpc<void, unknown>(sessionId, 'communication', {
        id,
        status: 'cancelled',
    });
}

/**
 * Request mode change for a session
 */
export async function sessionSwitch(sessionId: string, to: 'remote' | 'local'): Promise<boolean> {
    const request: SessionModeChangeRequest = { to };
    return await sync.sessionRpc<boolean, SessionModeChangeRequest>(sessionId, 'switch', request);
}

/**
 * Execute a bash command in the session
 */
export async function sessionBash(sessionId: string, request: SessionBashRequest): Promise<SessionBashResponse> {
    try {
        return await sync.sessionRpc<SessionBashResponse, SessionBashRequest>(sessionId, 'bash', request);
    } catch (error) {
        return {
            success: false,
            stdout: '',
            stderr: error instanceof Error ? error.message : 'Unknown error',
            exitCode: -1,
            error: error instanceof Error ? error.message : 'Unknown error'
        };
    }
}

/**
 * Read a file from the session
 */
export async function sessionReadFile(sessionId: string, path: string): Promise<SessionReadFileResponse> {
    try {
        const request: SessionReadFileRequest = { path };
        return await sync.sessionRpc<SessionReadFileResponse, SessionReadFileRequest>(sessionId, 'readFile', request);
    } catch (error) {
        return {
            success: false,
            error: error instanceof Error ? error.message : 'Unknown error'
        };
    }
}

/**
 * Write a file to the session
 */
export async function sessionWriteFile(
    sessionId: string,
    path: string,
    content: string,
    expectedHash?: string | null
): Promise<SessionWriteFileResponse> {
    try {
        const request: SessionWriteFileRequest = { path, content, expectedHash };
        return await sync.sessionRpc<SessionWriteFileResponse, SessionWriteFileRequest>(sessionId, 'writeFile', request);
    } catch (error) {
        return {
            success: false,
            error: error instanceof Error ? error.message : 'Unknown error'
        };
    }
}

/**
 * List directory contents in the session
 */
export async function sessionListDirectory(sessionId: string, path: string): Promise<SessionListDirectoryResponse> {
    try {
        const request: SessionListDirectoryRequest = { path };
        return await sync.sessionRpc<SessionListDirectoryResponse, SessionListDirectoryRequest>(sessionId, 'listDirectory', request);
    } catch (error) {
        return {
            success: false,
            error: error instanceof Error ? error.message : 'Unknown error'
        };
    }
}

/**
 * Get directory tree from the session
 */
export async function sessionGetDirectoryTree(
    sessionId: string,
    path: string,
    maxDepth: number
): Promise<SessionGetDirectoryTreeResponse> {
    try {
        const request: SessionGetDirectoryTreeRequest = { path, maxDepth };
        return await sync.sessionRpc<SessionGetDirectoryTreeResponse, SessionGetDirectoryTreeRequest>(sessionId, 'getDirectoryTree', request);
    } catch (error) {
        return {
            success: false,
            error: error instanceof Error ? error.message : 'Unknown error'
        };
    }
}

/**
 * Run ripgrep in the session
 */
export async function sessionRipgrep(
    sessionId: string,
    args: string[],
    cwd?: string
): Promise<SessionRipgrepResponse> {
    try {
        const request: SessionRipgrepRequest = { args, cwd };
        return await sync.sessionRpc<SessionRipgrepResponse, SessionRipgrepRequest>(sessionId, 'ripgrep', request);
    } catch (error) {
        return {
            success: false,
            error: error instanceof Error ? error.message : 'Unknown error'
        };
    }
}

/**
 * Kill the session process immediately via daemon RPC.
 */
// Types for session restart
type SessionRestartResponse = LanRestartVerdict;

/**
 * Restart a session, reconnecting to the same server session with the newer CLI version.
 *
 * Which channel carries it is the engine's answer, not this function's. The machine's own channel is
 * preferred — restarting exists to pick up a build that is on disk, so the machine is the party that
 * has to be told, and its channel is the one that is up then — and the server is *a channel* that
 * carries the same action by asking the daemon on this App's behalf. There is no chain of
 * substitutions here: a channel that cannot carry it, or that failed, is where the next one starts.
 *
 * The ask carries the generation this device observed and asks for acceptance rather than the
 * finished outcome. A restart outlives a request — the old process has to go, a new one boot and
 * register — and waiting for all of that is how the same tap, retried after a lost answer, became a
 * second restart. The machine answers as soon as it has taken responsibility; the row's phase says
 * the rest. A build that predates those fields ignores them and still waits, so this works against
 * an older machine exactly as it did before.
 */
export async function sessionRestart(
    sessionId: string,
    machineId: string,
    options?: { generation?: number }
): Promise<SessionRestartResponse> {
    try {
        const response = await sync.restartSession(sessionId, machineId, {
            ...options,
            // The UI's ask: answer once the machine has taken it, not once the process is back.
            expectAccepted: true,
        });
        if (!response) {
            // Nothing carried it. Saying that is more use than a substitute attempt: the reasons are
            // per channel, and the caller has nowhere useful to look for them.
            return { success: false, error: 'No channel could restart this session' };
        }
        if (response.success) {
            // The new process reports its build when it gets around to it, which is minutes later —
            // and until it does, a session that has just been restarted still reads as stale. The
            // machine is right there and the read is cheap, so ask it now: the answer is the whole
            // reason the restart was performed.
            void sync.fetchSessionFromDaemon(sessionId).catch(() => { /* reported by the read itself */ });
        }
        return response;
    } catch (error) {
        return {
            success: false,
            error: error instanceof Error ? error.message : 'Unknown error'
        };
    }
}

/**
 * Declare or withdraw a session's capability requirements. This does not restart the session:
 * a newly required capability it does not activate is reported as `needs_restart`, and the
 * existing Restart action is what asks the daemon to satisfy it.
 */
export async function sessionUpdateRequirements(
    sessionId: string,
    machineId: string,
    requirements: LanSessionRequirement[],
): Promise<LanRequirementsVerdict> {
    try {
        return await sync.updateSessionRequirements(sessionId, machineId, requirements);
    } catch (error) {
        return {
            success: false,
            error: error instanceof Error ? error.message : 'Unknown error',
        };
    }
}

/**
 * Archive a session: stop it and keep the row, its history and the server's record.
 *
 * The failure carries no message of its own — the caller's localized "failed to archive" is what
 * the person reads — except when the machine itself gave a reason. `reason` is what lets the
 * caller tell "this machine's build does not know how" from "nothing answered", so an older build
 * can be named instead of being reported as an outage.
 */
export async function sessionArchive(sessionId: string, machineId: string): Promise<{
    success: boolean;
    message?: string;
    reason?: 'unsupported' | 'unreachable' | 'refused';
}> {
    const outcome = await sync.archiveSession(sessionId, machineId);
    if (outcome.kind === 'applied') {
        return { success: true };
    }
    if (outcome.kind === 'refused') {
        return { success: false, message: outcome.body, reason: 'refused' };
    }
    return {
        success: false,
        reason: outcome.kind === 'unsupported' ? 'unsupported' : 'unreachable',
    };
}

// Types for lazy tool content RPC
interface GetToolCallFullContentRequest {
    callId: string;
}

export interface GetToolCallFullContentResponse {
    success: boolean;
    args?: Record<string, unknown>;
    result?: unknown;
    error?: string;
}

/**
 * Fetch the full (non-truncated) tool call input from the CLI cache.
 * Only relevant when the CLI was started with HAPPY_LAZY_TOOL_CONTENT=1
 * and the tool.input._lazy flag is set.
 */
export async function getToolCallFullContent(
    sessionId: string,
    callId: string
): Promise<GetToolCallFullContentResponse> {
    try {
        const response = await apiSocket.sessionRPC<GetToolCallFullContentResponse, GetToolCallFullContentRequest>(
            serverSessionIdFor(sessionId),
            'getToolCallFullContent',
            { callId }
        );
        return response;
    } catch (error) {
        return {
            success: false,
            error: error instanceof Error ? error.message : 'Unknown error'
        };
    }
}

/**
 * Permanently delete a session.
 *
 * The policy lives in `sync.sessionDelete` because the retry ladder and the channels are already
 * there: a machine-owned row is asked of its machine and the intent is kept until the machine
 * records it, while the server's delete remains only for rows with no machine owner and for
 * machines whose build predates the archive route.
 */
export async function sessionDelete(sessionId: string): Promise<{ success: boolean; message?: string }> {
    return sync.sessionDelete(sessionId);
}

// Export types for external use
export type {
    SessionBashRequest,
    SessionBashResponse,
    SessionReadFileResponse,
    SessionWriteFileResponse,
    SessionListDirectoryResponse,
    DirectoryEntry,
    SessionGetDirectoryTreeResponse,
    TreeNode,
    SessionRipgrepResponse
};