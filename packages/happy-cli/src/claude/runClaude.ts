import os from 'node:os';
import { randomUUID } from 'node:crypto';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { ApiClient } from '@/api/api';
import { readSessionKey } from '@/api/sessionKeyPersistence';
import { reconcileSubagentRecords } from '@/api/subagents';
import { logger } from '@/ui/logger';
import { loop } from '@/claude/loop';
import { AgentState, Metadata, getUserMessageText, getUserMessageFiles } from '@/api/types';
import type { UserMessage } from '@/api/types';
import { BUILD_VERSION } from '../version';
import { Credentials, readSettings, getProfileEnvironmentVariables, writeSessionPidFile, removeSessionPidFile, SandboxConfig } from '@/persistence';
import { EnhancedMode, PermissionMode, EffortLevel } from './loop';
import { MessageQueue2 } from '@/utils/MessageQueue2';
import { hashObject } from '@/utils/deterministicJson';
import { startCaffeinate, stopCaffeinate } from '@/utils/caffeinate';
import { extractSDKMetadataAsync } from '@/claude/sdk/metadataExtractor';
import { parseSpecialCommand } from '@/parsers/specialCommands';
import { getEnvironmentInfo } from '@/ui/doctor';
import { configuration } from '@/configuration';
import { createEnvelope } from '@slopus/happy-wire';
import { notifyDaemonSessionStarted, notifyDaemonSessionEnding } from '@/daemon/controlClient';
import { startUnixSocketClient, reportLanDelivery, resolveDaemonProfile } from '@/daemon/unixSocketClient';
import { initialMachineMetadata } from '@/daemon/run';
import { startHappyServer } from '@/claude/utils/startHappyServer';
import { composeMemoryInstructions, createMemoryServiceBridge, memoryInstructionsForSession, memoryScopeInputForSession } from '@/memory/tools';
import { BridgeSessionAdapter } from '@/bridge/adapter';
import { createBridgeTurnDeduper } from '@/bridge/dedupe';
import { formatBridgeTurnText } from '@/bridge/protocol';
import type { BridgeInboundTurn } from '@/bridge/types';
import { startHookServer } from '@/claude/utils/startHookServer';
import { generateHookSettingsFile, cleanupHookSettingsFile } from '@/claude/utils/generateHookSettings';
import { registerKillSessionHandler } from './registerKillSessionHandler';
import { projectPath } from '../projectPath';
import { detectWorktree, requiresDesktopFromEnv } from '../utils/createSessionMetadata';
import { resolveSessionUid } from '@/api/sessionUid';
import { startOfflineReconnection, connectionState } from '@/utils/serverConnectionErrors';
import { createOfflineSessionStub } from '@/utils/offlineSessionStub';
import { claudeLocal } from '@/claude/claudeLocal';
import { createSessionScanner } from '@/claude/utils/sessionScanner';
import { createBackoff, delay } from '@/utils/time';
import { Session } from './session';
import { applySandboxPermissionPolicy, resolveInitialClaudePermissionMode, resolveStoredSessionPermissionMode } from './utils/permissionMode';
import { claudeModelCodeForMetadata, normalizeClaudeModelForSdk } from './utils/model';
import { buildA2ATurnPromptForClaude } from '@/a2a/inbox';
import {
    createA2AInboxTurnController,
    isA2ATriggerMessage,
    pruneA2AInboxOnSessionStart,
} from '@/a2a/inboxTurnController';
import { applyProfileEnvToProcess, initialProfileIdFromEnv, initialSmartProfileIdFromEnv, mergeProfileIntoEnv } from '@/utils/profileEnv';
import { initialLegacySmartProfileId, resolveSmartProfileMetaForTurn } from '@/smartProfile/legacy';
import {
    applyNetworkProxyPolicy,
    reassertNetworkProxy,
    resetNetworkProxyPolicy,
    stripNetworkProxyKeys,
    profileEnvChanged,
} from '@/utils/networkProxy';

/** JavaScript runtime to use for spawning Claude Code */
export type JsRuntime = 'node' | 'bun'

const CLAUDE_SESSION_KEY_FILE = 'claude-session-key';

function claudeSessionKeyPath(sessionTag: string): string {
    return join(configuration.happyHomeDir, `${CLAUDE_SESSION_KEY_FILE}-${sessionTag}`);
}

function readClaudeSessionEncryptionKey(sessionTag: string, allowLegacyGlobal: boolean): Uint8Array | undefined {
    // Canonical storage is tag-keyed (`session-key-<hash>`), minted by the daemon before a spawn
    // so the App receives the same key the child encrypts with. The unkeyed global file was a
    // single-session leftover: reading it for a fresh tag made every new session reuse whichever
    // key happened to be there last. Only an explicit resume may fall back to it.
    const persisted = readSessionKey(sessionTag);
    if (persisted) {
        return persisted;
    }
    const keyPaths = [claudeSessionKeyPath(sessionTag)];
    if (allowLegacyGlobal) {
        keyPaths.push(join(configuration.happyHomeDir, CLAUDE_SESSION_KEY_FILE));
    }
    for (const keyPath of keyPaths) {
        try {
            if (!existsSync(keyPath)) continue;
            const raw = readFileSync(keyPath, 'utf8').trim();
            if (!raw) continue;
            return new Uint8Array(Buffer.from(raw, 'base64'));
        } catch (error) {
            logger.debug('[CLAUDE] Failed to read session encryption key', { keyPath, error });
        }
    }
    return undefined;
}

function writeClaudeSessionEncryptionKey(sessionTag: string, key: Uint8Array): void {
    const keyPath = claudeSessionKeyPath(sessionTag);
    try {
        writeFileSync(keyPath, Buffer.from(key).toString('base64'), 'utf8');
    } catch (error) {
        logger.debug('[CLAUDE] Failed to persist session encryption key', { keyPath, error });
    }
}

export interface StartOptions {
    model?: string
    permissionMode?: PermissionMode
    /** Claude Code effort level (low, medium, high, xhigh, max). Default: medium. */
    effort?: EffortLevel
    startingMode?: 'local' | 'remote'
    shouldStartDaemon?: boolean
    claudeEnvVars?: Record<string, string>
    claudeArgs?: string[]
    startedBy?: 'daemon' | 'terminal'
    noSandbox?: boolean
    /** Per-session sandbox config override (from daemon --sandbox-config flag). Takes priority over settings.json. */
    sandboxOverride?: SandboxConfig
    /** Explicit session tag to resume when daemon respawns this Claude process. */
    resumeSessionTag?: string
    /** Pre-wake server seq from daemon poll (fetch messages with seq > this value). */
    resumeAfterSeq?: number
    /** JavaScript runtime to use for spawning Claude Code (default: 'node') */
    jsRuntime?: JsRuntime
}

