import { createHash, randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { createId } from '@paralleldrive/cuid2';
import { createRootContext, type Context } from '@steve.kite/stdlib';
import {
    AgentStorage,
    AgentSystemLocal,
    AgentProviders,
    agentEnvironment,
    currentAgentEnvironment,
    openAgentSQLiteDatabase,
    type Agent,
    type AgentBaseMessageOptions,
    type AgentModule,
    type AgentModuleScope,
    type AgentPermissionMode,
    type AnyAgentTool,
} from '@slopus/happy-agent-base';
import { Type } from '@sinclair/typebox';
import type { ProviderUsage, SessionContext, SessionInputBlock, SessionSystemMessage } from '@slopus/happy-providers';
import {
    createEnvelope,
    type AgentWireContextUsage,
    type AgentWireDraft,
    type AgentWireDraftValue,
    type AgentWireMessage,
    type AgentWireMode,
    type AgentWireRun,
    type AgentWireSlashCommand,
    type SessionEnvelope,
} from '@slopus/happy-wire';
import { agentPermissionMode, defineAgentTool } from '@slopus/happy-agent-base';

import { ApiClient } from '@/api/api';
import type { ApiSessionClient } from '@/api/apiSession';
import { getUserMessageFiles, getUserMessageText, type Metadata, type UserMessage } from '@/api/types';
import { configuration } from '@/configuration';
import { getDaemonA2aMessageUri, notifyDaemonSessionStarted } from '@/daemon/controlClient';
import { initialMachineMetadata } from '@/daemon/run';
import { forwardAgentApiEventToDaemon, forwardProviderUsageToDaemon, listDaemonProfiles, reportLanDelivery, resolveDaemonProfile, selectDaemonSmartProfileDetailed, startUnixSocketClient } from '@/daemon/unixSocketClient';
import { registerKillSessionHandler } from '@/claude/registerKillSessionHandler';
import { startHappyServer } from '@/claude/utils/startHappyServer';
import { createMemoryServiceBridge, memoryInstructionsForSession, memoryScopeInputForSession } from '@/memory/tools';
import { BridgeSessionAdapter } from '@/bridge/adapter';
import { formatBridgeTurnText } from '@/bridge/protocol';
import type { BridgeInboundTurn } from '@/bridge/types';
import { isA2ATriggerMessage, pruneA2AInboxOnSessionStart } from '@/a2a/inboxTurnController';
import { Credentials, readSettings, removeSessionPidFile, writeSessionPidFile, type SandboxConfig } from '@/persistence';
import { initializeSandbox } from '@/sandbox/manager';
import { logger } from '@/ui/logger';
import { createSessionMetadata } from '@/utils/createSessionMetadata';
import { applyProfileEnvToProcess, initialProfileIdFromEnv, isolatedProfileEnv } from '@/utils/profileEnv';
import { applyChildNetworkProxyPolicy } from '@/utils/networkProxy';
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
import { createHappyHarnessTools, happyHarnessToolSurface, type HappyHarnessToolSurface } from './tools';
import {
    buildAgentsMdSupersedingNotice,
    buildHappyHarnessSystemPrompt,
    collectAgentsMdSnapshot,
    type HappyHarnessAgentsMdSnapshot,
    type HappyHarnessSystemPromptOptions,
} from './systemPrompt';
import { happyUserInputBlocks } from './attachments';
import { discoverHappyHarnessSlashCommands, parseSkillSlashCommand } from './slashCommands';
import { createHappyPlatformTools } from './platformTools';
import { createHappyHarnessRuntimeTools, type HappyHarnessTodo } from './runtimeTools';
import { createHappyHarnessArtifactBridge } from './artifactTools';
import { createHappyHarnessMcpRuntime, type HappyHarnessMcpRuntime } from './mcpTools';
import { goalPromptFor, goalToActiveGoal, parseHappyGoalCommand, type HappyHarnessGoal, type HappyHarnessGoalStatus } from './goals';
import { HappyHarnessAgentApi, readLegacyAgentProjectionEntries } from './agentApi';
import { agentWireUserMessageFromUserMessage, HappyHarnessAgentApiEventProducer } from './agentApiEvents';
import { buildHappyHarnessDaemonConfig, HappyHarnessConfigPatchStore } from './daemonConfig';
import {
    HappyHarnessProcessRegistry,
    type AgentApiBackgroundProcess,
    type HappyHarnessProcessOutputDetail,
} from './backgroundProcesses';
import type { AgentApiRequest, AgentApiResponse } from '@/daemon/agentApiTypes';
import { reconcileSubagentRecords } from './subagentReconcile';
import { createHappyToolSandbox, type HappyToolSandbox } from './toolSandbox';
import { createForeignHarnesses, type ForeignPermissionAsker, type HappyForeignHarnessModel } from './foreignHarnesses';
import { InboxTurnScheduler } from './inboxTurnScheduler';
import { BridgeTurnTracker } from './bridgeTurnTracker';
import { BackgroundSubagents, type BackgroundSubagentRecord } from './backgroundSubagents';
import {
    happyProfileSignature,
    registerForeignHarnessProviders,
    registerHappyProvider,
    switchHappyHarnessProfile,
} from './profileRuntime';
import { resolveHappyHarnessModel, selectHappyModelCode } from './modelTiers';
import { autoCompactWindowForModel, contextWindowForModel } from './modelContext';
import type { PermissionResult } from '@/utils/BasePermissionHandler';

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
    /** Provider id the child resolves (for example `happy` or `claude-code`). */
    readonly model: string;
    modelLabel: string;
    /** Foreign harness prefix (for example `claude-code`) used to normalize follow-up model ids. */
    readonly foreignHarnessId?: string;
    /** Context window per foreign model id, used when a follow-up switches the model. */
    readonly modelContextWindows?: Readonly<Record<string, number>>;
    /** Provider-reported serving model, once the child's response reports it. */
    actualModel?: string;
    readonly description: string;
    readonly taskCall: string;
    readonly startedAt: number;
    text: string;
    error: string | undefined;
    /** Live base agent once the child has run; retained so follow-ups keep its history. */
    agent: Agent<AnyAgentTool, any> | null;
    providerId: string;
    effort: NonNullable<AgentBaseMessageOptions['effort']>;
    permissionMode: AgentPermissionMode;
    /** Cancels the currently running child turn; installed by the create_agent closure. */
    abort: (() => void) | null;
    abortRequested: boolean;
    contextTokens: number | null;
    contextWindow: number | null;
    autoCompactWindow: number | null;
};

/** Flush streamed assistant text at this cadence instead of one envelope per token. */
const STREAM_FLUSH_INTERVAL_MS = 80;

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

function modelLabel(model: string): string {
    const slash = model.indexOf('/');
    return slash >= 0 && slash < model.length - 1 ? model.slice(slash + 1) : model;
}

/** The actual serving model a provider reported for the response in progress. */
function reportedModelFromEvent(event: unknown): string | undefined {
    if (!event || typeof event !== 'object') return undefined;
    const record = event as { type?: unknown; model?: unknown };
    if (record.type !== 'session_model') return undefined;
    return typeof record.model === 'string' && record.model.trim().length > 0
        ? record.model.trim()
        : undefined;
}

function truncateToolText(text: string, max = 30_000): string {
    return text.length <= max ? text : `${text.slice(0, max)}\n…[truncated ${text.length - max} chars]`;
}

function effortLabel(effort: string): string {
    return effort.charAt(0).toUpperCase() + effort.slice(1);
}

function contextModelForRuntime(
    runtime: HappyHarnessRuntimeConfig,
    requestedCode: string | null | undefined,
    resolvedModel: string,
): string {
    const raw = runtime.contextModelFor?.(requestedCode)?.trim();
    return raw && raw.length > 0 ? raw : resolvedModel;
}

function contextWindowForRuntimeModel(
    runtime: HappyHarnessRuntimeConfig,
    requestedCode: string | null | undefined,
    resolvedModel: string,
): number {
    return contextWindowForModel(
        contextModelForRuntime(runtime, requestedCode, resolvedModel),
        { env: runtime.env },
    );
}

function autoCompactWindowForRuntimeModel(
    runtime: HappyHarnessRuntimeConfig,
    requestedCode: string | null | undefined,
    resolvedModel: string,
): number {
    const contextModel = contextModelForRuntime(runtime, requestedCode, resolvedModel);
    const contextWindow = contextWindowForModel(contextModel, { env: runtime.env });
    return autoCompactWindowForModel(contextModel, {
        env: runtime.env,
        contextWindow,
    });
}

function metadataModelOptions(runtime: HappyHarnessRuntimeConfig) {
    return runtime.modelOptions.map((model) => {
        const resolvedModel = resolveHappyHarnessModel(runtime, model.code);
        return {
            code: model.code,
            value: model.name,
            ...(model.description ? { description: model.description } : {}),
            contextTokens: contextWindowForRuntimeModel(runtime, model.code, resolvedModel),
        };
    });
}

function modelOptionsChanged(
    current: Metadata['models'],
    next: ReturnType<typeof metadataModelOptions>,
): boolean {
    if (!current || current.length !== next.length) return true;
    return next.some((model, index) => {
        const existing = current[index];
        return !existing
            || existing.code !== model.code
            || existing.value !== model.value
            || (existing.description ?? null) !== (model.description ?? null)
            || existing.contextTokens !== model.contextTokens;
    });
}

/** Rough context size after a compaction, used only for the activity row's estimate. */
function estimateCompactionContextTokens(context: SessionContext): number | undefined {
    const contentChars = (content: readonly any[]): number => {
        let chars = 0;
        for (const block of content) {
            if (!block || typeof block !== 'object') continue;
            if (block.type === 'text' || block.type === 'reasoning') {
                chars += typeof block.text === 'string' ? block.text.length : 0;
            } else if (block.type === 'image') {
                // Vision input is billed by tiles, not by the base64 payload's bytes.
                chars += 4_000;
            } else if (block.type === 'tool_call_request' || block.type === 'tool_call') {
                chars += (typeof block.name === 'string' ? block.name.length : 0)
                    + (typeof block.arguments === 'string'
                        ? block.arguments.length
                        : JSON.stringify(block.arguments ?? {}).length);
            } else if (block.type === 'tool_result') {
                chars += 40 + contentChars(Array.isArray(block.content) ? block.content : []);
            }
        }
        return chars;
    };
    let chars = context.instructions.length + 40;
    for (const message of context.messages) {
        if (message.role === 'compaction') {
            chars += message.content?.length ?? 0;
        } else if ('content' in message && Array.isArray(message.content)) {
            chars += contentChars(message.content as readonly any[]);
        }
        chars += 16;
    }
    return chars > 40 ? Math.max(1, Math.round(chars / 4)) : undefined;
}

type FailureResolutionUpdate = {
    messageId: string;
    action: 'retried' | 'switched' | 'handled';
    model?: string;
};

function parseFailureResolutionUpdate(value: unknown): FailureResolutionUpdate | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const raw = value as Record<string, unknown>;
    const messageId = typeof raw.messageId === 'string' ? raw.messageId.trim() : '';
    if (!messageId) return null;
    if (raw.action !== 'retried' && raw.action !== 'switched' && raw.action !== 'handled') return null;
    if (raw.model !== undefined && typeof raw.model !== 'string') return null;
    return {
        messageId,
        action: raw.action,
        ...(typeof raw.model === 'string' && raw.model.length > 0 ? { model: raw.model } : {}),
    };
}

/**
 * The Smart Profile harness a create_agent child runs under. The Happy harness uses the family
 * of the main session's provider; providers without a Smart Profile (Grok, OpenAI-compatible,
 * opencode) keep inheriting this session's credentials.
 */
