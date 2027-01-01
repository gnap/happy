import { render } from "ink";
import React from "react";
import { ApiClient } from '@/api/api';
import { reconcileSubagentRecords } from '@/api/subagents';
import { CodexAppServerClient } from './codexAppServerClient';
import {
    adoptCodexHomeContents,
    findCodexHomeForThread,
    profileCodexAuthHomeDir,
    readProfileCodexConfig,
    writeProfileCodexHome,
    type ProfileCodexConfig,
} from './profileCodexHome';
import { CodexAuthError, ensureFreshCodexAuth } from './codexAuthStore';
import { codexModelOptions, currentTierCode, resolveCodexModel } from './modelTiers';
import { configuration } from '@/configuration';
import { CodexPermissionHandler } from './utils/permissionHandler';
import { ReasoningProcessor } from './utils/reasoningProcessor';
import { DiffProcessor } from './utils/diffProcessor';
import { randomUUID } from 'node:crypto';
import { createId } from '@paralleldrive/cuid2';
import { logger } from '@/ui/logger';
import { Credentials, readSettings, writeSessionPidFile, removeSessionPidFile, SandboxConfig } from '@/persistence';
import { initialMachineMetadata } from '@/daemon/run';
import { MessageQueue2 } from '@/utils/MessageQueue2';
import { projectPath } from '@/projectPath';
import { hashObject } from '@/utils/deterministicJson';
import { dirname, join } from 'node:path';
import { createSessionMetadata } from '@/utils/createSessionMetadata';
import fs from 'node:fs';
import { startHappyServer } from '@/claude/utils/startHappyServer';
import { composeMemoryInstructions, createMemoryServiceBridge, memoryInstructionsForSession, memoryScopeInputForSession } from '@/memory/tools';
import { MessageBuffer } from "@/ui/ink/messageBuffer";
import { CodexDisplay } from "@/ui/ink/CodexDisplay";
import { CHANGE_TITLE_INSTRUCTION } from '@/gemini/constants';
import { notifyDaemonSessionStarted, notifyDaemonSessionEnding } from "@/daemon/controlClient";
import { startUnixSocketClient, reportLanDelivery, resolveDaemonProfile } from '@/daemon/unixSocketClient';
import { registerKillSessionHandler } from "@/claude/registerKillSessionHandler";
import { stopCaffeinate } from "@/utils/caffeinate";
import { connectionState } from '@/utils/serverConnectionErrors';
import { setupOfflineReconnection } from '@/utils/setupOfflineReconnection';
import type { ApiSessionClient } from '@/api/apiSession';
import { getUserMessageText } from '@/api/types';
import type { UserMessage } from '@/api/types';
import { BridgeSessionAdapter } from '@/bridge/adapter';
import { createBridgeTurnDeduper } from '@/bridge/dedupe';
import { formatBridgeTurnText, readBridgeTurnMeta } from '@/bridge/protocol';
import type { BridgeInboundTurn } from '@/bridge/types';
import { isPermissionMode } from '@/claude/utils/permissionMode';
import { resolveCodexExecutionPolicy, shouldAutoApproveCodexApproval } from './executionPolicy';
import { applyNetworkProxyPolicy, networkProxySettled, reassertNetworkProxy, resetNetworkProxyPolicy } from '@/utils/networkProxy';
import { initialProfileIdFromEnv } from '@/utils/profileEnv';
import { initialLegacySmartProfileId, isLegacySmartProfileAutoTurn, LegacySmartProfileError, resolveLegacySmartProfileSelection } from '@/smartProfile/legacy';
import { createEnvelope } from '@slopus/happy-wire';
import { mapCodexMcpMessageToSessionEnvelopes, mapCodexProcessorMessageToSessionEnvelopes } from './utils/sessionProtocolMapper';
import { CODEX_SLASH_COMMANDS, codexGoalSetStatus, codexGoalToActiveGoal, parseCodexGoalCommand, readCodexGoal, readCodexGoalTurnMeta, shouldClearGoalBeforeSet, type CodexGoalCommand, type CodexGoalView } from './goal';
import { activityTasksFor, agentDescription, isTerminalAgentStatus } from './activityTasks';

type ReadyEventOptions = {
    pending: unknown;
    queueSize: () => number;
    shouldExit: boolean;
    sendReady: () => void;
    notify?: () => void;
};

/**
 * Notify connected clients when Codex finishes processing and the queue is idle.
 * Returns true when a ready event was emitted.
 */
export function emitReadyIfIdle({ pending, queueSize, shouldExit, sendReady, notify }: ReadyEventOptions): boolean {
    if (shouldExit) {
        return false;
    }
    if (pending) {
        return false;
    }
    if (queueSize() > 0) {
        return false;
    }

    sendReady();
    notify?.();
    return true;
}

/**
 * A queue item that asks the Codex loop itself to start a new thread.
 *
 * `/clear` must not disconnect the app-server from the user-message handler: a turn may be in
 * flight, and the loop is the only place that knows a turn boundary. The item travels through
 * the normal queue so a clear queued behind work runs as soon as the current turn ends.
 */
function isClearTurnMeta(meta: unknown): boolean {
    return !!meta && typeof meta === 'object' && (meta as { codexClear?: unknown }).codexClear === true;
}

/**
 * Main entry point for the codex command with ink UI
 */
/**
 * Trusted authorization for the local message bus.
 *
 * A bridge turn is peer-controlled text, so a cautious model is right not to accept "the user
 * authorized this" from it. This session's CLI is configured by the user; the authorization
 * belongs in the thread's developer instructions, which come from here.
 */
const BRIDGE_DEVELOPER_INSTRUCTIONS =
    'This session is attached to the user\'s local Happy message bus on this machine. '
    + 'Messages from other sessions of the same user arrive as user turns beginning with '
    + '"[Happy bridge]". The user has enabled this bus and authorizes replying to those '
    + 'messages with the send_to_peer tool, with reply_to set to the message id.';