export async function runClaude(credentials: Credentials, options: StartOptions = {}): Promise<void> {
    logger.debug(`[CLAUDE] ===== CLAUDE MODE STARTING =====`);
    logger.debug(`[CLAUDE] This is the Claude agent, NOT Gemini`);
    
    const workingDirectory = process.cwd();
    const sessionTag = options.resumeSessionTag?.trim() || randomUUID();

    // Log environment info at startup
    logger.debugLargeJson('[START] Happy process started', getEnvironmentInfo());
    logger.debug(`[START] Options: startedBy=${options.startedBy}, startingMode=${options.startingMode}`);

    // Validate daemon spawn requirements - fail fast on invalid config
    if (options.startedBy === 'daemon' && options.startingMode === 'local') {
        throw new Error('Daemon-spawned sessions cannot use local/interactive mode. Use --happy-starting-mode remote or spawn sessions directly from terminal.');
    }

    // Set backend for offline warnings (before any API calls)
    connectionState.setBackend('Claude');

    // Create session service
    const api = await ApiClient.create(credentials);
    const existingEncryptionKey = readClaudeSessionEncryptionKey(sessionTag, Boolean(options.resumeSessionTag?.trim()));

    // Create a new session
    let state: AgentState = {};

    // Get machine ID from settings (should already be set up)
    const settings = await readSettings();
    let machineId = settings?.machineId
    // Priority: --no-sandbox > --sandbox-config (per-session from daemon) > settings.json
    // Mutable: user messages may change sandbox isolation at runtime without restart.
    let sandboxConfig = options.noSandbox ? undefined : (options.sandboxOverride ?? settings?.sandboxConfig);
    let sandboxEnabled = Boolean(sandboxConfig?.enabled);
    let initialPermissionMode = applySandboxPermissionPolicy(
        resolveInitialClaudePermissionMode(options.permissionMode, options.claudeArgs),
        sandboxEnabled,
    );
    const dangerouslySkipPermissions =
        initialPermissionMode === 'bypassPermissions' ||
        initialPermissionMode === 'yolo' ||
        sandboxEnabled ||
        Boolean(options.claudeArgs?.includes('--dangerously-skip-permissions'));
    if (!machineId) {
        console.error(`[START] No machine ID found in settings, which is unexpected since authAndSetupMachineIfNeeded should have created it. Please report this issue on https://github.com/slopus/happy-cli/issues`);
        process.exit(1);
    }
    logger.debug(`Using machineId: ${machineId}`);

    const worktree = detectWorktree(workingDirectory);
    /** The profile the App spawned with, so the session carries it before its first message. */
    const initialProfileId = initialProfileIdFromEnv();
    const initialSmartProfileId = initialSmartProfileIdFromEnv();
    let metadata: Metadata = {
        path: workingDirectory,
        host: os.hostname(),
        version: BUILD_VERSION,
        os: os.platform(),
        machineId: machineId,
        homeDir: os.homedir(),
        happyHomeDir: configuration.happyHomeDir,
        happyLibDir: projectPath(),
        happyToolsDir: resolve(projectPath(), 'tools', 'unpacked'),
        startedFromDaemon: options.startedBy === 'daemon',
        hostPid: process.pid,
        sessionTag,
        sessionUid: resolveSessionUid(sessionTag),
        startedBy: options.startedBy || 'terminal',
        // Initialize lifecycle state
        lifecycleState: 'running',
        lifecycleStateSince: Date.now(),
        expectedStatus: 'online',
        expectedStatusSince: Date.now(),
        flavor: 'claude',
        sandbox: sandboxConfig?.enabled ? sandboxConfig : null,
        dangerouslySkipPermissions,
        requiresDesktop: requiresDesktopFromEnv(),
        ...(initialProfileId ? { profileId: initialProfileId } : {}),
        ...(initialSmartProfileId ? { currentSmartProfileId: initialSmartProfileId } : {}),
        ...(worktree ? {
            projectPath: worktree.projectPath,
            branchName: worktree.branchName,
            isWorktree: worktree.isWorktree,
        } : {}),
    };

    // The server's answer is asked for immediately but not always waited on. What this process
    // needs from it splits in two: its own identity (tag, site, key) is local, and the
    // server-assigned id plus the stored metadata/agentState were saved the last time it answered.
    // Only the seq cursor -- where "now" is -- is the server's alone. So a tag that has been
    // through the server before starts at once from that record, and the daemon hello (hence the
    // LAN channel) does not sit behind one slow HTTP call; ApiSessionClient holds server ingest
    // until the real answer lands, and the LAN path and outbox never needed it.
    const serverAnswer = api.getOrCreateSession({ tag: sessionTag, site: machineId, metadata, state, existingEncryptionKey });
    const cachedSession = api.loadCachedSession({ tag: sessionTag, site: machineId, metadata, existingEncryptionKey });

    /**
     * Whether this process may exist before the server names it.
     *
     * The daemon sets `HAPPY_LOCAL_FIRST=1` in a child's environment only when its build can
     * accept a session with no server id (uid wire address, local roster row, LAN key/metadata).
     * An older daemon leaves it unset, and this process keeps the server-first startup it has
     * always had; a new CLI against an old daemon therefore stays compatible.
     */
    const localFirstSupported = options.startedBy === 'daemon' && process.env.HAPPY_LOCAL_FIRST === '1';

    // When started by the daemon, the machine is already registered — skip the redundant call.
    // Machine registration and session creation are independent, so they run together.
    const machineRegistration = options.startedBy === 'daemon'
        ? Promise.resolve(null)
        : api.getOrCreateMachine({ machineId, metadata: initialMachineMetadata });

    let response: Awaited<typeof serverAnswer>;
    let localFirstStart = false;
    if (cachedSession) {
        logger.debug(`[START] Starting from cached session binding ${cachedSession.id}; server answer pending`);
        response = cachedSession;
        machineRegistration.catch((error: unknown) => logger.debug('[START] Machine registration failed:', error));
        serverAnswer.catch(() => {});
    } else if (localFirstSupported) {
        // The daemon has already minted the tag/uid and the create transaction is durable. Start
        // from the local identity instead of waiting for a server round trip; the daemon's own
        // server sink replays create/messages later. The background answer only settles the
        // server id/seq for a process that later adopts it.
        const localSession = api.loadLocalSession({
            tag: sessionTag,
            site: machineId,
            metadata,
            state,
            existingEncryptionKey,
        });
        response = localSession;
        localFirstStart = true;
        machineRegistration.catch((error: unknown) => logger.debug('[START] Machine registration failed:', error));
        serverAnswer.catch((error: unknown) => {
            logger.debug('[START] Server create still pending for the local-first session:', error);
        });
    } else {
        [, response] = await Promise.all([machineRegistration, serverAnswer]);
    }

    // The server was unreachable at startup. What to do about it depends on who is driving
    // this session, and the two cases are disjoint: a daemon-spawned session is rejected above
    // if it asks for local mode, so local mode means "someone is at the terminal".
    if (!response) {
        if ((options.startingMode ?? 'local') === 'local') {
            // Terminal session: run Claude locally so the person in front of it keeps working,
            // and mirror the transcript up once the server returns. The App never drives this
            // mode, so it keeps the behaviour it always had.
            let offlineSessionId: string | null = null;

            const reconnection = startOfflineReconnection({
                serverUrl: configuration.serverUrl,
                onReconnected: async () => {
                    // Same tag as the attempt that failed, not a fresh one: the tag keys the session
                    // on the server and buckets the local log, outbox and encryption key. A new one
                    // would surface this work as a second session and split the history in two.
                    // The key follows the tag -- `resolveSessionEncryption` re-reads the one persisted
                    // before the failed attempt -- so nothing else needs carrying over.
                    const resp = await api.getOrCreateSession({ tag: sessionTag, site: machineId, metadata, state });
                    if (!resp) throw new Error('Server unavailable');
                    const session = api.sessionSyncClient(resp);
                    const scanner = await createSessionScanner({
                        sessionId: null,
                        workingDirectory,
                        onMessage: (msg) => session.sendClaudeSessionMessage(msg)
                    });
                    if (offlineSessionId) scanner.onNewSession(offlineSessionId);
                    return { session, scanner };
                },
                onNotify: console.log,
                onCleanup: () => {
                    // Scanner cleanup handled automatically when process exits
                }
            });

            try {
                await claudeLocal({
                    path: workingDirectory,
                    sessionId: null,
                    onSessionFound: (id) => { offlineSessionId = id; },
                    onThinkingChange: () => {},
                    abort: new AbortController().signal,
                    claudeEnvVars: options.claudeEnvVars,
                    claudeArgs: options.claudeArgs,
                    mcpServers: {},
                    allowedTools: [],
                    sandboxConfig,
                });
            } finally {
                reconnection.cancel();
                stopCaffeinate();
            }
            process.exit(0);
        }

        // Remote session: hold here and keep retrying rather than falling back to running Claude
        // locally. A local run drives the Claude Code CLI in its own execution mode, which never
        // hands back to the SDK, so a server hiccup would pin this session to a mode the App
        // cannot use -- and any failure in it takes the whole process down, dropping the session
        // entirely. Waiting sends no session events and keeps the process alive; the moment the
        // server answers this continues into an ordinary remote session, and the next user
        // message starts a turn through the SDK as usual.
        //
        // Retrying is deliberately unlimited: the alternative to a long wait here is not a
        // working session, it is no session. A daemon-initiated stop still terminates the process.
        logger.debug('[START] Server unreachable at startup; waiting for it instead of running Claude locally');
        const acquireSession = createBackoff({
            minDelay: 5_000,
            maxDelay: 60_000,
            maxFailureCount: 10,
            onError: (error, failures) => logger.debug(`[START] Still cannot reach the server (attempt ${failures}):`, error),
        });
        response = await acquireSession(async () => {
            // Same tag as the attempt that failed: it keys the session on the server and
            // buckets the local log, outbox and encryption key, so a new one would surface
            // this work as a second session. The key follows the tag -- resolveSessionEncryption
            // re-reads the one persisted before the failed attempt -- so nothing else carries over.
            const resp = await api.getOrCreateSession({ tag: sessionTag, site: machineId, metadata, state, existingEncryptionKey });
            if (!resp) throw new Error('Server unreachable');
            return resp;
        });
    }

    logger.debug(`Session created: ${response.id}`);
    writeClaudeSessionEncryptionKey(sessionTag, response.encryptionKey);
    const restoredPermissionMode = resolveStoredSessionPermissionMode(
        response.metadata?.currentOperatingModeCode,
        initialPermissionMode,
        sandboxEnabled,
    );
    if (restoredPermissionMode !== undefined) {
        initialPermissionMode = restoredPermissionMode;
        logger.debug(
            `[START] Restored permission mode from session metadata `
            + `(stored=${response.metadata?.currentOperatingModeCode ?? 'none'}, effective=${initialPermissionMode})`,
        );
    }
    const initialClaudeSessionId = response.metadata?.claudeSessionId ?? null;
    if (initialClaudeSessionId) {
        logger.debug(`[START] Restoring Claude session ID from metadata: ${initialClaudeSessionId}`);
    }

    // The daemon needs the names this process currently holds, not only the address it uses:
    // a local-first process reports under its uid and has no server id until the daemon's
    // server sink learns one. The webhook/hello carries both so adoption never erases a name.
    const reportIdentity: {
        sessionTag: string;
        sessionUid?: string;
        serverSessionId?: string;
        localFirst?: boolean;
        adopted?: boolean;
    } = {
        sessionTag,
        ...(response.sessionUid !== undefined ? { sessionUid: response.sessionUid } : {}),
        ...(response.serverSessionId !== undefined ? { serverSessionId: response.serverSessionId } : {}),
        // Explicit even when false: the daemon must be able to tell a server-first process from
        // an older report that omitted the field, and inferring ownership from the existence of a
        // uid made every session daemon-owned.
        localFirst: response.localFirst === true,
    };

    // Report to daemon on startup and every 60s so daemon re-discovers sessions after restart
    const reportToDaemon = () => {
        notifyDaemonSessionStarted(response.id, metadata, reportIdentity).then((result) => {
            if (result?.error) logger.debug(`[START] Daemon report failed:`, result.error);
        }).catch((err) => logger.debug('[START] Daemon report error:', err));
    };
    reportToDaemon();
    setInterval(reportToDaemon, 60_000);

    // Connect to daemon's Unix socket for real-time IPC (registration + heartbeat).
    // Falls back to HTTP webhook (above) when socket is unavailable.
    const stopSocketClient = startUnixSocketClient({
        sessionId: response.id,
        pid: process.pid,
        sessionTag,
        metadata,
        ...(response.sessionUid !== undefined ? { sessionUid: response.sessionUid } : {}),
        ...(response.serverSessionId !== undefined ? { serverSessionId: response.serverSessionId } : {}),
        localFirst: response.localFirst === true,
    }, reportToDaemon, (payload) => {
        // A message the App sent over the LAN, routed exactly as a server-delivered one so the
        // session is unaware of the channel. Nothing here relays it to the server: the CLI's own
        // outgoing path does that, which is what keeps the two channels in agreement without the
        // App writing to both.
        //
        // Safe to reference `session` below even though it is declared after this registration:
        // the two are separated only by synchronous code, and node runs this block to completion
        // before it can service a socket message.
        const delivered = session.deliverLanUserMessage(payload);
        logger.debug(`[START] LAN user message ${delivered ? 'routed' : 'rejected (did not decrypt)'}`);
        // Report the outcome either way. A rejection is the one case the App cannot otherwise
        // learn about, and it must not be left showing a message as sent.
        reportLanDelivery(payload.localId, delivered);
    }, (rpc) => {
        // The same handlers the server's rpc-call reaches, reached from the daemon instead. Nothing
        // is answered back over this path on purpose: abort and permission have no verdict the App
        // reads, so the daemon's acceptance is the whole of what it needs.
        // Prefixed here rather than by the sender: the prefix is the session's own id, and the
        // daemon is not the party that owns it.
        return session.rpcHandlerManager.handleRequest({
            method: `${session.sessionId}:${rpc.method}`,
            params: rpc.params ?? '',
        });
    }, () => session.getPresence());
    // Cleanup socket on graceful exit
    process.on('beforeExit', () => stopSocketClient());
    process.on('exit', () => stopSocketClient());

    // Extract SDK metadata in background and update session when ready.
    // The callback fires asynchronously after extractSDKMetadata completes, so `session`
    // (declared below) is already initialized by the time this runs.
    extractSDKMetadataAsync((sdkMetadata) => {
        logger.debug('[start] SDK metadata extracted, updating session:', sdkMetadata);
        session.updateMetadata((currentMetadata) => ({
            ...currentMetadata,
            tools: sdkMetadata.tools,
            slashCommands: sdkMetadata.slashCommands,
        })).then(() => {
            logger.debug('[start] Session metadata updated with SDK capabilities');
        }).catch((err: unknown) => {
            logger.debug('[start] Failed to update session metadata:', err);
        });
    });

    // Create realtime session. A local-first start uses the durable offline client: it has the
    // same Claude message mapping, RPC handlers, LAN delivery and tag log/outbox as the real
    // client, but no server socket to block on. The daemon's server sink replays create/messages
    // while this process keeps working; adopting the server id in-process is a later refinement.
    const sessionClientOpts = options.resumeAfterSeq !== undefined
        ? { initialLastSeq: options.resumeAfterSeq }
        : undefined;
    let session = localFirstStart
        ? createOfflineSessionStub({
            tag: sessionTag,
            sessionUid: response.sessionUid ?? response.id,
            site: machineId,
            metadata: response.metadata,
            agentState: response.agentState,
            encryptionKey: response.encryptionKey,
            encryptionVariant: response.encryptionVariant,
        })
        : api.sessionSyncClient(response, true, {
            ...sessionClientOpts,
            serverCursorPending: cachedSession !== null,
        });
    writeSessionPidFile(session.sessionId);

    if (cachedSession) {
        // Settle the one thing the cache could not supply. Retried without limit for the same
        // reason the cold-start wait is: giving up leaves the session alive but deaf to the App.
        void (async () => {
            let fresh = await serverAnswer.catch((error: unknown) => {
                logger.debug('[START] Server session create failed:', error);
                return null;
            });
            for (let wait = 5_000; !fresh; wait = Math.min(wait * 2, 60_000)) {
                await delay(wait);
                fresh = await api.getOrCreateSession({ tag: sessionTag, site: machineId, metadata, state, existingEncryptionKey })
                    .catch((error: unknown) => {
                        logger.debug('[START] Still cannot reach the server for the session cursor:', error);
                        return null;
                    });
            }
            if (!session.resolveServerSession(fresh)) {
                // The binding was written back by that call, so the next start is correct; this
                // process is addressed to an id the server no longer recognises.
                logger.warn('[START] Cached session id is not the server\'s; exiting so the next start rebinds');
                process.exit(1);
            }
        })();
    }

    // Announce that this session can be served over the LAN. Declared here rather than inferred by
    // the client from a version: a client has to know before it picks a channel, and it cannot ask
    // over the LAN without already being on it. agentState travels by the server, so it arrives in
    // time. A session started from an older build never declares it, and stays on the server.
    session.updateAgentState((state) => ({ ...state, lanSocket: true }));

    // Resume ignores new metadata (server returns stored). Explicitly sync sandbox
    // so restart-with-sandbox correctly updates the session's isolation level.
    if (sandboxConfig?.enabled) {
        session.updateMetadata((current) => ({ ...current, sandbox: sandboxConfig }))
            .catch((err: unknown) => logger.debug('[START] Failed to sync sandbox to session metadata:', err));
    }

    let handleUserMessage: ((message: UserMessage) => Promise<void>) | null = null;
    let isA2AInboxTurnActiveFn: () => boolean = () => false;
    let describeInboxMcpScopeFn: () => string = () => 'empty';
    /** The session's side of the Claude ↔ Codex bridge; created once the MCP URL is known. */
    let bridgeAdapter: BridgeSessionAdapter | null = null;
    /** Ready once the queue and the mode resolver exist; a turn before that is refused. */
    const bridgeTurns = createBridgeTurnDeduper();
    let enqueueBridgeTurn: ((turn: BridgeInboundTurn) => boolean) | null = null;

    // Start Happy MCP server
    const happyServer = await startHappyServer(() => session, {
        useDaemonA2ARoute: options.startedBy === 'daemon',
        onA2aMessage: (message) => handleUserMessage?.(message),
        isA2AInboxTurnActive: () => isA2AInboxTurnActiveFn(),
        describeInboxMcpScope: () => describeInboxMcpScopeFn(),
        workspacePath: workingDirectory,
        memory: createMemoryServiceBridge(() => memoryScopeInputForSession({
            sessionUid: metadata.sessionUid,
            sessionTag,
            workspacePath: workingDirectory,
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
                if (!enqueueBridgeTurn) {
                    throw new Error('bridge turn received before the session was ready');
                }
                return { accepted: true, queued: enqueueBridgeTurn(turn) };
            },
        },
    });
    bridgeAdapter = new BridgeSessionAdapter({
        peerId: sessionTag,
        agent: 'claude',
        inboundUrl: happyServer.url,
        directory: workingDirectory,
    });
    bridgeAdapter.start();
    logger.debug(`[START] Happy MCP server started at ${happyServer.url}`);

    // Variable to track current session instance (updated via onSessionReady callback)
    // Used by hook server to notify Session when Claude changes session ID
    let currentSession: Session | null = null;

    // Start Hook server for receiving Claude session notifications
    const hookServer = await startHookServer({
        onSessionHook: (sessionId, data) => {
            logger.debug(`[START] Session hook received: ${sessionId}`, data);

            // Update session ID in the Session instance
            if (currentSession) {
                const previousSessionId = currentSession.sessionId;
                if (previousSessionId !== sessionId) {
                    logger.debug(`[START] Claude session ID changed: ${previousSessionId} -> ${sessionId}`);
                    currentSession.onSessionFound(sessionId);
                }
            }
        }
    });
    logger.debug(`[START] Hook server started on port ${hookServer.port}`);

    // Generate hook settings file for Claude
    const hookSettingsPath = generateHookSettingsFile(hookServer.port, options.jsRuntime);
    logger.debug(`[START] Generated hook settings file: ${hookSettingsPath}`);

    // Print log file path
    const logPath = logger.logFilePath;
    logger.infoDeveloper(`Session: ${response.id}`);
    logger.infoDeveloper(`Logs: ${logPath}`);

    // Set initial agent state
    session.updateAgentState((currentState) => ({
        ...currentState,
        controlledByUser: options.startingMode !== 'remote'
    }));

    // Start caffeinate to prevent sleep on macOS
    const caffeinateStarted = startCaffeinate();
    if (caffeinateStarted) {
        logger.infoDeveloper('Sleep prevention enabled (macOS)');
    }

    // Import MessageQueue2 and create message queue
    const messageQueue = new MessageQueue2<EnhancedMode>(mode => hashObject({
        isPlan: mode.permissionMode === 'plan',
        model: mode.model,
        fallbackModel: mode.fallbackModel,
        effort: mode.effort,
        customSystemPrompt: mode.customSystemPrompt,
        appendSystemPrompt: mode.appendSystemPrompt,
        allowedTools: mode.allowedTools,
        disallowedTools: mode.disallowedTools,
        sandboxIsolation: mode.sandboxIsolation,
    }));
    // The queue depth is the authoritative pending count: the App may not have every queued
    // prompt in its loaded window, and a control turn is not a visible bubble at all.
    messageQueue.setOnSizeChange((size) => session.sendSessionEvent({ type: 'queue', size }));
    // A restarted session starts with no queue; publish that explicitly so a reader does not
    // keep showing the depth cached from the previous process.
    session.sendSessionEvent({ type: 'queue', size: 0 });
    // The process is up and can accept work before it has a turn to report. This is the durable
    // signal that closes any turn a previous process left open and tells every reader the
    // session is ready again.
    session.sendSessionEvent({ type: 'ready' });
    // A resumed session keeps the metadata row it was created with, including the version that
    // first ran it. Readers compare that field with the daemon's build to decide whether this
    // session needs a restart, so a replaced process has to publish what it is actually running.
    void session.updateMetadata((metadata) => metadata.version === BUILD_VERSION
        ? metadata
        : { ...metadata, version: BUILD_VERSION })
        .catch((error) => logger.debug('[START] Failed to update session version', error));
    // A new process does not own the old process's background work. Leaving those entries in
    // agentState made clients draw a finished command (a push, for example) as running forever.
    // Background commands from the previous process are gone, but sub-agent records are history
    // the App keeps; only the ones that were still running become interrupted.
    session.updateAgentState((state) => ({
        ...state,
        backgroundTasks: [],
        subagents: reconcileSubagentRecords(state.subagents),
    }));

    // Forward messages to the queue
    // Permission modes: Use the unified 7-mode type, mapping happens at SDK boundary in claudeRemote.ts
    let currentPermissionMode: PermissionMode | undefined = initialPermissionMode;
    let currentModel = normalizeClaudeModelForSdk(options.model); // Track current model state
    let currentFallbackModel: string | undefined = undefined; // Track current fallback model
    let currentEffort: EffortLevel = options.effort ?? 'medium';
    let currentCustomSystemPrompt: string | undefined = undefined; // Track current custom system prompt
    const memoryInstructions = memoryInstructionsForSession({
        sessionUid: metadata.sessionUid,
        sessionTag,
        workspacePath: workingDirectory,
        projectPath: metadata.projectPath,
        branchName: metadata.branchName,
        isWorktree: metadata.isWorktree,
        machineId: metadata.machineId,
        host: metadata.host,
    });
    let currentAppendSystemPrompt: string | undefined = composeMemoryInstructions(undefined, memoryInstructions); // Track current append system prompt
    let currentAllowedTools: string[] | undefined = undefined; // Track current allowed tools
    let currentDisallowedTools: string[] | undefined = undefined; // Track current disallowed tools
    let currentProfileId: string | null | undefined = initialProfileId; // Track current env profile id for change detection
    let currentSmartProfileId: string | null = initialLegacySmartProfileId();
    /** The profile's relay/direct choice last applied; null until a message states one. */
    let currentViaRelay: boolean | null = null;
    const spawnClaudeEnvVars: Record<string, string> = (() => {
        const explicit = options.claudeEnvVars;
        if (explicit && Object.keys(explicit).length > 0) return { ...explicit };
        // Fallback: capture profile-managed keys from process.env at startup
        const fromEnv: Record<string, string> = {};
        for (const [key, value] of Object.entries(process.env)) {
            if (value !== undefined && (key.startsWith('ANTHROPIC_') || key.startsWith('CLAUDE_CODE_'))) {
                fromEnv[key] = value;
            }
        }
        // The profile's own variables, by the names the daemon recorded: the spawn environment
        // carries them, and the baseline has to include them or the first message reads their
        // arrival as a change.
        for (const key of (process.env.HAPPY_PROFILE_ENV_KEYS ?? '').split(',')) {
            const name = key.trim();
            const value = name ? process.env[name] : undefined;
            if (name && value !== undefined) fromEnv[name] = value;
        }
        return fromEnv;
    })();
    // The baseline a cleared profile returns to, and the record every SDK process inherits. The
    // profile's SOCKS5 entries are resolved here: a daemon-spawned session gets one loopback proxy
    // URL in their place, and no session gets the hop address itself.
    const daemonClaudeEnvVars: Record<string, string> =
        applyNetworkProxyPolicy(spawnClaudeEnvVars, { label: session.sessionId }).env;
    let currentClaudeEnvVars: Record<string, string> = { ...daemonClaudeEnvVars };
    const claudeTurnActiveRef = { current: false };
    const currentEnhancedMode = (): EnhancedMode => ({
        permissionMode: currentPermissionMode || 'default',
        model: currentModel,
        fallbackModel: currentFallbackModel,
        effort: currentEffort,
        customSystemPrompt: currentCustomSystemPrompt,
        appendSystemPrompt: currentAppendSystemPrompt,
        allowedTools: currentAllowedTools,
        disallowedTools: currentDisallowedTools,
        sandboxIsolation: sandboxEnabled ? (sandboxConfig?.sessionIsolation ?? 'workspace') : 'off',
    });

    /**
     * Queues one bridge turn as its own turn, under the session's current mode.
     *
     * The launcher reports its start and end — that is where a queued message becomes SDK input
     * and where the SDK reports the result — so the queue item carries the turn for it to read.
     */
    enqueueBridgeTurn = (turn) => {
        if (!bridgeTurns.isNew(turn.msgId)) {
            logger.debug(`[Claude] Bridge turn ${turn.msgId} already queued; duplicate ignored`);
            return false;
        }
        messageQueue.pushIsolated(formatBridgeTurnText(turn), currentEnhancedMode(), { bridgeTurn: turn });
        logger.debug(`[Claude] Bridge turn queued: ${turn.msgId} from ${turn.from.agent}`);
        return true;
    };
    const a2aInbox = createA2AInboxTurnController({
        logTag: 'claude',
        messageQueue,
        session,
        getMode: () => {
            const mode = currentEnhancedMode();
            if (mode.model) return mode;
            // currentModel not yet set (e.g., inbox fires before the first user
            // message arrives). Fall back to session metadata currentModelCode
            // (persisted from the last turn) so inbox turns use the same model
            // the session was already running rather than the profile's
            // ANTHROPIC_MODEL default.
            const persistedModel = normalizeClaudeModelForSdk(session.getMetadata()?.currentModelCode);
            return persistedModel ? { ...mode, model: persistedModel } : mode;
        },
        isAgentTurnActive: () => claudeTurnActiveRef.current,
        workspacePath: workingDirectory,
        sessionId: session.sessionId,
        buildTurnPrompt: buildA2ATurnPromptForClaude,
        scheduleCompactTurn: (mode) => messageQueue.pushIsolatedPriority('', mode, undefined, 2),
    });
    isA2AInboxTurnActiveFn = a2aInbox.isInboxMcpAllowed;
    describeInboxMcpScopeFn = a2aInbox.describeInboxMcpScope;
    pruneA2AInboxOnSessionStart('claude', workingDirectory, session.sessionId, options.startedBy === 'daemon');
    a2aInbox.peekInbox();


    handleUserMessage = async (message) => {

        // Resolve permission mode from meta - pass through as-is, mapping happens at SDK boundary
        let messagePermissionMode: PermissionMode | undefined = currentPermissionMode;
        if (message.meta?.permissionMode) {
            messagePermissionMode = applySandboxPermissionPolicy(message.meta.permissionMode, sandboxEnabled);
            currentPermissionMode = messagePermissionMode;
            logger.debug(`[loop] Permission mode updated from user message to: ${currentPermissionMode}`);
            currentSession?.syncPermissionMode?.(currentPermissionMode || 'default');
        } else {
            logger.debug(`[loop] User message received with no permission mode override, using current: ${currentPermissionMode}`);
        }

        // Resolve model - use message.meta.model if provided, otherwise use current model
        let messageModel = currentModel;
        if (message.meta?.hasOwnProperty('model')) {
            messageModel = normalizeClaudeModelForSdk(message.meta.model);
            currentModel = messageModel;
            logger.debug(`[loop] Model updated from user message: ${messageModel || 'reset to default'}`);
        } else {
            logger.debug(`[loop] User message received with no model override, using current: ${currentModel || 'default'}`);
        }

        // Resolve sandbox isolation — runtime switchable like model/permission mode, no restart needed.
        let messageSandboxIsolation: string | undefined;
        let sandboxIsolationChanged = false;
        if (message.meta !== undefined && Object.prototype.hasOwnProperty.call(message.meta, 'sandboxIsolation')) {
            messageSandboxIsolation = message.meta.sandboxIsolation as string;
            if (messageSandboxIsolation === 'off') {
                sandboxEnabled = false;
                sandboxConfig = undefined;
            } else {
                sandboxEnabled = true;
                sandboxConfig = {
                    enabled: true,
                    sessionIsolation: (messageSandboxIsolation as 'strict' | 'workspace' | 'custom') || 'workspace',
                    workspaceRoot: sandboxConfig?.workspaceRoot,
                    customWritePaths: sandboxConfig?.customWritePaths ?? [],
                    denyReadPaths: sandboxConfig?.denyReadPaths ?? ['~/.ssh', '~/.aws', '~/.gnupg'],
                    extraWritePaths: sandboxConfig?.extraWritePaths ?? ['/tmp'],
                    denyWritePaths: sandboxConfig?.denyWritePaths ?? ['.env'],
                    networkMode: sandboxConfig?.networkMode ?? 'allowed',
                    allowedDomains: sandboxConfig?.allowedDomains ?? [],
                    deniedDomains: sandboxConfig?.deniedDomains ?? [],
                    allowLocalBinding: sandboxConfig?.allowLocalBinding ?? true,
                };
            }
            sandboxIsolationChanged = true;
            logger.debug(`[loop] Sandbox isolation updated from user message: ${messageSandboxIsolation} (enabled=${sandboxEnabled})`);
            if (currentSession) {
                currentSession.sandboxConfig = sandboxConfig;
            }
            // Update local metadata and notify daemon so restart preserves the new sandbox.
            metadata.sandbox = sandboxConfig?.enabled ? sandboxConfig : null;
            notifyDaemonSessionStarted(session.sessionId, metadata).catch(() => {});
        }

        // Resolve custom system prompt - use message.meta.customSystemPrompt if provided, otherwise use current
        let messageCustomSystemPrompt = currentCustomSystemPrompt;
        if (message.meta?.hasOwnProperty('customSystemPrompt')) {
            messageCustomSystemPrompt = message.meta.customSystemPrompt || undefined; // null becomes undefined
            currentCustomSystemPrompt = messageCustomSystemPrompt;
            logger.debug(`[loop] Custom system prompt updated from user message: ${messageCustomSystemPrompt ? 'set' : 'reset to none'}`);
        } else {
            logger.debug(`[loop] User message received with no custom system prompt override, using current: ${currentCustomSystemPrompt ? 'set' : 'none'}`);
        }

        // Resolve fallback model - use message.meta.fallbackModel if provided, otherwise use current fallback model
        let messageFallbackModel = currentFallbackModel;
        if (message.meta?.hasOwnProperty('fallbackModel')) {
            messageFallbackModel = normalizeClaudeModelForSdk(message.meta.fallbackModel);
            currentFallbackModel = messageFallbackModel;
            logger.debug(`[loop] Fallback model updated from user message: ${messageFallbackModel || 'reset to none'}`);
        } else {
            logger.debug(`[loop] User message received with no fallback model override, using current: ${currentFallbackModel || 'none'}`);
        }

        // Resolve effort - use message.meta.effort if provided, otherwise use current effort
        let messageEffort: EffortLevel = currentEffort;
        if (message.meta?.hasOwnProperty('effort')) {
            const candidates: EffortLevel[] = ['low', 'medium', 'high', 'xhigh', 'max'];
            const candidate = message.meta.effort as string;
            if (candidates.includes(candidate as EffortLevel)) {
                messageEffort = candidate as EffortLevel;
                // Only a different level needs a new process: the flag is fixed at spawn, but a
                // message repeating the current one must not cost the conversation its process.
                if (messageEffort !== currentEffort) {
                    currentEffort = messageEffort;
                    if (currentSession) {
                        currentSession.claudeEnvVarsGeneration++;
                    }
                    logger.debug(`[loop] Effort updated from user message to: ${messageEffort}`);
                }
            } else {
                logger.debug(`[loop] Ignoring unknown effort from user message: ${candidate}`);
            }
        } else {
            logger.debug(`[loop] User message received with no effort override, using current: ${currentEffort}`);
        }

        // Resolve append system prompt - use message.meta.appendSystemPrompt if provided, otherwise use current
        let messageAppendSystemPrompt = currentAppendSystemPrompt;
        if (message.meta?.hasOwnProperty('appendSystemPrompt')) {
            const baseAppendSystemPrompt = message.meta.appendSystemPrompt || undefined; // null becomes undefined
            messageAppendSystemPrompt = composeMemoryInstructions(baseAppendSystemPrompt, memoryInstructions);
            currentAppendSystemPrompt = messageAppendSystemPrompt;
            logger.debug(`[loop] Append system prompt updated from user message: ${messageAppendSystemPrompt ? 'set' : 'reset to none'}`);
        } else {
            logger.debug(`[loop] User message received with no append system prompt override, using current: ${currentAppendSystemPrompt ? 'set' : 'none'}`);
        }

        // Resolve allowed tools - use message.meta.allowedTools if provided, otherwise use current
        let messageAllowedTools = currentAllowedTools;
        if (message.meta?.hasOwnProperty('allowedTools')) {
            messageAllowedTools = message.meta.allowedTools || undefined; // null becomes undefined
            currentAllowedTools = messageAllowedTools;
            logger.debug(`[loop] Allowed tools updated from user message: ${messageAllowedTools ? messageAllowedTools.join(', ') : 'reset to none'}`);
        } else {
            logger.debug(`[loop] User message received with no allowed tools override, using current: ${currentAllowedTools ? currentAllowedTools.join(', ') : 'none'}`);
        }

        // Resolve disallowed tools - use message.meta.disallowedTools if provided, otherwise use current
        let messageDisallowedTools = currentDisallowedTools;
        if (message.meta?.hasOwnProperty('disallowedTools')) {
            messageDisallowedTools = message.meta.disallowedTools || undefined; // null becomes undefined
            currentDisallowedTools = messageDisallowedTools;
            logger.debug(`[loop] Disallowed tools updated from user message: ${messageDisallowedTools ? messageDisallowedTools.join(', ') : 'reset to none'}`);
        } else {
            logger.debug(`[loop] User message received with no disallowed tools override, using current: ${currentDisallowedTools ? currentDisallowedTools.join(', ') : 'none'}`);
        }

        // Smart Profile groups: resolve the concrete member for this turn before the existing
        // concrete-profile logic runs. The resolved selection patches profileId/environmentVariables
        // into the message meta, so the rest of this handler stays the single env switcher.
        let smartProfileChanged = false;
        let resolvedSmartProfileId: string | null = null;
        if (message.meta !== undefined) {
            try {
                const smartResolution = await resolveSmartProfileMetaForTurn({
                    meta: message.meta as Record<string, unknown>,
                    harness: 'claude',
                    tier: typeof message.meta.model === 'string'
                        ? message.meta.model
                        : (currentModel ?? null),
                    currentProfileId: currentProfileId ?? null,
                });
                if (smartResolution.handled) {
                    if (smartResolution.smartProfileId) {
                        message.meta = smartResolution.meta as UserMessage['meta'];
                        resolvedSmartProfileId = smartResolution.selection.profile.id;
                        if (currentSmartProfileId !== smartResolution.smartProfileId) {
                            currentSmartProfileId = smartResolution.smartProfileId;
                            smartProfileChanged = true;
                        }
                    } else if (currentSmartProfileId !== null) {
                        currentSmartProfileId = null;
                        smartProfileChanged = true;
                    }
                } else if (currentSmartProfileId !== null
                    && Object.prototype.hasOwnProperty.call(message.meta, 'profileId')) {
                    // An old client only knows the concrete projection. Repeating it keeps the
                    // group; naming another account (or clearing) fixes that profile and exits.
                    const explicitProfileId = (message.meta as { profileId?: string | null }).profileId ?? null;
                    if (explicitProfileId !== currentProfileId) {
                        currentSmartProfileId = null;
                        smartProfileChanged = true;
                    }
                }
            } catch (error) {
                const detail = error instanceof Error ? error.message : String(error);
                logger.debug(`[loop] Smart Profile resolution failed: ${detail}`);
                session.sendSessionEvent({ type: 'message', message: `Smart Profile failed: ${detail}` });
                session.sendSessionEvent({ type: 'ready' });
                return;
            }
        }
        if (smartProfileChanged) {
            metadata.currentSmartProfileId = currentSmartProfileId;
            if (currentSmartProfileId) process.env.HAPPY_INITIAL_SMART_PROFILE_ID = currentSmartProfileId;
            else delete process.env.HAPPY_INITIAL_SMART_PROFILE_ID;
            session.updateMetadata((m) => ({ ...m, currentSmartProfileId: currentSmartProfileId ?? null }))
                .catch((err) => logger.debug('[loop] Failed to persist currentSmartProfileId', err));
        }

        // Profile env: apply when profileId or environmentVariables change.
        // Missing meta.profileId means "no override, keep current"; explicit null means "clear".
        // Uses pre-resolved environmentVariables from the App meta; falls back to local
        // settings lookup if environmentVariables is absent (backward compat).
        const profileIdProvided =
            message.meta !== undefined && Object.prototype.hasOwnProperty.call(message.meta, 'profileId');
        if (profileIdProvided) {
            const meta = message.meta!;
            const messageProfileId = meta.profileId ?? null;
            let messageEnv = meta.environmentVariables;
            let messageEnvFromVault = false;
            // profileId is the primary input; the vault is authoritative unless the App explicitly
            // sent the env fallback because its vault could not answer (or an old caller carries
            // env only).
            if (messageProfileId && meta.profileEnvFallback !== true) {
                const resolved = await resolveDaemonProfile(messageProfileId);
                if (resolved) {
                    messageEnv = resolved.environmentVariables;
                    messageEnvFromVault = true;
                    if (meta.proxyViaRelay === undefined && resolved.proxyViaRelay !== undefined) {
                        meta.proxyViaRelay = resolved.proxyViaRelay;
                    }
                }
            }
            // Absent means the App did not state a choice; null must not be read as "direct".
            const messageViaRelay =
                typeof meta.proxyViaRelay === 'boolean' ? meta.proxyViaRelay : null;
            const viaRelayChanged = messageViaRelay !== null && messageViaRelay !== currentViaRelay;

            // Detect env change even when profileId is the same (user edited env vars for the active profile).
            let envChanged = false;
            if (messageProfileId === currentProfileId && messageEnv && Object.keys(messageEnv).length > 0) {
                // Compute what the merged env WOULD be and compare against current.
                const candidateClaudeEnv = mergeProfileIntoEnv(
                    currentClaudeEnvVars,
                    messageEnv,
                    process.env,
                );
                // Proxy keys are compared out: they are replaced before the agent ever sees them,
                // so a profile that still names a hop would otherwise look changed every message.
                if (profileEnvChanged(currentClaudeEnvVars, candidateClaudeEnv)) {
                    envChanged = true;
                }
            }

            const profileChanged = messageProfileId !== currentProfileId;
            if (profileChanged || envChanged || viaRelayChanged) {
                // What the process already has, so the bump below can ask whether this profile
                // actually gives it something different.
                const envBefore = currentClaudeEnvVars;
                currentProfileId = messageProfileId;
                currentViaRelay = messageViaRelay ?? currentViaRelay;
                if (messageProfileId) {
                    const profileEnv = messageEnv;
                    if (profileEnv && Object.keys(profileEnv).length > 0) {
                        // The profile's SOCKS5 entries become the daemon's loopback proxy here;
                        // the returned env is what the agent may see, and it never carries them.
                        const policy = applyNetworkProxyPolicy(profileEnv, {
                            viaRelay: currentViaRelay ?? undefined,
                            label: session.sessionId,
                        });
                        // The turn about to start must not reach the proxy before the daemon has
                        // been told where its requests go.
                        await policy.settled;
                        const resolvedEnv = policy.env;
                        applyProfileEnvToProcess(resolvedEnv, { expanded: messageEnvFromVault });
                        currentClaudeEnvVars = mergeProfileIntoEnv(
                            stripNetworkProxyKeys(currentClaudeEnvVars),
                            resolvedEnv,
                            process.env,
                        );
                        logger.debug(`[loop] Profile env applied from meta: ${messageProfileId} (${Object.keys(resolvedEnv).join(', ')})`);
                    } else {
                        // Fallback: resolve from local settings (backward compat or App didn't send env vars)
                        let resolved = false;
                        try {
                            const settings = await readSettings();
                            const profile = settings.profiles.find(p => p.id === messageProfileId);
                            if (profile) {
                                const policy = applyNetworkProxyPolicy(getProfileEnvironmentVariables(profile), {
                                    viaRelay: currentViaRelay ?? undefined,
                                    label: session.sessionId,
                                });
                                await policy.settled;
                                const resolvedEnv = policy.env;
                                applyProfileEnvToProcess(resolvedEnv);
                                currentClaudeEnvVars = mergeProfileIntoEnv(
                                    stripNetworkProxyKeys(currentClaudeEnvVars),
                                    resolvedEnv,
                                    process.env,
                                );
                                logger.debug(`[loop] Profile env resolved from local settings: ${messageProfileId} (${Object.keys(resolvedEnv).join(', ')})`);
                                resolved = true;
                            }
                        } catch (error) {
                            logger.debug('[loop] Failed to resolve profile env from local settings:', error);
                        }
                        if (!resolved && currentViaRelay !== null) {
                            // The profile carries no environment variables and this machine does
                            // not know it: the relay choice is still the whole route, and it has
                            // to reach the daemon before this turn starts.
                            const policy = applyNetworkProxyPolicy({}, {
                                viaRelay: currentViaRelay,
                                label: session.sessionId,
                            });
                            await policy.settled;
                            logger.debug(`[loop] Relay-only profile route applied: ${messageProfileId} (viaRelay=${currentViaRelay})`);
                        }
                    }
                    if (currentSession) {
                        currentSession.claudeEnvVars = currentClaudeEnvVars;
                        // Only an environment the agent can actually see is worth a new process.
                        // A different profile id that resolves to the same variables — the common
                        // case for a daemon-spawned session, whose profile was already applied at
                        // spawn — would otherwise cost the conversation one replacement, and the
                        // relay choice alone changes nothing the SDK process can see either.
                        if (profileEnvChanged(envBefore, currentClaudeEnvVars)) {
                            currentSession.claudeEnvVarsGeneration++;
                        }
                    }
                } else {
                    // profileId explicitly null → reset to daemon-spawn-time baseline
                    await resetNetworkProxyPolicy();
                    applyProfileEnvToProcess(daemonClaudeEnvVars);
                    currentClaudeEnvVars = { ...daemonClaudeEnvVars };
                    if (currentSession) {
                        currentSession.claudeEnvVars = currentClaudeEnvVars;
                        // Back to the baseline: a replacement is only owed if that differs from
                        // what the process is running with.
                        if (profileEnvChanged(envBefore, currentClaudeEnvVars)) {
                            currentSession.claudeEnvVarsGeneration++;
                        }
                    }
                    logger.debug(`[loop] Profile cleared (profileId: null) → reset to daemon baseline: ${Object.keys(daemonClaudeEnvVars).join(', ') || '(none)'}`);
                }
                // Sync profileId to session metadata so the App can read it on session list / load,
                // and keep the daemon report / child environment on the switched profile instead
                // of the one this process was spawned with.
                metadata.profileId = currentProfileId;
                if (currentProfileId) process.env.HAPPY_INITIAL_PROFILE_ID = currentProfileId;
                else delete process.env.HAPPY_INITIAL_PROFILE_ID;
                session.updateMetadata((m) => ({ ...m, profileId: currentProfileId }))
                    .catch((err) => logger.debug('[loop] Failed to persist profileId to session metadata', err));
                reportToDaemon();
            }
        } else {
            logger.debug(`[loop] User message received with no profileId override, using current: ${currentProfileId ?? '(none)'}`);
        }
        // Smart Profile may resolve to the profile the process already uses; the env-switch
        // branch above only stamps metadata when something changed, so persist the selected
        // member explicitly so the App can show which account is currently active.
        if (resolvedSmartProfileId
            && currentProfileId === resolvedSmartProfileId
            && metadata.profileId !== resolvedSmartProfileId) {
            metadata.profileId = resolvedSmartProfileId;
            process.env.HAPPY_INITIAL_PROFILE_ID = resolvedSmartProfileId;
            session.updateMetadata((m) => ({ ...m, profileId: resolvedSmartProfileId }))
                .catch((err) => logger.debug('[loop] Failed to persist Smart Profile member to metadata', err));
            reportToDaemon();
        }
        // A cleared profile resets the process to the daemon baseline, which still carries the
        // spawn-time Smart Profile env. Re-assert the current selection after that reset.
        if (currentSmartProfileId) process.env.HAPPY_INITIAL_SMART_PROFILE_ID = currentSmartProfileId;
        else delete process.env.HAPPY_INITIAL_SMART_PROFILE_ID;
        // The daemon's route table lives in memory, so a daemon restart under a live session
        // empties it. A message is the one point where both processes are certainly alive; the
        // re-registration costs one loopback request and nothing else when a route is already set.
        reassertNetworkProxy();

        // Check for special commands before processing
        const specialCommand = parseSpecialCommand(getUserMessageText(message));

        if (specialCommand.type === 'compact') {
            logger.debug('[start] Detected /compact command');
            const enhancedMode: EnhancedMode = {
                permissionMode: messagePermissionMode || 'default',
                model: messageModel,
                fallbackModel: messageFallbackModel,
                effort: messageEffort,
                customSystemPrompt: messageCustomSystemPrompt,
                appendSystemPrompt: messageAppendSystemPrompt,
                allowedTools: messageAllowedTools,
                disallowedTools: messageDisallowedTools,
                sandboxIsolation: sandboxEnabled ? (sandboxConfig?.sessionIsolation ?? 'workspace') : 'off',
            };
            // Priority, not a queue purge: pending messages (including bridge turns) are still
            // owed a turn after the compaction, and a dropped bridge turn would stay `injected`.
            // Compaction outranks a pending clear: the context it works on is the older one.
            messageQueue.pushIsolatedPriority(specialCommand.originalMessage || getUserMessageText(message), enhancedMode, message.meta, 2);
            logger.debugLargeJson('[start] /compact command pushed to queue:', message);
            return;
        }

        if (specialCommand.type === 'clear') {
            logger.debug('[start] Detected /clear command');
            const enhancedMode: EnhancedMode = {
                permissionMode: messagePermissionMode || 'default',
                model: messageModel,
                fallbackModel: messageFallbackModel,
                effort: messageEffort,
                customSystemPrompt: messageCustomSystemPrompt,
                appendSystemPrompt: messageAppendSystemPrompt,
                allowedTools: messageAllowedTools,
                disallowedTools: messageDisallowedTools,
                sandboxIsolation: sandboxEnabled ? (sandboxConfig?.sessionIsolation ?? 'workspace') : 'off',
            };
            // A clear resets the conversation, not the messages already accepted into the queue.
            // Dropping them silently would strand bridge turns at `injected`; the command runs
            // before ordinary work and the pending items get their turn in the new conversation.
            messageQueue.pushIsolatedPriority(specialCommand.originalMessage || getUserMessageText(message), enhancedMode, message.meta, 1);
            logger.debugLargeJson('[start] /clear command pushed to queue:', message);
            return;
        }

        // Push with resolved permission mode, model, system prompts, and tools
        const enhancedMode: EnhancedMode = {
            permissionMode: messagePermissionMode || 'default',
            model: messageModel,
            fallbackModel: messageFallbackModel,
            effort: messageEffort,
            customSystemPrompt: messageCustomSystemPrompt,
            appendSystemPrompt: messageAppendSystemPrompt,
            allowedTools: messageAllowedTools,
            disallowedTools: messageDisallowedTools,
            sandboxIsolation: sandboxEnabled ? (sandboxConfig?.sessionIsolation ?? 'workspace') : 'off',
        };
        const metaChanged =
            message.meta?.permissionMode !== undefined
            || (message.meta !== undefined && Object.prototype.hasOwnProperty.call(message.meta, 'model'))
            || (message.meta !== undefined && Object.prototype.hasOwnProperty.call(message.meta, 'effort'));
        if (metaChanged) {
            session.updateMetadata((m) => {
                const patch: Record<string, unknown> = {};
                if (message.meta?.permissionMode !== undefined) {
                    patch.currentOperatingModeCode = messagePermissionMode || 'default';
                }
                if (message.meta !== undefined && Object.prototype.hasOwnProperty.call(message.meta, 'model')) {
                    patch.currentModelCode = claudeModelCodeForMetadata(message.meta.model);
                }
                if (message.meta !== undefined && Object.prototype.hasOwnProperty.call(message.meta, 'effort')) {
                    patch.currentEffort = messageEffort;
                }
                return { ...m, ...patch };
            }).catch((err) => logger.debug('[loop] Failed to persist permission/model to session metadata', err));
        }

        if (isA2ATriggerMessage(message.meta)) {
            logger.debug('[loop] A2A message recorded in inbox; poking message loop');
            messageQueue.poke();
            a2aInbox.peekInbox();
            return;
        }
        // No explicit echo — the turn output from the SDK serves as the
        // user message echo once the server processes it. This avoids
        // the seq gap caused by a separate envelope round-trip.
        // Pass message.meta so claudeRemoteLauncher can read appMessageId
        // and echo it back for outbox cleanup.
        const msgText = getUserMessageText(message);
        const files = getUserMessageFiles(message);
        // Sandbox isolation changes trigger an isolated push so the launcher
        // resets the mode hash and respawns the SDK process immediately, rather
        // than waiting until the next turn.
        if (sandboxIsolationChanged) {
            messageQueue.pushIsolated(msgText, enhancedMode, { meta: message.meta, files });
            logger.debug('[loop] Sandbox changed — pushing with isolate for immediate respawn');
            // Persist sandbox change to session metadata so the App sees the update.
            session.updateMetadata((m) => ({
                ...m,
                sandbox: sandboxConfig?.enabled ? sandboxConfig : null,
                currentSandboxIsolation: messageSandboxIsolation ?? 'off',
            })).catch((err) => logger.debug('[loop] Failed to persist sandbox to session metadata', err));
        } else {
            messageQueue.push(msgText, enhancedMode, { meta: message.meta, files });
        }
        // Claude's input loop usually takes this into the running turn immediately; it is the
        // launcher's deferred path that is a real queue. Do not publish a queued state here:
        // that would make every mid-turn prompt look queued before the SDK has decided.
        logger.debugLargeJson('User message pushed to queue:', message)
    };
    session.onUserMessage(handleUserMessage);

    // Setup signal handlers for graceful shutdown
    let cleanupStarted = false;
    let exitSignalName: string | null = null;

    const cleanup = async (archive = false) => {
        if (cleanupStarted) return;
        cleanupStarted = true;

        logger.debug(`[START] Cleaning up (archive=${archive})...`);
        removeSessionPidFile();

        try {
            // The owner states it expects this session offline before the process closes.
            if (session) {
                await session.updateMetadata((currentMetadata) => ({
                    ...currentMetadata,
                    expectedStatus: 'offline',
                    expectedStatusSince: Date.now(),
                    ...(archive ? {
                        lifecycleState: 'archived',
                        lifecycleStateSince: Date.now(),
                        archivedBy: 'cli',
                        archiveReason: 'User terminated'
                    } : {}),
                }));

                // Cleanup session resources (intervals, callbacks)
                currentSession?.cleanup();

                // Send session death message
                session.sendSessionDeath();
                await session.flush();
                await notifyDaemonSessionEnding(
                    session.sessionId,
                    process.pid,
                    exitSignalName ? `signal: ${exitSignalName}` : (archive ? 'killed by app (RPC)' : 'terminated'),
                    0,
                    archive
                );
                await session.close();
            }

            // Stop caffeinate
            stopCaffeinate();

            a2aInbox.dispose();

            // Leave the bridge's registry before the inbound server goes away.
            await bridgeAdapter?.stop();

            // Stop Happy MCP server
            happyServer.stop();

            // Stop Hook server and cleanup settings file
            hookServer.stop();
            cleanupHookSettingsFile(hookSettingsPath);

            logger.debug('[START] Cleanup complete, exiting');
            process.exit(0);
        } catch (error) {
            logger.debug('[START] Error during cleanup:', error);
            if (session) {
                await notifyDaemonSessionEnding(
                    session.sessionId,
                    process.pid,
                    exitSignalName ? `signal: ${exitSignalName} (cleanup error: ${error instanceof Error ? error.message : String(error)})` : `cleanup error: ${error instanceof Error ? error.message : String(error)}`,
                    1,
                    archive
                ).catch(() => {});
            }
            process.exit(1);
        }
    };

    // Handle termination signals (反注册: send session-end on exit)
    process.on('SIGTERM', () => { exitSignalName = 'SIGTERM'; void cleanup(false); });
    process.on('SIGINT', () => { exitSignalName = 'SIGINT'; void cleanup(false); });
    process.on('SIGHUP', () => { exitSignalName = 'SIGHUP'; void cleanup(false); });

    // Handle uncaught exceptions and rejections
    // A write to a pipe whose reader went away (EPIPE) is a lost write, not a corrupt process.
    // Tearing the whole session down for it turned one raced spawn into hours of "offline".
    const isBrokenPipe = (value: unknown): boolean => {
        const code = (value as { code?: unknown } | null)?.code;
        return code === 'EPIPE' || code === 'ERR_STREAM_DESTROYED';
    };

    process.on('uncaughtException', (error) => {
        if (isBrokenPipe(error)) {
            logger.debug('[START] Ignoring broken pipe (uncaught exception):', error);
            return;
        }
        logger.debug('[START] Uncaught exception:', error, (error as Error)?.stack);
        void cleanup(false);
    });

    process.on('unhandledRejection', (reason) => {
        if (isBrokenPipe(reason)) {
            logger.debug('[START] Ignoring broken pipe (unhandled rejection):', reason, (reason as Error)?.stack);
            return;
        }
        logger.debug('[START] Unhandled rejection:', reason, (reason as Error)?.stack);
        void cleanup(false);
    });

    registerKillSessionHandler(session.rpcHandlerManager, () => cleanup(true));

    /**
     * Replace the offline stub with the client the server named.
     *
     * The process started before the server answered, on a client addressed by its uid. Once the
     * create lands, the server's id is the address the server channel speaks, so the real client
     * takes over while the daemon keeps addressing the same lineage by uid. The swap carries the
     * runner's handlers and listeners; the tag-keyed log/outbox are already the handover, and the
     * real client seeds (and dedupes) from them. Adoption is retried without limit for the same
     * reason the cold-start wait is: giving up leaves the session alive but deaf to the App.
     */
    let adoptedServerSession = false;
    const adoptLocalFirstSession = async (): Promise<void> => {
        let fresh = await serverAnswer.catch((error: unknown) => {
            logger.debug('[START] Server create still pending for the local-first session:', error);
            return null;
        });
        for (let wait = 5_000; !fresh; wait = Math.min(wait * 2, 60_000)) {
            await delay(wait);
            fresh = await api.getOrCreateSession({
                tag: sessionTag,
                site: machineId,
                metadata,
                state,
                existingEncryptionKey,
            }).catch((error: unknown) => {
                logger.debug('[START] Still cannot reach the server for the local-first session:', error);
                return null;
            });
        }
        if (!fresh || adoptedServerSession) return;
        adoptedServerSession = true;

        // What the stub accumulated while the server was away is newer than the create payload:
        // it has the lanSocket declaration and any mode change the person made. Keep that view on
        // the real client rather than letting its first write roll the row back to what the
        // create happened to carry.
        const stub = session;
        const localMetadata = stub.getMetadata();
        const localAgentState = stub.getAgentState();
        const adopted = {
            ...fresh,
            ...(localMetadata ? { metadata: localMetadata } : {}),
            ...(localAgentState ? { agentState: localAgentState } : {}),
        };

        const real = api.sessionSyncClient(adopted, true);
        if (handleUserMessage) {
            real.onUserMessage(handleUserMessage);
        }
        if (currentSession) {
            currentSession.adoptClient(real);
        }
        session = real;
        reportIdentity.serverSessionId = fresh.id;
        reportIdentity.adopted = true;
        reportToDaemon();
        // The stub declared the LAN capability only to the daemon; the server's copy must carry
        // it too, or a reader that has only the server treats the session as server-only.
        real.updateAgentState((current) => ({ ...current, lanSocket: true }));
        logger.debug(`[START] Adopted server session ${fresh.id} for local-first ${fresh.sessionUid ?? ''}`);
    };
    if (localFirstStart) {
        void adoptLocalFirstSession();
    }

    // Create claude loop
    const exitCode = await loop({
        path: workingDirectory,
        model: normalizeClaudeModelForSdk(options.model),
        permissionMode: initialPermissionMode,
        startingMode: options.startingMode,
        initialSessionId: initialClaudeSessionId,
        messageQueue,
        api,
        allowedTools: happyServer.autoAllowedToolNames.map(toolName => `mcp__happy__${toolName}`),
        onModeChange: (newMode) => {
            session.sendSessionEvent({ type: 'switch', mode: newMode });
            session.updateAgentState((currentState) => ({
                ...currentState,
                controlledByUser: newMode === 'local'
            }));
        },
        onSessionReady: (sessionInstance) => {
            // Store reference for hook server callback
            currentSession = sessionInstance;
            sessionInstance.a2aInboxTurn = a2aInbox;
            sessionInstance.claudeTurnActiveRef = claudeTurnActiveRef;
            // Let the remote launcher report a bridge turn's start and end; it is the only place
            // that sees a queued message become SDK input and the result that ends that turn.
            sessionInstance.bridgeTurn = {
                started: (msgId) => bridgeAdapter?.turnStarted(msgId),
                completed: (msgId) => bridgeAdapter?.turnCompleted(msgId),
                failed: (msgId, error) => bridgeAdapter?.turnFailed(msgId, error),
            };
        },
        mcpServers: {
            'happy': {
                type: 'http' as const,
                url: happyServer.url,
            }
        },
        session,
        claudeEnvVars: currentClaudeEnvVars,
        claudeArgs: options.claudeArgs,
        sandboxConfig,
        hookSettingsPath,
        hookServerPort: hookServer.port,
        jsRuntime: options.jsRuntime
    });

    // Cleanup session resources (intervals, callbacks) - prevents memory leak
    // Note: currentSession is set by onSessionReady callback during loop()
    (currentSession as Session | null)?.cleanup();

    removeSessionPidFile();

    // A loop that ended normally still leaves the session offline, not merely silent.
    await session.updateMetadata((currentMetadata) => ({
        ...currentMetadata,
        expectedStatus: 'offline',
        expectedStatusSince: Date.now(),
    }));

    // Send session death message
    session.sendSessionDeath();

    // Wait for socket to flush
    logger.debug('Waiting for socket to flush...');
    await session.flush();

    await notifyDaemonSessionEnding(session.sessionId, process.pid, 'completed normally (exit 0)', 0, false);

    // Close session
    logger.debug('Closing session...');
    await session.close();

    // Stop caffeinate before exiting
    stopCaffeinate();
    logger.debug('Stopped sleep prevention');

    // Leave the bridge's registry before the inbound server goes away.
    await bridgeAdapter?.stop();

    // Stop Happy MCP server
    happyServer.stop();
    logger.debug('Stopped Happy MCP server');

    // Stop Hook server and cleanup settings file
    hookServer.stop();
    cleanupHookSettingsFile(hookSettingsPath);
    logger.debug('Stopped Hook server and cleaned up settings file');

    // Exit with the code from Claude
    process.exit(exitCode);
}