export function smartProfileHarnessForChild(
    childHarness: string,
    mainKind: string,
): 'claude' | 'codex' | 'agy' | undefined {
    switch (childHarness) {
        case 'claude-code':
            return 'claude';
        case 'codex-cli':
            return 'codex';
        case 'antigravity':
        case 'agy':
            return 'agy';
        case 'happy':
        case 'happy-agent':
            return mainKind === 'claude' || mainKind === 'codex' ? mainKind : undefined;
        default:
            return undefined;
    }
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
    let currentProfileId: string | null = initialProfileIdFromEnv() ?? null;
    const forwardAccountUsage = (profileId: string | null | undefined, usage: ProviderUsage): void => {
        if (!profileId) return;
        const harness = usage.vendor === 'claude' ? 'claude' : usage.vendor === 'codex' ? 'codex' : null;
        if (!harness) return;
        forwardProviderUsageToDaemon({ profileId, harness, usage });
    };
    const forwardCurrentAccountUsage = (usage: ProviderUsage): void => {
        forwardAccountUsage(currentProfileId, usage);
    };
    const codexAuthRuntimeOptions = (() => {
        const encryption = opts.credentials.encryption;
        if (encryption.type !== 'dataKey' || !encryption.signPublicKey) return {};
        return {
            machineKey: encryption.machineKey,
            accountSigningPublicKey: encryption.signPublicKey,
            relayUrl: configuration.relayUrl ?? process.env.HAPPY_RELAY_URL ?? null,
        };
    })();

    // The provider is resolved before the session so a missing App profile fails with a clear
    // message instead of leaving a session that cannot answer.
    let runtime = await resolveHappyHarnessRuntime(process.env, {
        happyHomeDir: configuration.happyHomeDir,
        sessionKey: sessionTag,
        ...codexAuthRuntimeOptions,
        onAccountUsage: forwardCurrentAccountUsage,
    });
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
    const initialModelCode = runtime.defaultModelCode;
    const initialModel = resolveHappyHarnessModel(runtime, initialModelCode);
    const metadata: Metadata = {
        ...baseMetadata,
        models: metadataModelOptions(runtime),
        currentModelCode: initialModelCode,
        sessionModel: modelLabel(initialModel),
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

    let session: ApiSessionClient;
    let reportToDaemonInterval: ReturnType<typeof setInterval> | null = null;
    let textFlushInterval: ReturnType<typeof setInterval> | null = null;
    const currentDaemonMetadata = (): Metadata => ({
        ...daemonMetadata,
        ...(session?.getMetadata?.() ?? {}),
        ...(Object.prototype.hasOwnProperty.call(metadata, 'profileId')
            ? { profileId: metadata.profileId }
            : {}),
        hostPid: process.pid,
        sessionTag,
    });
    const reportSessionToDaemon = (sessionId: string) => {
        notifyDaemonSessionStarted(sessionId, currentDaemonMetadata(), reportIdentity).catch((err) =>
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
    let harnessAgent: Agent<AnyAgentTool, any> | null = null;
    let permissionHandler: HappyAgentPermissionHandler | null = null;
    let system: AgentSystemLocal<any> | null = null;
    let databaseConnection: Awaited<ReturnType<typeof openAgentSQLiteDatabase>> | null = null;
    let sandboxCleanup: (() => Promise<void>) | null = null;
    let mcpRuntime: HappyHarnessMcpRuntime | null = null;
    let activeGoal: HappyHarnessGoal | null = null;
    let bridgeAdapter: BridgeSessionAdapter | null = null;
    let happyServer: Awaited<ReturnType<typeof startHappyServer>> | null = null;
    const bridgeTurns = new BridgeTurnTracker(() => bridgeAdapter);
    const backgroundSubagents = new BackgroundSubagents();
    let inboxScheduler: InboxTurnScheduler | null = null;
    const agentSystemCtx = createRootContext().named('happy-agent');
    let mainAgentId: string | undefined;
    let shouldExit = false;
    let resolveExit!: () => void;
    const exitPromise = new Promise<void>((resolve) => {
        resolveExit = resolve;
    });
    let userMessageHandler: ((message: UserMessage) => void) | null = null;
    let agentApiHandler: ((request: AgentApiRequest) => Promise<AgentApiResponse>) | null = null;
    let agentApiEvents: HappyHarnessAgentApiEventProducer | null = null;
    let vaultProfileSummaries: { id: string; name: string }[] = [];
    let noticedProfileSignature: string | null = null;
    let pendingProfileNotice: SessionSystemMessage | null = null;
    let lastCreateAgentDescription = '';
    const lanSocketRef: { stop: (() => void) | null } = { stop: null };

    const sendEnvelopes = (envelopes: SessionEnvelope[]) => {
        for (const envelope of envelopes) {
            if (verbose) {
                logger.debug(`[happy-agent] envelope ${envelope.ev.t}${envelope.turn ? ` turn=${envelope.turn}` : ''}`);
            }
            // Presence covers the foreground turn, not just model output: clients that are not
            // holding the message log still draw this session as working until turn-end.
            if (envelope.subagent === undefined) {
                if (envelope.ev.t === 'turn-start') session.setThinking(true);
                else if (envelope.ev.t === 'turn-end') session.setThinking(false);
            }
            session.sendSessionProtocolMessage(envelope);
            agentApiEvents?.onEnvelope(envelope);
        }
        if (envelopes.length > 0) {
            void session.flush().catch((error) => logger.debug('[happy-agent] flush failed:', error));
        }
    };

    const flushBufferedText = () => {
        const envelopes = [
            ...mapper.flushText(),
            ...[...childAgents.values()].flatMap((entry) => entry.mapper.flushText()),
        ];
        if (envelopes.length > 0) {
            sendEnvelopes(envelopes);
        }
    };

    const refreshVaultProfiles = async (): Promise<void> => {
        try {
            const profiles = await listDaemonProfiles();
            if (profiles) {
                vaultProfileSummaries = profiles.map((profile) => ({ id: profile.id, name: profile.name }));
                logger.debug(`[happy-agent] vault profiles refreshed: ${vaultProfileSummaries.map((profile) => `${profile.id.slice(0, 8)} (${profile.name})`).join(', ')}`);
                const signature = vaultProfileSummaries.map((profile) => `${profile.id}:${profile.name}`).join('\n');
                if (signature !== noticedProfileSignature) {
                    noticedProfileSignature = signature;
                    pendingProfileNotice = {
                        role: 'system',
                        content: [{
                            type: 'text',
                            text: [
                                '# Daemon profile directory',
                                'Current daemon vault profile directory (authoritative for this session; ignore any earlier profile list in the conversation):',
                                ...vaultProfileSummaries.map((profile) => `- ${profile.id} (${profile.name})`),
                                'Use this list and the current create_agent tool description when asked which profiles exist or when choosing a profile for create_agent.',
                            ].join('\n'),
                        }],
                    };
                }
            }
        } catch (error) {
            logger.debug('[happy-agent] could not list vault profiles:', error);
        }
    };

    const sendLocalNotice = (text: string) => {
        sendEnvelopes([createEnvelope('agent', { t: 'service', text })]);
    };

    const syncGoalState = (goal: HappyHarnessGoal | null) => {
        const previous = activeGoal;
        activeGoal = goal;
        if (goal) {
            try {
                session.updateAgentState((state) => ({
                    ...state,
                    activeGoal: goalToActiveGoal(goal),
                }));
            } catch (error) {
                logger.debug('[happy-agent] goal agentState update failed:', error);
            }
            sendEnvelopes([createEnvelope('agent', {
                t: 'goal-status',
                condition: goal.condition,
                met: goal.status === 'met',
                ...(goal.status === 'pending' ? { sentinel: true } : {}),
                ...(goal.status === 'failed' ? { failed: true } : {}),
                ...(goal.reason ? { reason: goal.reason } : {}),
                ...(goal.status !== 'pending' ? { iterations: goal.iterations ?? 0 } : {}),
            })]);
            return;
        }
        try {
            session.updateAgentState((state) => ({
                ...state,
                activeGoal: null,
            }));
        } catch (error) {
            logger.debug('[happy-agent] goal clear agentState update failed:', error);
        }
        if (previous) agentApiEvents?.onAgentUpdated({ activeGoal: null });
    };

    const goalBridge = {
        get: () => activeGoal,
        set: (condition: string) => {
            const now = Date.now();
            const next: HappyHarnessGoal = {
                condition,
                status: 'pending',
                iterations: 0,
                createdAt: now,
                updatedAt: now,
            };
            syncGoalState(next);
            return next;
        },
        complete: (status: HappyHarnessGoalStatus, completion: { reason?: string; iterations?: number } = {}) => {
            if (!activeGoal) return null;
            const next: HappyHarnessGoal = {
                ...activeGoal,
                status,
                ...(completion.reason !== undefined ? { reason: completion.reason } : {}),
                ...(completion.iterations !== undefined ? { iterations: completion.iterations } : {}),
                updatedAt: Date.now(),
            };
            syncGoalState(next);
            return next;
        },
        clear: () => {
            const previous = activeGoal;
            if (previous) syncGoalState(null);
            return previous;
        },
    };

    let currentTodos: HappyHarnessTodo[] | null = null;
    const getTodos = (): HappyHarnessTodo[] => {
        if (currentTodos === null) {
            currentTodos = (((session.getAgentState() as { todos?: HappyHarnessTodo[] } | null)?.todos) ?? []).map((todo) => ({ ...todo }));
        }
        return currentTodos;
    };
    const todoBridge = {
        update: (todos: HappyHarnessTodo[]) => {
            const oldTodos = getTodos().map((todo) => ({ ...todo }));
            currentTodos = todos.map((todo) => ({ ...todo }));
            try {
                session.updateAgentState((state) => ({
                    ...(state as typeof state & { todos?: HappyHarnessTodo[] }),
                    todos: currentTodos!,
                }));
            } catch (error) {
                logger.debug('[happy-agent] todo agentState update failed:', error);
            }
            return { oldTodos, newTodos: currentTodos.map((todo) => ({ ...todo })) };
        },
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
            return session.rpcHandlerManager.handleRequest({
                method: `${session.sessionId}:${rpc.method}`,
                params: rpc.params ?? '',
            });
        }, () => session.getPresence(), () => { void refreshVaultProfiles(); },
        (request) => agentApiHandler
            ? agentApiHandler(request as AgentApiRequest)
            : Promise.resolve<AgentApiResponse>({ ok: false, error: 'agent api is not ready', reason: 'error' }));
    };

    async function handleAbort(subagent?: string): Promise<void> {
        if (subagent !== undefined) {
            const entry = childAgents.get(subagent);
            if (!entry) throw new Error(`Sub-agent ${subagent} not found`);
            entry.abortRequested = true;
            await permissionHandler?.cancelQuestionsForAgent(subagent);
            if (entry.abort) {
                entry.abort();
            } else if (entry.agent) {
                await entry.agent.abort(agentSystemCtx).catch((error) => {
                    logger.debug('[happy-agent] child abort failed:', error);
                });
            }
            return;
        }
        permissionHandler?.reset();
        backgroundSubagents.abortAll();
        if (!harnessAgent) {
            return;
        }
        await harnessAgent.abort(agentSystemCtx).catch((error) => {
            logger.debug('[happy-agent] abort failed:', error);
        });
    }

    const applyFailureResolution = async (
        target: ApiSessionClient,
        resolution: FailureResolutionUpdate,
    ): Promise<void> => {
        await target.updateMetadata((currentMetadata) => {
            const existing = currentMetadata.failureResolutions ?? {};
            const next = {
                ...existing,
                [resolution.messageId]: {
                    action: resolution.action,
                    ...(resolution.model ? { model: resolution.model } : {}),
                    at: Date.now(),
                },
            };
            const entries = Object.entries(next);
            if (entries.length > 250) {
                entries.sort((left, right) => (left[1].at ?? 0) - (right[1].at ?? 0));
                return {
                    ...currentMetadata,
                    failureResolutions: Object.fromEntries(entries.slice(-250)),
                };
            }
            return { ...currentMetadata, failureResolutions: next };
        });
    };

    const updateSubagentStatus = (
        id: string,
        status: 'running' | 'completed' | 'failed' | 'interrupted' | 'pending' | 'paused',
    ): void => {
        const existing = session.getAgentState()?.subagents?.find((candidate) => candidate.id === id);
        if (!existing) return;
        if (existing.status === status) return;
        session.updateSubagent({ ...existing, status, updatedAt: Date.now() });
    };

    const retryFailedTurnForMessage = async (messageId: string): Promise<void> => {
        await applyFailureResolution(session, { messageId, action: 'retried' });
        if (!harnessAgent) throw new Error('Agent is not ready');
        // Continue the settled failed turn without creating another App-visible prompt
        // bubble: the original user message remains in durable history, and this system
        // nudge asks the model to answer it again.
        await harnessAgent.send(agentSystemCtx, {
            role: 'system',
            content: [{ type: 'text', text: 'The previous turn failed. Retry the request now.' }],
        }, currentMessageOptions());
    };

    const switchFailedTurnForMessage = async (
        messageId: string,
        modelCode: string,
        modelLabelValue?: string,
    ): Promise<void> => {
        const resolutionModel = modelLabelValue && modelLabelValue.length > 0 ? modelLabelValue : modelCode;
        await applyFailureResolution(session, {
            messageId,
            action: 'switched',
            ...(resolutionModel.length > 0 ? { model: resolutionModel } : {}),
        });
        if (!harnessAgent) throw new Error('Agent is not ready');
        if (modelCode.length > 0) {
            const selected = selectHappyModelCode(runtime, modelCode, currentModelCode);
            const requestedModel = resolveHappyHarnessModel(runtime, selected);
            currentModel = requestedModel;
            currentModelCode = selected;
            mainReportedModel = undefined;
            currentContextWindow = contextWindowForRuntimeModel(runtime, currentModelCode, currentModel);
            currentAutoCompactWindow = autoCompactWindowForRuntimeModel(runtime, currentModelCode, currentModel);
            void session.updateMetadata((currentMetadata) => ({
                ...currentMetadata,
                currentModelCode: selected,
                sessionModel: modelLabel(requestedModel),
            })).catch((error) => logger.debug('[happy-agent] switch metadata update failed:', error));
        }
        await harnessAgent.send(agentSystemCtx, {
            role: 'system',
            content: [{ type: 'text', text: 'The previous turn failed. Continue the request on the selected model now.' }],
        }, currentMessageOptions());
    };

    const registerSessionHandlers = (target: ApiSessionClient) => {
        target.rpcHandlerManager.registerHandler('abort', () => handleAbort());
        target.rpcHandlerManager.registerHandler('failureResolution', async (params: unknown) => {
            const resolution = parseFailureResolutionUpdate(params);
            if (!resolution) throw new Error('Invalid failure resolution');
            await applyFailureResolution(target, resolution);
            return { success: true };
        });
        target.rpcHandlerManager.registerHandler('retryFailedTurn', async (params: unknown) => {
            const resolution = parseFailureResolutionUpdate(params);
            if (!resolution || resolution.action !== 'retried') throw new Error('Invalid retry request');
            await retryFailedTurnForMessage(resolution.messageId);
            return { success: true };
        });
        target.rpcHandlerManager.registerHandler('switchAndContinue', async (params: unknown) => {
            const resolution = parseFailureResolutionUpdate(params);
            if (!resolution || resolution.action !== 'switched') throw new Error('Invalid switch request');
            const raw = params as Record<string, unknown>;
            const modelCode = typeof raw.modelCode === 'string' ? raw.modelCode.trim() : '';
            await switchFailedTurnForMessage(resolution.messageId, modelCode, resolution.model);
            return { success: true };
        });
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
    agentApiEvents = new HappyHarnessAgentApiEventProducer({
        sessionId: () => session.sessionId,
        emit: (event) => {
            forwardAgentApiEventToDaemon(event as unknown as Record<string, unknown>);
        },
    });
    let notifyBackgroundProcessExit: (
        process: AgentApiBackgroundProcess,
        output?: HappyHarnessProcessOutputDetail,
    ) => void = () => {};
    const processRegistry = new HappyHarnessProcessRegistry({
        resolveAgentId: (rawAgentId) => (
            rawAgentId === undefined || rawAgentId === mainAgentId
                ? session.sessionId
                : rawAgentId
        ),
        onStarted: (process) => {
            agentApiEvents?.onProcessStarted(process);
            agentApiEvents?.onAgentUpdated(
                { processes: { running: processRegistry.runningCount(process.agentId) } },
                process.agentId,
            );
        },
        onExited: (process, previousVersion, changes, output) => {
            agentApiEvents?.onProcessExited(process, previousVersion, changes);
            agentApiEvents?.onAgentUpdated(
                { processes: { running: processRegistry.runningCount(process.agentId) } },
                process.agentId,
            );
            notifyBackgroundProcessExit(process, output);
        },
    });
    permissionHandler = new HappyAgentPermissionHandler(session, {
        onQuestion: (question) => agentApiEvents?.onQuestionCreated(question),
        onQuestionUpdated: (questionId, changes) => agentApiEvents?.onQuestionUpdated(questionId, changes),
    });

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
    let foreignHarnesses = createForeignHarnesses(harnessStateRoot, process.env, askForeignPermission, {
        happyHomeDir: configuration.happyHomeDir,
        sessionKey: sessionTag,
        ...codexAuthRuntimeOptions,
        onAccountUsage: forwardCurrentAccountUsage,
    });

    const providers = new AgentProviders();
    registerHappyProvider(providers, runtime);
    const registeredHarnessIds = new Set<string>();
    registerForeignHarnessProviders(providers, registeredHarnessIds, foreignHarnesses, () => process.env);
    // Child agents can run a vault profile instead of the session's current provider. These
    // registrations are scoped to the child provider id, so they never disturb the main loop.
    const profileProviderIds = new Map<string, { signature: string; providerId: string }>();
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
    const happyToolSets: Record<HappyHarnessToolSurface, AnyAgentTool[]> = {
        legacy: createHappyHarnessTools({ sandbox: toolSandbox, processes: processRegistry }),
        claude: createHappyHarnessTools({ sandbox: toolSandbox, surface: 'claude', processes: processRegistry }),
        codex: createHappyHarnessTools({ sandbox: toolSandbox, surface: 'codex', processes: processRegistry }),
    };
    // The permission mode the agent was running under before a tool call's per-call elevation
    // (auto-mode approvals run the approved call as full_access). A sub-agent spawned by that
    // call inherits the session's mode, not the one-call override, so external harnesses still
    // ask before acting.
    const callPermissionModes = new Map<string, AgentPermissionMode>();
    const sessionAllowlist = new HappyToolSessionAllowlist();
    const pendingCompactionTriggers = new Map<string, 'manual' | 'automatic'>();
    const lastCompactionTriggers = new Map<string, 'manual' | 'automatic'>();
    const activeCompactions = new Map<string, {
        compactionId: string;
        trigger: 'manual' | 'automatic';
        tokensBefore?: number;
        startedAt: number;
    }>();
    const turnAgentState = new Map<string, { hadInference: boolean; compacted: boolean }>();
    const lastAutoCompactionTokens = new Map<string, number>();
    const contextByAgent = new Map<string, { tokens: number; modelId: string; providerId: string }>();
    const COMPACTION_START_TIMEOUT_MS = 5 * 60_000;
    type CompactionStartSnapshot = { run: AgentWireRun; message: AgentWireMessage };
    type CompactionStartWaiter = {
        resolve: (snapshot: CompactionStartSnapshot) => void;
        reject: (error: Error) => void;
    };
    const activeCompactionSnapshots = new Map<string, CompactionStartSnapshot>();
    const compactionStartWaiters = new Map<string, CompactionStartWaiter[]>();
    const removeCompactionWaiter = (agentId: string, waiter: CompactionStartWaiter): void => {
        const waiters = compactionStartWaiters.get(agentId);
        if (!waiters) return;
        const next = waiters.filter((candidate) => candidate !== waiter);
        if (next.length === 0) compactionStartWaiters.delete(agentId);
        else compactionStartWaiters.set(agentId, next);
    };
    const waitForCompactionStart = (
        agentId: string,
        trigger: () => Promise<void>,
    ): Promise<CompactionStartSnapshot> => {
        const active = activeCompactionSnapshots.get(agentId);
        if (active) return Promise.resolve(active);
        return new Promise<CompactionStartSnapshot>((resolve, reject) => {
            let timer: ReturnType<typeof setTimeout> | undefined;
            const waiter: CompactionStartWaiter = {
                resolve: (snapshot) => {
                    if (timer !== undefined) clearTimeout(timer);
                    resolve(snapshot);
                },
                reject: (error) => {
                    if (timer !== undefined) clearTimeout(timer);
                    reject(error);
                },
            };
            const waiters = compactionStartWaiters.get(agentId) ?? [];
            waiters.push(waiter);
            compactionStartWaiters.set(agentId, waiters);
            timer = setTimeout(() => {
                removeCompactionWaiter(agentId, waiter);
                reject(new Error(`compaction did not start within ${COMPACTION_START_TIMEOUT_MS / 1000}s`));
            }, COMPACTION_START_TIMEOUT_MS);
            (timer as unknown as { unref?: () => void }).unref?.();
            trigger().catch((error) => {
                removeCompactionWaiter(agentId, waiter);
                if (timer !== undefined) clearTimeout(timer);
                reject(error instanceof Error ? error : new Error(String(error)));
            });
        });
    };
    const resolveCompactionStart = (agentId: string, compactionId: string): void => {
        const snapshot = agentApiEvents?.compactionResponse(compactionId);
        if (!snapshot) return;
        activeCompactionSnapshots.set(agentId, snapshot);
        const waiters = compactionStartWaiters.get(agentId);
        if (!waiters) return;
        compactionStartWaiters.delete(agentId);
        for (const waiter of waiters) waiter.resolve(snapshot);
    };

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
    // Internal child agents created by create_agent are not the main session: they get the
    // repository/worktree scope from their workspace instead of the main session's session anchor.
    const childMemoryInstructions = memoryInstructionsForSession({
        workspacePath: metadata.path,
        projectPath: metadata.projectPath,
        branchName: metadata.branchName,
        isWorktree: metadata.isWorktree,
        machineId: metadata.machineId,
        host: metadata.host,
    });

    const routeForAgent = (agentId: string): { target: HappyHarnessSessionMapper; child: ChildAgentEntry | undefined; main: boolean } | undefined => {
        if (mainAgentId !== undefined && agentId === mainAgentId) {
            return { target: mapper, child: undefined, main: true };
        }
        const child = childAgents.get(agentId);
        return child === undefined ? undefined : { target: child.mapper, child, main: false };
    };

    const harnessModule: AgentModule = {
        name: 'happy-harness',
        beforeStart: () => {
            const promptOptionsFor = async (
                ctx: Context,
                scope: AgentModuleScope,
            ): Promise<HappyHarnessSystemPromptOptions> => {
                const environment = agentEnvironment(ctx);
                return {
                    providerKind: scope.agent.providerKind,
                    providerId: scope.agent.provider,
                    model: scope.agent.model,
                    permissionMode: scope.agent.permissionMode,
                    workspacePath: environment?.workingDirectory ?? process.cwd(),
                    platform: environment?.platform,
                    shell: environment?.shell,
                    osVersion: environment?.osVersion,
                    happyHomeDir: configuration.happyHomeDir,
                    sandbox: toolSandbox ? sandboxConfig : undefined,
                    availableModels: [...new Set(runtime.modelOptions.map((option) => option.name))],
                };
            };
            return ({
            instructions: async (ctx, scope) => {
                const options = await promptOptionsFor(ctx, scope);
                const stored = await scope.kv.read(ctx, 'agentsMd.initial') as HappyHarnessAgentsMdSnapshot | undefined;
                const initial = stored ?? await collectAgentsMdSnapshot(options);
                const prompt = await buildHappyHarnessSystemPrompt({ ...options, agentsMdSnapshot: initial });
                const memory = scope.agent.id === mainAgentId ? memoryInstructions : childMemoryInstructions;
                const goalPrompt = scope.agent.id === mainAgentId ? goalPromptFor(activeGoal) : undefined;
                return [prompt, memory, goalPrompt].filter((section): section is string => !!section).join('\n\n');
            },
            systemNotificationsTransact: async (ctx, scope) => {
                const options = await promptOptionsFor(ctx, scope);
                const current = await collectAgentsMdSnapshot(options);
                const notices: SessionSystemMessage[] = [];
                if (pendingProfileNotice && scope.agent.id === mainAgentId) {
                    const profileNotice = pendingProfileNotice;
                    pendingProfileNotice = null;
                    const seenProfileSignature = await scope.kv.read(ctx, 'profiles.seen') as string | undefined;
                    if (seenProfileSignature !== noticedProfileSignature) {
                        notices.push(profileNotice);
                        await scope.kv.write(ctx, 'profiles.seen', noticedProfileSignature ?? '');
                    }
                }
                const initial = await scope.kv.read(ctx, 'agentsMd.initial') as HappyHarnessAgentsMdSnapshot | undefined;
                if (!initial) {
                    await scope.kv.write(ctx, 'agentsMd.initial', current);
                    await scope.historyKV.write(ctx, 'agentsMd.seen', current);
                    return notices;
                }
                const seen = await scope.historyKV.read(ctx, 'agentsMd.seen') as HappyHarnessAgentsMdSnapshot | undefined;
                const previous = seen ?? initial;
                await scope.historyKV.write(ctx, 'agentsMd.seen', current);
                const notice = buildAgentsMdSupersedingNotice(previous, current);
                if (notice) notices.push(notice);
                return notices;
            },
            tools: (_ctx, scope) => {
                const surface = happyHarnessToolSurface(scope.agent.providerKind);
                return happyToolSets[surface].map((tool) => {
                    if (tool.name !== 'create_agent') return tool;
                    const description = createAgentDescription();
                    if (description !== lastCreateAgentDescription) {
                        lastCreateAgentDescription = description;
                        logger.debug(`[happy-agent] create_agent description: ${description}`);
                    }
                    return { ...tool, description };
                });
            },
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
                        const ownerAgentId = scope.agent.id === mainAgentId ? undefined : scope.agent.id;
                        return await permissionHandler.requestPermission(callId, toolName, input, ownerAgentId);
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
                const reportedModel = reportedModelFromEvent(event);
                if (reportedModel) {
                    route.target.noteModel(reportedModel);
                    if (route.main) {
                        mainReportedModel = reportedModel;
                    }
                    if (route.child) {
                        route.child.actualModel = reportedModel;
                        session.updateSubagentById(scope.agent.id, { model: reportedModel });
                        agentApiEvents?.onSubagentUpdated(scope.agent.id, { model: reportedModel });
                    }
                }
                sendEnvelopes(route.target.mapEvent(event, {
                    providerId: scope.agent.provider,
                    modelId: scope.agent.model,
                }));
            },
            messageAccepted: (_hookCtx, _scope, accepted) => {
                const apiMessageId = accepted.metadata?.happyAgentMessageId;
                if (typeof apiMessageId === 'string' && apiMessageId.length > 0) {
                    agentApiEvents?.onUserMessageAccepted(apiMessageId);
                }
                const msgId = accepted.metadata?.bridgeTurnMsgId;
                if (typeof msgId === 'string' && msgId.length > 0) {
                    bridgeTurns.accepted(msgId);
                }
                if (accepted.metadata?.inboxTurn === true) {
                    inboxScheduler?.markAccepted();
                }
            },
            beforeTurn: async (_hookCtx, scope) => {
                turnAgentState.set(scope.agent.id, { hadInference: false, compacted: false });
                const route = routeForAgent(scope.agent.id);
                if (route) {
                    sendEnvelopes(route.target.startTurn());
                    // The sub-agent tool description is built from this list; refresh before
                    // inference so a renamed/edited profile is visible on this turn instead of
                    // trailing one request behind.
                    if (route.main) await refreshVaultProfiles();
                }
                return undefined;
            },
            prepareInference: (_hookCtx, scope, preparation) => {
                const route = routeForAgent(scope.agent.id);
                if (!route) return undefined;
                const contextTokens = preparation.contextTokens;
                if (contextTokens === undefined) {
                    lastAutoCompactionTokens.delete(scope.agent.id);
                    return undefined;
                }
                const window = route.main
                    ? currentAutoCompactWindow
                    : route.child?.autoCompactWindow ?? undefined;
                if (window === undefined || contextTokens < window) return undefined;
                if (lastAutoCompactionTokens.get(scope.agent.id) === contextTokens) return undefined;
                lastAutoCompactionTokens.set(scope.agent.id, contextTokens);
                pendingCompactionTriggers.set(scope.agent.id, 'automatic');
                return [{ type: 'compact' as const }];
            },
            beforeCompaction: (_hookCtx, scope, compaction) => {
                const route = routeForAgent(scope.agent.id);
                if (!route) return;
                const previous = activeCompactions.get(scope.agent.id);
                if (previous !== undefined) {
                    sendEnvelopes(route.target.compaction({
                        compactionId: previous.compactionId,
                        status: 'failed',
                        trigger: previous.trigger,
                        startedAt: previous.startedAt,
                        completedAt: Date.now(),
                        ...(previous.tokensBefore === undefined ? {} : { tokensBefore: previous.tokensBefore }),
                    }));
                }
                const trigger = pendingCompactionTriggers.get(scope.agent.id)
                    ?? lastCompactionTriggers.get(scope.agent.id)
                    ?? 'automatic';
                pendingCompactionTriggers.delete(scope.agent.id);
                lastCompactionTriggers.set(scope.agent.id, trigger);
                const startedAt = Date.now();
                const tokensBefore = compaction.contextTokens;
                activeCompactions.set(scope.agent.id, {
                    compactionId: compaction.compactionId,
                    trigger,
                    startedAt,
                    ...(tokensBefore === undefined ? {} : { tokensBefore }),
                });
                sendEnvelopes(route.target.compaction({
                    compactionId: compaction.compactionId,
                    status: 'running',
                    trigger,
                    startedAt,
                    ...(tokensBefore === undefined ? {} : { tokensBefore }),
                }));
                resolveCompactionStart(scope.agent.id, compaction.compactionId);
                const turn = turnAgentState.get(scope.agent.id) ?? { hadInference: false, compacted: false };
                turn.compacted = true;
                turnAgentState.set(scope.agent.id, turn);
            },
            afterCompaction: (_hookCtx, scope, compaction) => {
                const route = routeForAgent(scope.agent.id);
                if (!route) return;
                const active = activeCompactions.get(scope.agent.id);
                activeCompactions.delete(scope.agent.id);
                activeCompactionSnapshots.delete(scope.agent.id);
                const startedAt = active?.startedAt ?? Date.now();
                const completedAt = Date.now();
                const tokensBefore = compaction.contextTokens ?? active?.tokensBefore;
                const base = {
                    compactionId: compaction.compactionId,
                    trigger: active?.trigger ?? lastCompactionTriggers.get(scope.agent.id) ?? 'automatic',
                    startedAt,
                    completedAt,
                    ...(tokensBefore === undefined ? {} : { tokensBefore }),
                };
                if (compaction.result.status === 'completed') {
                    lastCompactionTriggers.delete(scope.agent.id);
                    const tokensAfter = estimateCompactionContextTokens(compaction.result.context);
                    sendEnvelopes(route.target.compaction({
                        ...base,
                        status: 'completed',
                        ...(tokensAfter === undefined ? {} : { tokensAfter }),
                    }));
                    // The measured pre-compaction context no longer exists. Publish the
                    // replacement estimate immediately so context meters update with the row.
                    if (route.main) {
                        currentContextTokens = tokensAfter ?? null;
                        agentApiEvents?.onContextUpdated(agentContextFor(session.sessionId), session.sessionId);
                    } else if (route.child) {
                        route.child.contextTokens = tokensAfter ?? null;
                        agentApiEvents?.onContextUpdated(agentContextFor(scope.agent.id), scope.agent.id);
                    }
                    const turn = turnAgentState.get(scope.agent.id) ?? { hadInference: false, compacted: false };
                    turn.compacted = true;
                    turnAgentState.set(scope.agent.id, turn);
                } else if (compaction.result.status === 'cancelled') {
                    lastCompactionTriggers.delete(scope.agent.id);
                    sendEnvelopes(route.target.compaction({ ...base, status: 'cancelled' }));
                } else {
                    sendEnvelopes(route.target.compaction({
                        ...base,
                        status: 'failed',
                        failureReason: compaction.result.message,
                    }));
                }
            },
            afterInference: (_hookCtx, scope, inference) => {
                const turn = turnAgentState.get(scope.agent.id) ?? { hadInference: false, compacted: false };
                turn.hadInference = true;
                turnAgentState.set(scope.agent.id, turn);
                const route = routeForAgent(scope.agent.id);
                if (!route) return;
                route.target.noteInferenceTokens(inference.tokens);
                if (inference.tokens) {
                    const total = inference.tokens.input + inference.tokens.output;
                    if (Number.isFinite(total) && total > 0) {
                        const agentKey = route.main ? session.sessionId : scope.agent.id;
                        contextByAgent.set(agentKey, {
                            tokens: total,
                            modelId: route.main
                                ? (mainReportedModel ?? scope.agent.model ?? currentModel)
                                : (route.child?.actualModel ?? route.child?.modelLabel ?? scope.agent.model ?? currentModel),
                            providerId: scope.agent.provider ?? HAPPY_AGENT_PROVIDER_ID,
                        });
                        if (route.main) {
                            currentContextTokens = total;
                            agentApiEvents?.onContextUpdated(agentContextFor(session.sessionId), session.sessionId);
                        } else if (route.child) {
                            route.child.contextTokens = total;
                            agentApiEvents?.onContextUpdated(agentContextFor(scope.agent.id), scope.agent.id);
                        }
                    }
                }
            },
            afterToolCall: (_hookCtx, scope, outcome) => {
                callPermissionModes.delete(outcome.callId);
                const route = routeForAgent(scope.agent.id);
                if (!route) return;
                sendEnvelopes(route.target.toolResult(outcome.callId, outcome.content, outcome.isError));
                if (outcome.result !== undefined) {
                    agentApiEvents?.onToolResult(outcome.callId, outcome.result);
                }
            },
            afterTurn: (_hookCtx, scope, turn) => {
                const route = routeForAgent(scope.agent.id);
                const turnState = turnAgentState.get(scope.agent.id);
                turnAgentState.delete(scope.agent.id);
                if (route) {
                    const reason = turn.aborted
                        ? 'aborted'
                        : turnState?.compacted && !turnState.hadInference
                            ? 'compaction'
                            : 'completed';
                    const contextWindowTokens = route.main
                        ? currentContextWindow
                        : route.child?.contextWindow ?? undefined;
                    sendEnvelopes(route.target.endTurn(
                        turn.aborted ? 'cancelled' : 'completed',
                        {
                            reason,
                            ...(contextWindowTokens !== undefined
                                ? { contextWindowTokens }
                                : {}),
                        },
                    ));
                    if (route.main) {
                        if (activeGoal?.status === 'pending') {
                            activeGoal = {
                                ...activeGoal,
                                iterations: (activeGoal.iterations ?? 0) + 1,
                                updatedAt: Date.now(),
                            };
                        }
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
                    const contextWindowTokens = route.main
                        ? currentContextWindow
                        : route.child?.contextWindow ?? undefined;
                    sendEnvelopes(route.target.endTurn(
                        settlement.error ? 'failed' : 'completed',
                        {
                            reason: settlement.error ? 'error' : 'completed',
                            ...(contextWindowTokens !== undefined
                                ? { contextWindowTokens }
                                : {}),
                        },
                    ));
                }
                if (route.child) {
                    const nextStatus = settlement.error
                        ? 'failed'
                        : route.child.abortRequested
                            ? 'interrupted'
                            : 'completed';
                    route.child.abort = null;
                    updateSubagentStatus(scope.agent.id, nextStatus);
                    const record = backgroundSubagents.get(scope.agent.id);
                    if (record) {
                        record.status = nextStatus;
                        record.updatedAt = Date.now();
                    }
                    agentApiEvents?.onSubagentUpdated(scope.agent.id, { status: 'idle' });
                    route.child.abortRequested = false;
                }
                if (route.main) {
                    if (settlement.error) {
                        logger.warn(`[happy-agent] run failed: ${settlement.error}`);
                    }
                    bridgeTurns.settle(settlement.error);
                    inboxScheduler?.settleInboxTurn(settlement.error === undefined);
                    session.sendSessionEvent({ type: 'ready' });
                }
            },
            });
        },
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

    const createAgentDescription = (): string => {
        const available = [...new Set(['happy', ...foreignHarnesses.map((harness) => harness.id)])];
        const profiles = vaultProfileSummaries.length > 0
            ? ` Available profiles from the daemon vault (authoritative; ignore any earlier list in this conversation): ${vaultProfileSummaries.map((profile) => `${profile.id}${profile.name && profile.name !== profile.id ? ` (${profile.name})` : ''}`).join(', ')}.`
            : '';
        return [
            'Create a sub-agent for one task on the Happy harness or an external harness (claude-code, codex-cli, antigravity, opencode).',
            'The tool waits for the sub-agent to finish and returns its final output.',
            `Harnesses available with this session's credentials: ${available.join(', ')}.`,
            'Pass profile to run the sub-agent under another account profile from the daemon vault without changing this session; a profile can also unlock an external harness not listed above (for example antigravity). Without profile, Smart Profile chooses the account with the most remaining quota for that harness, falling back to this session\'s credentials.',
            profiles,
        ].join(' ');
    };

    const createAgentTool = defineAgentTool({
        name: 'create_agent',
        description: createAgentDescription(),
        parameters: Type.Object({
            prompt: Type.String({ description: 'The task for the sub-agent.' }),
            description: Type.Optional(Type.String({ description: 'Short label shown in the sub-agent list.' })),
            harness: Type.Optional(Type.String({ description: 'Harness id; defaults to happy.' })),
            model: Type.Optional(Type.String({ description: 'Model id for the chosen harness; defaults to that harness default. Use a harness model id (for example claude-code/opus); unknown ids are rejected.' })),
            effort: Type.Optional(Type.String({ description: 'Reasoning effort for the sub-agent.' })),
            profile: Type.Optional(Type.String({ description: 'Optional account profile id from the daemon vault; overrides this session\'s provider for the sub-agent. When omitted, Smart Profile picks the account with the most remaining quota for that harness.' })),
            background: Type.Optional(Type.Boolean({ description: 'Start the sub-agent in the background and return immediately; use agent_status to collect its result later.' })),
        }),
        returnType: Type.Object({
            agent_id: Type.String(),
            harness: Type.String(),
            model: Type.String(),
            output: Type.String(),
            background: Type.Optional(Type.Boolean()),
            profile: Type.Optional(Type.String({ description: 'Profile Smart Profile chose when none was passed.' })),
        }),
        shouldReviewInAutoMode: () => true,
        async execute(toolCtx, args, call) {
            if (!system || !agentSystemCtx) {
                throw new Error('Agent system is not ready.');
            }
            const requestedHarness = (args.harness?.trim() || 'happy').toLowerCase();
            let requestedProfileId = args.profile?.trim();
            /** The profile Smart Profile picked when the caller named none. */
            let smartSelectedProfileId: string | undefined;
            if (!requestedProfileId) {
                const smartHarness = smartProfileHarnessForChild(requestedHarness, runtime.kind);
                if (smartHarness) {
                    const reply = await selectDaemonSmartProfileDetailed({
                        groupId: `happy-smart:${smartHarness}`,
                        harness: smartHarness,
                        tier: null,
                        currentProfileId: null,
                        mode: 'human',
                    }).catch(() => null);
                    if (reply?.ok) {
                        requestedProfileId = reply.selection.profile.id;
                        smartSelectedProfileId = requestedProfileId;
                        logger.debug(`[happy-agent] create_agent ${requestedHarness}: Smart Profile selected ${requestedProfileId}`);
                    } else {
                        logger.debug(`[happy-agent] create_agent ${requestedHarness}: Smart Profile unavailable (${reply ? reply.error : 'daemon unavailable'}); inheriting session credentials`);
                    }
                }
            }
            let profileEnv: NodeJS.ProcessEnv | undefined;
            let profileEnvKeys: string[] | undefined;
            let profileHash = '';
            const resolved = requestedProfileId ? await resolveDaemonProfile(requestedProfileId) : null;
            if (requestedProfileId && !resolved) {
                if (!smartSelectedProfileId) {
                    throw new Error(`Profile "${requestedProfileId}" is not available from the daemon vault.`);
                }
                logger.debug(`[happy-agent] Smart Profile member ${requestedProfileId} did not resolve; inheriting session credentials`);
                requestedProfileId = undefined;
                smartSelectedProfileId = undefined;
            }
            if (requestedProfileId && resolved) {
                const profileVariables: Record<string, string> = { ...resolved.environmentVariables };
                if (resolved.proxyRoute && !Object.prototype.hasOwnProperty.call(profileVariables, 'HAPPY_PROXY_ROUTE')) {
                    profileVariables.HAPPY_PROXY_ROUTE = resolved.proxyRoute;
                }
                profileHash = createHash('sha256').update(requestedProfileId).digest('hex').slice(0, 12);
                const childProxy = applyChildNetworkProxyPolicy(
                    isolatedProfileEnv(process.env, profileVariables),
                    profileVariables,
                    {
                        label: `${sessionTag}-profile-${profileHash}`,
                        ...(resolved.proxyViaRelay !== undefined ? { viaRelay: resolved.proxyViaRelay } : {}),
                    },
                );
                await childProxy.settled;
                profileEnv = childProxy.env;
                profileEnvKeys = Object.keys(profileVariables);
            }
            let providerId: string;
            let model: string;
            let harnessLabel: string;
            let foreignHarnessId: string | undefined;
            let childModelContextWindows: Readonly<Record<string, number>> | undefined;
            let childContextWindow: number | null = null;
            let childAutoCompactWindow: number | null = null;
            let defaultEffort = runtime.defaultEffort;
            if (requestedHarness === 'happy' || requestedHarness === 'happy-agent') {
                const profileRuntime: HappyHarnessRuntimeConfig | undefined = profileEnv && requestedProfileId
                    ? await resolveHappyHarnessRuntime(profileEnv, {
                        happyHomeDir: configuration.happyHomeDir,
                        sessionKey: `${sessionTag}-profile-${profileHash}`,
                        ...codexAuthRuntimeOptions,
                        onAccountUsage: (usage) => forwardAccountUsage(requestedProfileId, usage),
                        profileEnvKeys,
                    })
                    : undefined;
                const chosenRuntime = profileRuntime ?? runtime;
                if (profileRuntime && profileEnv && requestedProfileId) {
                    const signature = happyProfileSignature(profileEnv);
                    const providerIdForProfile = `happy-profile-${profileHash}`;
                    const previous = profileProviderIds.get(requestedProfileId);
                    if (!previous || previous.signature !== signature) {
                        providers.remove(providerIdForProfile);
                        providers.add(
                            providerIdForProfile,
                            profileRuntime.providerForModel
                                ? ({ model: selectedModel }) => profileRuntime.providerForModel!(selectedModel)
                                : profileRuntime.provider,
                            profileRuntime.kind,
                        );
                        profileProviderIds.set(requestedProfileId, { signature, providerId: providerIdForProfile });
                    }
                    providerId = providerIdForProfile;
                } else {
                    providerId = HAPPY_AGENT_PROVIDER_ID;
                }
                const selectedCode = selectHappyModelCode(chosenRuntime, args.model);
                model = resolveHappyHarnessModel(chosenRuntime, selectedCode);
                childContextWindow = contextWindowForRuntimeModel(chosenRuntime, selectedCode, model);
                childAutoCompactWindow = autoCompactWindowForRuntimeModel(chosenRuntime, selectedCode, model);
                harnessLabel = 'Happy Agent';
            } else {
                const harnessCatalog = profileEnv
                    ? createForeignHarnesses(
                        join(harnessStateRoot, `profile-${profileHash}`),
                        profileEnv,
                        askForeignPermission,
                        {
                            happyHomeDir: configuration.happyHomeDir,
                            sessionKey: `${sessionTag}-profile-${profileHash}`,
                            ...codexAuthRuntimeOptions,
                            onAccountUsage: (usage) => forwardAccountUsage(requestedProfileId, usage),
                        },
                    )
                    : foreignHarnesses;
                const foreign = harnessCatalog.find(
                    (candidate) => candidate.id === requestedHarness || candidate.type === requestedHarness,
                );
                if (!foreign) {
                    const available = ['happy', ...harnessCatalog.map((harness) => harness.id)].join(', ');
                    throw new Error(`Unknown harness "${args.harness}". Available harnesses: ${available}.`);
                }
                foreignHarnessId = foreign.id;
                if (profileEnv && requestedProfileId) {
                    const signature = happyProfileSignature(profileEnv);
                    const providerIdForProfile = `${foreign.id}-profile-${profileHash}`;
                    const previous = profileProviderIds.get(`${requestedProfileId}:${foreign.id}`);
                    if (!previous || previous.signature !== signature) {
                        providers.remove(providerIdForProfile);
                        providers.add(providerIdForProfile, () => foreign.createProvider(profileEnv), 'foreign');
                        profileProviderIds.set(`${requestedProfileId}:${foreign.id}`, { signature, providerId: providerIdForProfile });
                    }
                    providerId = providerIdForProfile;
                } else {
                    providerId = foreign.id;
                }
                const requestedModel = args.model?.trim();
                let selectedForeignModel: HappyForeignHarnessModel | undefined;
                if (requestedModel) {
                    selectedForeignModel = foreign.models.find(
                        (candidate) => candidate.id === requestedModel || candidate.id.endsWith(`/${requestedModel}`),
                    );
                    if (!selectedForeignModel && foreign.models.length > 0) {
                        // Harnesses with a known catalog (Claude Code, Codex CLI, Antigravity) pass an
                        // unknown alias straight to their loop, which may silently fall back to another
                        // model. Reject it here instead so the caller can pick a real model.
                        const available = foreign.models.map((candidate) => candidate.id).join(', ');
                        throw new Error(
                            `Unknown model "${requestedModel}" for harness "${foreign.id}". Available models: ${available}.`,
                        );
                    }
                    model = selectedForeignModel?.id ?? requestedModel;
                } else {
                    model = foreign.defaultModel;
                    selectedForeignModel = foreign.models.find((candidate) => candidate.id === model);
                }
                if (!model) {
                    throw new Error(`Harness "${foreign.id}" needs an explicit model; pass model to create_agent.`);
                }
                const contextWindows: Record<string, number> = {};
                for (const candidate of foreign.models) {
                    if (typeof candidate.contextWindow === 'number' && candidate.contextWindow > 0) {
                        contextWindows[candidate.id] = candidate.contextWindow;
                    }
                }
                childModelContextWindows = Object.keys(contextWindows).length > 0 ? contextWindows : undefined;
                const selectedContextWindow = childModelContextWindows?.[model];
                if (selectedContextWindow !== undefined) {
                    // A foreign agent compacts its own context, so Happy's automatic threshold
                    // sits at the full window instead of compressing ahead of it.
                    childContextWindow = selectedContextWindow;
                    childAutoCompactWindow = selectedContextWindow;
                }
                harnessLabel = foreign.label;
                defaultEffort = selectedForeignModel?.defaultEffort ?? runtime.defaultEffort;
            }

            const childId = createId();
            const taskCall = call.id;
            const description = args.description?.trim()
                || args.prompt.trim().split(/\r?\n/)[0]?.slice(0, 80)
                || `${harnessLabel} sub-agent`;
            const childMapper = new HappyHarnessSessionMapper({ subagent: childId, taskCall });
            const initialEffort = normalizeHappyAgentEffort(args.effort) ?? defaultEffort;
            const initialPermissionMode = callPermissionModes.get(call.id) ?? agentPermissionMode(toolCtx);
            const childEntry: ChildAgentEntry = {
                mapper: childMapper,
                harness: harnessLabel,
                model: providerId,
                modelLabel: model,
                ...(foreignHarnessId === undefined ? {} : { foreignHarnessId }),
                ...(childModelContextWindows === undefined ? {} : { modelContextWindows: childModelContextWindows }),
                description,
                taskCall,
                startedAt: Date.now(),
                text: '',
                error: undefined,
                agent: null,
                providerId,
                effort: initialEffort,
                permissionMode: initialPermissionMode,
                abort: null,
                abortRequested: false,
                contextTokens: null,
                contextWindow: childContextWindow,
                autoCompactWindow: childAutoCompactWindow,
            };
            const modelId = modelLabel(model);
            childAgents.set(childId, childEntry);
            session.updateSubagent({
                id: childId,
                taskCall,
                agentType: harnessLabel,
                description,
                status: 'running',
                startedAt: childEntry.startedAt,
                updatedAt: childEntry.startedAt,
                prompt: args.prompt,
                startModel: modelId,
            });
            agentApiEvents?.onSubagentCreated({
                id: childId,
                workspaceId: metadata.path,
                parentAgentId: mainAgentId ?? null,
                title: description,
                status: 'working',
                canSendMessages: true,
                startModel: modelId,
                updatedAt: childEntry.startedAt,
            });
            sendEnvelopes(childMapper.startSession());

            let child: Agent<AnyAgentTool, any> | null = null;
            const background = args.background === true;
            let abortedByCaller = false;
            const abortChild = () => {
                abortedByCaller = true;
                childEntry.abortRequested = true;
                const live = child ?? childEntry.agent;
                if (live) {
                    void live.abort(agentSystemCtx).catch(() => {});
                }
            };
            childEntry.abort = abortChild;
            const lifetime = background ? undefined : toolCtx.lifetime;
            const onAbort = () => abortChild();
            lifetime?.addEventListener('abort', onAbort, { once: true });
            const finishChildSuccess = (output: string) => {
                session.updateSubagent({
                    id: childId,
                    taskCall,
                    agentType: harnessLabel,
                    description,
                    status: abortedByCaller || childEntry.abortRequested ? 'interrupted' : 'completed',
                    startedAt: childEntry.startedAt,
                    updatedAt: Date.now(),
                    prompt: args.prompt,
                    startModel: modelId,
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
                    prompt: args.prompt,
                    startModel: modelId,
                });
                if (childMapper.hasOpenTurn()) {
                    sendEnvelopes(childMapper.endTurn(aborted ? 'cancelled' : 'failed', {
                        reason: aborted ? 'aborted' : 'error',
                        ...(childEntry.contextWindow !== null
                            ? { contextWindowTokens: childEntry.contextWindow }
                            : {}),
                    }));
                }
                sendEnvelopes([createEnvelope('agent', { t: 'stop' }, { subagent: childId, taskCall })]);
                return error instanceof Error ? error : new Error(String(error));
            };

            const cleanupChild = async () => {
                lifetime?.removeEventListener('abort', onAbort);
                childEntry.abort = null;
                // The child stays in the collection so a follow-up keeps its conversation.
                // Session shutdown closes every agent and releases the store.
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
                childEntry.agent = child;
                const effort = childEntry.effort;
                const permissionMode = childEntry.permissionMode;
                await child.send(agentSystemCtx, {
                    role: 'user',
                    content: [{ type: 'text', text: args.prompt }],
                }, {
                    provider: childEntry.providerId,
                    model: childEntry.modelLabel,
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
                backgroundSubagents.registerAborter(childId, abortChild);
                backgroundSubagents.start({
                    record,
                    run: runChild,
                    succeed: finishChildSuccess,
                    fail: finishChildFailure,
                    cleanup: cleanupChild,
                    wasAbortedByCaller: () => abortedByCaller,
                    shouldNotify: () => !shouldExit && harnessAgent !== null,
                    notify: ({ id, harness, status, output, error }) => {
                        if (shouldExit || !harnessAgent) return;
                        const detail = status === 'completed'
                            ? truncateToolText(output || '[no output]', 4000)
                            : (error || status);
                        const notice = `Background sub-agent ${id} (${harness}) ${status}.\n${detail}\nCall agent_status(agent_id="${id}") for details.`;
                        void harnessAgent.send(agentSystemCtx, {
                            role: 'user',
                            content: [{ type: 'text', text: notice }],
                        }, {
                            ...currentMessageOptions(),
                            metadata: { hideFromUser: true, backgroundAgentId: id },
                        }).catch((sendError) => {
                            logger.debug('[happy-agent] background completion notice failed:', sendError);
                        });
                    },
                });
                return {
                    agent_id: childId,
                    harness: harnessLabel,
                    model: childEntry.actualModel ?? model,
                    output: `Use agent_status with agent_id="${childId}" to collect its result.`,
                    background: true,
                    ...(smartSelectedProfileId ? { profile: smartSelectedProfileId } : {}),
                };
            }

            try {
                const output = await runChild();
                finishChildSuccess(output);
                return {
                    agent_id: childId,
                    harness: harnessLabel,
                    model: childEntry.actualModel ?? model,
                    output,
                    ...(smartSelectedProfileId ? { profile: smartSelectedProfileId } : {}),
                };
            } catch (error) {
                const aborted = abortedByCaller || lifetime?.aborted === true;
                throw finishChildFailure(error, aborted);
            } finally {
                await cleanupChild();
            }
        },
        toLLM(result) {
            const output = result.output || '[no output]';
            const state = result.background === true ? 'started in background' : 'finished';
            return [{
                type: 'text',
                text: truncateToolText(`Sub-agent ${result.agent_id} (${result.harness} · ${result.model}) ${state}:\n${output}`),
            }];
        },
    });
    const agentStatusTool = defineAgentTool({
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
            const records = backgroundSubagents.list();
            if (records.length === 0) {
                return { text: 'No background sub-agents.', isError: false };
            }
            return { text: JSON.stringify(records, null, 2), isError: false };
        },
        toLLM(value) {
            return [{ type: 'text', text: value.text }];
        },
        isError(value) {
            return value.isError;
        },
    });
    const runtimeTools = createHappyHarnessRuntimeTools({
        ...(toolSandbox ? { sandbox: toolSandbox } : {}),
        happyHomeDir: configuration.happyHomeDir,
        goal: goalBridge,
        todos: todoBridge,
        artifact: createHappyHarnessArtifactBridge({
            credentials: opts.credentials,
            serverUrl: configuration.serverUrl,
            sessionId: session.sessionId,
        }),
    });
    try {
        mcpRuntime = await createHappyHarnessMcpRuntime({
            workspacePath: process.cwd(),
            happyHomeDir: configuration.happyHomeDir,
        });
        if (mcpRuntime.servers.length > 0) {
            logger.debug('[happy-agent] MCP servers:', JSON.stringify(mcpRuntime.servers));
        }
    } catch (error) {
        logger.debug('[happy-agent] MCP discovery failed:', error);
        mcpRuntime = null;
    }
    const platformTools = createHappyPlatformTools({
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
        isInboxTurnActive: () => inboxScheduler?.isActive() === true,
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
        getMainAgentId: () => mainAgentId,
        requestPermission: async (callId, toolName, input, ownerAgentId) => {
            if (!permissionHandler) throw new Error('Permission handler is not ready');
            return await permissionHandler.requestPermission(callId, toolName, input, ownerAgentId);
        },
    });
    for (const tools of Object.values(happyToolSets)) {
        tools.push(createAgentTool, agentStatusTool, ...platformTools, ...runtimeTools, ...(mcpRuntime?.tools ?? []));
    }

    let currentModelCode = runtime.defaultModelCode;
    let currentModel = resolveHappyHarnessModel(runtime, currentModelCode);
    /** The model the provider last reported for the main agent; null until a new run reports. */
    let mainReportedModel: string | undefined;
    let currentContextWindow = contextWindowForRuntimeModel(runtime, currentModelCode, currentModel);
    let currentAutoCompactWindow = autoCompactWindowForRuntimeModel(runtime, currentModelCode, currentModel);
    let currentProfileSignature = happyProfileSignature(process.env);
    let currentEffort = runtime.defaultEffort;
    let currentPermissionMode: AgentPermissionMode | undefined;
    let currentContextTokens: number | null = null;
    let currentDraft: AgentWireDraft | null = null;
    /** Built-in + installed-skill commands, shared by bootstrap and legacy metadata. */
    let slashCatalog: AgentWireSlashCommand[] = [];
    try {
        slashCatalog = await discoverHappyHarnessSlashCommands({
            workspacePath: metadata.path ?? process.cwd(),
            happyHomeDir: configuration.happyHomeDir,
        });
    } catch (error) {
        logger.debug('[happy-agent] slash command discovery failed:', error);
    }
    const agentContextFor = (agentId?: string): AgentWireContextUsage | null => {
        if (agentId !== undefined && agentId !== session.sessionId) {
            const entry = childAgents.get(agentId);
            if (!entry || entry.contextTokens === null) return null;
            return {
                approximate: true,
                contextTokens: entry.contextTokens,
                contextWindow: entry.contextWindow,
                modelId: entry.actualModel ?? entry.modelLabel,
                providerId: entry.model,
            };
        }
        if (currentContextTokens === null) return null;
        return {
            approximate: true,
            contextTokens: currentContextTokens,
            contextWindow: currentContextWindow,
            modelId: mainReportedModel ?? currentModel,
            providerId: HAPPY_AGENT_PROVIDER_ID,
        };
    };
    let messageDeliveryChain = Promise.resolve();

    function currentMessageOptions() {
        return {
            provider: HAPPY_AGENT_PROVIDER_ID,
            model: currentModel,
            effort: currentEffort,
            profile: currentProfileSignature,
            ...(currentPermissionMode ? { permissionMode: currentPermissionMode } : {}),
        };
    }

    notifyBackgroundProcessExit = (process, output) => {
        if (shouldExit || !harnessAgent) return;
        const surface = happyHarnessToolSurface(runtime.kind);
        const outputHint = surface === 'claude'
            ? `Use TaskOutput(task_id="${process.id}") for the complete output.`
            : surface === 'legacy'
                ? `Use bash_output(task_id="${process.id}") for the complete output.`
                : 'Use write_stdin to read any remaining output.';
        const stdout = output?.stdout?.trim() ?? '';
        const stderr = output?.stderr?.trim() ?? '';
        const combined = [
            stdout,
            stderr ? `[stderr]\n${stderr}` : '',
        ].filter((part) => part.length > 0).join('\n');
        const exitText = process.exitCode === null
            ? 'exited'
            : `exited with code ${String(process.exitCode)}`;
        const notice = [
            `Background process ${process.id} ${exitText}.`,
            `Command: ${process.command}`,
            ...(combined.length > 0
                ? [`Output:\n${truncateToolText(combined, 4000)}`]
                : ['Output: [no output]']),
            outputHint,
        ].join('\n');
        const metadata = { hideFromUser: true, backgroundProcessId: process.id };
        const mainOwner = process.agentId === session.sessionId || !childAgents.has(process.agentId);
        if (mainOwner) {
            void harnessAgent.send(agentSystemCtx, {
                role: 'user',
                content: [{ type: 'text', text: notice }],
            }, {
                ...currentMessageOptions(),
                metadata,
            }).catch((sendError) => {
                logger.debug('[happy-agent] background process completion notice failed:', sendError);
            });
            return;
        }
        const child = childAgents.get(process.agentId);
        if (!child?.agent) return;
        void child.agent.send(agentSystemCtx, {
            role: 'user',
            content: [{ type: 'text', text: notice }],
        }, {
            provider: child.providerId,
            model: child.modelLabel,
            effort: child.effort,
            permissionMode: child.permissionMode,
            metadata,
        }).catch((sendError) => {
            logger.debug('[happy-agent] background process child notice failed:', sendError);
        });
    };

    inboxScheduler = new InboxTurnScheduler({
        workspace: process.cwd(),
        getSessionId: () => session.sessionId,
        isAgentReady: () => harnessAgent !== null,
        shouldEnqueue: () => session.shouldEnqueueA2AInboxTurn(),
        getInbox: () => session.getA2AInbox(),
        markMessagesRead: (ids) => session.markA2AMessagesRead(ids),
        sendInboxTurn: async (prompt) => {
            if (!harnessAgent) return;
            await harnessAgent.send(agentSystemCtx, {
                role: 'user',
                content: [{ type: 'text', text: prompt }],
            }, {
                ...currentMessageOptions(),
                metadata: { inboxTurn: true, hideFromUser: true },
            });
        },
        enqueueDelivery: (task, onError) => {
            messageDeliveryChain = messageDeliveryChain.then(task).catch(onError);
        },
        logDebug: (message) => logger.debug(message),
        logWarn: (message) => logger.warn(message),
    });

    function enqueueBridgeTurn(turn: BridgeInboundTurn): boolean {
        if (!bridgeTurns.claim(turn.msgId)) return false;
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
        const failureResolution = parseFailureResolutionUpdate(message.meta?.failureResolution);
        if (failureResolution) {
            void applyFailureResolution(session, failureResolution).catch((error) => {
                logger.debug('[happy-agent] failure resolution metadata update failed:', error);
            });
        }
        if (isA2ATriggerMessage(message.meta)) {
            logger.debug('[happy-agent] A2A trigger received; poking inbox');
            inboxScheduler?.peekInbox();
            return;
        }
        const compactCommand = getUserMessageText(message).trim() === '/compact'
            && (getUserMessageFiles(message)?.length ?? 0) === 0;
        const messageText = getUserMessageText(message);
        const goalCommand = (getUserMessageFiles(message)?.length ?? 0) === 0
            ? parseHappyGoalCommand(messageText)
            : null;
        let goalPromptOverride: string | undefined;
        if (goalCommand) {
            if (goalCommand.action === 'set') {
                const goal = goalBridge.set(goalCommand.objective);
                goalPromptOverride = `The user set a session goal: "${goal.condition}". Work toward it now. When the condition is satisfied, call complete_goal with status "met"; if it cannot be completed, call complete_goal with status "failed" and a reason.`;
            } else if (goalCommand.action === 'show') {
                sendLocalNotice(activeGoal
                    ? `Active goal (${activeGoal.status}): ${activeGoal.condition}${activeGoal.reason ? ` — ${activeGoal.reason}` : ''}`
                    : 'No active goal.');
                return;
            } else if (goalCommand.action === 'clear') {
                goalBridge.clear();
                sendLocalNotice('Goal cleared.');
                return;
            } else if (goalCommand.action === 'met') {
                const goal = goalBridge.complete('met');
                sendLocalNotice(goal ? `Goal marked met: ${goal.condition}` : 'No active goal.');
                return;
            } else if (goalCommand.action === 'fail') {
                const goal = goalBridge.complete('failed', goalCommand.reason ? { reason: goalCommand.reason } : {});
                sendLocalNotice(goal ? `Goal marked failed: ${goal.condition}` : 'No active goal.');
                return;
            }
        }
        const blocks: SessionInputBlock[] = goalPromptOverride
            ? [{ type: 'text', text: goalPromptOverride }]
            : happyUserInputBlocks(message);
        if (!goalPromptOverride && (getUserMessageFiles(message)?.length ?? 0) === 0) {
            const alreadyRequested = message.content.type === 'content'
                && message.content.blocks.some((block) => block.type === 'tool_call_request');
            const invocation = alreadyRequested ? null : parseSkillSlashCommand(messageText, slashCatalog);
            if (invocation) {
                blocks.push({
                    type: 'tool_call_request',
                    name: 'read_skill',
                    arguments: { name: invocation.command.name },
                });
            }
        }
        if (blocks.length === 0) return;

        let profileChanged = false;
        const profileIdProvided = message.meta !== undefined
            && Object.prototype.hasOwnProperty.call(message.meta, 'profileId');
        const requestedProfileId = profileIdProvided
            ? (message.meta!.profileId ?? null)
            : currentProfileId;
        let profileEnv = message.meta?.environmentVariables;
        let profileEnvFromVault = false;
        const profileEnvFallback = message.meta?.profileEnvFallback === true;
        if (requestedProfileId) {
            if (profileEnvFallback && profileEnv && Object.keys(profileEnv).length > 0) {
                logger.debug(`[happy-agent] using App profile env fallback for ${requestedProfileId}`);
            } else {
                // The daemon vault is the authoritative profile source: prefer it so profile edits
                // reach this session even when the App does not carry env. Older sessions still
                // work through the message env fallback below.
                const resolved = await resolveDaemonProfile(requestedProfileId);
                if (resolved) {
                    profileEnv = resolved.environmentVariables;
                    profileEnvFromVault = true;
                } else if (profileEnv) {
                    logger.debug(`[happy-agent] vault profile ${requestedProfileId} unavailable; using message profile env`);
                }
            }
        }
        if (profileEnv && Object.keys(profileEnv).length > 0) {
            applyProfileEnvToProcess(profileEnv, { expanded: profileEnvFromVault });
            // Keep the explicit profile keys current so Claude settings env can fill only what
            // the selected profile did not provide.
            process.env.HAPPY_PROFILE_ENV_KEYS = Object.keys(profileEnv).join(',');
            const switched = await switchHappyHarnessProfile({
                providers,
                harnessStateRoot,
                registeredHarnessIds,
                currentForeignHarnesses: foreignHarnesses,
                askPermission: askForeignPermission,
                happyHomeDir: configuration.happyHomeDir,
                sessionKey: sessionTag,
                ...codexAuthRuntimeOptions,
                onAccountUsage: forwardCurrentAccountUsage,
            }, process.env, currentProfileSignature);
            if (switched.changed) {
                runtime = switched.runtime;
                currentProfileSignature = switched.signature;
                profileChanged = true;
                foreignHarnesses = switched.foreignHarnesses;
                logger.debug(`[happy-agent] profile env changed: provider=${switched.runtime.kind} model=${switched.runtime.model} source=${profileEnvFromVault ? 'vault' : 'message'}`);
            } else if (switched.error) {
                logger.warn(`[happy-agent] could not switch provider from profile env: ${switched.error}`);
            }
        }
        const previousProfileId = currentProfileId;
        const profileIdChanged = profileIdProvided && requestedProfileId !== previousProfileId;
        if (profileIdProvided) {
            currentProfileId = requestedProfileId;
            // Keep the daemon report, socket hello and child environment on the profile this
            // session actually switched to, not the one it was spawned with.
            metadata.profileId = currentProfileId;
            daemonMetadata.profileId = currentProfileId;
            if (currentProfileId) process.env.HAPPY_INITIAL_PROFILE_ID = currentProfileId;
            else delete process.env.HAPPY_INITIAL_PROFILE_ID;
        }

        const selectedModelCode = selectHappyModelCode(runtime, message.meta?.model, currentModelCode);
        const requestedModel = resolveHappyHarnessModel(runtime, selectedModelCode);
        const requestedEffort = normalizeHappyAgentEffort(message.meta?.effort)
            ?? normalizeHappyAgentEffort(message.meta?.model)
            ?? runtime.defaultEffort;
        const permissionMode = toAgentPermissionMode(message.meta?.permissionMode);
        const configurationChanges: Array<{
            field: 'model' | 'effort' | 'permissions' | 'profile';
            before: string;
            after: string;
        }> = [];
        if (profileIdChanged) {
            configurationChanges.push({
                field: 'profile',
                before: previousProfileId ?? '',
                after: requestedProfileId ?? '',
            });
        }
        if (requestedModel !== currentModel) {
            configurationChanges.push({
                field: 'model',
                before: modelLabel(currentModel),
                after: modelLabel(requestedModel),
            });
        }
        if (requestedEffort !== currentEffort) {
            configurationChanges.push({
                field: 'effort',
                before: effortLabel(currentEffort),
                after: effortLabel(requestedEffort),
            });
        }
        const previousPermission = currentPermissionMode ?? 'auto';
        const nextPermission = permissionMode ?? currentPermissionMode ?? 'auto';
        if (nextPermission !== previousPermission) {
            configurationChanges.push({
                field: 'permissions',
                before: toAppPermissionMode(previousPermission),
                after: toAppPermissionMode(nextPermission),
            });
        }

        const modelChanged = requestedModel !== currentModel;
        const modelCodeChanged = selectedModelCode !== currentModelCode;
        currentModel = requestedModel;
        currentModelCode = selectedModelCode;
        if (modelChanged || modelCodeChanged || profileChanged) {
            mainReportedModel = undefined;
        }
        currentContextWindow = contextWindowForRuntimeModel(runtime, currentModelCode, currentModel);
        currentAutoCompactWindow = autoCompactWindowForRuntimeModel(runtime, currentModelCode, currentModel);
        currentEffort = requestedEffort;
        if (permissionMode) currentPermissionMode = permissionMode;
        agentApiEvents?.onAgentUpdated({
            mode: {
                providerId: HAPPY_AGENT_PROVIDER_ID,
                modelId: currentModel,
                effort: currentEffort,
                serviceTier: null,
                permissionMode: currentPermissionMode ?? 'auto',
            },
        });
        const thoughtLevels = runtime.models[0]?.effortLevels.map((effort) => ({
            code: effort,
            value: effortLabel(effort),
        })) ?? [];
        const nextModels = metadataModelOptions(runtime);
        void session.updateMetadata((currentMetadata) => ({
            ...currentMetadata,
            ...(profileChanged || modelOptionsChanged(currentMetadata.models, nextModels) ? {
                models: nextModels,
                ...(thoughtLevels.length > 0 ? { thoughtLevels } : {}),
            } : {}),
            currentModelCode: selectedModelCode,
            ...(modelChanged || modelCodeChanged || profileChanged ? { sessionModel: modelLabel(requestedModel) } : {}),
            currentThoughtLevelCode: requestedEffort,
            ...(profileIdProvided ? { profileId: requestedProfileId } : {}),
            ...(message.meta?.permissionMode
                ? { currentOperatingModeCode: toAppPermissionMode(permissionMode ?? 'auto') }
                : {}),
        })).catch((error) => logger.debug('[happy-agent] metadata update failed:', error));
        if (profileIdChanged) {
            reportSessionToDaemon(session.sessionId);
        }

        const options = {
            provider: HAPPY_AGENT_PROVIDER_ID,
            model: requestedModel,
            effort: requestedEffort,
            profile: currentProfileSignature,
            ...(permissionMode ? { permissionMode } : {}),
        };
        const queued = { role: 'user' as const, content: blocks };
        const steering = (message.meta as { steering?: boolean } | undefined)?.steering === true;
        const messageMode: AgentWireMode = {
            providerId: HAPPY_AGENT_PROVIDER_ID,
            modelId: currentModel,
            effort: currentEffort,
            serviceTier: null,
            permissionMode: currentPermissionMode ?? 'auto',
        };
        const apiMessage = agentApiEvents?.onUserMessage(message, session.sessionId, {
            delivery: steering ? 'steer' : 'queue',
            mode: messageMode,
        });
        const deliveryOptions = {
            ...options,
            ...(apiMessage ? { metadata: { happyAgentMessageId: apiMessage.id } } : {}),
        };
        sendEnvelopes(mapper.configuration(configurationChanges));
        if (compactCommand) {
            if (mainAgentId !== undefined) {
                pendingCompactionTriggers.set(mainAgentId, 'manual');
                await harnessAgent.compact(agentSystemCtx).catch((error) => {
                    logger.warn(`[happy-agent] compaction request failed: ${errorMessage(error)}`);
                });
            }
            return;
        }
        if (steering && harnessAgent.active) {
            await harnessAgent.steer(agentSystemCtx, queued, deliveryOptions);
        } else {
            await harnessAgent.send(agentSystemCtx, queued, deliveryOptions);
        }
    };
    const subagentDeliveryChains = new Map<string, Promise<void>>();
    const deliverSubagentMessage = async (
        subagentId: string,
        message: UserMessage,
        options: { delivery?: 'queue' | 'steer'; mode?: AgentWireMode | null } = {},
    ): Promise<AgentWireMessage> => {
        const entry = childAgents.get(subagentId);
        if (!entry) throw new Error(`Sub-agent ${subagentId} not found`);
        if (!system) throw new Error('Agent system is not ready');
        const blocks = happyUserInputBlocks(message);
        if (blocks.length === 0) throw new Error('Sub-agent message is empty');
        const localId = message.localKey ?? randomUUID();
        const delivery = options.delivery
            ?? ((message.meta as { steering?: boolean } | undefined)?.steering === true ? 'steer' : 'queue');
        const previous = subagentDeliveryChains.get(subagentId) ?? Promise.resolve();
        let outcome: AgentWireMessage = agentWireUserMessageFromUserMessage(message, {
            id: localId,
            delivery,
            mode: options.mode ?? null,
        });
        const run = previous.then(async () => {
            const childAgent = entry.agent ?? await system!.resolve(agentSystemCtx, subagentId);
            if (!childAgent) throw new Error(`Sub-agent ${subagentId} not found`);
            entry.agent = childAgent;
            entry.abortRequested = false;
            const effort = normalizeHappyAgentEffort(message.meta?.effort) ?? entry.effort;
            const permissionMode = toAgentPermissionMode(message.meta?.permissionMode) ?? entry.permissionMode;
            const requestedModel = typeof message.meta?.model === 'string' ? message.meta.model.trim() : '';
            if (requestedModel.length > 0) {
                entry.modelLabel = entry.foreignHarnessId && !requestedModel.includes('/')
                    ? `${entry.foreignHarnessId}/${requestedModel}`
                    : requestedModel;
            }
            const modelContextWindow = entry.modelContextWindows?.[entry.modelLabel];
            if (modelContextWindow !== undefined) {
                entry.contextWindow = modelContextWindow;
                entry.autoCompactWindow = modelContextWindow;
            }
            entry.effort = effort;
            entry.permissionMode = permissionMode;
            const mode: AgentWireMode = {
                providerId: entry.providerId,
                modelId: entry.modelLabel,
                effort,
                serviceTier: null,
                permissionMode,
            };
            session.deliverHarnessSubagentUserMessage(subagentId, entry.taskCall, message, localId);
            const emitted = agentApiEvents?.onUserMessage(message, subagentId, {
                delivery,
                mode: options.mode ?? mode,
            });
            if (emitted) outcome = emitted;
            updateSubagentStatus(subagentId, 'running');
            const record = backgroundSubagents.get(subagentId);
            if (record) {
                record.status = 'running';
                record.updatedAt = Date.now();
            }
            agentApiEvents?.onSubagentUpdated(subagentId, { status: 'working' });
            const queued = { role: 'user' as const, content: blocks };
            const sendOptions = {
                provider: entry.providerId,
                model: entry.modelLabel,
                effort,
                permissionMode,
                ...(emitted ? { metadata: { happyAgentMessageId: emitted.id } } : {}),
            };
            if (delivery === 'steer') {
                await childAgent.steer(agentSystemCtx, queued, sendOptions);
            } else {
                await childAgent.send(agentSystemCtx, queued, sendOptions);
            }
        });
        subagentDeliveryChains.set(subagentId, run.then(() => undefined, () => undefined));
        await run;
        return outcome;
    };

    userMessageHandler = (message) => {
        messageDeliveryChain = messageDeliveryChain
            .then(() => handleUserMessage(message))
            .catch((error) => logger.warn(`[happy-agent] message delivery failed: ${errorMessage(error)}`));
    };
    session.onUserMessage(userMessageHandler);
    const mainAgentMode = (): AgentWireMode => ({
        providerId: HAPPY_AGENT_PROVIDER_ID,
        modelId: currentModel,
        effort: currentEffort,
        serviceTier: null,
        permissionMode: currentPermissionMode ?? 'auto',
    });
    const childAgentMode = (entry: ChildAgentEntry): AgentWireMode => ({
        providerId: entry.providerId,
        modelId: entry.modelLabel,
        effort: entry.effort,
        serviceTier: null,
        permissionMode: entry.permissionMode,
    });
    const startCompaction = async (subagent?: string): Promise<void> => {
        if (subagent !== undefined) {
            const entry = childAgents.get(subagent);
            if (!entry?.agent) throw new Error(`Sub-agent ${subagent} not found`);
            pendingCompactionTriggers.set(subagent, 'manual');
            await entry.agent.compact(agentSystemCtx);
            return;
        }
        if (!harnessAgent) throw new Error('Agent is not ready');
        if (mainAgentId === undefined) throw new Error('Agent is not ready');
        pendingCompactionTriggers.set(mainAgentId, 'manual');
        await harnessAgent.compact(agentSystemCtx);
    };
    const configPatchStore = new HappyHarnessConfigPatchStore(
        () => buildHappyHarnessDaemonConfig(runtime),
    );
    const happyHarnessAgentApi = new HappyHarnessAgentApi({
        sessionId: () => session.sessionId,
        workspaceId: metadata.path,
        getTitle: () => session.getMetadata()?.name ?? null,
        getMode: (agentId) => {
            if (agentId !== undefined && agentId !== session.sessionId) {
                const entry = childAgents.get(agentId);
                if (entry) return childAgentMode(entry);
            }
            return mainAgentMode();
        },
        isWorking: (agentId) => {
            if (agentId !== undefined && agentId !== session.sessionId) {
                const entry = childAgents.get(agentId);
                if (!entry) return false;
                return entry.agent?.active === true || backgroundSubagents.get(agentId)?.status === 'running';
            }
            return harnessAgent?.active === true;
        },
        getSubagents: () => (session.getAgentState()?.subagents ?? []).map((record) => {
            const child = childAgents.get(record.id);
            const working = child !== undefined
                && (child.agent?.active === true || backgroundSubagents.get(record.id)?.status === 'running');
            return {
                id: record.id,
                workspaceId: metadata.path,
                parentAgentId: mainAgentId ?? null,
                title: record.description,
                status: working || record.status === 'running' || record.status === 'pending' ? 'working' : 'idle',
                canSendMessages: child !== undefined,
                ...(record.startModel !== undefined ? { startModel: record.startModel } : {}),
                ...(record.model !== undefined ? { model: record.model } : {}),
                updatedAt: record.updatedAt,
            };
        }),
        getContext: (agentId) => agentContextFor(agentId),
        getProcesses: (agentId) => processRegistry.list(agentId),
        stopProcess: async (processId, subagent) => processRegistry.stop(
            processId,
            subagent ?? session.sessionId,
        ),
        onAgentUpdated: (agentId, changes, meta) => {
            agentApiEvents?.onAgentUpdated(changes, agentId, meta);
        },
        getDraft: () => currentDraft,
        saveDraft: async (value: AgentWireDraftValue | null, updatedAt?: number) => {
            const currentAt = currentDraft?.updatedAt ?? null;
            if (updatedAt !== undefined && currentAt !== null && updatedAt < currentAt) {
                return currentDraft!;
            }
            const at = updatedAt ?? Date.now();
            if (currentAt !== null && at < currentAt) {
                return currentDraft!;
            }
            const next: AgentWireDraft = { value, updatedAt: at };
            currentDraft = next;
            agentApiEvents?.onDraftUpdated(session.sessionId, next);
            return next;
        },
        getSlashCommands: (agentId) => agentId !== undefined && agentId !== session.sessionId
            ? []
            : slashCatalog,
        getQuestions: (subagent) => permissionHandler?.getPendingQuestions(subagent) ?? [],
        answerQuestion: async (questionId, answers, subagent) => {
            if (!permissionHandler) throw new Error('question answering is unavailable');
            if (subagent !== undefined) {
                const owned = permissionHandler.getPendingQuestions(subagent);
                if (!owned.some((question) => question.id === questionId)) {
                    throw new Error('Question not found or already resolved');
                }
            }
            return await permissionHandler.answerQuestion(questionId, answers);
        },
        readEntries: (subagent) => readLegacyAgentProjectionEntries({
            tag: sessionTag,
            site: settings.machineId,
            encryptionKey: session.sessionEncryptionKey,
            encryptionVariant: opts.credentials.encryption.type === 'dataKey' ? 'dataKey' : 'legacy',
            ...(subagent ? { subagent } : {}),
        }),
        deliverUserMessage: async (message) => {
            const localId = message.localKey ?? randomUUID();
            // Route through the session's own incoming-message path so the legacy log mirror,
            // server outbox and legacy App clients keep seeing messages sent over the new API.
            const delivered = session.deliverApiUserMessage(message, localId);
            if (!delivered) {
                throw new Error('session rejected the Agent API user message');
            }
        },
        deliverSubagentMessage: deliverSubagentMessage,
        abort: handleAbort,
        retryFailedTurn: async (messageId, subagent) => {
            if (subagent !== undefined) throw new Error('Sub-agent retry is not available');
            await retryFailedTurnForMessage(messageId);
        },
        switchAndContinue: async (messageId, _providerId, modelId, subagent, modelLabelValue) => {
            if (subagent !== undefined) throw new Error('Sub-agent model switch is not available');
            await switchFailedTurnForMessage(messageId, modelId, modelLabelValue);
        },
        startCompaction,
        compact: async (subagent) => {
            if (subagent !== undefined && !childAgents.get(subagent)?.agent) {
                throw new Error(`Sub-agent ${subagent} not found`);
            }
            const agentId = subagent ?? mainAgentId;
            if (agentId === undefined) throw new Error('Agent is not ready');
            return await waitForCompactionStart(agentId, () => startCompaction(subagent));
        },
        getConfig: () => configPatchStore.current(),
        patchConfig: (patch) => {
            const outcome = configPatchStore.patch(patch);
            if (!outcome.ok) {
                const error = new Error(outcome.error) as Error & { reason?: 'invalid' | 'conflict' };
                error.reason = outcome.reason;
                throw error;
            }
            agentApiEvents?.onConfigUpdated();
            return { config: outcome.config };
        },
    });
    agentApiHandler = (request) => happyHarnessAgentApi.handle(request);
    happyServer = await startHappyServer(() => session, {
        useDaemonA2ARoute: opts.startedBy === 'daemon',
        onA2aMessage: (message) => userMessageHandler?.(message),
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
    session.on('a2aMessageReceived', () => inboxScheduler?.peekInbox());
    inboxScheduler.peekInbox();
    writeSessionPidFile(session.sessionId);

    registerSessionHandlers(session);
    startLanSocket();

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

    void session.updateMetadata((metadata) => ({
        ...metadata,
        slashCommands: [...new Set([...(metadata.slashCommands ?? []), ...slashCatalog.map((command) => command.name)])],
    })).catch((error) => logger.debug('[happy-agent] slash commands metadata update failed:', error));
    sendEnvelopes(mapper.startSession());
    session.sendSessionEvent({ type: 'ready' });
    textFlushInterval = setInterval(flushBufferedText, STREAM_FLUSH_INTERVAL_MS);

    try {
        await exitPromise;
    } finally {
        removeSessionPidFile();
        lanSocketRef.stop?.();
        inboxScheduler?.dispose();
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
        if (textFlushInterval !== null) {
            clearInterval(textFlushInterval);
            textFlushInterval = null;
        }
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
            await mcpRuntime?.close();
        } catch (error) {
            logger.debug('[happy-agent] MCP cleanup failed:', error);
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
