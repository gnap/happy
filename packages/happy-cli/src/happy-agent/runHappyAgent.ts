import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { createId } from '@paralleldrive/cuid2';
import { createRootContext } from '@steve.kite/stdlib';
import {
    AgentStorage,
    AgentSystemLocal,
    AgentProviders,
    currentAgentEnvironment,
    openAgentSQLiteDatabase,
    type Agent,
    type AgentModule,
    type AgentPermissionMode,
    type AnyAgentTool,
} from '@slopus/happy-agent-base';
import { Type } from '@sinclair/typebox';
import type { SessionInputBlock } from '@slopus/happy-providers';
import { createEnvelope, type SessionEnvelope } from '@slopus/happy-wire';
import { agentPermissionMode, defineAgentTool } from '@slopus/happy-agent-base';

import { ApiClient } from '@/api/api';
import type { ApiSessionClient } from '@/api/apiSession';
import { getUserMessageFiles, getUserMessageText, type Metadata, type UserMessage } from '@/api/types';
import { configuration } from '@/configuration';
import { getDaemonA2aMessageUri, notifyDaemonSessionStarted } from '@/daemon/controlClient';
import { initialMachineMetadata } from '@/daemon/run';
import { reportLanDelivery, startUnixSocketClient } from '@/daemon/unixSocketClient';
import { registerKillSessionHandler } from '@/claude/registerKillSessionHandler';
import { startHappyServer } from '@/claude/utils/startHappyServer';
import { BridgeSessionAdapter } from '@/bridge/adapter';
import { formatBridgeTurnText } from '@/bridge/protocol';
import type { BridgeInboundTurn } from '@/bridge/types';
import {
    buildA2AInboxNotificationWithPreview,
    buildA2ATurnPromptForHappy,
    getA2AUnreadCount,
    hasUnreadA2AInboxMessages,
    isA2AInboxTurnConsumed,
    listA2AInboxMessages,
    writeA2AInboxSnapshot,
} from '@/a2a/inbox';
import { a2aInboxBackoffDelayMs, isA2AInboxBackoffActive, resolveA2AInboxBackoffSettings } from '@/a2a/inboxBackoff';
import { isA2ATriggerMessage, pruneA2AInboxOnSessionStart } from '@/a2a/inboxTurnController';
import { Credentials, readSettings, removeSessionPidFile, writeSessionPidFile, type SandboxConfig } from '@/persistence';
import { initializeSandbox } from '@/sandbox/manager';
import { logger } from '@/ui/logger';
import { createSessionMetadata } from '@/utils/createSessionMetadata';
import { applyProfileEnvToProcess } from '@/utils/profileEnv';
import { setupOfflineReconnection } from '@/utils/setupOfflineReconnection';

import {
    HAPPY_AGENT_PROVIDER_ID,
    normalizeHappyAgentEffort,
    resolveHappyHarnessRuntime,
    type HappyHarnessRuntimeConfig,
} from './harnessEnv';
import {
    DEFAULT_HAPPY_AGENT_OPERATING_MODE,
    HAPPY_AGENT_OPERATING_MODES,
    toAgentPermissionMode,
    toAppPermissionMode,
} from './permissions';
import { HappyHarnessSessionMapper } from './sessionProtocolMapper';
import { HappyAgentPermissionHandler } from './permissionHandler';
import { authorizeHappyToolCall, HappyToolSessionAllowlist } from './toolPolicy';
import { createHappyHarnessTools } from './tools';
import { happyAttachmentBlocks } from './attachments';
import { createHappyPlatformTools } from './platformTools';
import { reconcileSubagentRecords } from './subagentReconcile';
import { createHappyToolSandbox, type HappyToolSandbox } from './toolSandbox';
import { createForeignHarnesses, type ForeignPermissionAsker } from './foreignHarnesses';
import type { PermissionResult } from '@/utils/BasePermissionHandler';

const SYSTEM_PROMPT = [
    'You are Happy Agent, a coding agent running inside a Happy CLI session.',
    'Work in the current workspace and answer the user directly.',
    'The session is visible in Happy; keep your responses useful to the person following along.',
    'When a chat needs a short title, or its task changes substantially, call change_title.',
    'A message starting with "[Happy bridge]" came from another local peer session; answer with send_to_peer(reply_to set to its message id).',
].join('\n');

export interface RunHappyAgentOptions {
    credentials: Credentials;
    startedBy?: 'daemon' | 'terminal';
    resumeSessionTag?: string;
    resumeAfterSeq?: number;
    verbose?: boolean;
    sandboxOverride?: SandboxConfig;
    noSandbox?: boolean;
}

type ChildAgentEntry = {
    readonly mapper: HappyHarnessSessionMapper;
    readonly harness: string;
    readonly model: string;
    readonly modelLabel: string;
    readonly description: string;
    readonly taskCall: string;
    readonly startedAt: number;
    text: string;
    error: string | undefined;
};

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function modelLabel(model: string): string {
    const slash = model.indexOf('/');
    return slash >= 0 && slash < model.length - 1 ? model.slice(slash + 1) : model;
}

function truncateToolText(text: string, max = 30_000): string {
    return text.length <= max ? text : `${text.slice(0, max)}\n…[truncated ${text.length - max} chars]`;
}

/** Opaque, secret-free identity of the provider environment a message runs under. */
function providerEnvSignature(env: NodeJS.ProcessEnv): string {
    const entries = Object.entries(env)
        .filter(([key, value]) => typeof value === 'string' && (
            key.startsWith('ANTHROPIC_')
            || key.startsWith('CLAUDE_CODE_')
            || key.startsWith('OPENAI_')
            || key.startsWith('CODEX_')
            || key.startsWith('AZURE_OPENAI_')
        ))
        .sort(([a], [b]) => a.localeCompare(b));
    return `happy-${createHash('sha256').update(JSON.stringify(entries)).digest('hex').slice(0, 24)}`;
}

function effortLabel(effort: string): string {
    return effort.charAt(0).toUpperCase() + effort.slice(1);
}

