import { ApiClient, ApiSessionClient } from "@/lib";
import { EventEmitter } from "node:events";
import { MessageQueue2 } from "@/utils/MessageQueue2";
import { EnhancedMode } from "./loop";
import { logger } from "@/ui/logger";
import type { JsRuntime } from "./runClaude";
import type { SandboxConfig } from "@/persistence";
import type { A2AInboxTurnHooks } from "@/a2a/inboxTurnController";
import type { PermissionMode } from "@/api/types";

export class Session {
    readonly path: string;
    readonly logPath: string;
    readonly api: ApiClient;
    client: ApiSessionClient;
    readonly queue: MessageQueue2<EnhancedMode>;
    claudeEnvVars?: Record<string, string>;
    /** Increments every time claudeEnvVars is replaced — used to detect mid-turn profile switches. */
    claudeEnvVarsGeneration: number = 0;
    claudeArgs?: string[];  // Made mutable to allow filtering
    readonly mcpServers: Record<string, any>;
    readonly allowedTools?: string[];
    sandboxConfig?: SandboxConfig; // Mutable: user messages may change sandbox isolation at runtime
    readonly _onModeChange: (mode: 'local' | 'remote') => void;
    /** Path to temporary settings file with SessionStart hook (required for session tracking) */
    readonly hookSettingsPath: string;
    /** Port of the hook server. Used to inline SessionStart hook when sandbox is enabled. */
    readonly hookServerPort: number;
    /** JavaScript runtime to use for spawning Claude Code (default: 'node') */
    readonly jsRuntime: JsRuntime;

    /** A2A inbox scheduling (set by runClaude). */
    a2aInboxTurn?: A2AInboxTurnHooks<EnhancedMode>;
    /** Remote loop sets true while a Claude turn is in flight. */
    claudeTurnActiveRef?: { current: boolean };
    /**
     * Lifecycle of bridge-injected turns, reported by the remote launcher (set by runClaude).
     *
     * The launcher is where a queued message becomes SDK input and where the SDK reports the
     * result, so it is the only place that can tell "the peer's message is being worked on" from
     * "the message was queued".
     */
    bridgeTurn?: {
        started: (msgId: string) => void;
        completed: (msgId: string) => void;
        failed: (msgId: string, error: string) => void;
    };
    /** Sync App permission mode changes to the active PermissionHandler (remote mode). */
    syncPermissionMode?: (mode: PermissionMode) => void;

    sessionId: string | null;
    mode: 'local' | 'remote' = 'local';
    thinking: boolean = false;
    
    /** Pending cron entries from the last Stop hook, keyed by cron id. */
    pendingCrons?: Map<string, { id: string; schedule: string; recurring: boolean; prompt: string; nextFireAt: number }>;
    /** Cron IDs that already fired (one-shot). Stop hook re-reports them — skip. */
    firedCronIds?: Set<string>;

    /** Callbacks to be notified when session ID is found/changed */
    private sessionFoundCallbacks: ((sessionId: string) => void)[] = [];

    constructor(opts: {
        api: ApiClient,
        client: ApiSessionClient,
        path: string,
        logPath: string,
        sessionId: string | null,
        claudeEnvVars?: Record<string, string>,
        claudeArgs?: string[],
        mcpServers: Record<string, any>,
        messageQueue: MessageQueue2<EnhancedMode>,
        onModeChange: (mode: 'local' | 'remote') => void,
        allowedTools?: string[],
        sandboxConfig?: SandboxConfig,
        /** Path to temporary settings file with SessionStart hook (required for session tracking) */
        hookSettingsPath: string,
        /** Port of the hook server. Used to inline SessionStart hook when sandbox is enabled. */
        hookServerPort: number,
        /** JavaScript runtime to use for spawning Claude Code (default: 'node') */
        jsRuntime?: JsRuntime,
    }) {
        this.path = opts.path;
        this.api = opts.api;
        this.client = opts.client;
        this.logPath = opts.logPath;
        this.sessionId = opts.sessionId;
        this.queue = opts.messageQueue;
        this.claudeEnvVars = opts.claudeEnvVars;
        this.claudeArgs = opts.claudeArgs;
        this.mcpServers = opts.mcpServers;
        this.allowedTools = opts.allowedTools;
        this.sandboxConfig = opts.sandboxConfig;
        this._onModeChange = opts.onModeChange;
        this.hookSettingsPath = opts.hookSettingsPath;
        this.hookServerPort = opts.hookServerPort;
        this.jsRuntime = opts.jsRuntime ?? 'node';

    }