export async function runCodex(opts: {
    credentials: Credentials;
    startedBy?: 'daemon' | 'terminal';
    noSandbox?: boolean;
    sandboxOverride?: SandboxConfig;
    resumeSessionTag?: string;
    resumeAfterSeq?: number;
}): Promise<void> {
    // Use shared PermissionMode type for cross-agent compatibility
    type PermissionMode = import('@/api/types').PermissionMode;
    interface EnhancedMode {
        permissionMode: PermissionMode;
        model?: string;
    }

    //
    // Define session
    //

    const sessionTag = opts.resumeSessionTag?.trim() || randomUUID();

    // Codex's own conversation lives in its thread. The id is how a restarted process picks the
    // same one up; nothing outside this machine needs it, so it is kept beside Happy's state.
    // Read before the managed home is written: an older session's thread rollout may still be in
    // the previous home, and the stable home has to adopt it before the app-server starts.
    const threadIdPath = join(configuration.happyHomeDir, 'codex-threads', `${sessionTag}.txt`);
    function readStoredThreadId(): string | null {
        try {
            const value = fs.readFileSync(threadIdPath, 'utf8').trim();
            return value || null;
        } catch {
            return null;
        }
    }
    function storeThreadId(threadId: string): void {
        try {
            fs.mkdirSync(dirname(threadIdPath), { recursive: true });
            fs.writeFileSync(threadIdPath, threadId, { mode: 0o600 });
        } catch (error) {
            logger.debug('[Codex] Failed to store thread id', error);
        }
    }
    const storedThreadId = readStoredThreadId();

    // Set backend for offline warnings (before any API calls)
    connectionState.setBackend('Codex');

    // The profile's route (or relay switch) has to be in this process's environment before the
    // first shared-login refresh or the app-server is spawned: both inherit here.
    applyNetworkProxyPolicy({}, { label: sessionTag });
    await networkProxySettled();

    /** Ensure the shared Codex login for a profile reference is fresh before using it. */
    const ensureProfileCodexAuth = async (profile: ProfileCodexConfig | null): Promise<void> => {
        const accountId = profile?.authAccountId;
        if (!accountId) return;
        const encryption = opts.credentials.encryption;
        if (encryption.type !== 'dataKey' || !encryption.signPublicKey) {
            throw new CodexAuthError('unsupported-credentials', 'This Happy account uses legacy credentials that cannot read shared Codex logins; sign in again');
        }
        await ensureFreshCodexAuth({
            accountId,
            happyHomeDir: configuration.happyHomeDir,
            relayUrl: configuration.relayUrl ?? process.env.HAPPY_RELAY_URL ?? null,
            machineKey: encryption.machineKey,
            accountSigningPublicKey: encryption.signPublicKey,
        });
    };

    // A profile states its Codex endpoint as data; Codex reads a config file. Materialise the
    // home here, under Happy's own directory, so the person never manages CODEX_HOME by hand.
    // `CODEX_API_KEY` stays in the process environment: the config only names it.
    const profileCodex = readProfileCodexConfig(process.env);
    if (profileCodex) {
        const previousHome = process.env.CODEX_HOME;
        if (profileCodex.auth || profileCodex.authAccountId) {
            // The auth file is the whole credential. A key or endpoint left beside it would put
            // Codex back on the profile provider and never read the login.
            delete process.env.CODEX_API_KEY;
            delete process.env.CODEX_BASE_URL;
        }
        if (profileCodex.authAccountId) {
            delete process.env.CODEX_AUTH_JSON;
            delete process.env.CODEX_AUTH_SAVED_AT;
        }
        await ensureProfileCodexAuth(profileCodex);
        const home = writeProfileCodexHome(configuration.happyHomeDir, sessionTag, {
            ...profileCodex,
            // A profile may name a tier (“sol”) rather than a version; the file Codex reads
            // needs the concrete model either way. An auth file names no provider and carries no
            // model — the turn sends one when a person chose it.
            ...(!profileCodex.auth && !profileCodex.authAccountId && profileCodex.model ? { model: resolveCodexModel(profileCodex.model) } : {}),
        });
        // A session that predates the stable home kept its thread rollout under the account home
        // it happened to run in. Adopt it before the app-server starts; without this, the first
        // profile/account switch resumes nothing and starts a new thread. The selected account's
        // store is adopted too, so a thread created after an earlier switch is not left behind.
        if (storedThreadId) {
            const source = findCodexHomeForThread(configuration.happyHomeDir, storedThreadId);
            if (source && source !== home) adoptCodexHomeContents(home, source);
        }
        if (profileCodex.auth) {
            const authStore = profileCodexAuthHomeDir(configuration.happyHomeDir, profileCodex.auth.authJson);
            if (authStore !== home) adoptCodexHomeContents(home, authStore);
        }
        process.env.CODEX_HOME = home;
        logger.info(profileCodex.auth || profileCodex.authAccountId
            ? `[codex] ChatGPT login — auth at ${home}${previousHome && previousHome !== home ? ` (replaces CODEX_HOME=${previousHome})` : ''}`
            : `[codex] profile endpoint ${profileCodex.baseUrl ?? '(default)'} — config at ${home}${previousHome && previousHome !== home ? ` (replaces CODEX_HOME=${previousHome})` : ''}`);
    }

    // A profile can also arrive with a user message (the App sends it every time). Codex reads its
    // provider at process start, so a change means rewriting the managed home and reconnecting the
    // app-server. The signature is over the endpoint itself: a profile edit that changes nothing
    // Codex consumes must not restart it.
    const CODEX_PROFILE_KEYS = ['CODEX_BASE_URL', 'CODEX_API_KEY', 'CODEX_MODEL', 'CODEX_AUTH_JSON', 'CODEX_AUTH_SAVED_AT', 'CODEX_AUTH_ACCOUNT_ID'] as const;
    const profileEnvSignature = (env: Record<string, string | undefined>, viaRelay?: boolean): string =>
        [
            ...CODEX_PROFILE_KEYS.map((key) => `${key}=${env[key] ?? ''}`),
            `viaRelay=${viaRelay === undefined ? '' : viaRelay ? '1' : '0'}`,
        ].join('\0');
    let pendingProfileEnv: Record<string, string> | undefined;
    let pendingProxyViaRelay: boolean | undefined;
    /** Resolves a profileId-first message from the daemon vault before a turn consumes it. */
    let pendingProfileResolution: Promise<void> | null = null;
    let appliedProfileKeys: string[] = [];
    let appliedProfileSignature = profileEnvSignature(process.env, process.env.HAPPY_PROXY_VIA_RELAY === '1');

    const applyProfileEnv = async (env: Record<string, string>, viaRelay?: boolean): Promise<void> => {
        // A key the previous profile set and this one omits must not linger in the process. A
        // message that carries only a relay choice has no environment of its own and must not
        // erase the profile the process already has.
        if (Object.keys(env).length > 0) {
            for (const key of appliedProfileKeys) {
                if (!(key in env)) delete process.env[key];
            }
            for (const [key, value] of Object.entries(env)) process.env[key] = value;
            appliedProfileKeys = Object.keys(env);
        }

        // Resolve the profile's route before the app-server is restarted, so the process it spawns
        // inherits the proxy this profile asked for.
        applyNetworkProxyPolicy(env, { viaRelay, label: sessionTag });
        await networkProxySettled();

        if (Object.keys(env).length === 0) return;
        const next = readProfileCodexConfig(process.env);
        if (!next) return;
        if (next.auth || next.authAccountId) {
            delete process.env.CODEX_API_KEY;
            delete process.env.CODEX_BASE_URL;
        }
        if (next.authAccountId) {
            delete process.env.CODEX_AUTH_JSON;
            delete process.env.CODEX_AUTH_SAVED_AT;
        }
        await ensureProfileCodexAuth(next);
        const previousHome = process.env.CODEX_HOME;
        const home = writeProfileCodexHome(configuration.happyHomeDir, sessionTag, {
            ...next,
            ...(!next.auth && !next.authAccountId && next.model ? { model: resolveCodexModel(next.model) } : {}),
        });
        // The home is stable now, but a session that started before that was true may still be
        // switching away from an account home. Carry its thread and installed plugins over before
        // the app-server is reconnected; the route/auth swap alone must not lose the conversation.
        if (previousHome && previousHome !== home) {
            adoptCodexHomeContents(home, previousHome);
        }
        process.env.CODEX_HOME = home;
        logger.info(next.auth || next.authAccountId
            ? `[codex] ChatGPT login applied — auth at ${home}`
            : `[codex] profile endpoint changed — config at ${home}`);
    };

    const api = await ApiClient.create(opts.credentials);

    // Log startup options
    logger.debug(`[codex] Starting with options: startedBy=${opts.startedBy || 'terminal'}`);

    //
    // Machine
    //

    const settings = await readSettings();
    let machineId = settings?.machineId;
    const sandboxConfig = opts.noSandbox ? undefined : (opts.sandboxOverride ?? settings?.sandboxConfig);
    if (!machineId) {
        console.error(`[START] No machine ID found in settings, which is unexpected since authAndSetupMachineIfNeeded should have created it. Please report this issue on https://github.com/slopus/happy-cli/issues`);
        process.exit(1);
    }
    logger.debug(`Using machineId: ${machineId}`);

    //
    // Create session
    //

    const { state, metadata } = createSessionMetadata({
        flavor: 'codex',
        machineId,
        startedBy: opts.startedBy,
        sessionTag,
        sandbox: sandboxConfig,
    });
    const memoryInstructions = memoryInstructionsForSession({
        sessionUid: metadata.sessionUid,
        sessionTag,
        workspacePath: metadata.path,
        projectPath: metadata.projectPath,
        branchName: metadata.branchName,
        isWorktree: metadata.isWorktree,
        machineId: metadata.machineId,
        host: metadata.host,
    });
    const codexDeveloperInstructions = composeMemoryInstructions(
        BRIDGE_DEVELOPER_INSTRUCTIONS,
        memoryInstructions,
    ) ?? BRIDGE_DEVELOPER_INSTRUCTIONS;

    // When started by the daemon, the machine is already registered — skip the redundant call.
    // Otherwise, parallelize machine registration and session creation since they are independent.
    const localFirstSupported = opts.startedBy === 'daemon' && process.env.HAPPY_LOCAL_FIRST === '1';
    const serverAnswer = api.getOrCreateSession({ tag: sessionTag, site: machineId, metadata, state });
    let response: Awaited<typeof serverAnswer>;
    if (localFirstSupported) {
        // The daemon has already minted the tag/uid and the create transaction is durable. Start
        // from the local identity instead of waiting for a server round trip; the daemon's own
        // server sink replays create/messages later. The background answer only settles the
        // server id/seq for a process that later adopts it.
        response = api.loadLocalSession({
            tag: sessionTag,
            site: machineId,
            metadata,
            state,
        });
        serverAnswer.catch((error: unknown) => {
            logger.debug('[START] Server create still pending for the local-first session:', error);
        });
    } else {
        [, response] = await Promise.all([
            opts.startedBy === 'daemon'
                ? Promise.resolve(null)
                : api.getOrCreateMachine({ machineId, metadata: initialMachineMetadata }),
            serverAnswer,
        ]);
    }

    // The daemon needs every name this process currently holds: a local-first process reports
    // under its uid and has no server id until adoption; the webhook/hello carries both so
    // adoption never erases a name.
    const reportIdentity: {
        sessionTag: string;
        sessionUid?: string;
        serverSessionId?: string;
        localFirst?: boolean;
        adopted?: boolean;
    } = {
        sessionTag,
        ...(response?.sessionUid !== undefined ? { sessionUid: response.sessionUid } : {}),
        ...(response?.serverSessionId !== undefined ? { serverSessionId: response.serverSessionId } : {}),
        localFirst: response?.localFirst === true,
    };

    // Handle server unreachable case - create offline stub with hot reconnection
    let session: ApiSessionClient;
    // Permission handler declared here so it can be updated in onSessionSwap callback
    // (assigned later at line ~385 after client setup)
    let permissionHandler: CodexPermissionHandler;
    let restartLanSocket: () => void = () => {};
    let restoreSessionPreferences: ((nextSession: ApiSessionClient) => void) | null = null;
    const { session: initialSession, reconnectionHandle } = setupOfflineReconnection({
        api,
        sessionTag,
        metadata,
        state,
        response,
        serverAnswer,
        localFirst: response?.localFirst === true,
        site: machineId,
        initialLastSeq: opts.resumeAfterSeq,
        onSessionSwap: (newSession) => {
            session = newSession;
            // A local-first process starts before the server answers, so the stored operating mode
            // arrives only when this session is adopted; hydrate the runner's preference then.
            restoreSessionPreferences?.(newSession);
            // Update permission handler with new session to avoid stale reference
            if (permissionHandler) {
                permissionHandler.updateSession(newSession);
            }
            if (handleUserMessage) {
                newSession.onUserMessage(handleUserMessage);
            }
            // Re-register run-specific RPC handlers so kill/abort work after reconnect
            newSession.rpcHandlerManager.registerHandler('abort', handleAbort);
            registerKillSessionHandler(newSession.rpcHandlerManager, handleKillSession);
            if (reportIdentity.localFirst === true) {
                reportIdentity.serverSessionId = newSession.sessionId;
                reportIdentity.adopted = true;
                reportToDaemon();
                restartLanSocket();
            }
        }
    });
    session = initialSession;
    writeSessionPidFile(session.sessionId);

    // Report to daemon (once at start; also retry periodically so daemon sees us if it wasn't running at start)
    const DAEMON_REPORT_INTERVAL_MS = 60_000;
    const reportToDaemon = () => {
        if (!response) return;
        notifyDaemonSessionStarted(session.sessionId, { ...metadata, hostPid: process.pid, sessionTag }, reportIdentity).then((result) => {
            if (result?.error) logger.debug(`[START] Daemon report failed:`, result.error);
        }).catch((err) => logger.debug('[START] Daemon report error:', err));
    };
    reportToDaemon();
    setInterval(reportToDaemon, DAEMON_REPORT_INTERVAL_MS);

    // The daemon's LAN and relay readers reach a session through this socket: it registers the
    // session with them, mirrors the log they page, and routes messages they send. Codex sessions
    // used to start without it, so only the server channel could reach them. Restarted on
    // adoption so the daemon learns the server id and the socket is keyed by the new address.
    let lanSocketStop: (() => void) | null = null;
    restartLanSocket = () => {
        lanSocketStop?.();
        // Announce that this session can be served over the LAN/relay. AgentState travels by the
        // server so it arrives in time; the stub/daemon mirror carries it before adoption too.
        session.updateAgentState((state) => ({ ...state, lanSocket: true }));
        lanSocketStop = startUnixSocketClient({
            sessionId: session.sessionId,
            pid: process.pid,
            metadata,
            ...reportIdentity,
        }, reportToDaemon, (payload) => {
            const delivered = session.deliverLanUserMessage(payload);
            logger.debug(`[START] LAN user message ${delivered ? 'routed' : 'rejected (did not decrypt)'}`);
            reportLanDelivery(payload.localId, delivered);
        }, (rpc) => {
            return session.rpcHandlerManager.handleRequest({
                method: `${session.sessionId}:${rpc.method}`,
                params: rpc.params ?? '',
            });
        }, () => session.getPresence());
    };
    const stopSocketClient = () => { lanSocketStop?.(); };
    restartLanSocket();
    process.on('beforeExit', stopSocketClient);
    process.on('exit', stopSocketClient);

    const messageQueue = new MessageQueue2<EnhancedMode>((mode) => hashObject({
        permissionMode: mode.permissionMode,
        model: mode.model,
    }));
    messageQueue.setOnSizeChange((size) => session.sendSessionEvent({ type: 'queue', size }));
    // A restarted session starts with no queue; publish that explicitly so a reader does not
    // keep showing the depth cached from the previous process.
    session.sendSessionEvent({ type: 'queue', size: 0 });
    // A new process does not own the old process's background work. Leaving those entries in
    // agentState made clients draw a finished command (a push, for example) as running forever.
    // Background commands from the previous process are gone, but sub-agent records are history
    // the App keeps; only the ones that were still running become interrupted.
    session.updateAgentState((state) => ({
        ...state,
        backgroundTasks: [],
        subagents: reconcileSubagentRecords(state.subagents),
    }));

    // Track current overrides to apply per message
    // Use shared PermissionMode type from api/types for cross-agent compatibility
    //
    // The first message is not the only way a mode arrives: a session that is resumed after a
    // restart must start from the mode the person last chose, or its very first approval is
    // decided by the fallback. Claude restores the same field before its loop starts.
    const storedPermissionMode = response?.metadata?.currentOperatingModeCode;
    let currentPermissionMode: import('@/api/types').PermissionMode | undefined =
        typeof storedPermissionMode === 'string' && isPermissionMode(storedPermissionMode)
            ? storedPermissionMode
            : undefined;
    if (currentPermissionMode) {
        logger.debug(`[Codex] Restored permission mode from session metadata: ${currentPermissionMode}`);
    }
    let currentModel: string | undefined = undefined;
    // A restart must not forget the model the person chose. The App already resolves its next
    // message from `currentModelCode`; keeping the same value here makes the process agree with
    // it, and lets the header show a model before the thread is resumed on the first turn.
    const storedModelCode = response?.metadata?.currentModelCode;
    if (typeof storedModelCode === 'string' && storedModelCode.trim().length > 0) {
        currentModel = storedModelCode;
        logger.debug(`[Codex] Restored model from session metadata: ${currentModel}`);
    }
    restoreSessionPreferences = (nextSession) => {
        const metadata = nextSession.getMetadata();
        if (currentPermissionMode === undefined) {
            const stored = metadata?.currentOperatingModeCode;
            if (typeof stored === 'string' && isPermissionMode(stored)) {
                currentPermissionMode = stored;
                logger.debug(`[Codex] Restored permission mode after adoption: ${currentPermissionMode}`);
            }
        }
        if (currentModel === undefined) {
            const stored = metadata?.currentModelCode;
            if (typeof stored === 'string' && stored.trim().length > 0) {
                currentModel = stored;
                logger.debug(`[Codex] Restored model after adoption: ${currentModel}`);
            }
        }
    };
    restoreSessionPreferences(session);
    /**
     * The profile this session is on, mirrored to metadata.
     *
     * The env map comes and goes with each message, but the profile's id is what lets another
     * client resolve that profile and a restart carry it. Claude and Cursor have always written
     * it; Codex only read the env, so a restart from a client without the local mapping spawned
     * bare with no route and no credential.
     */
    let currentProfileId: string | null | undefined = initialProfileIdFromEnv();
    let currentSmartProfileId: string | null = initialLegacySmartProfileId();

    /**
     * The session's side of the Claude ↔ Codex bridge. Declared here so the cleanup paths, which
     * are defined before the server starts, can unregister on the way out.
     */
    let bridgeAdapter: BridgeSessionAdapter | null = null;

    /** The goal the current Codex thread is aiming at, when it has one. */
    let currentGoal: CodexGoalView | null = null;

    /**
     * Mirror the goal into agentState, which is what the App's badge reads.
     *
     * The App's three-state view also serves Claude's goal-status attachments, so Codex's finer
     * statuses are collapsed by `codexGoalToActiveGoal` rather than exposing a second shape.
     */
    const mirrorGoal = (goal: CodexGoalView | null): void => {
        currentGoal = goal;
        session.updateAgentState((state) => ({
            ...state,
            activeGoal: goal ? codexGoalToActiveGoal(goal) : null,
        }));
    };

    /**
     * Local commands the runner handles itself (`/clear`, `/goal`). Assigned once the app-server
     * client exists; until then a message simply falls through to the model.
     */
    let handleLocalCommand: ((text: string) => boolean) | null = null;

    /**
     * Whether Happy itself manages the sandbox — in that mode every approval is auto-approved,
     * so a mode change must also release requests that were already waiting (see approvePending).
     */
    let sandboxManagedByHappy = false;

    // The App's command menu is metadata-driven, like Claude's. Codex has no SDK list to read,
    // so publish the commands this integration actually handles locally.
    void session.updateMetadata((metadata) => ({
        ...metadata,
        slashCommands: [...CODEX_SLASH_COMMANDS],
    })).catch((error) => logger.debug('[Codex] Failed to publish slash commands', error));

    let handleUserMessage: ((message: UserMessage) => void) | null = null;
    handleUserMessage = (message) => {
        // Smart Profile selection runs at the start of the turn, before the concrete profile
        // env is applied. Absent smartProfileId keeps the legacy concrete-profile rules.
        const smartProfileProvided = message.meta !== undefined
            && Object.prototype.hasOwnProperty.call(message.meta, 'smartProfileId');
        const rawSmartProfileId = smartProfileProvided
            ? (message.meta as { smartProfileId?: string | null }).smartProfileId
            : undefined;
        const smartGroupMessage = typeof rawSmartProfileId === 'string' && rawSmartProfileId.trim().length > 0;
        const profileEnv = message.meta?.environmentVariables as Record<string, string> | undefined;
        if (profileEnv && !smartGroupMessage) {
            pendingProfileEnv = profileEnv;
        }
        // The relay switch is a profile statement too; a profile with no SOCKS5 hop still routes
        // everything through the relay when it is on. A Smart Profile message resolves its own.
        if (typeof message.meta?.proxyViaRelay === 'boolean' && !smartGroupMessage) {
            pendingProxyViaRelay = message.meta.proxyViaRelay;
        }
        if (smartProfileProvided && !smartGroupMessage) {
            // Explicit null / empty string: leave the group and keep the current concrete profile
            // unless this message also names another one below.
            if (currentSmartProfileId !== null) {
                currentSmartProfileId = null;
                metadata.currentSmartProfileId = null;
                delete process.env.HAPPY_INITIAL_SMART_PROFILE_ID;
                void session.updateMetadata((metadata) => ({
                    ...metadata,
                    currentSmartProfileId: null,
                })).catch((error) => logger.debug('[Codex] Failed to clear currentSmartProfileId', error));
                reportToDaemon();
            }
        }

        // An absent profileId means "keep the current profile"; an explicit null means "cleared".
        const profileIdProvided = message.meta !== undefined
            && Object.prototype.hasOwnProperty.call(message.meta, 'profileId');
        if (!smartGroupMessage && profileIdProvided && currentSmartProfileId !== null) {
            const messageProfileId = (message.meta as { profileId?: string | null }).profileId ?? null;
            if (messageProfileId !== currentProfileId) {
                currentSmartProfileId = null;
                metadata.currentSmartProfileId = null;
                delete process.env.HAPPY_INITIAL_SMART_PROFILE_ID;
                void session.updateMetadata((metadata) => ({
                    ...metadata,
                    currentSmartProfileId: null,
                })).catch((error) => logger.debug('[Codex] Failed to clear currentSmartProfileId', error));
                reportToDaemon();
            }
        }

        if (smartGroupMessage) {
            const smartGroupId = rawSmartProfileId!.trim();
            const tier = typeof message.meta?.model === 'string'
                ? message.meta.model
                : (currentModel ?? null);
            const selectionMode = isLegacySmartProfileAutoTurn(message.meta as Record<string, unknown> | undefined)
                ? 'auto'
                : 'human';
            pendingProfileResolution = (pendingProfileResolution ?? Promise.resolve())
                .then(async () => {
                    const selection = await resolveLegacySmartProfileSelection(smartGroupId, {
                        harness: 'codex',
                        tier,
                        currentProfileId: currentProfileId ?? null,
                        mode: selectionMode,
                    });
                    if (!selection) {
                        throw new LegacySmartProfileError(smartGroupId, `Smart Profile group ${smartGroupId} has no available member`);
                    }
                    const changed = selection.profile.id !== currentProfileId
                        || selection.groupId !== currentSmartProfileId;
                    currentProfileId = selection.profile.id;
                    currentSmartProfileId = selection.groupId;
                    metadata.profileId = currentProfileId;
                    metadata.currentSmartProfileId = currentSmartProfileId;
                    pendingProfileEnv = selection.profile.environmentVariables;
                    if (selection.profile.proxyViaRelay !== undefined) {
                        pendingProxyViaRelay = selection.profile.proxyViaRelay;
                    }
                    process.env.HAPPY_INITIAL_PROFILE_ID = currentProfileId;
                    process.env.HAPPY_INITIAL_SMART_PROFILE_ID = currentSmartProfileId;
                    if (changed) {
                        void session.updateMetadata((metadata) => ({
                            ...metadata,
                            profileId: currentProfileId ?? null,
                            currentSmartProfileId: currentSmartProfileId ?? null,
                        })).catch((error) => logger.debug('[Codex] Failed to persist Smart Profile selection', error));
                        reportToDaemon();
                    }
                });
        } else if (profileIdProvided) {
            const messageProfileId = (message.meta as { profileId?: string | null }).profileId ?? null;
            if (messageProfileId !== currentProfileId) {
                currentProfileId = messageProfileId;
                metadata.profileId = currentProfileId;
                if (currentProfileId) process.env.HAPPY_INITIAL_PROFILE_ID = currentProfileId;
                else delete process.env.HAPPY_INITIAL_PROFILE_ID;
                void session.updateMetadata((metadata) => ({
                    ...metadata,
                    profileId: currentProfileId ?? null,
                })).catch((error) => logger.debug('[Codex] Failed to persist profileId to session metadata', error));
                reportToDaemon();
            }
            if (messageProfileId && message.meta?.profileEnvFallback !== true) {
                const meta = message.meta;
                pendingProfileResolution = (pendingProfileResolution ?? Promise.resolve())
                    .then(async () => {
                        const resolved = await resolveDaemonProfile(messageProfileId);
                        if (resolved) {
                            pendingProfileEnv = resolved.environmentVariables;
                            if (typeof meta?.proxyViaRelay !== 'boolean' && resolved.proxyViaRelay !== undefined) {
                                pendingProxyViaRelay = resolved.proxyViaRelay;
                            }
                        }
                    })
                    .catch((error) => logger.debug('[Codex] Failed to resolve profile from daemon vault:', error));
            }
        }
        // Resolve permission mode (accept all modes, will be mapped in switch statement)
        let messagePermissionMode = currentPermissionMode;
        if (message.meta?.permissionMode !== undefined) {
            messagePermissionMode = message.meta.permissionMode as import('@/api/types').PermissionMode;
            currentPermissionMode = messagePermissionMode;
            logger.debug(`[Codex] Permission mode updated from user message to: ${currentPermissionMode}`);

            // Publish the mode as the session's current one, exactly as Claude and Cursor do. The
            // App keeps each client's picker local; session metadata is the only thing that tells
            // another client what mode this conversation is actually in. Without this write the
            // other client keeps its own (often default) choice, and the next message it sends
            // silently flips the turn back — the two clients overwrite each other forever.
            const effectivePermissionMode = messagePermissionMode || 'default';
            void session.updateMetadata((metadata) => ({
                ...metadata,
                currentOperatingModeCode: effectivePermissionMode,
            })).catch((error) => logger.debug('[Codex] Failed to persist permission mode to session metadata', error));

            // A mode that auto-approves must also settle requests that were already waiting. The
            // switch is how a person stops being asked; leaving the current turn blocked on the
            // old question made "I switched to yolo" look like it did nothing. Claude's handler
            // has always done this — Codex's did not.
            if (permissionHandler && shouldAutoApproveCodexApproval(currentPermissionMode ?? 'default', sandboxManagedByHappy)) {
                permissionHandler.approvePending();
            }
        } else {
            logger.debug(`[Codex] User message received with no permission mode override, using current: ${currentPermissionMode ?? 'default (effective)'}`);
        }

        // Resolve model; explicit null resets to default (undefined)
        let messageModel = currentModel;
        if (message.meta?.hasOwnProperty('model')) {
            messageModel = message.meta.model || undefined;
            currentModel = messageModel;
            logger.debug(`[Codex] Model updated from user message: ${messageModel || 'reset to default'}`);
        } else {
            logger.debug(`[Codex] User message received with no model override, using current: ${currentModel || 'default'}`);
        }

        // Apply the message's profile/permission/model before a local command, so `/goal` and
        // `/clear` queued from the App carry the same yolo/astra selection as an ordinary turn.
        if (message.meta?.origin !== 'a2a' && handleLocalCommand?.(getUserMessageText(message))) {
            return;
        }
        const enhancedMode: EnhancedMode = {
            permissionMode: messagePermissionMode || 'default',
            model: messageModel,
        };
        const isA2A = (message.meta as { origin?: string } | undefined)?.origin === 'a2a';
        if (isA2A) {
            messageQueue.pushIsolated(getUserMessageText(message), enhancedMode, message.meta);
        } else {
            messageQueue.push(getUserMessageText(message), enhancedMode, message.meta);
        }
        const promptId = (message.meta as { appMessageId?: unknown } | undefined)?.appMessageId;
        if (typeof promptId === 'string' && promptId.length > 0 && session.getPresence().thinking) {
            session.sendSessionProtocolMessage(createEnvelope('agent', {
                t: 'prompt-state',
                prompt: promptId,
                state: 'queued',
            }));
        }
    };
    session.onUserMessage(handleUserMessage);
    let thinking = false;
    let currentTurnId: string | null = null;
    /** The app prompt the current/next turn starts from; consumed when task_started maps. */
    let currentTurnPromptId: string | null = null;
    // The app-server reports usage separately from the turn; keep the latest report so the
    // turn-end envelope can carry it to the App's context gauge.
    let lastTokenUsage: Record<string, unknown> | undefined;
    // The concrete model the app-server says this thread uses. Claude publishes the SDK's init
    // model into the same metadata field, and the App reads it for the header's right-hand label.
    let publishedSessionModel: string | undefined;

    // ─── Background work ───────────────────────────────────────────────────
    //
    // Two shapes, one owner. A background terminal is shell work that lasts beyond the turn and
    // still belongs in `backgroundTasks`; a collaborator is a sub-agent and belongs in the
    // canonical `agentState.subagents` list that the agents page reads. The page and the badge
    // must not describe the same agent from two different summaries.
    const backgroundTerminals = new Map<string, { processId: string; command: string; startedAt: number }>();
    /**
     * Local bookkeeping for a Codex child: its description, and whether its start/stop lifecycle
     * has already been written to the log. The record itself lives in the session's registry.
     */
    /**
     * Codex names a child by its thread id (a UUID); the session protocol addresses sub-agent
     * streams by a cuid2. This is the one mapping between them, kept for the process's lifetime.
     */
    const codexSubagentIds = new Map<string, string>();
    /**
     * The mapper owns the same provider-id -> session-id mapping that the registry uses.
     * Seeding it here keeps a collaborator's log stream and its App row on one id.
     */
    let codexProviderSubagentToSessionSubagent = new Map<string, string>();
    const canonicalSubagentIdForProvider = (providerKey: string): string => {
        const existing = codexProviderSubagentToSessionSubagent.get(providerKey);
        if (existing !== undefined) return existing;
        const created = createId();
        codexProviderSubagentToSessionSubagent.set(providerKey, created);
        return created;
    };
    const canonicalSubagentId = (agentThreadId: string): string => {
        const existing = codexSubagentIds.get(agentThreadId);
        if (existing !== undefined) {
            // Keep the mapper's provider map seeded even after a root turn boundary cleared it.
            codexProviderSubagentToSessionSubagent.set(agentThreadId, existing);
            return existing;
        }
        const created = createId();
        codexSubagentIds.set(agentThreadId, created);
        codexProviderSubagentToSessionSubagent.set(agentThreadId, created);
        return created;
    };
    const codexSubagents = new Map<string, {
        id: string;
        /** The provider (call or thread) id the mapper keys this collaborator by. */
        providerKey?: string;
        /** The turn the start belonged to, so a late stop still names a turn. */
        turnId?: string;
        taskCall?: string;
        description: string;
        agentType?: string;
        /** The prompt that spawned the collaborator; follow-up messages do not replace it. */
        prompt?: string;
        /** The first reported model; compared with `model` to notice a fallback. */
        startModel?: string;
        /** The collaborator's latest provider-reported model. */
        model?: string;
        status: 'running' | 'completed' | 'failed' | 'interrupted';
        startedAt: number;
        started: boolean;
        stopped: boolean;
    }>();
    let codexStartedSubagents = new Set<string>();
    let codexActiveSubagents = new Set<string>();
    let publishedActivityJson = '';
    const emitBackgroundTasks = (): void => {
        const tasks = activityTasksFor(backgroundTerminals.values());
        const json = JSON.stringify(tasks);
        if (json === publishedActivityJson) return;
        publishedActivityJson = json;
        session.updateAgentState((state) => ({ ...state, backgroundTasks: tasks }));
    };
    const writeSubagent = (track: NonNullable<ReturnType<typeof codexSubagents.get>>): void => {
        session.updateSubagent({
            id: track.id,
            ...(track.taskCall !== undefined ? { taskCall: track.taskCall } : {}),
            ...(track.agentType !== undefined ? { agentType: track.agentType } : {}),
            ...(track.prompt !== undefined ? { prompt: track.prompt } : {}),
            ...(track.startModel !== undefined ? { startModel: track.startModel } : {}),
            ...(track.model !== undefined ? { model: track.model } : {}),
            description: track.description,
            status: track.status,
            startedAt: track.startedAt,
            updatedAt: Date.now(),
        });
    };
    /**
     * A collaborator envelope with no turn is dropped by the App. The app-server can report a
     * collab event without announcing a turn first, so mint one exactly as the mapper does.
     */
    const ensureSubagentTurn = (): string => {
        if (currentTurnId) return currentTurnId;
        currentTurnId = createId();
        session.sendSessionProtocolMessage(createEnvelope('agent', { t: 'turn-start' }, {
            turn: currentTurnId,
        }));
        return currentTurnId;
    };
    const announceSubagent = (track: NonNullable<ReturnType<typeof codexSubagents.get>>): void => {
        // Metadata first: the client mirrors the registry's values beside this log entry.
        writeSubagent(track);
        // Keep the mapper's per-turn sets in step with the direct lifecycle envelopes so a
        // collaborator message does not emit a second start or get stopped twice.
        codexStartedSubagents.add(track.id);
        codexActiveSubagents.add(track.id);
        if (track.started) return;
        track.started = true;
        track.turnId = ensureSubagentTurn();
        session.sendSessionProtocolMessage(createEnvelope('agent', { t: 'start' }, {
            turn: track.turnId,
            subagent: track.id,
            ...(track.taskCall !== undefined ? { taskCall: track.taskCall } : {}),
            time: track.startedAt,
        }));
    };
    const settleSubagent = (track: NonNullable<ReturnType<typeof codexSubagents.get>>): void => {
        writeSubagent(track);
        codexStartedSubagents.delete(track.id);
        codexActiveSubagents.delete(track.id);
        if (!track.started || track.stopped) return;
        track.stopped = true;
        const turn = currentTurnId ?? track.turnId ?? ensureSubagentTurn();
        session.sendSessionProtocolMessage(createEnvelope('agent', { t: 'stop' }, {
            turn,
            subagent: track.id,
            ...(track.taskCall !== undefined ? { taskCall: track.taskCall } : {}),
        }));
    };
    /**
     * A child thread can emit items before the parent's subAgentActivity announcement reaches
     * us; make sure there is a canonical track and stream id for it either way.
     */
    const ensureChildThreadTrack = (agentThreadId: string): NonNullable<ReturnType<typeof codexSubagents.get>> => {
        const id = canonicalSubagentId(agentThreadId);
        codexProviderSubagentToSessionSubagent.set(agentThreadId, id);
        let track = codexSubagents.get(id);
        if (!track) {
            track = {
                id,
                providerKey: agentThreadId,
                description: agentDescription(undefined, `Sub-agent ${id.slice(0, 8)}`),
                status: 'running',
                startedAt: Date.now(),
                started: false,
                stopped: false,
            };
            codexSubagents.set(id, track);
        }
        return track;
    };
    /**
     * The mapper clears its provider map at every turn-start. Existing collaborator tracks
     * outlive that boundary, so put their provider keys back before their next message.
     */
    const reseedSubagentProviderKeys = (): void => {
        for (const [providerThreadId, sessionId] of codexSubagentIds) {
            codexProviderSubagentToSessionSubagent.set(providerThreadId, sessionId);
        }
        for (const track of codexSubagents.values()) {
            if (track.providerKey !== undefined) {
                codexProviderSubagentToSessionSubagent.set(track.providerKey, track.id);
            }
        }
    };
    /** Map a Codex terminal status onto the canonical list's vocabulary. */
    const subagentStatusFor = (status: string | undefined): 'completed' | 'failed' | 'interrupted' | undefined => {
        if (!isTerminalAgentStatus(status)) return undefined;
        if (status === 'completed') return 'completed';
        if (status === 'errored') return 'failed';
        return 'interrupted';
    };
    const applyCollabAgentEvent = (msg: Record<string, unknown>): void => {
        const states = (msg.agents_states ?? msg.agentsStates ?? {}) as Record<string, { status?: string }>;
        const rawReceivers = msg.receiver_thread_ids ?? msg.receiverThreadIds;
        const receivers = Array.isArray(rawReceivers)
            ? rawReceivers.filter((id): id is string => typeof id === 'string' && id.length > 0)
            : [];
        if (receivers.length === 0) return;
        const eventType = typeof msg.type === 'string' ? msg.type : '';
        const callStatus = typeof msg.status === 'string' ? msg.status : undefined;
        const prompt = typeof msg.prompt === 'string' ? msg.prompt : undefined;
        const model = typeof msg.model === 'string' ? msg.model : undefined;
        const tool = typeof msg.tool === 'string' ? msg.tool : 'Agent';
        const taskCall = typeof msg.call_id === 'string'
            ? msg.call_id
            : typeof msg.callId === 'string' ? msg.callId : undefined;
        for (const id of receivers) {
            // The mapper keys child messages by the parent call id, so the registry must use
            // that same key; the thread id is only an alias of it.
            const agentId = taskCall !== undefined
                ? canonicalSubagentIdForProvider(taskCall)
                : canonicalSubagentId(id);
            codexSubagentIds.set(id, agentId);
            if (taskCall !== undefined) {
                codexProviderSubagentToSessionSubagent.set(id, agentId);
            }
            const status = states[id]?.status;
            const terminal = subagentStatusFor(status);
            if (terminal !== undefined) {
                const track = codexSubagents.get(agentId);
                if (track) {
                    track.status = terminal;
                    settleSubagent(track);
                }
                continue;
            }
            // A call that failed before the child existed leaves no state to read; do not invent
            // a live agent for it. A spawn whose call is already `completed` is not the same
            // thing — that just says the spawn request was accepted.
            if (!status
                && eventType === 'collab_agent_end'
                && (callStatus === 'failed' || callStatus === 'interrupted')) {
                const failedTrack = codexSubagents.get(agentId);
                if (failedTrack) {
                    failedTrack.status = callStatus === 'failed' ? 'failed' : 'interrupted';
                    settleSubagent(failedTrack);
                }
                continue;
            }
            const existing = codexSubagents.get(agentId);
            // The model gets its own field now; keeping it as agentType too drew it twice in the
            // App's identity line ("gpt-… · gpt-…").
            const agentType = existing?.agentType;
            const track = existing ?? {
                id: agentId,
                providerKey: taskCall ?? id,
                ...(taskCall !== undefined ? { taskCall } : {}),
                description: agentDescription(prompt, `${tool} · ${agentId.slice(0, 8)}`),
                ...(agentType !== undefined ? { agentType } : {}),
                ...(prompt !== undefined ? { prompt } : {}),
                ...(model !== undefined ? { startModel: model, model } : {}),
                status: 'running' as const,
                startedAt: Date.now(),
                started: false,
                stopped: false,
            };
            if (existing === undefined) {
                codexSubagents.set(agentId, track);
            } else {
                if (existing.providerKey === undefined) {
                    existing.providerKey = taskCall ?? id;
                }
                if (existing.taskCall === undefined && taskCall !== undefined) {
                    existing.taskCall = taskCall;
                }
                if (prompt !== undefined && existing.prompt === undefined) {
                    existing.prompt = prompt;
                }
                if (model !== undefined) {
                    existing.startModel ??= model;
                    existing.model = model;
                }
            }
            // A resumed agent is live again; its stream needs a new start after the stop that
            // ended the previous turn.
            if (track.stopped) {
                track.stopped = false;
                track.started = false;
            }
            track.status = 'running';
            announceSubagent(track);
        }
    };
    const applySubagentActivity = (msg: Record<string, unknown>): void => {
        const agentThreadId = typeof msg.agent_thread_id === 'string'
            ? msg.agent_thread_id
            : typeof msg.agentThreadId === 'string' ? msg.agentThreadId : undefined;
        if (!agentThreadId) return;
        const id = canonicalSubagentId(agentThreadId);
        const kind = typeof msg.kind === 'string' ? msg.kind : '';
        const existing = codexSubagents.get(id);
        if (kind === 'completed' || kind === 'interrupted') {
            if (existing) {
                existing.status = kind === 'completed' ? 'completed' : 'interrupted';
                settleSubagent(existing);
            }
            return;
        }
        const model = typeof msg.model === 'string' ? msg.model : undefined;
        const prompt = typeof msg.prompt === 'string' ? msg.prompt : undefined;
        const agentType = existing?.agentType;
        const agentPath = typeof msg.agent_path === 'string'
            ? msg.agent_path
            : typeof msg.agentPath === 'string' ? msg.agentPath : undefined;
        const track = existing ?? {
            id,
            providerKey: agentThreadId,
            description: agentDescription(agentPath, `Sub-agent ${id.slice(0, 8)}`),
            ...(agentType !== undefined ? { agentType } : {}),
            ...(prompt !== undefined ? { prompt } : {}),
            ...(model !== undefined ? { startModel: model, model } : {}),
            status: 'running' as const,
            startedAt: Date.now(),
            started: false,
            stopped: false,
        };
        if (existing === undefined) {
            codexSubagents.set(id, track);
        } else {
            if (existing.providerKey === undefined) {
                existing.providerKey = agentThreadId;
            }
            if (prompt !== undefined && existing.prompt === undefined) {
                existing.prompt = prompt;
            }
            if (model !== undefined) {
                existing.startModel ??= model;
                existing.model = model;
            }
        }
        if (track.stopped) {
            track.stopped = false;
            track.started = false;
        }
        track.status = 'running';
        announceSubagent(track);
    };
    const clearBackgroundActivity = (clearSubagentHistory = false): void => {
        backgroundTerminals.clear();
        codexSubagents.clear();
        codexSubagentIds.clear();
        codexProviderSubagentToSessionSubagent.clear();
        emitBackgroundTasks();
        if (clearSubagentHistory) {
            // A new conversation has no sub-agent history either.
            session.clearSubagents();
        } else {
            // Exiting or resuming: settled history stays, old running records become interrupted.
            session.updateAgentState((state) => ({
                ...state,
                subagents: reconcileSubagentRecords(state.subagents),
            }));
        }
    };
    // Whatever a previous process left behind is not running in this one.
    emitBackgroundTasks();
    session.updateAgentState((state) => ({
        ...state,
        subagents: reconcileSubagentRecords(state.subagents),
    }));
    const sendReady = () => {
        session.sendSessionEvent({ type: 'ready' });
        try {
            api.push().sendToAllDevices(
                "It's ready!",
                'Codex is waiting for your command',
                { sessionId: session.sessionId }
            );
        } catch (pushError) {
            logger.debug('[Codex] Failed to send ready push', pushError);
        }
    };

    // Debug helper: log active handles/requests if DEBUG is enabled
    function logActiveHandles(tag: string) {
        if (!process.env.DEBUG) return;
        const anyProc: any = process as any;
        const handles = typeof anyProc._getActiveHandles === 'function' ? anyProc._getActiveHandles() : [];
        const requests = typeof anyProc._getActiveRequests === 'function' ? anyProc._getActiveRequests() : [];
        logger.debug(`[codex][handles] ${tag}: handles=${handles.length} requests=${requests.length}`);
        try {
            const kinds = handles.map((h: any) => (h && h.constructor ? h.constructor.name : typeof h));
            logger.debug(`[codex][handles] kinds=${JSON.stringify(kinds)}`);
        } catch { }
    }

    //
    // Abort handling
    // IMPORTANT: There are two different operations:
    // 1. Abort (handleAbort): Stops the current inference/task but keeps the session alive
    //    - Used by the 'abort' RPC from mobile app
    //    - Similar to Claude Code's abort behavior
    //    - Allows continuing with new prompts after aborting
    // 2. Kill (handleKillSession): Terminates the entire process
    //    - Used by the 'killSession' RPC
    //    - Completely exits the CLI process
    //

    let abortController = new AbortController();
    let shouldExit = false;

    /**
     * Handles aborting the current task/inference without exiting the process.
     * This is the equivalent of Claude Code's abort - it stops what's currently
     * happening but keeps the session alive for new prompts.
     */
    async function handleAbort() {
        logger.debug('[Codex] Abort requested - stopping current task');
        try {
            // Stop the turn; the thread and its context survive for the next prompt.
            await client.interruptTurn();
            abortController.abort();
            reasoningProcessor.abort();
            logger.debug('[Codex] Abort completed - session remains active');
        } catch (error) {
            logger.debug('[Codex] Error during abort:', error);
        } finally {
            abortController = new AbortController();
        }
    }

    /**
     * Handles session termination and process exit.
     * This is called when the session needs to be completely killed (not just aborted).
     * Abort stops the current inference but keeps the session alive.
     * Kill terminates the entire process.
     */
    const handleKillSession = async (pause = false) => {
        logger.debug(`[Codex] Kill session requested (pause=${pause})`);
        removeSessionPidFile();
        await handleAbort();
        logger.debug('[Codex] Abort completed, proceeding with termination');

        const exitReason = exitSignalName ? `signal: ${exitSignalName}` : (pause ? 'paused' : 'killed by app (RPC)');
        try {
            if (session) {
                if (pause) {
                    await session.updateMetadata((currentMetadata) => ({
                        ...currentMetadata,
                        lifecycleState: 'paused',
                        lifecycleStateSince: Date.now(),
                        expectedStatus: 'offline',
                        expectedStatusSince: Date.now(),
                    }));
                } else {
                    await session.updateMetadata((currentMetadata) => ({
                        ...currentMetadata,
                        lifecycleState: 'archived',
                        lifecycleStateSince: Date.now(),
                        archivedBy: 'cli',
                        archiveReason: 'User terminated',
                        expectedStatus: 'offline',
                        expectedStatusSince: Date.now(),
                    }));
                    session.sendSessionDeath();
                }
                await session.flush();
                await session.close();
            }

            try {
                await client.disconnect();
            } catch (e) {
                logger.debug('[Codex] Error while force closing Codex session during termination', e);
            }

            stopCaffeinate();
            await bridgeAdapter?.stop();
            happyServer.stop();

            logger.debug('[Codex] Session termination complete, exiting');
            await notifyDaemonSessionEnding(session.sessionId, process.pid, exitReason, 0, !pause);
            process.exit(0);
        } catch (error) {
            logger.debug('[Codex] Error during session termination:', error);
            await notifyDaemonSessionEnding(session.sessionId, process.pid, `${exitReason} (cleanup error: ${error instanceof Error ? error.message : String(error)})`, 1, !pause);
            process.exit(1);
        }
    };

    session.rpcHandlerManager.registerHandler('abort', handleAbort);
    // App RPC kill: permanent archive (pause=false)
    registerKillSessionHandler(session.rpcHandlerManager, () => handleKillSession(false));

    // Signal handlers: pause so session can be resumed (pause=true)
    let exitHandled = false;
    let exitSignalName: string | null = null;
    const onExitSignal = (sig: string) => {
        exitSignalName = sig;
        if (exitHandled) return;
        exitHandled = true;
        void handleKillSession(true);
    };
    process.on('SIGTERM', () => onExitSignal('SIGTERM'));
    process.on('SIGINT', () => onExitSignal('SIGINT'));
    process.on('SIGHUP', () => onExitSignal('SIGHUP'));

    //
    // Initialize Ink UI
    //

    const messageBuffer = new MessageBuffer();
    const hasTTY = process.stdout.isTTY && process.stdin.isTTY;
    let inkInstance: any = null;

    if (hasTTY) {
        console.clear();
        inkInstance = render(React.createElement(CodexDisplay, {
            messageBuffer,
            logPath: process.env.DEBUG ? logger.getLogPath() : undefined,
            onExit: async () => {
                // Exit the agent
                logger.debug('[codex]: Exiting agent via Ctrl-C');
                shouldExit = true;
                await handleAbort();
            }
        }), {
            exitOnCtrlC: false,
            patchConsole: false
        });
    }

    if (hasTTY) {
        process.stdin.resume();
        if (process.stdin.isTTY) {
            process.stdin.setRawMode(true);
        }
        process.stdin.setEncoding("utf8");
    }

    //
    // Start Context 
    //

    const client = new CodexAppServerClient(sandboxConfig);

    /**
     * Codex has no notification for background terminals; its own TUI polls the per-thread list.
     * A poll is bounded (a handful of entries over stdio), and the publisher drops the write when
     * the set has not changed, so this is not metadata churn.
     */
    let activityPollTimer: ReturnType<typeof setInterval> | null = null;
    let activityPollInFlight = false;
    let backgroundTerminalsUnavailable = false;
    const pollBackgroundTerminals = async (): Promise<void> => {
        if (activityPollInFlight || backgroundTerminalsUnavailable || shouldExit) return;
        const threadId = client.threadId;
        if (!threadId) return;
        activityPollInFlight = true;
        try {
            const terminals = await client.listBackgroundTerminals({ threadId });
            // `/clear` or a reconnect can move the thread while the request is in flight; the
            // answer then describes a thread this process no longer owns.
            if (client.threadId !== threadId) return;
            const seen = new Set<string>();
            const now = Date.now();
            for (const terminal of terminals) {
                seen.add(terminal.processId);
                const existing = backgroundTerminals.get(terminal.processId);
                backgroundTerminals.set(terminal.processId, {
                    processId: terminal.processId,
                    command: terminal.command,
                    startedAt: existing?.startedAt ?? now,
                });
            }
            for (const id of [...backgroundTerminals.keys()]) {
                if (!seen.has(id)) backgroundTerminals.delete(id);
            }
            emitBackgroundTasks();
        } catch (error) {
            // A version without the method (JSON-RPC -32601) will never answer it; everything
            // else — a reconnect, a thread being replaced by /clear — is transient and the next
            // tick should try again.
            const message = error instanceof Error ? error.message : String(error);
            if (message.includes('code=-32601') || /method not found/i.test(message)) {
                backgroundTerminalsUnavailable = true;
                logger.debug('[Codex] Background terminals are unavailable on this app-server', error);
            } else {
                logger.debug('[Codex] Background terminal poll failed; will retry', error);
            }
        } finally {
            activityPollInFlight = false;
        }
    };
    const startActivityPolling = (): void => {
        if (activityPollTimer) return;
        activityPollTimer = setInterval(() => { void pollBackgroundTerminals(); }, 3_000);
        activityPollTimer.unref?.();
    };
    const stopActivityPolling = (): void => {
        if (activityPollTimer) {
            clearInterval(activityPollTimer);
            activityPollTimer = null;
        }
    };

    /**
     * `/clear` starts a new Codex thread.
     *
     * Codex's app-server has no local-command surface of its own: without this, `/clear` is sent
     * to the model as ordinary text and the thread — including the MCP tool list it was created
     * with — stays alive. Dropping the stored pointer and reconnecting makes the next turn start a
     * fresh thread. The app-server restart is also what makes `client.threadId` empty again; the
     * bridge adapter re-registers with the new thread when that turn starts.
     */
    const clearCodexThread = async (): Promise<void> => {
        logger.info('[Codex] /clear: starting a new thread');
        try {
            fs.rmSync(threadIdPath, { force: true });
        } catch (error) {
            logger.debug('[Codex] /clear: could not remove the stored thread id', error);
        }
        try {
            await client.disconnect();
            await client.connect();
        } catch (error) {
            logger.warn('[Codex] /clear: app-server restart failed', error);
        }
        // A fresh thread has no goal and no background work; the old badges would otherwise
        // outlive the conversation.
        mirrorGoal(null);
        clearBackgroundActivity(true);
        messageBuffer.addMessage('Conversation cleared', 'status');
        session.sendSessionEvent({ type: 'message', message: 'Conversation cleared' });
    };

    handleLocalCommand = (text) => {
        const trimmed = text.trim();
        if (trimmed === '/clear') {
            // The loop owns the app-server; disconnecting here would abort whatever turn is in
            // flight. Queue the clear ahead of pending messages and let the loop perform it at the
            // next turn boundary. The pending items stay queued and run in the new thread.
            messageQueue.pushIsolatedPriority('', {
                permissionMode: currentPermissionMode || 'default',
                model: currentModel,
            }, { codexClear: true }, 1);
            logger.debug('[Codex] /clear queued for the next turn boundary');
            return true;
        }
        if (trimmed === '/compact') {
            // A compact is a real operation on the thread, not text for the model. Queue it ahead
            // of ordinary work so it runs at a turn boundary and the queued turns see the result.
            messageQueue.pushIsolatedPriority('/compact', {
                permissionMode: currentPermissionMode || 'default',
                model: currentModel,
            }, { codexCompact: true }, 2);
            logger.debug('[Codex] /compact queued for the next turn boundary');
            return true;
        }
        if (trimmed === '/status') {
            const usage = lastTokenUsage as {
                total?: { totalTokens?: unknown };
                modelContextWindow?: unknown;
            } | undefined;
            const tokens = typeof usage?.total?.totalTokens === 'number' ? usage.total.totalTokens : undefined;
            const contextWindow = typeof usage?.modelContextWindow === 'number' ? usage.modelContextWindow : undefined;
            const message = [
                `Model: ${publishedSessionModel ?? currentModel ?? 'default'}`,
                `Permission: ${currentPermissionMode ?? 'default'}`,
                `Goal: ${currentGoal ? `${currentGoal.status} — ${currentGoal.objective}` : 'none'}`,
                ...(tokens !== undefined
                    ? [`Tokens: ${tokens}${contextWindow !== undefined ? ` / ${contextWindow}` : ''}`]
                    : []),
            ].join(' · ');
            messageBuffer.addMessage(message, 'status');
            session.sendSessionEvent({ type: 'message', message });
            return true;
        }
        if (trimmed === '/review') {
            messageQueue.pushIsolatedPriority('/review', {
                permissionMode: currentPermissionMode || 'default',
                model: currentModel,
            }, { codexReview: true }, 1);
            logger.debug('[Codex] /review queued for the next turn boundary');
            return true;
        }
        if (trimmed === '/skills') {
            messageQueue.pushIsolatedPriority('/skills', {
                permissionMode: currentPermissionMode || 'default',
                model: currentModel,
            }, { codexSkills: true }, 1);
            logger.debug('[Codex] /skills queued for the next turn boundary');
            return true;
        }
        const goalCommand = parseCodexGoalCommand(trimmed);
        if (!goalCommand) return false;
        if (goalCommand.action === 'show') {
            messageQueue.pushIsolatedPriority('/goal', {
                permissionMode: currentPermissionMode || 'default',
                model: currentModel,
            }, { codexGoal: goalCommand }, 1);
            logger.debug('[Codex] /goal status queued for the next turn boundary');
            return true;
        }
        if (goalCommand.action === 'edit') {
            const message = 'Editing a goal is not supported here; set a new objective with /goal <text>.';
            messageBuffer.addMessage(message, 'status');
            session.sendSessionEvent({ type: 'message', message });
            return true;
        }
        // The app-server only sets a goal on a live thread, so this waits for the same turn
        // boundary as /clear and is applied once the thread exists.
        messageQueue.pushIsolatedPriority(goalCommand.text, {
            permissionMode: currentPermissionMode || 'default',
            model: currentModel,
        }, { codexGoal: goalCommand }, 1);
        logger.debug(`[Codex] /goal ${goalCommand.action} queued for the next turn boundary`);
        return true;
    };

    /**
     * Publish the actual model, not the tier the App asked for.
     *
     * Codex answers `thread/start`, `thread/resume` and `thread/settings/updated` with the model
     * it is configured to use; the token report has only a context window. The App's header and
     * info page read `metadata.sessionModel`, as they already do for Claude.
     */
    const publishSessionModel = (model: string | undefined): void => {
        const value = model?.trim();
        if (!value || publishedSessionModel === value) return;
        publishedSessionModel = value;
        logger.debug(`[Codex] Session model: ${value}`);
        void session.updateMetadata((metadata) => ({
            ...metadata,
            sessionModel: value,
        })).catch((error) => logger.debug('[Codex] Failed to persist the session model', error));
    };

    // The thread is only resumed when the first turn arrives, so ask nothing of Codex yet:
    // publish what that turn will send. `thread/start`, `thread/resume` or
    // `thread/settings/updated` replaces this with the model Codex actually resolved.
    publishSessionModel(resolveCodexModel(currentModel));

    // The App's picker is metadata-driven: publish the stable tier keys and which one this
    // session is on. A tier's concrete model is decided here (see modelTiers.ts).
    let publishedModelKey: string | null = null;
    const publishModelCatalog = (model: string | undefined) => {
        const code = currentTierCode(model);
        if (publishedModelKey === code) return;
        publishedModelKey = code;
        void session.updateMetadata((metadata) => ({
            ...metadata,
            models: codexModelOptions(),
            currentModelCode: code,
        })).catch((error) => logger.debug('[Codex] Failed to publish model catalog', error));
    };

    permissionHandler = new CodexPermissionHandler(session);
    const reasoningProcessor = new ReasoningProcessor((message) => {
        // The mapper mints a turn when the provider never announced one, so the id it hands back
        // has to survive to the next call: a fresh literal per call would mint a turn per item.
        const turn = { currentTurnId };
        const envelopes = mapCodexProcessorMessageToSessionEnvelopes(message, turn);
        currentTurnId = turn.currentTurnId;
        for (const envelope of envelopes) {
            session.sendSessionProtocolMessage(envelope);
        }
    });
    const diffProcessor = new DiffProcessor((message) => {
        const turn = { currentTurnId };
        const envelopes = mapCodexProcessorMessageToSessionEnvelopes(message, turn);
        currentTurnId = turn.currentTurnId;
        for (const envelope of envelopes) {
            session.sendSessionProtocolMessage(envelope);
        }
    });
    // App-server asks for approvals as server→client RPCs; route them through the same
    // permission handler the App already drives (agent state + the permission RPC), and hand
    // back the decision in the wire vocabulary our handler speaks.
    client.setApprovalHandler(async (params) => {
        const activePermissionMode = currentPermissionMode ?? 'default';
        if (shouldAutoApproveCodexApproval(activePermissionMode, client.sandboxEnabled)) {
            logger.debug(`[Codex] Auto-approving ${params.type} approval in ${activePermissionMode} mode`);
            return 'approved';
        }
        const toolName = params.type === 'exec'
            ? 'CodexBash'
            : params.type === 'patch'
                ? 'CodexPatch'
                : (params.toolName ?? 'McpTool');
        const input = params.type === 'exec'
            ? { command: params.command, cwd: params.cwd }
            : params.type === 'patch'
                ? { changes: params.fileChanges }
                : (params.input ?? {});
        try {
            const result = await permissionHandler.handleToolCall(params.callId, toolName, input);
            logger.debug('[Codex] Permission result:', result.decision);
            return result.decision;
        } catch (error) {
            logger.debug('[Codex] Error handling permission:', error);
            return 'denied';
        }
    });
    client.setEventHandler((raw) => {
        const msg = raw as any;
        logger.debug(`[Codex] event: ${JSON.stringify(msg)}`);

        // A collaborator thread's items arrive on the same app-server connection with their own
        // threadId. The mapper and the App's sub-agent stream address them by the session's
        // canonical sub-agent id, so stamp the provider thread id as the provider key here.
        const rootThreadId = client.threadId;
        const eventThreadId = typeof msg.thread_id === 'string' && msg.thread_id.length > 0
            ? msg.thread_id
            : (typeof msg.threadId === 'string' && msg.threadId.length > 0 ? msg.threadId : undefined);
        const childThreadId = eventThreadId && rootThreadId && eventThreadId !== rootThreadId
            ? eventThreadId
            : undefined;
        if (childThreadId) {
            const track = ensureChildThreadTrack(childThreadId);
            if (!track.stopped && !track.started) {
                announceSubagent(track);
            }
            msg.subagent = childThreadId;
        }

        // Add messages to the ink UI buffer based on message type
        if (msg.type === 'agent_message') {
            messageBuffer.addMessage(msg.message, 'assistant');
        } else if (msg.type === 'agent_reasoning_delta') {
            // Skip reasoning deltas in the UI to reduce noise
        } else if (msg.type === 'agent_reasoning') {
            messageBuffer.addMessage(`[Thinking] ${msg.text.substring(0, 100)}...`, 'system');
        } else if (msg.type === 'exec_command_begin') {
            messageBuffer.addMessage(`Executing: ${msg.command}`, 'tool');
        } else if (msg.type === 'exec_command_end') {
            const output = msg.output || msg.error || 'Command completed';
            const truncatedOutput = output.substring(0, 200);
            messageBuffer.addMessage(
                `Result: ${truncatedOutput}${output.length > 200 ? '...' : ''}`,
                'result'
            );
        } else if (msg.type === 'task_started') {
            messageBuffer.addMessage('Starting task...', 'status');
        } else if (msg.type === 'task_complete') {
            messageBuffer.addMessage('Task completed', 'status');
            sendReady();
        } else if (msg.type === 'turn_aborted') {
            messageBuffer.addMessage('Turn aborted', 'status');
            sendReady();
        } else if (msg.type === 'error') {
            // The frame's own message is the retry counter ("Reconnecting... 2/5"); what a person
            // can act on is in the error's additionalDetails ("Selected model is at capacity…").
            // Sending only the counter left the App with a status it could not explain.
            const base = typeof msg.message === 'string' && msg.message.length > 0
                ? msg.message
                : 'Codex reported an error';
            const details = (msg.error as { additionalDetails?: unknown } | undefined)?.additionalDetails;
            const detail = typeof details === 'string' && details.trim().length > 0 ? details.trim() : undefined;
            const text = detail && detail !== base && !base.includes(detail) ? `${base} — ${detail}` : base;
            messageBuffer.addMessage(`Error: ${text}`, 'status');
            session.sendSessionEvent({ type: 'message', message: text });
        } else if (msg.type === 'thread_goal_updated') {
            const goal = readCodexGoal(msg.goal);
            if (goal) mirrorGoal(goal);
        } else if (msg.type === 'thread_goal_cleared') {
            mirrorGoal(null);
        } else if (msg.type === 'collab_agent_begin' || msg.type === 'collab_agent_end') {
            applyCollabAgentEvent(msg);
        } else if (msg.type === 'subagent_activity') {
            applySubagentActivity(msg);
        } else if (msg.type === 'thread_settings_updated') {
            publishSessionModel(typeof msg.model === 'string' ? msg.model : undefined);
        } else if (msg.type === 'thread_compacted') {
            const threadId = typeof msg.threadId === 'string'
                ? msg.threadId
                : (typeof msg.thread_id === 'string' ? msg.thread_id : undefined);
            if (compactWaiter && (threadId === undefined || compactWaiter.threadId === threadId)) {
                compactWaiter.resolve();
            }
        }
        if (turnWaiter && (msg.type === 'task_complete' || msg.type === 'turn_aborted')) {
            const turnId = typeof msg.turn_id === 'string'
                ? msg.turn_id
                : (typeof msg.turnId === 'string' ? msg.turnId : undefined);
            if (turnId === undefined || turnId === turnWaiter.turnId) {
                turnWaiter.resolve();
            }
        }

        if (msg.type === 'task_started') {
            if (!thinking) {
                logger.debug('thinking started');
                thinking = true;
                session.setThinking(thinking);
            }
        }
        if (msg.type === 'task_complete' || msg.type === 'turn_aborted') {
            if (thinking) {
                logger.debug('thinking completed');
                thinking = false;
                session.setThinking(thinking);
            }
            // Reset diff processor on task end or abort
            diffProcessor.reset();
        }
        if (msg.type === 'agent_reasoning_section_break') {
            // Reset reasoning processor for new section
            reasoningProcessor.handleSectionBreak();
        }
        if (msg.type === 'agent_reasoning_delta') {
            // Process reasoning delta - tool calls are sent automatically via callback
            reasoningProcessor.processDelta(msg.delta);
        }
        if (msg.type === 'agent_reasoning') {
            // Complete the reasoning section - tool results or reasoning messages sent via callback
            reasoningProcessor.complete(msg.text);
        }
        if (msg.type === 'patch_apply_begin') {
            // Handle the start of a patch operation
            const { changes } = msg;

            // Add UI feedback for patch operation
            const changeCount = Object.keys(changes).length;
            const filesMsg = changeCount === 1 ? '1 file' : `${changeCount} files`;
            messageBuffer.addMessage(`Modifying ${filesMsg}...`, 'tool');
        }
        if (msg.type === 'patch_apply_end') {
            // Handle the end of a patch operation
            const { stdout, stderr, success } = msg;

            // Add UI feedback for completion
            if (success) {
                const message = stdout || 'Files modified successfully';
                messageBuffer.addMessage(message.substring(0, 200), 'result');
            } else {
                const errorMsg = stderr || 'Failed to modify files';
                messageBuffer.addMessage(`Error: ${errorMsg.substring(0, 200)}`, 'result');
            }
        }
        if (msg.type === 'turn_diff') {
            // Handle turn_diff messages and track unified_diff changes
            if (msg.unified_diff) {
                diffProcessor.processDiff(msg.unified_diff);
            }
        }

        // Convert Codex MCP events into the unified session-protocol envelope stream.
        // Reasoning deltas are handled by ReasoningProcessor to avoid duplicate text output.
        if (msg.type === 'token_count') {
            lastTokenUsage = msg as Record<string, unknown>;
        }
        if (msg.type !== 'agent_reasoning_delta' && msg.type !== 'agent_reasoning' && msg.type !== 'agent_reasoning_section_break' && msg.type !== 'turn_diff') {
            const mapped = mapCodexMcpMessageToSessionEnvelopes(msg, {
                currentTurnId,
                turnPromptId: currentTurnPromptId,
                startedSubagents: codexStartedSubagents,
                activeSubagents: codexActiveSubagents,
                providerSubagentToSessionSubagent: codexProviderSubagentToSessionSubagent,
                lastTokenUsage,
            });
            currentTurnId = mapped.currentTurnId;
            if (mapped.envelopes.some((envelope) => envelope.ev.t === 'turn-start')) {
                currentTurnPromptId = null;
                // The mapper clears its provider map at every turn-start; the registry's
                // process-lived tracks must keep the same ids for the next turn.
                reseedSubagentProviderKeys();
            }
            codexStartedSubagents = mapped.startedSubagents;
            codexActiveSubagents = mapped.activeSubagents;
            codexProviderSubagentToSessionSubagent = mapped.providerSubagentToSessionSubagent;
            for (const envelope of mapped.envelopes) {
                session.sendSessionProtocolMessage(envelope);
            }
        }
    });

    /**
     * Queues one bridge turn as its own turn.
     *
     * Isolated on purpose: a message from the peer is a conversation of its own, and batching it
     * with a user message would make the turn's reply-target ambiguous. The turn object travels
     * with the queue item so the loop can report turn_started/turn_completed for this msgId.
     */
    const bridgeTurns = createBridgeTurnDeduper();
    const enqueueBridgeTurn = (turn: BridgeInboundTurn): boolean => {
        if (!bridgeTurns.isNew(turn.msgId)) {
            logger.debug(`[Codex] Bridge turn ${turn.msgId} already queued; duplicate ignored`);
            return false;
        }
        const mode: EnhancedMode = {
            permissionMode: currentPermissionMode || 'default',
            model: currentModel,
        };
        messageQueue.pushIsolated(formatBridgeTurnText(turn), mode, { bridgeTurn: turn });
        logger.debug(`[Codex] Bridge turn queued: ${turn.msgId} from ${turn.from.agent}`);
        return true;
    };

    // Start Happy MCP server (HTTP) and prepare STDIO bridge config for Codex
    const happyServer = await startHappyServer(() => session, {
        useDaemonA2ARoute: opts.startedBy === 'daemon',
        onA2aMessage: (message) => handleUserMessage?.(message),
        workspacePath: process.cwd(),
        memory: createMemoryServiceBridge(() => memoryScopeInputForSession({
            sessionUid: metadata.sessionUid,
            sessionTag,
            workspacePath: metadata.path,
            projectPath: metadata.projectPath,
            branchName: metadata.branchName,
            isWorktree: metadata.isWorktree,
            machineId: metadata.machineId,
            host: metadata.host,
        })),
        bridge: {
            peerId: sessionTag,
            getToken: () => bridgeAdapter?.token ?? null,
            onTurn: async (turn) => {
                return { accepted: true, queued: enqueueBridgeTurn(turn) };
            },
        },
    });
    const bridgeCommand = join(projectPath(), 'bin', 'happy-mcp.mjs');
    const mcpServers = {
        happy: {
            // Run the launcher with the runtime that owns this process instead of letting the OS
            // honor the script's `#!/usr/bin/env node` shebang: bun-only hosts have no node, and
            // the failed launch leaves the model without any Happy tool (bridge replies included).
            command: process.execPath,
            args: [bridgeCommand, '--url', happyServer.url]
        }
    } as const;
    const storedThreadIdAtStart = readStoredThreadId();
    bridgeAdapter = new BridgeSessionAdapter({
        peerId: sessionTag,
        agent: 'codex',
        inboundUrl: happyServer.url,
        directory: metadata.path,
        ...(storedThreadIdAtStart ? { threadId: storedThreadIdAtStart } : {}),
    });
    bridgeAdapter.start();

    /** Resolved by the review turn's completion, so the queue does not race it. */
    let turnWaiter: { turnId: string; resolve: () => void } | null = null;
    const waitForTurn = (turnId: string, timeoutMs = 600_000): Promise<void> => new Promise((resolve) => {
        let settled = false;
        const finish = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (turnWaiter?.resolve === finish) turnWaiter = null;
            resolve();
        };
        const timer = setTimeout(finish, timeoutMs);
        timer.unref?.();
        turnWaiter = { turnId, resolve: finish };
    });

    /** Resolved by `thread/compacted`, so a queued turn starts after the compaction, not beside it. */
    let compactWaiter: { threadId: string; resolve: () => void } | null = null;
    const waitForCompacted = (threadId: string, timeoutMs = 120_000): Promise<void> => new Promise((resolve) => {
        let settled = false;
        const finish = () => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            if (compactWaiter?.resolve === finish) compactWaiter = null;
            resolve();
        };
        const timer = setTimeout(finish, timeoutMs);
        timer.unref?.();
        compactWaiter = { threadId, resolve: finish };
    });

    const applyGoalCommand = async (command: CodexGoalCommand): Promise<void> => {
        const threadId = client.threadId;
        if (!threadId) {
            throw new Error('Codex has no active thread for the goal command');
        }
        if (command.action === 'clear') {
            await client.clearGoal({ threadId });
            mirrorGoal(null);
            return;
        }
        if (command.action === 'show') {
            let goal: CodexGoalView | null = null;
            if (client.supportsGoalActions()) {
                const response = await client.getGoal({ threadId }).catch(() => null);
                goal = response ? readCodexGoal(response.goal) : currentGoal;
            } else {
                goal = currentGoal;
            }
            mirrorGoal(goal);
            const message = goal
                ? `Goal (${goal.status}): ${goal.objective}`
                : 'No goal is currently set.';
            messageBuffer.addMessage(message, 'status');
            session.sendSessionEvent({ type: 'message', message });
            return;
        }
        const objective = command.action === 'set' ? command.objective : currentGoal?.objective;
        if (!objective) {
            const message = 'No goal is currently set.';
            messageBuffer.addMessage(message, 'status');
            session.sendSessionEvent({ type: 'message', message });
            return;
        }
        // Setting an objective over a finished goal otherwise only edits the old goal and keeps
        // its `complete` status, so Codex never starts a continuation turn. Clear the finished
        // goal first, then set the new one active.
        if (shouldClearGoalBeforeSet(command, currentGoal)) {
            await client.clearGoal({ threadId }).catch((error) => {
                logger.debug('[Codex] Could not clear the completed goal before setting a new one', error);
            });
            mirrorGoal(null);
        }
        const status = codexGoalSetStatus(command);
        const response = await client.setGoal({
            threadId,
            objective,
            ...(status ? { status } : {}),
        });
        const goal = readCodexGoal(response.goal);
        if (goal) mirrorGoal(goal);
    };

    let first = true;

    try {
        logger.debug('[codex]: client.connect begin');
        await client.connect();
        sandboxManagedByHappy = client.sandboxEnabled;
        startActivityPolling();
        logger.debug('[codex]: client.connect done');
        let pending: { message: string; mode: EnhancedMode; isolate: boolean; hash: string } | null = null;
        publishModelCatalog(undefined);

        while (!shouldExit) {
            logActiveHandles('loop-top');
            // Get next batch; respect mode boundaries like Claude
            let message: { message: string; mode: EnhancedMode; isolate: boolean; hash: string } | null = pending;
            pending = null;
            let bridgeTurn: BridgeInboundTurn | null = null;
            let goalCommand: CodexGoalCommand | null = null;
            let compactCommand = false;
            let reviewCommand = false;
            let skillsCommand = false;
            if (!message) {
                // Capture the current signal to distinguish idle-abort from queue close
                const waitSignal = abortController.signal;
                const batch = await messageQueue.waitForMessagesAndGetAsString(waitSignal);
                if (!batch) {
                    // If wait was aborted (e.g., remote abort with no active inference), ignore and continue
                    if (waitSignal.aborted && !shouldExit) {
                        logger.debug('[codex]: Wait aborted while idle; ignoring and continuing');
                        continue;
                    }
                    logger.debug(`[codex]: batch=${!!batch}, shouldExit=${shouldExit}`);
                    break;
                }
                // A queued /clear is a control turn, not model input. Running it here is what
                // makes it wait for the previous turn instead of aborting it; everything else
                // queued stays behind it and starts in the new thread.
                if (isClearTurnMeta(batch.meta)) {
                    await clearCodexThread();
                    continue;
                }
                message = batch;
                currentTurnPromptId = (batch.meta as { appMessageId?: unknown } | undefined)?.appMessageId as string | undefined ?? null;
                goalCommand = readCodexGoalTurnMeta(batch.meta);
                const meta = batch.meta as { codexCompact?: unknown; codexReview?: unknown; codexSkills?: unknown } | undefined;
                compactCommand = meta?.codexCompact === true;
                reviewCommand = meta?.codexReview === true;
                skillsCommand = meta?.codexSkills === true;
                bridgeTurn = goalCommand || compactCommand || reviewCommand || skillsCommand
                    ? null
                    : readBridgeTurnMeta(batch.meta);
            }

            // Defensive check for TS narrowing
            if (!message) {
                break;
            }

            // Display user messages in the UI
            messageBuffer.addMessage(message.message, 'user');

            try {
                // Map permission mode to approval policy and sandbox for startSession
                const sandboxManagedByHappy = client.sandboxEnabled;
                const executionPolicy = resolveCodexExecutionPolicy(
                    message.mode.permissionMode,
                    sandboxManagedByHappy,
                );

                if (pendingProfileResolution) {
                    const resolution = pendingProfileResolution;
                    pendingProfileResolution = null;
                    await resolution;
                }
                if (pendingProfileEnv || pendingProxyViaRelay !== undefined) {
                    const desiredSignature = profileEnvSignature(
                        { ...process.env, ...(pendingProfileEnv ?? {}) },
                        pendingProxyViaRelay ?? (process.env.HAPPY_PROXY_VIA_RELAY === '1'),
                    );
                    if (desiredSignature !== appliedProfileSignature) {
                        await applyProfileEnv(pendingProfileEnv ?? {}, pendingProxyViaRelay);
                        appliedProfileSignature = desiredSignature;
                        // The provider and the proxy are read when the app-server starts; restart
                        // it so the new profile's endpoint, key and route are the ones this turn
                        // uses.
                        await client.disconnect();
                        await client.connect();
                        logger.debug('[Codex] app-server reconnected for a profile change');
                    }
                }

                // The tier keys the App offers name the plan's own models: the tier map in
                // `modelTiers.ts` (or the profile's `CODEX_MODEL_<TIER>`) gives each tier's current
                // build, the slugs `model/list` returns on a ChatGPT login. Sending the selected
                // tier is what lets a person move off a model the backend says is at capacity.
                const model = resolveCodexModel(message.mode.model);
                publishModelCatalog(message.mode.model);
                // Before the thread answers: the model this turn will actually send. The
                // `thread/settings/updated` notification that follows corrects it if Codex resolved
                // the slug differently (for example a backend-side alias).
                publishSessionModel(model);

                if (!client.hasActiveThread()) {
                    const storedThreadId = readStoredThreadId();
                    if (storedThreadId) {
                        try {
                            const resumed = await client.resumeThread({
                                threadId: storedThreadId,
                                model,
                                cwd: process.cwd(),
                                approvalPolicy: executionPolicy.approvalPolicy,
                                sandbox: executionPolicy.sandbox,
                                mcpServers,
                                developerInstructions: codexDeveloperInstructions,
                            });
                            publishSessionModel(resumed.model);
                            logger.debug('[Codex] Resumed thread', storedThreadId);
                        } catch (error) {
                            // A failed resume must not silently erase the only pointer to this
                            // conversation. The usual cause is a home mismatch — the id is valid
                            // but its rollout lives under another CODEX_HOME (a profile that did
                            // not travel with a restart) — and a new thread immediately overwrites
                            // this file. Keep the id beside it so the context is recoverable once
                            // the home is right again.
                            const reason = error instanceof Error ? error.message : String(error);
                            logger.warn(
                                `[Codex] Resume failed for ${storedThreadId} under ${process.env.CODEX_HOME ?? '(default Codex home)'}; `
                                + `starting a new thread (old id kept beside ${threadIdPath})`,
                                reason,
                            );
                            try {
                                fs.copyFileSync(threadIdPath, `${threadIdPath}.${storedThreadId}.bak`);
                            } catch (backupError) {
                                logger.debug('[Codex] Failed to keep the failed thread id', backupError);
                            }
                        }
                    }
                    if (!client.hasActiveThread()) {
                        const started = await client.startThread({
                            model,
                            cwd: process.cwd(),
                            approvalPolicy: executionPolicy.approvalPolicy,
                            sandbox: executionPolicy.sandbox,
                            mcpServers,
                            developerInstructions: codexDeveloperInstructions,
                        });
                        publishSessionModel(started.model);
                    }
                    if (client.threadId) {
                        const threadId = client.threadId;
                        storeThreadId(threadId);
                        // A link is keyed by the thread; register as soon as it is known so the
                        // bridge can name this session even before the next message.
                        bridgeAdapter?.setThread(threadId);
                        // Goals live on the thread, not in the turn stream; a resumed thread may
                        // already have one. The app-server answers the question directly.
                        if (client.supportsGoalActions()) {
                            void (async () => {
                                try {
                                    const response = await client.getGoal({ threadId });
                                    mirrorGoal(readCodexGoal(response.goal));
                                } catch (error) {
                                    logger.debug('[Codex] Could not read the thread goal', error);
                                }
                            })();
                        }
                    }
                }

                if (reviewCommand) {
                    const threadId = client.threadId;
                    if (!threadId) throw new Error('Codex has no active thread to review');
                    const response = await client.startReview({
                        threadId,
                        target: { type: 'uncommittedChanges' },
                    });
                    const turnId = typeof response.turn?.id === 'string' ? response.turn.id : undefined;
                    const finished = turnId ? waitForTurn(turnId) : Promise.resolve();
                    messageBuffer.addMessage('Review started', 'status');
                    session.sendSessionEvent({ type: 'message', message: 'Review started' });
                    await finished;
                    messageBuffer.addMessage('Review finished', 'status');
                    session.sendSessionEvent({ type: 'message', message: 'Review finished' });
                    continue;
                }

                if (skillsCommand) {
                    const response = await client.listSkills({ cwds: [process.cwd()] });
                    const skills = (response.data ?? [])
                        .flatMap((entry) => entry.skills ?? [])
                        .filter((skill) => skill.enabled !== false);
                    const message = skills.length > 0
                        ? `Skills (${skills.length}): ${skills.map((skill) => skill.name).join(', ')}`
                        : 'No skills available.';
                    messageBuffer.addMessage(message, 'status');
                    session.sendSessionEvent({ type: 'message', message });
                    continue;
                }

                if (compactCommand) {
                    const threadId = client.threadId;
                    if (!threadId) throw new Error('Codex has no active thread to compact');
                    const compacted = waitForCompacted(threadId);
                    // The app-server may answer this request only after the compact turn; waiting
                    // for the answer would hold the queue past the event that says it finished.
                    void client.compactThread({ threadId }).catch((error) => {
                        logger.debug('[Codex] /compact request failed', error);
                    });
                    messageBuffer.addMessage('Compacting conversation...', 'status');
                    await compacted;
                    messageBuffer.addMessage('Conversation compacted', 'status');
                    session.sendSessionEvent({ type: 'message', message: 'Conversation compacted' });
                    continue;
                }

                if (goalCommand) {
                    // The thread exists now; apply the local command without spending a model turn.
                    await applyGoalCommand(goalCommand);
                    continue;
                }

                const prompt = first
                    ? message.message + '\n\n' + CHANGE_TITLE_INSTRUCTION
                    : message.message;
                first = false;
                // A new turn must not inherit the previous turn's usage if the app-server does not
                // report one before its turn-end.
                lastTokenUsage = undefined;
                // A daemon restart empties the registrations that point at a route; this turn must
                // not inherit that. The app-server itself makes the request, over the process
                // environment this call re-asserts.
                reassertNetworkProxy();
                await networkProxySettled();
                // Refresh a shared Codex login before the app-server reaches its own refresh
                // window; Codex reloads the updated auth file before attempting a refresh.
                await ensureProfileCodexAuth(readProfileCodexConfig(process.env));
                if (bridgeTurn) {
                    bridgeAdapter?.turnStarted(bridgeTurn.msgId, client.threadId ?? undefined);
                }
                const result = await client.sendTurnAndWait(prompt, {
                    model,
                    approvalPolicy: executionPolicy.approvalPolicy,
                    sandbox: executionPolicy.sandbox,
                });
                if (bridgeTurn) {
                    // A turn that ended in failure is not a completed one: the bridge would
                    // otherwise keep the message `running` forever and invite a reply that the
                    // target never got to consider.
                    if (result.status === 'failed' || result.status === 'error') {
                        const detail = typeof result.error === 'string'
                            ? result.error
                            : (result.error && typeof result.error === 'object'
                                && typeof (result.error as { message?: unknown }).message === 'string'
                                    ? (result.error as { message: string }).message
                                    : 'codex turn failed');
                        bridgeAdapter?.turnFailed(bridgeTurn.msgId, detail, client.threadId ?? undefined);
                    } else {
                        bridgeAdapter?.turnCompleted(bridgeTurn.msgId, client.threadId ?? undefined);
                    }
                }
                if (result.aborted) {
                    logger.debug('[Codex] Turn aborted');
                }
            } catch (error) {
                logger.warn('Error in codex session:', error instanceof Error ? error.message : error);
                const isAbortError = error instanceof Error && error.name === 'AbortError';
                if (bridgeTurn) {
                    // An abort ends the turn like any other; anything else is a failed turn.
                    if (isAbortError) {
                        bridgeAdapter?.turnCompleted(bridgeTurn.msgId, client.threadId ?? undefined);
                    } else {
                        bridgeAdapter?.turnFailed(
                            bridgeTurn.msgId,
                            error instanceof Error ? error.message : String(error),
                            client.threadId ?? undefined,
                        );
                    }
                }

                if (isAbortError) {
                    messageBuffer.addMessage('Aborted by user', 'status');
                    session.sendSessionEvent({ type: 'message', message: 'Aborted by user' });
                    // Abort cancels the current task/inference but keeps the Codex session alive.
                    // Do not clear session state here; the next user message should continue on the
                    // existing session if possible.
                } else if (error instanceof LegacySmartProfileError) {
                    const message = `Smart Profile failed: ${error.message}`;
                    messageBuffer.addMessage(message, 'status');
                    session.sendSessionEvent({ type: 'message', message });
                } else if (error instanceof CodexAuthError) {
                    const message = `Codex login error: ${error.message}`;
                    messageBuffer.addMessage(message, 'status');
                    session.sendSessionEvent({ type: 'message', message });
                } else {
                    messageBuffer.addMessage('Process exited unexpectedly', 'status');
                    session.sendSessionEvent({ type: 'message', message: 'Process exited unexpectedly' });
                }
            } finally {
                // Reset permission handler, reasoning processor, and diff processor
                permissionHandler.reset();
                reasoningProcessor.abort();  // Use abort to properly finish any in-progress tool calls
                diffProcessor.reset();
                thinking = false;
                session.setThinking(thinking);
                emitReadyIfIdle({
                    pending,
                    queueSize: () => messageQueue.size(),
                    shouldExit,
                    sendReady,
                });
                logActiveHandles('after-turn');
            }
        }

    } finally {
        // Clean up resources when main loop exits
        logger.debug('[codex]: Final cleanup start');
        removeSessionPidFile();
        stopActivityPolling();
        clearBackgroundActivity();
        logActiveHandles('cleanup-start');

        // Cancel offline reconnection if still running
        if (reconnectionHandle) {
            logger.debug('[codex]: Cancelling offline reconnection');
            reconnectionHandle.cancel();
        }

        try {
            // Pause: set paused state and close cleanly (no sendSessionDeath)
            await session.updateMetadata((currentMetadata) => ({
                ...currentMetadata,
                lifecycleState: 'paused',
                lifecycleStateSince: Date.now(),
                expectedStatus: 'offline',
                expectedStatusSince: Date.now(),
            }));
            logger.debug('[codex]: flush begin');
            await session.flush();
            logger.debug('[codex]: flush done');
            logger.debug('[codex]: session.close begin');
            await session.close();
            logger.debug('[codex]: session.close done');
        } catch (e) {
            logger.debug('[codex]: Error while closing session', e);
        }
        logger.debug('[codex]: client.disconnect begin');
        await client.disconnect();
        logger.debug('[codex]: client.disconnect done');
        // Put back the process environment and tell the daemon this session's route is gone.
        await resetNetworkProxyPolicy();
        stopSocketClient();
        // Leave the bridge's registry before the inbound server goes away.
        await bridgeAdapter?.stop();
        // Stop Happy MCP server
        logger.debug('[codex]: happyServer.stop');
        happyServer.stop();

        // Clean up ink UI
        if (process.stdin.isTTY) {
            logger.debug('[codex]: setRawMode(false)');
            try { process.stdin.setRawMode(false); } catch { }
        }
        // Stop reading from stdin so the process can exit
        if (hasTTY) {
            logger.debug('[codex]: stdin.pause()');
            try { process.stdin.pause(); } catch { }
        }
        if (inkInstance) {
            logger.debug('[codex]: inkInstance.unmount()');
            inkInstance.unmount();
        }
        messageBuffer.clear();

        logActiveHandles('cleanup-end');
        logger.debug('[codex]: Final cleanup completed');
    }
}