function resolveRequestedModel(requested: string | null | undefined, runtime: HappyHarnessRuntimeConfig): string {
    const trimmed = requested?.trim();
    if (!trimmed || trimmed === 'default') {
        return runtime.model;
    }
    return trimmed;
}

async function readMainAgentId(file: string): Promise<string | undefined> {
    try {
        const value = (await readFile(file, 'utf8')).trim();
        return value.length > 0 ? value : undefined;
    } catch {
        return undefined;
    }
}

export async function runHappyAgent(opts: RunHappyAgentOptions): Promise<void> {
    const verbose = opts.verbose === true;
    const sessionTag = opts.resumeSessionTag?.trim() || randomUUID();

    // The provider is resolved before the session so a missing App profile fails with a clear
    // message instead of leaving a session that cannot answer.
    let runtime = await resolveHappyHarnessRuntime(process.env);
    logger.debug(`[happy-agent] provider=${runtime.kind} model=${runtime.model}`);

    const api = await ApiClient.create(opts.credentials);
    const settings = await readSettings();
    if (!settings?.machineId) {
        throw new Error('No machine ID found in settings');
    }

    const sandboxConfig = opts.noSandbox ? undefined : (opts.sandboxOverride ?? settings.sandboxConfig);
    const { state, metadata: baseMetadata } = createSessionMetadata({
        flavor: 'happy-agent',
        machineId: settings.machineId,
        startedBy: opts.startedBy,
        sessionTag,
        sandbox: sandboxConfig,
    });

    const thoughtLevels = runtime.models[0]?.effortLevels.map((effort) => ({
        code: effort,
        value: effortLabel(effort),
    })) ?? [];
    const metadata: Metadata = {
        ...baseMetadata,
        models: runtime.models.map((model) => ({
            code: model.id,
            value: model.name,
        })),
        currentModelCode: runtime.model,
        sessionModel: runtime.modelName,
        operatingModes: [...HAPPY_AGENT_OPERATING_MODES],
        currentOperatingModeCode: DEFAULT_HAPPY_AGENT_OPERATING_MODE,
        ...(thoughtLevels.length > 0 ? {
            thoughtLevels,
            currentThoughtLevelCode: runtime.defaultEffort,
        } : {}),
    };
    const daemonMetadata: Metadata = {
        ...metadata,
        hostPid: process.pid,
        sessionTag,
    };

    let reportToDaemonInterval: ReturnType<typeof setInterval> | null = null;
    const reportSessionToDaemon = (sessionId: string) => {
        notifyDaemonSessionStarted(sessionId, daemonMetadata, reportIdentity).catch((err) =>
            logger.debug('[happy-agent] Failed to report session to daemon:', err),
        );
    };

    const localFirstSupported = opts.startedBy === 'daemon' && process.env.HAPPY_LOCAL_FIRST === '1';
    const serverAnswer = api.getOrCreateSession({ tag: sessionTag, site: settings.machineId, metadata, state });
    let response: Awaited<typeof serverAnswer>;
    if (localFirstSupported) {
        response = api.loadLocalSession({
            tag: sessionTag,
            site: settings.machineId,
            metadata,
            state,
        });
        serverAnswer.catch((error: unknown) => {
            logger.debug('[happy-agent] Server create still pending for the local-first session:', error);
        });
    } else {
        [, response] = await Promise.all([
            opts.startedBy === 'daemon'
                ? Promise.resolve(null)
                : api.getOrCreateMachine({ machineId: settings.machineId, metadata: initialMachineMetadata }),
            serverAnswer,
        ]);
    }
    if (response) {
        logger.debug(`[happy-agent] Happy Session ID: ${response.id}`);
    }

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

    const mapper = new HappyHarnessSessionMapper();
    const childAgents = new Map<string, ChildAgentEntry>();
    let session: ApiSessionClient;
    let harnessAgent: Agent<AnyAgentTool, any> | null = null;
    let permissionHandler: HappyAgentPermissionHandler | null = null;
    let system: AgentSystemLocal<any> | null = null;
    let databaseConnection: Awaited<ReturnType<typeof openAgentSQLiteDatabase>> | null = null;
    let sandboxCleanup: (() => Promise<void>) | null = null;
    let bridgeAdapter: BridgeSessionAdapter | null = null;
    let happyServer: Awaited<ReturnType<typeof startHappyServer>> | null = null;
    const bridgeTurnIds = new Set<string>();
    const activeBridgeTurns: string[] = [];
    type BackgroundSubagentRecord = {
        id: string;
        harness: string;
        model: string;
        description: string;
        status: 'running' | 'completed' | 'failed' | 'interrupted';
        output?: string;
        error?: string;
        startedAt: number;
        updatedAt: number;
    };
    const backgroundSubagents = new Map<string, BackgroundSubagentRecord>();
    const backgroundAborters = new Map<string, () => void>();
    let inboxTurnActive = false;
    let inboxTurnAccepted = false;
    let inboxTurnQueued = false;
    let inboxBackoffStreak = 0;
    let inboxBackoffUntil = 0;
    let inboxBackoffTimer: ReturnType<typeof setTimeout> | null = null;
    const agentSystemCtx = createRootContext().named('happy-agent');
    let mainAgentId: string | undefined;
    let shouldExit = false;
    let resolveExit!: () => void;
    const exitPromise = new Promise<void>((resolve) => {
        resolveExit = resolve;
    });
    let userMessageHandler: ((message: UserMessage) => void) | null = null;
    const lanSocketRef: { stop: (() => void) | null } = { stop: null };

    const sendEnvelopes = (envelopes: SessionEnvelope[]) => {
        for (const envelope of envelopes) {
            if (verbose) {
                logger.debug(`[happy-agent] envelope ${envelope.ev.t}${envelope.turn ? ` turn=${envelope.turn}` : ''}`);
            }
            session.sendSessionProtocolMessage(envelope);
        }
        if (envelopes.length > 0) {
            void session.flush().catch((error) => logger.debug('[happy-agent] flush failed:', error));
        }
    };

    const startLanSocket = () => {
        lanSocketRef.stop?.();
        session.updateAgentState((current) => ({ ...current, lanSocket: true }));
        lanSocketRef.stop = startUnixSocketClient({
            sessionId: session.sessionId,
            pid: process.pid,
            metadata,
            ...reportIdentity,
        }, () => reportSessionToDaemon(session.sessionId), (payload) => {
            const delivered = session.deliverLanUserMessage(payload);
            logger.debug(`[happy-agent] LAN user message ${delivered ? 'routed' : 'rejected (did not decrypt)'}`);
            reportLanDelivery(payload.localId, delivered);
        }, (rpc) => {
            void session.rpcHandlerManager.handleRequest({
                method: `${session.sessionId}:${rpc.method}`,
                params: rpc.params ?? '',
            });
        }, () => session.getPresence());
    };

    function handleAbort(): Promise<void> {
        permissionHandler?.reset();
        for (const abort of backgroundAborters.values()) {
            abort();
        }
        if (!harnessAgent) {
            return Promise.resolve();
        }
        return harnessAgent.abort(agentSystemCtx).catch((error) => {
            logger.debug('[happy-agent] abort failed:', error);
        });
    }

    const registerSessionHandlers = (target: ApiSessionClient) => {
        target.rpcHandlerManager.registerHandler('abort', handleAbort);
        registerKillSessionHandler(target.rpcHandlerManager, async () => {
            triggerExit('kill');
            await handleAbort();
        });
    };

    const { session: initialSession, reconnectionHandle } = setupOfflineReconnection({
        api,
        sessionTag,
        metadata,
        state,
        response,
        serverAnswer,
        localFirst: response?.localFirst === true,
        site: settings.machineId,
        initialLastSeq: opts.resumeAfterSeq,
        onSessionSwap: (newSession) => {
            session = newSession;
            if (userMessageHandler) {
                newSession.onUserMessage(userMessageHandler);
            }
            permissionHandler?.updateSession(newSession);
            registerSessionHandlers(newSession);
            if (reportIdentity.localFirst === true) {
                reportIdentity.serverSessionId = newSession.sessionId;
                reportIdentity.adopted = true;
            }
            reportSessionToDaemon(newSession.sessionId);
            startLanSocket();
            if (reportToDaemonInterval === null) {
                reportToDaemonInterval = setInterval(() => reportSessionToDaemon(session.sessionId), 60_000);
            }
        },
    });
    session = initialSession;
    permissionHandler = new HappyAgentPermissionHandler(session);

    const persistedSubagents = session.getAgentState()?.subagents;
    if (persistedSubagents && persistedSubagents.length > 0) {
        const reconciled = reconcileSubagentRecords(persistedSubagents);
        for (const record of reconciled) {
            session.updateSubagent(record);
            if (record.status === 'interrupted') {
                sendEnvelopes([createEnvelope('agent', { t: 'stop' }, {
                    subagent: record.id,
                    ...(record.taskCall ? { taskCall: record.taskCall } : {}),
                })]);
            }
        }
    }

    if (response) {
        reportSessionToDaemon(session.sessionId);
        reportToDaemonInterval = setInterval(() => reportSessionToDaemon(session.sessionId), 60_000);
    }

    // Each Happy session owns its own durable Happy Agent store, isolated by its private tag.
    const sessionStateDir = join(configuration.happyHomeDir, 'happy-agent', sessionTag);
    await mkdir(sessionStateDir, { recursive: true, mode: 0o700 });
    const mainAgentIdFile = join(sessionStateDir, 'main-agent-id');
    mainAgentId = await readMainAgentId(mainAgentIdFile);
    databaseConnection = await openAgentSQLiteDatabase(join(sessionStateDir, 'agents.sqlite'));
    const storage = new AgentStorage({
        database: databaseConnection.database,
        // openAgentSQLiteDatabase already holds the database's kernel-backed process lock.
        acquireLock: async () => ({ release: async () => {} }),
    });

    const askForeignPermission: ForeignPermissionAsker = async (harnessId, question, signal) => {
        if (!permissionHandler) return 'deny';
        if (signal.aborted) return 'cancelled';
        const callId = createId();
        try {
            const result = await new Promise<PermissionResult>((resolvePermission, rejectPermission) => {
                const onAbort = () => rejectPermission(new Error('Permission request aborted'));
                signal.addEventListener('abort', onAbort, { once: true });
                permissionHandler!.requestPermission(callId, `${harnessId}:permission`, {
                    action: question.action,
                    allowForSession: question.allowForSession,
                }).then(resolvePermission, rejectPermission).finally(() => {
                    signal.removeEventListener('abort', onAbort);
                });
            });
            if (result.decision === 'approved_for_session') return 'allow_for_session';
            if (result.decision === 'approved') return 'allow_once';
            if (result.decision === 'abort') return 'cancelled';
            return 'deny';
        } catch {
            return signal.aborted ? 'cancelled' : 'deny';
        }
    };
    const harnessStateRoot = join(sessionStateDir, 'harnesses');
    let foreignHarnesses = createForeignHarnesses(harnessStateRoot, process.env, askForeignPermission);

    const providers = new AgentProviders();
    providers.add(HAPPY_AGENT_PROVIDER_ID, runtime.provider, runtime.kind);
    const registeredHarnessIds = new Set<string>();
    for (const harness of foreignHarnesses) {
        providers.add(harness.id, () => harness.createProvider(process.env), 'foreign');
        registeredHarnessIds.add(harness.id);
    }
    const allModels = [...runtime.models, ...foreignHarnesses.flatMap((harness) => harness.models)];
    let toolSandbox: HappyToolSandbox | undefined;
    if (sandboxConfig?.enabled) {
        if (process.platform === 'win32') {
            logger.warn('[happy-agent] Sandbox is not supported on Windows; continuing without sandbox.');
        } else {
            try {
                const workspace = process.cwd();
                sandboxCleanup = await initializeSandbox(sandboxConfig, workspace);
                toolSandbox = createHappyToolSandbox(sandboxConfig, workspace);
                logger.info(
                    `[happy-agent] Sandbox enabled: workspace=${sandboxConfig.workspaceRoot ?? workspace}, network=${sandboxConfig.networkMode}`,
                );
            } catch (error) {
                logger.warn('[happy-agent] Failed to initialize sandbox; continuing without sandbox.', error);
                sandboxCleanup = null;
                toolSandbox = undefined;
            }
        }
    }
    const happyTools = createHappyHarnessTools({ sandbox: toolSandbox });
    // The permission mode the agent was running under before a tool call's per-call elevation
    // (auto-mode approvals run the approved call as full_access). A sub-agent spawned by that
    // call inherits the session's mode, not the one-call override, so external harnesses still
    // ask before acting.
    const callPermissionModes = new Map<string, AgentPermissionMode>();
    const sessionAllowlist = new HappyToolSessionAllowlist();

    const routeForAgent = (agentId: string): { target: HappyHarnessSessionMapper; child: ChildAgentEntry | undefined; main: boolean } | undefined => {
        if (mainAgentId !== undefined && agentId === mainAgentId) {
            return { target: mapper, child: undefined, main: true };
        }
        const child = childAgents.get(agentId);
        return child === undefined ? undefined : { target: child.mapper, child, main: false };
    };

    const harnessModule: AgentModule = {
        name: 'happy-harness',
        beforeStart: () => ({
            instructions: () => SYSTEM_PROMPT,
            tools: () => happyTools,
            beforeToolCall: async (_hookCtx, scope, call) => {
                if (routeForAgent(scope.agent.id) === undefined) return undefined;
                callPermissionModes.set(call.callId, scope.agent.permissionMode);
                return await authorizeHappyToolCall(
                    scope.agent.permissionMode,
                    call.callId,
                    call.tool.name,
                    call.arguments,
                    async (callId, toolName, input) => {
                        if (!permissionHandler) {
                            throw new Error('Permission handler is not ready');
                        }
                        return await permissionHandler.requestPermission(callId, toolName, input);
                    },
                    sessionAllowlist,
                );
            },
            onEvent: (_hookCtx, scope, event) => {
                const route = routeForAgent(scope.agent.id);
                if (!route) return;
                if (route.child && event.type === 'text_delta') {
                    route.child.text += event.delta;
                }
                sendEnvelopes(route.target.mapEvent(event));
            },
            messageAccepted: (_hookCtx, _scope, accepted) => {
                const msgId = accepted.metadata?.bridgeTurnMsgId;
                if (typeof msgId === 'string' && msgId.length > 0) {
                    activeBridgeTurns.push(msgId);
                    bridgeAdapter?.turnStarted(msgId);
                }
                if (accepted.metadata?.inboxTurn === true) {
                    inboxTurnAccepted = true;
                }
            },
            beforeTurn: (_hookCtx, scope) => {
                const route = routeForAgent(scope.agent.id);
                if (route) {
                    sendEnvelopes(route.target.startTurn());
                }
                return undefined;
            },
            afterInference: (_hookCtx, scope, inference) => {
                routeForAgent(scope.agent.id)?.target.noteInferenceTokens(inference.tokens);
            },
            afterToolCall: (_hookCtx, scope, outcome) => {
                callPermissionModes.delete(outcome.callId);
                const route = routeForAgent(scope.agent.id);
                if (!route) return;
                sendEnvelopes(route.target.toolResult(outcome.callId, outcome.content, outcome.isError));
            },
            afterTurn: (_hookCtx, scope, turn) => {
                const route = routeForAgent(scope.agent.id);
                if (route) {
                    sendEnvelopes(route.target.endTurn(
                        turn.aborted ? 'cancelled' : 'completed',
                        { reason: turn.aborted ? 'aborted' : 'completed' },
                    ));
                    if (route.main) {
                        session.sendSessionEvent({ type: 'ready' });
                    }
                }
                return undefined;
            },
            afterAgentSettled: (_hookCtx, scope, settlement) => {
                const route = routeForAgent(scope.agent.id);
                if (!route) return;
                if (settlement.error !== undefined && route.child) {
                    route.child.error = settlement.error;
                }
                if (route.target.hasOpenTurn()) {
                    sendEnvelopes(route.target.endTurn(
                        settlement.error ? 'failed' : 'completed',
                        { reason: settlement.error ? 'error' : 'completed' },
                    ));
                }
                if (route.main) {
                    if (settlement.error) {
                        logger.warn(`[happy-agent] run failed: ${settlement.error}`);
                    }
                    const bridgeIds = activeBridgeTurns.splice(0);
                    for (const msgId of bridgeIds) {
                        if (settlement.error) {
                            bridgeAdapter?.turnFailed(msgId, settlement.error);
                        } else {
                            bridgeAdapter?.turnCompleted(msgId);
                        }
                    }
                    settleInboxTurn(settlement.error === undefined);
                    session.sendSessionEvent({ type: 'ready' });
                }
            },
        }),
    };

    system = await AgentSystemLocal.create(agentSystemCtx, storage, {
        modules: [harnessModule],
        providers,
        provider: HAPPY_AGENT_PROVIDER_ID,
        models: allModels,
    });

    if (mainAgentId !== undefined) {
        const existing = await system.config(agentSystemCtx, mainAgentId);
        if (existing) {
            harnessAgent = await system.resolve(agentSystemCtx, mainAgentId);
        }
    }
    if (!harnessAgent) {
        const id = mainAgentId ?? createId();
        mainAgentId = id;
        harnessAgent = await system.create(agentSystemCtx, {
            environment: currentAgentEnvironment(),
        }, { id });
        await writeFile(mainAgentIdFile, id, { mode: 0o600 });
    }

    const createAgentTool = defineAgentTool({
        name: 'create_agent',
        description: [
            'Create a sub-agent for one task on the Happy harness or an external harness available in this session.',
            'The tool waits for the sub-agent to finish and returns its final output.',
            `Available harnesses: happy${foreignHarnesses.length > 0 ? `, ${foreignHarnesses.map((harness) => harness.id).join(', ')}` : ''}.`,
        ].join(' '),
        parameters: Type.Object({
            prompt: Type.String({ description: 'The task for the sub-agent.' }),
            description: Type.Optional(Type.String({ description: 'Short label shown in the sub-agent list.' })),
            harness: Type.Optional(Type.String({ description: 'Harness id; defaults to happy.' })),
            model: Type.Optional(Type.String({ description: 'Model id for the chosen harness; defaults to that harness default.' })),
            effort: Type.Optional(Type.String({ description: 'Reasoning effort for the sub-agent.' })),
            background: Type.Optional(Type.Boolean({ description: 'Start the sub-agent in the background and return immediately; use agent_status to collect its result later.' })),
        }),
        returnType: Type.Object({
            agent_id: Type.String(),
            harness: Type.String(),
            model: Type.String(),
            output: Type.String(),
        }),
        shouldReviewInAutoMode: () => true,
        async execute(toolCtx, args, call) {
            if (!system || !agentSystemCtx) {
                throw new Error('Agent system is not ready.');
            }
            const requestedHarness = (args.harness?.trim() || 'happy').toLowerCase();
            let providerId: string;
            let model: string;
            let harnessLabel: string;
            if (requestedHarness === 'happy' || requestedHarness === 'happy-agent') {
                providerId = HAPPY_AGENT_PROVIDER_ID;
                model = args.model?.trim() || runtime.model;
                harnessLabel = 'Happy Agent';
            } else {
                const foreign = foreignHarnesses.find(
                    (candidate) => candidate.id === requestedHarness || candidate.type === requestedHarness,
                );
                if (!foreign) {
                    const available = ['happy', ...foreignHarnesses.map((harness) => harness.id)].join(', ');
                    throw new Error(`Unknown harness "${args.harness}". Available harnesses: ${available}.`);
                }
                providerId = foreign.id;
                const requestedModel = args.model?.trim();
                if (requestedModel) {
                    const match = foreign.models.find(
                        (candidate) => candidate.id === requestedModel || candidate.id.endsWith(`/${requestedModel}`),
                    );
                    model = match?.id ?? requestedModel;
                } else {
                    model = foreign.defaultModel;
                }
                if (!model) {
                    throw new Error(`Harness "${foreign.id}" has no available models.`);
                }
                harnessLabel = foreign.label;
            }

            const childId = createId();
            const taskCall = call.id;
            const description = args.description?.trim()
                || args.prompt.trim().split(/\r?\n/)[0]?.slice(0, 80)
                || `${harnessLabel} sub-agent`;
            const childMapper = new HappyHarnessSessionMapper({ subagent: childId, taskCall });
            const childEntry: ChildAgentEntry = {
                mapper: childMapper,
                harness: harnessLabel,
                model: providerId,
                modelLabel: model,
                description,
                taskCall,
                startedAt: Date.now(),
                text: '',
                error: undefined,
            };
            childAgents.set(childId, childEntry);
            session.updateSubagent({
                id: childId,
                taskCall,
                agentType: harnessLabel,
                description,
                status: 'running',
                startedAt: childEntry.startedAt,
                updatedAt: childEntry.startedAt,
                model: modelLabel(model),
            });
            sendEnvelopes(childMapper.startSession());

            let child: Agent<AnyAgentTool, any> | null = null;
            const background = args.background === true;
            let abortedByCaller = false;
            const abortChild = () => {
                abortedByCaller = true;
                if (child) {
                    void child.abort(agentSystemCtx).catch(() => {});
                }
            };
            const lifetime = background ? undefined : toolCtx.lifetime;
            const onAbort = () => abortChild();
            lifetime?.addEventListener('abort', onAbort, { once: true });
            if (background) {
                backgroundAborters.set(childId, abortChild);
            }

            const finishChildSuccess = (output: string) => {
                session.updateSubagent({
                    id: childId,
                    taskCall,
                    agentType: harnessLabel,
                    description,
                    status: 'completed',
                    startedAt: childEntry.startedAt,
                    updatedAt: Date.now(),
                    model: modelLabel(model),
                });
                sendEnvelopes([createEnvelope('agent', { t: 'stop' }, { subagent: childId, taskCall })]);
                return output;
            };

            const finishChildFailure = (error: unknown, aborted: boolean) => {
                session.updateSubagent({
                    id: childId,
                    taskCall,
                    agentType: harnessLabel,
                    description,
                    status: aborted ? 'interrupted' : 'failed',
                    startedAt: childEntry.startedAt,
                    updatedAt: Date.now(),
                    model: modelLabel(model),
                });
                if (childMapper.hasOpenTurn()) {
                    sendEnvelopes(childMapper.endTurn(aborted ? 'cancelled' : 'failed', {
                        reason: aborted ? 'aborted' : 'error',
                    }));
                }
                sendEnvelopes([createEnvelope('agent', { t: 'stop' }, { subagent: childId, taskCall })]);
                return error instanceof Error ? error : new Error(String(error));
            };

            const cleanupChild = async () => {
                lifetime?.removeEventListener('abort', onAbort);
                backgroundAborters.delete(childId);
                childAgents.delete(childId);
                if (child) {
                    await child.abort(agentSystemCtx).catch(() => {});
                }
                await system.delete(agentSystemCtx, childId).catch(() => {});
            };

            const runChild = async (): Promise<string> => {
                if (lifetime?.aborted) {
                    throw new Error('Sub-agent was aborted.');
                }
                child = await system.create(agentSystemCtx, {
                    environment: currentAgentEnvironment(),
                }, {
                    id: childId,
                    ...(mainAgentId !== undefined ? { parent: mainAgentId } : {}),
                });
                const effort = normalizeHappyAgentEffort(args.effort) ?? runtime.defaultEffort;
                const permissionMode = callPermissionModes.get(call.id) ?? agentPermissionMode(toolCtx);
                await child.send(agentSystemCtx, {
                    role: 'user',
                    content: [{ type: 'text', text: args.prompt }],
                }, {
                    provider: providerId,
                    model,
                    effort,
                    permissionMode,
                });
                await child.waitForIdle();
                if (childEntry.error) {
                    throw new Error(childEntry.error);
                }
                return childEntry.text.trim();
            };

            if (background) {
                const record: BackgroundSubagentRecord = {
                    id: childId,
                    harness: harnessLabel,
                    model,
                    description,
                    status: 'running',
                    startedAt: childEntry.startedAt,
                    updatedAt: childEntry.startedAt,
                };
                backgroundSubagents.set(childId, record);
                if (backgroundSubagents.size > 100) {
                    const oldest = backgroundSubagents.values().next().value;
                    if (oldest) backgroundSubagents.delete(oldest.id);
                }
                void (async () => {
                    let status: BackgroundSubagentRecord['status'] = 'completed';
                    let output: string | undefined;
                    let errorText: string | undefined;
                    try {
                        output = await runChild();
                        finishChildSuccess(output);
                        record.output = output;
                    } catch (error) {
                        const aborted = abortedByCaller || lifetime?.aborted === true;
                        const normalized = finishChildFailure(error, aborted);
                        status = aborted ? 'interrupted' : 'failed';
                        errorText = normalized.message;
                        record.error = errorText;
                    } finally {
                        record.status = status;
                        record.updatedAt = Date.now();
                        await cleanupChild();
                        if (!shouldExit && harnessAgent) {
                            const detail = status === 'completed'
                                ? truncateToolText(output || '[no output]', 4000)
                                : (errorText || status);
                            const notice = `Background sub-agent ${childId} (${harnessLabel}) ${status}.\n${detail}\nCall agent_status(agent_id="${childId}") for details.`;
                            void harnessAgent.send(agentSystemCtx, {
                                role: 'user',
                                content: [{ type: 'text', text: notice }],
                            }, {
                                ...currentMessageOptions(),
                                metadata: { hideFromUser: true, backgroundAgentId: childId },
                            }).catch((sendError) => {
                                logger.debug('[happy-agent] background completion notice failed:', sendError);
                            });
                        }
                    }
                })();
                return {
                    agent_id: childId,
                    harness: harnessLabel,
                    model,
                    output: `Sub-agent started in background. Use agent_status with agent_id="${childId}" to collect its result.`,
                };
            }

            try {
                const output = await runChild();
                finishChildSuccess(output);
                return { agent_id: childId, harness: harnessLabel, model, output };
            } catch (error) {
                const aborted = abortedByCaller || lifetime?.aborted === true;
                throw finishChildFailure(error, aborted);
            } finally {
                await cleanupChild();
            }
        },
        toLLM(result) {
            const output = result.output || '[no output]';
            return [{
                type: 'text',
                text: truncateToolText(`Sub-agent ${result.agent_id} (${result.harness} · ${result.model}) finished:\n${output}`),
            }];
        },
    });
    happyTools.push(createAgentTool);
    happyTools.push(defineAgentTool({
        name: 'agent_status',
        description: 'Check the status and output of background sub-agents started with create_agent(background=true). Omit agent_id to list them all.',
        parameters: Type.Object({
            agent_id: Type.Optional(Type.String({ description: 'Sub-agent id returned by create_agent.' })),
        }),
        returnType: Type.Object({
            text: Type.String(),
            isError: Type.Boolean(),
        }),
        shouldReviewInAutoMode: () => false,
        async execute(_ctx, args) {
            if (args.agent_id) {
                const record = backgroundSubagents.get(args.agent_id);
                if (!record) {
                    return { text: `Background sub-agent ${args.agent_id} not found.`, isError: true };
                }
                return { text: JSON.stringify(record, null, 2), isError: false };
            }
            if (backgroundSubagents.size === 0) {
                return { text: 'No background sub-agents.', isError: false };
            }
            return { text: JSON.stringify([...backgroundSubagents.values()], null, 2), isError: false };
        },
        toLLM(value) {
            return [{ type: 'text', text: value.text }];
        },
        isError(value) {
            return value.isError;
        },
    }));
    happyTools.push(...createHappyPlatformTools({
        getSession: () => session,
        peerId: sessionTag,
        getBridgeToken: () => bridgeAdapter?.token ?? null,
        getA2aMessageUri: async () => {
            if (opts.startedBy === 'daemon') {
                return (await getDaemonA2aMessageUri(session.sessionId)) ?? '';
            }
            return happyServer?.a2aUrl ?? '';
        },
        getWorkspacePath: () => process.cwd(),
        isInboxTurnActive: () => inboxTurnActive,
        requestPermission: async (callId, toolName, input) => {
            if (!permissionHandler) throw new Error('Permission handler is not ready');
            return await permissionHandler.requestPermission(callId, toolName, input);
        },
    }));

    let currentModel = runtime.model;
    let currentProfileSignature = providerEnvSignature(process.env);
    let currentEffort = runtime.defaultEffort;
    let currentPermissionMode: AgentPermissionMode | undefined;
    let messageDeliveryChain = Promise.resolve();
    const inboxBackoffSettings = resolveA2AInboxBackoffSettings();

    function currentMessageOptions() {
        return {
            provider: HAPPY_AGENT_PROVIDER_ID,
            model: currentModel,
            effort: currentEffort,
            profile: currentProfileSignature,
            ...(currentPermissionMode ? { permissionMode: currentPermissionMode } : {}),
        };
    }

    function clearInboxBackoffTimer(): void {
        if (inboxBackoffTimer !== null) {
            clearTimeout(inboxBackoffTimer);
            inboxBackoffTimer = null;
        }
    }

    function scheduleInboxRetry(delayMs: number): void {
        clearInboxBackoffTimer();
        if (delayMs <= 0) return;
        inboxBackoffTimer = setTimeout(() => {
            inboxBackoffTimer = null;
            peekInbox();
        }, delayMs);
        inboxBackoffTimer.unref?.();
    }

    function settleInboxTurn(succeeded: boolean): void {
        if (!inboxTurnActive) {
            if (succeeded) {
                inboxBackoffStreak = 0;
                inboxBackoffUntil = 0;
            }
            peekInbox();
            return;
        }
        if (!inboxTurnAccepted) {
            // The inbox turn is still queued behind this turn; it settles when it actually runs.
            return;
        }
        inboxTurnActive = false;
        inboxTurnAccepted = false;
        if (succeeded && isA2AInboxTurnConsumed(session.getA2AInbox())) {
            inboxBackoffStreak = 0;
            inboxBackoffUntil = 0;
        } else {
            inboxBackoffStreak += 1;
            inboxBackoffUntil = Date.now() + a2aInboxBackoffDelayMs(inboxBackoffStreak, inboxBackoffSettings);
            logger.debug(
                `[happy-agent] A2A inbox turn unfinished; backing off ${inboxBackoffUntil - Date.now()}ms (streak ${inboxBackoffStreak})`,
            );
            if (inboxBackoffStreak >= 4) {
                const unread = listA2AInboxMessages(session.getA2AInbox(), { unreadOnly: true });
                if (unread.length > 0) {
                    session.markA2AMessagesRead(unread.map((message) => message.id));
                    inboxBackoffStreak = 0;
                    inboxBackoffUntil = 0;
                }
            }
        }
        if (isA2AInboxBackoffActive(inboxBackoffUntil)) {
            scheduleInboxRetry(inboxBackoffUntil - Date.now());
        }
        peekInbox();
    }

    function peekInbox(): void {
        if (inboxTurnQueued || inboxTurnActive) return;
        if (isA2AInboxBackoffActive(inboxBackoffUntil)) {
            scheduleInboxRetry(inboxBackoffUntil - Date.now());
            return;
        }
        if (!session.shouldEnqueueA2AInboxTurn()) return;
        inboxTurnQueued = true;
        messageDeliveryChain = messageDeliveryChain.then(async () => {
            inboxTurnQueued = false;
            if (!harnessAgent || inboxTurnActive || !session.shouldEnqueueA2AInboxTurn()) return;
            const inbox = session.getA2AInbox();
            if (!hasUnreadA2AInboxMessages(inbox)) return;
            const snapshotPath = writeA2AInboxSnapshot(process.cwd(), session.sessionId, createId(), inbox);
            const notification = buildA2AInboxNotificationWithPreview(inbox);
            const prompt = buildA2ATurnPromptForHappy(notification, snapshotPath, getA2AUnreadCount(inbox));
            inboxTurnActive = true;
            inboxTurnAccepted = false;
            await harnessAgent.send(agentSystemCtx, {
                role: 'user',
                content: [{ type: 'text', text: prompt }],
            }, {
                ...currentMessageOptions(),
                metadata: { inboxTurn: true, hideFromUser: true },
            });
        }).catch((error) => {
            inboxTurnQueued = false;
            inboxTurnActive = false;
            inboxTurnAccepted = false;
            logger.warn(`[happy-agent] A2A inbox turn failed: ${errorMessage(error)}`);
        });
    }

    function enqueueBridgeTurn(turn: BridgeInboundTurn): boolean {
        if (bridgeTurnIds.has(turn.msgId)) return false;
        bridgeTurnIds.add(turn.msgId);
        if (bridgeTurnIds.size > 1000) {
            const first = bridgeTurnIds.values().next().value;
            if (first !== undefined) bridgeTurnIds.delete(first);
        }
        messageDeliveryChain = messageDeliveryChain.then(async () => {
            if (!harnessAgent) throw new Error('Agent is not ready for bridge turns.');
            await harnessAgent.send(agentSystemCtx, {
                role: 'user',
                content: [{ type: 'text', text: formatBridgeTurnText(turn) }],
            }, {
                ...currentMessageOptions(),
                metadata: { bridgeTurnMsgId: turn.msgId },
            });
        }).catch((error) => {
            logger.warn(`[happy-agent] bridge turn failed: ${errorMessage(error)}`);
        });
        return true;
    }

    const handleUserMessage = async (message: UserMessage): Promise<void> => {
        if (!harnessAgent) return;
        if (isA2ATriggerMessage(message.meta)) {
            logger.debug('[happy-agent] A2A trigger received; poking inbox');
            peekInbox();
            return;
        }
        const blocks: SessionInputBlock[] = [];
        const text = getUserMessageText(message);
        if (text) {
            blocks.push({ type: 'text', text });
        }
        blocks.push(...happyAttachmentBlocks(getUserMessageFiles(message)));
        if (blocks.length === 0) return;

        let profileChanged = false;
        if (message.meta?.environmentVariables) {
            applyProfileEnvToProcess(message.meta.environmentVariables);
            const nextSignature = providerEnvSignature(process.env);
            if (nextSignature !== currentProfileSignature) {
                try {
                    const nextRuntime = await resolveHappyHarnessRuntime(process.env);
                    providers.remove(HAPPY_AGENT_PROVIDER_ID);
                    providers.add(HAPPY_AGENT_PROVIDER_ID, nextRuntime.provider, nextRuntime.kind);
                    runtime = nextRuntime;
                    currentProfileSignature = nextSignature;
                    profileChanged = true;
                    currentModel = nextRuntime.model;
                    logger.debug(`[happy-agent] profile env changed: provider=${nextRuntime.kind} model=${nextRuntime.model}`);
                    const refreshedHarnesses = createForeignHarnesses(harnessStateRoot, process.env, askForeignPermission);
                    for (const harness of refreshedHarnesses) {
                        if (!registeredHarnessIds.has(harness.id)) {
                            providers.add(harness.id, () => harness.createProvider(process.env), 'foreign');
                            registeredHarnessIds.add(harness.id);
                        }
                    }
                    foreignHarnesses = refreshedHarnesses;
                } catch (error) {
                    logger.warn(`[happy-agent] could not switch provider from profile env: ${errorMessage(error)}`);
                }
            }
        }

        const requestedModel = profileChanged
            ? runtime.model
            : resolveRequestedModel(message.meta?.model, runtime);
        const requestedEffort = normalizeHappyAgentEffort(message.meta?.effort)
            ?? normalizeHappyAgentEffort(message.meta?.model)
            ?? runtime.defaultEffort;
        const permissionMode = toAgentPermissionMode(message.meta?.permissionMode);

        const modelChanged = requestedModel !== currentModel;
        currentModel = requestedModel;
        currentEffort = requestedEffort;
        if (permissionMode) currentPermissionMode = permissionMode;
        const thoughtLevels = runtime.models[0]?.effortLevels.map((effort) => ({
            code: effort,
            value: effortLabel(effort),
        })) ?? [];
        void session.updateMetadata((currentMetadata) => ({
            ...currentMetadata,
            ...(profileChanged ? {
                models: runtime.models.map((model) => ({ code: model.id, value: model.name })),
                ...(thoughtLevels.length > 0 ? { thoughtLevels } : {}),
            } : {}),
            currentModelCode: requestedModel,
            ...(modelChanged || profileChanged ? { sessionModel: runtime.modelName } : {}),
            currentThoughtLevelCode: requestedEffort,
            ...(message.meta?.permissionMode
                ? { currentOperatingModeCode: toAppPermissionMode(permissionMode ?? 'auto') }
                : {}),
        })).catch((error) => logger.debug('[happy-agent] metadata update failed:', error));

        const options = {
            provider: HAPPY_AGENT_PROVIDER_ID,
            model: requestedModel,
            effort: requestedEffort,
            profile: currentProfileSignature,
            ...(permissionMode ? { permissionMode } : {}),
        };
        const queued = { role: 'user' as const, content: blocks };
        const steering = (message.meta as { steering?: boolean } | undefined)?.steering === true;
        if (steering && harnessAgent.active) {
            await harnessAgent.steer(agentSystemCtx, queued, options);
        } else {
            await harnessAgent.send(agentSystemCtx, queued, options);
        }
    };
    userMessageHandler = (message) => {
        messageDeliveryChain = messageDeliveryChain
            .then(() => handleUserMessage(message))
            .catch((error) => logger.warn(`[happy-agent] message delivery failed: ${errorMessage(error)}`));
    };
    session.onUserMessage(userMessageHandler);
    happyServer = await startHappyServer(() => session, {
        useDaemonA2ARoute: opts.startedBy === 'daemon',
        onA2aMessage: (message) => userMessageHandler?.(message),
        workspacePath: process.cwd(),
        bridge: {
            peerId: sessionTag,
            getToken: () => bridgeAdapter?.token ?? null,
            onTurn: async (turn) => ({ accepted: true, queued: enqueueBridgeTurn(turn) }),
        },
    });
    bridgeAdapter = new BridgeSessionAdapter({
        peerId: sessionTag,
        agent: 'happy-agent',
        inboundUrl: happyServer.url,
        directory: process.cwd(),
    });
    bridgeAdapter.start();
    pruneA2AInboxOnSessionStart('happy-agent', process.cwd(), session.sessionId, opts.startedBy === 'daemon');
    session.on('a2aMessageReceived', () => peekInbox());
    peekInbox();
    writeSessionPidFile(session.sessionId);

    registerSessionHandlers(session);
    startLanSocket();

    const textFlushInterval = setInterval(() => {
        const envelopes = [
            ...mapper.flushText(),
            ...[...childAgents.values()].flatMap((child) => child.mapper.flushText()),
        ];
        if (envelopes.length > 0) {
            sendEnvelopes(envelopes);
        }
    }, 80);

    process.once('exit', () => lanSocketRef.stop?.());
    const triggerExit = (reason: string) => {
        if (shouldExit) return;
        shouldExit = true;
        logger.debug(`[happy-agent] exiting (${reason})`);
        resolveExit();
    };
    process.on('SIGTERM', () => triggerExit('SIGTERM'));
    process.on('SIGINT', () => triggerExit('SIGINT'));
    process.on('SIGHUP', () => triggerExit('SIGHUP'));

    sendEnvelopes(mapper.startSession());
    session.sendSessionEvent({ type: 'ready' });

    try {
        await exitPromise;
    } finally {
        removeSessionPidFile();
        lanSocketRef.stop?.();
        clearInboxBackoffTimer();
        try {
            await bridgeAdapter?.stop();
        } catch (error) {
            logger.debug('[happy-agent] bridge stop failed:', error);
        }
        try {
            happyServer?.stop();
        } catch (error) {
            logger.debug('[happy-agent] Happy server stop failed:', error);
        }
        if (reportToDaemonInterval !== null) {
            clearInterval(reportToDaemonInterval);
        }
        clearInterval(textFlushInterval);
        reconnectionHandle?.cancel();

        try {
            if (harnessAgent) {
                await harnessAgent.abort(agentSystemCtx).catch(() => {});
            }
            if (system) {
                await system.close(agentSystemCtx);
            }
        } catch (error) {
            logger.debug('[happy-agent] agent system close failed:', error);
        }
        try {
            await sandboxCleanup?.();
        } catch (error) {
            logger.debug('[happy-agent] sandbox cleanup failed:', error);
        }
        try {
            await databaseConnection?.close();
        } catch (error) {
            logger.debug('[happy-agent] database close failed:', error);
        }

        try {
            await session.updateMetadata((currentMetadata) => ({
                ...currentMetadata,
                lifecycleState: 'archived',
                lifecycleStateSince: Date.now(),
                archivedBy: 'cli',
                archiveReason: 'Session ended',
                expectedStatus: 'offline',
                expectedStatusSince: Date.now(),
            }));
            session.sendSessionDeath();
            await session.flush();
            await session.close();
        } catch (error) {
            logger.debug('[happy-agent] session close failed:', error);
        }
    }
}