    /**
     * Point this session at the client that now speaks for it.
     *
     * A local-first process starts on the offline stub addressed by its uid; once the server
     * names it, that stub is replaced by the real client. The handlers and listeners the runner
     * already attached are conversation state, not transport state, so they move across; later
     * registrations land on the new client because every launcher reads `session.client` afresh.
     */
    adoptClient = (client: ApiSessionClient): void => {
        const previous = this.client;
        client.rpcHandlerManager.adoptHandlersFrom(previous.rpcHandlerManager);
        for (const event of previous.eventNames()) {
            for (const listener of previous.listeners(event)) {
                (client as EventEmitter).on(event, listener as (...args: unknown[]) => void);
            }
        }
        this.client = client;
    }

    /**
     * Cleanup resources (call when session is no longer needed)
     */
    cleanup = (): void => {
        this.sessionFoundCallbacks = [];
        logger.debug('[Session] Cleaned up resources');
    }

    onThinkingChange = (thinking: boolean) => {
        this.thinking = thinking;
        this.client.setThinking(thinking);
    }

    onModeChange = (mode: 'local' | 'remote') => {
        this.mode = mode;
        this._onModeChange(mode);
    }

    /**
     * Called when Claude session ID is discovered or changed.
     * 
     * This is triggered by the SessionStart hook when:
     * - Claude starts a new session (fresh start)
     * - Claude resumes a session (--continue, --resume flags)
     * - Claude forks a session (/compact, double-escape fork)
     * 
     * Updates internal state, syncs to API metadata, and notifies
     * all registered callbacks (e.g., SessionScanner) about the change.
     */
    onSessionFound = (sessionId: string) => {
        this.sessionId = sessionId;

        // Update metadata with Claude Code session ID. Not awaited: this runs from a hook and
        // must not block it — but the rejection has to be handled. `updateMetadata` waits 15s
        // for the socket and then rejects, and an unhandled rejection here reached the process
        // handler and took the whole session down: a /compact during a socket outage was enough
        // to end it, which is exactly how two sessions died on 11-12.
        this.client.updateMetadata((metadata) => ({
            ...metadata,
            claudeSessionId: sessionId
        })).catch((error) => {
            logger.debug('[Session] Failed to persist Claude session ID', error);
        });
        logger.debug(`[Session] Claude Code session ID ${sessionId} added to metadata`);

        // Notify all registered callbacks
        for (const callback of this.sessionFoundCallbacks) {
            callback(sessionId);
        }
    }

    /**
     * Store model/capability info from the SDK init message in session metadata.
     * Called once per spawn when the SDK emits its system init event.
     */
    onModelInit = (info: { model: string; version: string }) => {
        this.client.updateMetadata((metadata) => ({
            ...metadata,
            sessionModel: info.model,
            sessionProvider: info.version || undefined,
        })).catch((error) => {
            logger.debug('[Session] Failed to persist model info', error);
        });
        logger.debug(`[Session] Model info stored in metadata: ${info.model}${info.version ? ' v' + info.version : ''}`);
    }

    /**
     * Keep the safeguard fallback the provider reported.
     *
     * `sessionModel` is overwritten by every SDK init, and a fallback emits one for the model
     * that answered. Without this record, the App only sees init === result and cannot tell the
     * fallback from a deliberate model choice. The pair also names the model that was refused,
     * which is what the header compares against.
     */
    onModelFallback = (info: { originalModel?: string; fallbackModel?: string; scope?: string }) => {
        const originalModel = info.originalModel?.trim();
        const fallbackModel = info.fallbackModel?.trim();
        if (!originalModel || !fallbackModel) {
            return;
        }
        this.client.updateMetadata((metadata) => ({
            ...metadata,
            modelFallback: {
                originalModel,
                fallbackModel,
                at: Date.now(),
                ...(info.scope ? { scope: info.scope } : {}),
            },
        })).catch((error) => {
            logger.debug('[Session] Failed to persist model fallback', error);
        });
        logger.debug(`[Session] Model fallback stored: ${originalModel} -> ${fallbackModel}${info.scope ? ` (${info.scope})` : ''}`);
    }
    
    /**
     * Follow the model a turn's result was accounted under.
     *
     * `sessionModel` is written at SDK init, but the model can change without a new init (a
     * resumed transcript's inherited model, a live `setModel`, a profile switch). Comparing a
     * stale init against a newer result showed a false downgrade; the result is what answered, so
     * the metadata catches up with it and the display recovers on the next result. A safeguard
     * fallback keeps its own `modelFallback` record, so a real downgrade is still visible.
     */
    onTurnResultModel = (model: string | undefined) => {
        const resultModel = model?.trim();
        if (!resultModel) return;
        if (this.client.getMetadata()?.sessionModel === resultModel) return;
        this.client.updateMetadata((metadata) => (
            metadata.sessionModel === resultModel
                ? metadata
                : { ...metadata, sessionModel: resultModel }
        )).catch((error) => {
            logger.debug('[Session] Failed to persist result model', error);
        });
    }

    /**
     * Register a callback to be notified when session ID is found/changed
     */
    addSessionFoundCallback = (callback: (sessionId: string) => void): void => {
        this.sessionFoundCallbacks.push(callback);
    }
    
    /**
     * Remove a session found callback
     */
    removeSessionFoundCallback = (callback: (sessionId: string) => void): void => {
        const index = this.sessionFoundCallbacks.indexOf(callback);
        if (index !== -1) {
            this.sessionFoundCallbacks.splice(index, 1);
        }
    }

    /**
     * Clear the current session ID (used by /clear command)
     */
    clearSessionId = (): void => {
        this.sessionId = null;
        void this.client.updateMetadata((metadata) => {
            const { claudeSessionId, ...rest } = metadata;
            return rest;
        }).catch((error) => {
            logger.debug('[Session] Failed to clear Claude session ID', error);
        });
        logger.debug('[Session] Session ID cleared');
    }

    /**
     * Consume one-time Claude flags from claudeArgs after Claude spawn
     * Handles: --resume (with or without session ID), --continue
     */
    consumeOneTimeFlags = (): void => {
        if (!this.claudeArgs) return;
        
        const filteredArgs: string[] = [];
        for (let i = 0; i < this.claudeArgs.length; i++) {
            const arg = this.claudeArgs[i];
            
            if (arg === '--continue') {
                logger.debug('[Session] Consumed --continue flag');
                continue;
            }
            
            if (arg === '--resume') {
                // Check if next arg looks like a UUID (contains dashes and alphanumeric)
                if (i + 1 < this.claudeArgs.length) {
                    const nextArg = this.claudeArgs[i + 1];
                    // Simple UUID pattern check - contains dashes and is not another flag
                    if (!nextArg.startsWith('-') && nextArg.includes('-')) {
                        // Skip both --resume and the UUID
                        i++; // Skip the UUID
                        logger.debug(`[Session] Consumed --resume flag with session ID: ${nextArg}`);
                    } else {
                        // Just --resume without UUID
                        logger.debug('[Session] Consumed --resume flag (no session ID)');
                    }
                } else {
                    // --resume at the end of args
                    logger.debug('[Session] Consumed --resume flag (no session ID)');
                }
                continue;
            }
            
            filteredArgs.push(arg);
        }
        
        this.claudeArgs = filteredArgs.length > 0 ? filteredArgs : undefined;
        logger.debug(`[Session] Consumed one-time flags, remaining args:`, this.claudeArgs);
    }
}
