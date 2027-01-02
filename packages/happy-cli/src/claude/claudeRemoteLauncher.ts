import { render } from "ink";
import { Session } from "./session";
import { normalizeSubagentStatus, reconcileSubagentRecords } from '@/api/subagents';
import { MessageBuffer } from "@/ui/ink/messageBuffer";
import { readBridgeTurnMeta } from "@/bridge/protocol";

/** Parse a 5-field cron expression and return the next fire time (ms). */
function nextCronFire(expr: string, from: number): number {
    const parts = expr.trim().split(/\s+/);
    if (parts.length !== 5) return from + 60_000; // fallback: 1min
    const [min, hour, dom, month, dow] = parts;

    const now = new Date(from);

    // For explicit or partially-explicit one-shot patterns: "52 22 28 6 0",
    // "8 14 * * *" (ScheduleWakeup), etc. Treat numeric min+hour as an absolute
    // time today; if it's in the past, fire immediately.
    const minNum = /^\d+$/.test(min) ? parseInt(min) : -1;
    const hourNum = /^\d+$/.test(hour) ? parseInt(hour) : -1;
    if (minNum >= 0 && hourNum >= 0) {
        const d = new Date(now.getFullYear(), now.getMonth(), now.getDate(), hourNum, minNum, 0);
        if (d.getTime() <= from) return from; // already past — fire immediately
        return d.getTime();
    }

    for (let off = 0; off < 60; off++) {
        const d = new Date(from + off * 60_000);
        const m = d.getMinutes();
        const h = d.getHours();
        const D = d.getDate();
        const M = d.getMonth() + 1;
        const w = d.getDay();

        if (!fieldMatch(min, m, 0, 59)) continue;
        if (!fieldMatch(hour, h, 0, 23)) continue;
        if (!fieldMatch(dom, D, 1, 31)) continue;
        if (!fieldMatch(month, M, 1, 12)) continue;
        if (!fieldMatch(dow, w, 0, 6)) continue;

        return d.getTime();
    }
    return from + 3600_000; // fallback: 1h
}

function fieldMatch(pattern: string, value: number, _min: number, _max: number): boolean {
    if (pattern === '*') return true;
    const stepMatch = pattern.match(/^\*\/(\d+)$/);
    if (stepMatch) return value % parseInt(stepMatch[1]) === 0;
    if (/^\d+$/.test(pattern)) return parseInt(pattern) === value;
    // comma-separated values
    for (const p of pattern.split(',')) {
        if (parseInt(p.trim()) === value) return true;
    }
    return false;
}
import { RemoteModeDisplay } from "@/ui/ink/RemoteModeDisplay";
import React from "react";
import { claudeRemote, endClaudeSessions } from "./claudeRemote";
import { PermissionHandler } from "./utils/permissionHandler";
import { Future } from "@/utils/future";
import { SDKAssistantMessage, SDKMessage, SDKUserMessage } from "./sdk";
import { formatClaudeMessageForInk } from "@/ui/messageFormatterInk";
import { queueMetaOf } from '@/claude/utils/queueMeta';
import { logger } from "@/ui/logger";
import { SDKToLogConverter } from "./utils/sdkToLogConverter";
import { PLAN_FAKE_REJECT } from "./constants";
import { EnhancedMode } from "./loop";
import { RawJSONLines } from "@/claude/types";
import { OutgoingMessageQueue } from "./utils/OutgoingMessageQueue";
import { resultTextToForward } from "./utils/resultText";
import { getToolName } from "./utils/getToolName";
import { buildClaudeTurnUsagePayload, type ClaudeLastInferenceUsage } from "./utils/claudeTurnUsage";
import { createEnvelope } from '@slopus/happy-wire';
import { createSessionScanner } from "./utils/sessionScanner";
import { delay } from "@/utils/time";
import { randomUUID } from "node:crypto";

interface PermissionsField {
    date: number;
    result: 'approved' | 'denied';
    mode?: 'default' | 'acceptEdits' | 'bypassPermissions' | 'plan';
    allowedTools?: string[];
}

function formatLaunchError(error: unknown): Record<string, unknown> {
    if (error instanceof Error) {
        return {
            name: error.name,
            message: error.message,
            stack: error.stack,
            cause: error.cause instanceof Error
                ? formatLaunchError(error.cause)
                : error.cause,
        };
    }

    if (error && typeof error === 'object') {
        const record = error as Record<string, unknown>;
        return {
            ...record,
            name: record.name ?? 'UnknownError',
            message: record.message ?? 'Unknown launch error',
            stack: record.stack,
        };
    }

    return {
        rawType: typeof error,
        value: String(error),
    };
}

/** How long a waiting message sleeps between checks while a permission request is open. */
const PERMISSION_SETTLE_POLL_MS = 200;

/**
 * Whether this process has driven the remote launcher before.
 *
 * The first entry is the moment a fresh process takes the session over, and the only moment this
 * process's schedules can be asserted: it has none, because crons live in the Claude process's
 * memory and this process has not started one yet. Whatever the server's agentState still
 * carries was written by a process that is already gone — a SIGTERM restart kills it without
 * its SessionEnd hook — and no turn runs until a message arrives, so nothing but this reset
 * would clear it. Later entries are local⇄remote switches inside one process, where the Claude
 * process may still be alive with its schedules in memory; those are the Stop hook's to report.
 */
let hasDrivenRemoteLauncher = false;

export async function claudeRemoteLauncher(session: Session): Promise<'switch' | 'exit'> {
    logger.debug('[claudeRemoteLauncher] Starting remote launcher');

    /** Sub-agent task calls seen by the previous background snapshot, so a disappearance is settled. */
    let previousSubagentTaskCalls = new Set<string>();

    if (!hasDrivenRemoteLauncher) {
        hasDrivenRemoteLauncher = true;
        // The schedules on the server belong to the process that wrote them. This process's list
        // is empty until its first CronCreate, and the difference is published now rather than
        // at the first turn end — observed on a daemon restart: the session came back showing
        // six crons of a process that had been SIGTERMed, keyed by tool-call ids no live list
        // would ever contain again.
        // Sub-agents are also reconciled rather than dropped: settled history stays visible,
        // while anything the previous process left running becomes interrupted.
        session.client.updateAgentState((s) => ({
            ...s,
            crons: {},
            subagents: reconcileSubagentRecords(s.subagents),
        }));
    }

    // Check if we have a TTY for UI rendering
    const hasTTY = process.stdout.isTTY && process.stdin.isTTY;
    logger.debug(`[claudeRemoteLauncher] TTY available: ${hasTTY}`);

    // Configure terminal
    let messageBuffer = new MessageBuffer();
    let inkInstance: any = null;

    if (hasTTY) {
        console.clear();
        inkInstance = render(React.createElement(RemoteModeDisplay, {
            messageBuffer,
            logPath: process.env.DEBUG ? session.logPath : undefined,
            onExit: async () => {
                // Exit the entire client
                logger.debug('[remote]: Exiting client via Ctrl-C');
                if (!exitReason) {
                    exitReason = 'exit';
                }
                await abort();
            },
            onSwitchToLocal: () => {
                // Switch to local mode
                logger.debug('[remote]: Switching to local mode via double space');
                doSwitch();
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

    // Handle abort
    let exitReason: 'switch' | 'exit' | null = null;
    let cronLoopPromise: Promise<void> | null = null;
    let abortController: AbortController | null = null;
    let abortFuture: Future<void> | null = null;
    /** Turn numbers, so a turn's entry and exit can be paired in the log. */
    let launcherTurnSeq = 0;

    async function abort() {
        if (abortController && !abortController.signal.aborted) {
            abortController.abort();
        }
        await abortFuture?.promise;
    }

    async function doAbort() {
        logger.debug('[remote]: doAbort');
        await abort();
    }

    async function doSwitch() {
        logger.debug('[remote]: doSwitch');
        if (!exitReason) {
            exitReason = 'switch';
        }
        await abort();
    }

    // When to abort
    session.client.rpcHandlerManager.registerHandler('abort', doAbort); // When abort clicked
    session.client.rpcHandlerManager.registerHandler('switch', doSwitch); // When switch clicked

    // When a new A2A inbox message arrives while the session is idle (while-loop blocked
    // in nextMessage()), the inbox peek in the loop head won't fire until the next message.
    // Listen here and push a synthetic wakeup so the queue drains immediately.
    session.client.on('a2aMessageReceived', () => {
        session.a2aInboxTurn?.peekInbox();
    });

    // Create permission handler
    const permissionHandler = new PermissionHandler(session);
    session.syncPermissionMode = (mode) => permissionHandler.handleModeChange(mode);

    // Create outgoing message queue
    const messageQueue = new OutgoingMessageQueue(
        (logMessage) => {
            session.client.sendClaudeSessionMessage(logMessage);
        }
    );

    // Goal status (/goal arm + resolve) is written to the session's disk transcript by
    // Claude Code, but never appears in the SDK's message stream — tail the file to pick
    // it up. Only forwards `attachment` records; user/assistant/system still flow through
    // the direct SDK `onMessage` below to avoid double-delivery.
    const goalStatusScanner = await createSessionScanner({
        sessionId: session.sessionId,
        workingDirectory: session.path,
        onMessage: (message) => {
            if (message.type === 'attachment') {
                session.client.sendClaudeSessionMessage(message);
            }
        }
    });

    // Set up callback to release delayed messages when permission is requested
    permissionHandler.setOnPermissionRequest((toolCallId: string) => {
        messageQueue.releaseToolCall(toolCallId);
    });

    // Create SDK to Log converter (pass responses from permissions)
    const sdkToLogConverter = new SDKToLogConverter({
        sessionId: session.sessionId || 'unknown',
        cwd: session.path,
        version: process.env.npm_package_version
    }, permissionHandler.getResponses());


    // Handle messages
    let planModeToolCalls = new Set<string>();
    let ongoingToolCalls = new Map<string, { parentToolCallId: string | null }>();
    let pendingSkillSuppress = false;
    // Real model name as reported by the assistant message itself (e.g. "claude-sonnet-5").
    // Unlike the configured model code (ANTHROPIC_MODEL / ANTHROPIC_DEFAULT_*_MODEL, which can
    // be any operator-chosen string), this reflects what the provider actually routed the turn to.
    // Deliberately not persisted in session metadata: usage facts travel in the message stream,
    // and a metadata write per turn would churn the session list. Until the first assistant
    // message of a turn arrives the configured code is the only name available — fine, because
    // the turn's usage payload is assembled after that message.
    let lastRealModel: string | undefined;

    /**
     * Whether this turn already sent a real assistant text block.
     *
     * Some providers put the whole answer in the result and stream only thinking/tool blocks.
     * The result is then the only copy of the text, and forwarding it is what keeps the App from
     * showing a turn with tools and a closing line but no words.
     */
    let turnHadMainText = false;

    // Usage of the last main-thread API call this turn. That call's prompt is the actual context
    // at the end of the turn. Claude emits one assistant message per content block, so consecutive
    // messages may share `message.id` and repeat the same input/cache numbers — they are the same
    // call and must not be summed; a new id replaces the previous call.
    let lastMainThreadUsage: ClaudeLastInferenceUsage | undefined;

    // Pop echo: sent once on first SDK message, after Claude starts processing.
    let pendingPopEcho: { echoedMessageId: string; text: string; delivery?: 'steer' | 'queue' } | null = null;

    /** Tell the App (and every other client) that a prompt is waiting in the CLI's queue. */
    const notePromptQueued = (meta: unknown): void => {
        const prompt = queueMetaOf(meta)?.appMessageId;
        if (typeof prompt !== 'string' || prompt.length === 0) return;
        session.client.sendSessionProtocolMessage(createEnvelope('agent', {
            t: 'prompt-state',
            prompt,
            state: 'queued',
        }));
    };

    /** The deferred prompt has been handed to the SDK and starts its own turn. */
    const notePromptStarted = (meta: unknown): void => {
        const prompt = queueMetaOf(meta)?.appMessageId;
        if (typeof prompt !== 'string' || prompt.length === 0) return;
        session.client.sendSessionProtocolMessage(createEnvelope('agent', {
            t: 'prompt-state',
            prompt,
            state: 'started',
        }));
    };

    function onMessage(message: SDKMessage) {
        // Filter out <synthetic> assistant messages replayed from session history on resume.
        // These are historical messages re-streamed by the SDK when --resume is used.
        // Sending them to the App would duplicate conversation history, and /context
        // results from previous runs would appear as new assistant messages.
        if (
            message.type === 'assistant' &&
            (message as SDKAssistantMessage).message != null &&
            ((message as SDKAssistantMessage).message as any).model === '<synthetic>'
        ) {
            return;
        }

        // Track the real provider-reported model from assistant messages (e.g. "claude-sonnet-5").
        // This is the authoritative model name — unlike the configured model code from
        // system init / ANTHROPIC_DEFAULT_*_MODEL, which is just an operator-chosen string.
        // Only track the main agent's model (parent_tool_use_id == null) — subagent Task calls
        // (e.g. Agent tool_use with model: "sonnet") can run a different model than the main
        // agent, and we don't want their model to override what the App shows for the session.
        if (message.type === 'assistant' && (message as SDKAssistantMessage).parent_tool_use_id == null) {
            const assistant = (message as SDKAssistantMessage).message;
            const blocks = Array.isArray(assistant?.content) ? assistant.content : [];
            if (blocks.some((block) => block?.type === 'text' && typeof block.text === 'string' && block.text.trim().length > 0)) {
                turnHadMainText = true;
            }
            const realModel = assistant?.model;
            if (typeof realModel === 'string' && realModel.length > 0) {
                lastRealModel = realModel;
            }

            // Capture the per-call usage. This is the only source that reflects the real prompt
            // size: result.usage sums every call in the turn and modelUsage accumulates across
            // the whole Claude process.
            const usage = assistant?.usage;
            if (usage) {
                const messageId = assistant.id;
                // Same message.id = another content block of the same API call; keep the cache
                // breakdown if this repeat omits it. Without an id (some proxies) calls cannot be
                // told apart, which only affects dropping a stale breakdown — never the numbers.
                const sameCall = lastMainThreadUsage !== undefined
                    && (messageId === undefined || lastMainThreadUsage.messageId === messageId);
                lastMainThreadUsage = {
                    messageId,
                    model: realModel,
                    inputTokens: usage.input_tokens,
                    cacheReadInputTokens: usage.cache_read_input_tokens ?? 0,
                    cacheCreationInputTokens: usage.cache_creation_input_tokens ?? 0,
                    cacheCreation: usage.cache_creation
                        ? {
                            ephemeral_5m_input_tokens: usage.cache_creation.ephemeral_5m_input_tokens,
                            ephemeral_1h_input_tokens: usage.cache_creation.ephemeral_1h_input_tokens,
                        }
                        : (sameCall ? lastMainThreadUsage!.cacheCreation : undefined),
                };
            }
        }

        // Send pop echo on first SDK message — Claude has started processing.
        if (pendingPopEcho) {
            const p = pendingPopEcho;
            pendingPopEcho = null;
            logger.debug(`[remote] popEcho firing: echoedMessageId=${p.echoedMessageId} text=${p.text.slice(0, 60)}`);
            session.client.sendSessionProtocolMessage(
                createEnvelope('agent', {
                    t: 'prompt-state',
                    prompt: p.echoedMessageId,
                    state: p.delivery === 'steer' ? 'steered' : 'started',
                }),
                { echoedMessageId: p.echoedMessageId }
            );
        }

        // Write to message log
        formatClaudeMessageForInk(message, messageBuffer);

        // Write to permission handler for tool id resolving
        permissionHandler.onMessage(message);

        // Detect plan mode tool call
        if (message.type === 'assistant') {
            let umessage = message as SDKAssistantMessage;
            if (umessage.message.content && Array.isArray(umessage.message.content)) {
                for (let c of umessage.message.content) {
                    if (c.type === 'tool_use' && (c.name === 'exit_plan_mode' || c.name === 'ExitPlanMode')) {
                        logger.debug('[remote]: detected plan mode tool call ' + c.id!);
                        planModeToolCalls.add(c.id! as string);
                    }
                }
            }
        }

        // Track active tool calls + Skill suppression
        if (message.type === 'assistant') {
            let umessage = message as SDKAssistantMessage;
            if (umessage.message.content && Array.isArray(umessage.message.content)) {
                for (let c of umessage.message.content) {
                    if (c.type === 'tool_use') {
                        logger.debug('[remote] V2 detected tool use ' + c.name + ' ' + c.id! + ' parent: ' + umessage.parent_tool_use_id);
                        ongoingToolCalls.set(c.id!, { parentToolCallId: umessage.parent_tool_use_id ?? null });
                        if (c.name === 'Skill') {
                            logger.debug('[remote] Skill tool_use detected: ' + JSON.stringify(c.input).slice(0, 100));
                            pendingSkillSuppress = true;
                        }
                    }
                }
            }
        }
        if (message.type === 'user') {
            let umessage = message as SDKUserMessage;
            if (umessage.message.content && Array.isArray(umessage.message.content)) {
                for (let c of umessage.message.content) {
                    if (c.type === 'tool_result' && c.tool_use_id) {
                        ongoingToolCalls.delete(c.tool_use_id);

                        // When tool result received, release any delayed messages for this tool call
                        messageQueue.releaseToolCall(c.tool_use_id);
                    }
                }
            }
        }

        // Convert SDK message to log format and send to client
        let msg = message;

        // Hack plan mode exit
        if (message.type === 'user') {
            let umessage = message as SDKUserMessage;
            if (umessage.message.content && Array.isArray(umessage.message.content)) {
                msg = {
                    ...umessage,
                    message: {
                        ...umessage.message,
                        content: umessage.message.content.map((c) => {
                            if (c.type === 'tool_result' && c.tool_use_id && planModeToolCalls.has(c.tool_use_id!)) {
                                if (c.content === PLAN_FAKE_REJECT) {
                                    logger.debug('[remote]: hack plan mode exit');
                                    logger.debugLargeJson('[remote]: hack plan mode exit', c);
                                    return {
                                        ...c,
                                        is_error: false,
                                        content: 'Plan approved',
                                        mode: c.mode
                                    }
                                } else {
                                    return c;
                                }
                            }
                            return c;
                        })
                    }
                }
            }
        }

        const logMessage = sdkToLogConverter.convert(msg);
        if (logMessage) {
            // Suppress Skill-injected user messages
            if (pendingSkillSuppress && logMessage.type === 'user') {
                logger.debug('[remote] Suppressing Skill user message, text: ' + JSON.stringify(logMessage.message?.content).slice(0,100));
                pendingSkillSuppress = false;
                return;
            }
            // Add permissions field to tool result content
            if (logMessage.type === 'user' && logMessage.message?.content) {
                const content = Array.isArray(logMessage.message.content)
                    ? logMessage.message.content
                    : [];

                // Modify the content array to add permissions to each tool_result
                for (let i = 0; i < content.length; i++) {
                    const c = content[i];
                    if (c.type === 'tool_result' && c.tool_use_id) {
                        const responses = permissionHandler.getResponses();
                        const response = responses.get(c.tool_use_id);

                        if (response) {
                            const permissions: PermissionsField = {
                                date: response.receivedAt || Date.now(),
                                result: response.approved ? 'approved' : 'denied'
                            };

                            // Add optional fields if they exist
                            if (response.mode) {
                                permissions.mode = response.mode;
                            }

                            if (response.allowTools && response.allowTools.length > 0) {
                                permissions.allowedTools = response.allowTools;
                            }

                            // Add permissions directly to the tool_result content object
                            content[i] = {
                                ...c,
                                permissions
                            };
                        }
                    }
                }
            }

            // Queue message with optional delay for tool calls
            if (logMessage.type === 'assistant' && message.type === 'assistant') {
                const assistantMsg = message as SDKAssistantMessage;
                const toolCallIds: string[] = [];

                if (assistantMsg.message.content && Array.isArray(assistantMsg.message.content)) {
                    for (const block of assistantMsg.message.content) {
                        if (block.type === 'tool_use' && block.id) {
                            toolCallIds.push(block.id);
                        }
                    }
                }

                if (toolCallIds.length > 0) {
                    // Check if this is a sidechain tool call (has parent_tool_use_id)
                    const isSidechain = assistantMsg.parent_tool_use_id !== undefined;

                    if (!isSidechain) {
                        // Top-level tool call - queue with delay
                        messageQueue.enqueue(logMessage, {
                            delay: 250,
                            toolCallIds
                        });
                        return; // Don't queue again below
                    }
                }
            }

            // Queue all other messages immediately (no delay)
            messageQueue.enqueue(logMessage);
        }

        // Insert a fake message to start the sidechain
        if (message.type === 'assistant') {
            let umessage = message as SDKAssistantMessage;
            if (umessage.message.content && Array.isArray(umessage.message.content)) {
                for (let c of umessage.message.content) {
                    if (c.type === 'tool_use' && c.name === 'Task' && c.input && typeof (c.input as any).prompt === 'string') {
                        const logMessage2 = sdkToLogConverter.convertSidechainUserMessage(c.id!, (c.input as any).prompt);
                        if (logMessage2) {
                            messageQueue.enqueue(logMessage2);
                        }
                    }
                }
            }
        }
    }

    try {
        let pending: {
            message: string;
            mode: EnhancedMode;
            meta?: unknown;
            hash?: string | null;
        } | null = null;
        let wasInboxTurn = false;
        let wasCompactTurn = false;
        let turnSucceeded = false;

        // Track session ID to detect when it actually changes
        // This prevents context loss when mode changes (permission mode, model, etc.)
        // without starting a new session. Only reset parent chain when session ID
        // actually changes (e.g., new session started or /clear command used).
        // See: https://github.com/anthropics/happy-cli/issues/143
        let previousSessionId: string | null = null;
        while (!exitReason) {
            const turnId = ++launcherTurnSeq;
            // Before each turn, peek inbox: if there are unread messages,
            // push an isolated inbox turn to the message queue.
            session.a2aInboxTurn?.peekInbox();
            logger.debug(`[remote]: launch #${turnId}`);
            messageBuffer.addMessage('═'.repeat(40), 'status');

            // Only reset parent chain and show "new session" message when session ID actually changes
            const isNewSession = session.sessionId !== previousSessionId;
            if (isNewSession) {
                messageBuffer.addMessage('Starting new Claude session...', 'status');
                permissionHandler.reset(); // Reset permissions before starting new session
                sdkToLogConverter.resetParentChain(); // Reset parent chain for new conversation
                logger.debug(`[remote]: New session detected (previous: ${previousSessionId}, current: ${session.sessionId})`);
            } else {
                messageBuffer.addMessage('Continuing Claude session...', 'status');
                logger.debug(`[remote]: Continuing existing session: ${session.sessionId}`);
            }

            previousSessionId = session.sessionId;
            const controller = new AbortController();
            abortController = controller;
            abortFuture = new Future<void>();
            // Start the independent cron producer if not already running.
            if (!cronLoopPromise) {
                cronLoopPromise = (async () => {
                    const sig = controller.signal;
                    while (!sig.aborted) {
                        const crons = session.pendingCrons
                            ? Array.from(session.pendingCrons.values())
                            : [];
                        if (crons.length === 0) {
                            await new Promise<void>(r => {
                                const t = setTimeout(r, 5000);
                                sig.addEventListener('abort', () => { clearTimeout(t); r(); }, { once: true });
                            });
                            continue;
                        }
                        const now = Date.now();
                        for (const c of crons) c.nextFireAt = nextCronFire(c.schedule, now);
                        const soonest = crons.reduce((a, b) => a.nextFireAt < b.nextFireAt ? a : b);
                        if (soonest.nextFireAt <= now) {
                            session.pendingCrons?.delete(soonest.id);
                            if (!soonest.recurring) {
                                if (!session.firedCronIds) session.firedCronIds = new Set();
                                session.firedCronIds.add(soonest.id);
                            }
                            // Sync compact cron list to agentState after removal
                            const remainingCrons: Record<string, { schedule: string; recurring: boolean }> = {};
                            for (const c of session.pendingCrons?.values() ?? []) {
                                remainingCrons[c.id] = { schedule: c.schedule, recurring: c.recurring };
                            }
                            session.client.updateAgentState(s => ({ ...s, crons: remainingCrons }));
                            logger.debug(`[remote] cron injecting: ${soonest.id} "${soonest.prompt.slice(0, 60)}"`);
                            // Inherit the session's current mode (model/permissionMode/effort/…)
                            // instead of hardcoding fresh/empty values — cron wakeups are
                            // unattended, so they must continue running on whatever model and
                            // permission mode the session was already using (e.g. bypassPermissions
                            // for AutoLoopHarness), not silently fall back to profile defaults.
                            session.queue.push(soonest.prompt,
                                (session.a2aInboxTurn?.getMode() ?? { permissionMode: 'default' }) as EnhancedMode,
                                { origin: 'auto-continuation', cronId: soonest.id });
                        } else {
                            const delay = soonest.nextFireAt - now;
                            await new Promise<void>(r => {
                                const t = setTimeout(r, delay);
                                sig.addEventListener('abort', () => { clearTimeout(t); r(); }, { once: true });
                            });
                        }
                    }
                })();
            }
            let modeHash: string | null = null;
            let mode: EnhancedMode | null = null;
            /** Set by onBeforeStop just before stopSignal resolves; prevents nextMessage
             *  from consuming another queue item that would then be lost by the inputLoop. */
            let turnStopping = false;
            wasInboxTurn = false;
            wasCompactTurn = false;
            turnSucceeded = false;
            lastMainThreadUsage = undefined;
            /**
             * Bridge messages handed to the SDK in this turn. Their end is reported when the SDK
             * reports a result, or as failed if the turn ends without one.
             */
            const bridgeTurnIds: string[] = [];
            const markBridgeTurn = (meta: unknown) => {
                const turn = readBridgeTurnMeta(meta);
                if (!turn) return;
                bridgeTurnIds.push(turn.msgId);
                session.bridgeTurn?.started(turn.msgId);
            };
            try {
                const remoteResult = await claudeRemote({
                    // The process belongs to the happy session, not to the turn: this is what the
                    // next turn looks the running process up by.
                    processKey: session.client.sessionId,
                    sessionId: session.sessionId,
                    path: session.path,
                    allowedTools: session.allowedTools ?? [],
                    mcpServers: session.mcpServers,
                    hookSettingsPath: session.hookSettingsPath,
                    hookServerPort: session.hookServerPort,
                    jsRuntime: session.jsRuntime,
                    sandboxConfig: session.sandboxConfig,
                    signal: controller.signal,
                    canCallTool: permissionHandler.handleToolCall,
                    isAborted: (toolCallId: string) => {
                        return permissionHandler.isAborted(toolCallId);
                    },
                    nextMessage: async (signal?: AbortSignal) => {
                        if (pending) {
                            let p = pending;
                            pending = null;
                            permissionHandler.handleModeChange(p.mode.permissionMode);
                            // A deferred inbox turn needs the same setup that the inline
                            // inbox path does: setInboxTurnActive + prepareInboxTurnPrompt
                            // (which also resets a2aTurnQueued so peekInbox can re-fire).
                            const inboxHooksP = session.a2aInboxTurn;
                            if (inboxHooksP?.isInboxTurnMeta(p.meta)) {
                                inboxHooksP.setInboxTurnActive(true);
                                const inboxPrompt = inboxHooksP.prepareInboxTurnPrompt();
                                if (!inboxPrompt) {
                                    inboxHooksP.setInboxTurnActive(false);
                                    return null;
                                }
                                wasInboxTurn = true;
                                if (session.claudeTurnActiveRef) {
                                    session.claudeTurnActiveRef.current = true;
                                }
                                modeHash = p.hash ?? null;
                                // Inbox turns must not change the model — use the current
                                // session mode so the agent keeps running on the same model.
                                const inboxMode = mode ?? p.mode;
                                mode = inboxMode;
                                session.client.suppressNextMapperUserText();
                                session.onThinkingChange(true);
                                return { message: inboxPrompt, mode: inboxMode };
                            }
                            markBridgeTurn(p.meta);
                            const pendingPromptId = queueMetaOf(p.meta)?.appMessageId as string | undefined;
                            if (pendingPromptId) {
                                session.client.noteTurnPrompt(pendingPromptId);
                                notePromptStarted(p.meta);
                            }
                            return p;
                        }

                        const msg = await session.queue.waitForMessagesAndGetAsString(linkedAbort([controller.signal, signal]));

                        // If the turn is stopping (stopSignal about to resolve), the inputLoop
                        // will discard our return value. Stash the message in pending so
                        // the next claudeRemote() call picks it up rather than losing it.
                        if (msg && turnStopping) {
                            logger.debug(`[remote] nextMessage stashing msg to pending (turn stopping): msgHash=${msg.hash?.slice(0,8)}`);
                            pending = { message: msg.message, mode: msg.mode, meta: msg.meta, hash: msg.hash };
                            notePromptQueued(msg.meta);
                            return null;
                        }

                        // Echo the app's messageId back via session protocol so the App
                        // can clear its outbox. The envelope id becomes the server localId,
                        // which the App matches via claimSentMessageLocalIdByValue.

                        // Check if mode has changed
                        if (msg) {
                            const inboxHooks = session.a2aInboxTurn;
                            const isInboxTurn = inboxHooks?.isInboxTurnMeta(msg.meta) ?? false;
                            if (isInboxTurn) {
                                // If a turn is already in progress (modeHash set), the inputLoop
                                // is running concurrently with the outputLoop. Injecting an inbox
                                // turn mid-stream sends the inbox prompt to Claude while it is
                                // still processing the previous task — Claude won't drain the
                                // inbox, triggering false backoff. Defer to the next
                                // claudeRemote() call so it starts as a fresh turn.
                                if (modeHash !== null) {
                                    logger.debug('[remote] nextMessage deferring inbox turn (turn in progress, modeHash set)');
                                    pending = { message: msg.message, mode: msg.mode, meta: msg.meta, hash: msg.hash };
                            notePromptQueued(msg.meta);
                                    return null;
                                }
                                inboxHooks?.setInboxTurnActive(true);
                                const inboxPrompt = inboxHooks?.prepareInboxTurnPrompt();
                                if (!inboxPrompt) {
                                    inboxHooks?.setInboxTurnActive(false);
                                    return null;
                                }
                                wasInboxTurn = true;
                                if (session.claudeTurnActiveRef) {
                                    session.claudeTurnActiveRef.current = true;
                                }
                                modeHash = msg.hash;
                                // Inbox turns must not change the model — use the current
                                // session mode so the agent keeps running on the same model.
                                const inboxMode = mode ?? msg.mode;
                                mode = inboxMode;
                                permissionHandler.handleModeChange(inboxMode.permissionMode);
                                logger.debug('[remote]: processing A2A inbox turn');
                                // Suppress the inbox notification prompt from appearing as a
                                // user bubble in the App — it is an internal CLI-injected turn.
                                session.client.suppressNextMapperUserText();
                                // Signal thinking immediately on message receipt, before SDK is invoked
                                session.onThinkingChange(true);
                                return {
                                    message: inboxPrompt,
                                    mode: inboxMode,
                                };
                            }
                            wasInboxTurn = false;
                            // Deferred only when a turn is already under way — that is the case this
                            // exists for: a mode change, or an isolated command that must not be
                            // joined to the turn in flight. With no turn under way the message *is*
                            // the turn's, and answering null would leave the session's own first
                            // fetch with nothing, stashed for a turn that never comes.
                            if (modeHash && (msg.hash !== modeHash || msg.isolate)) {
                                logger.info(`[remote] nextMessage returning null (mode changed): modeHash=${modeHash?.slice(0,8)} msgHash=${msg.hash?.slice(0,8)} isolate=${msg.isolate}`);
                                pending = { message: msg.message, mode: msg.mode, meta: msg.meta, hash: msg.hash };
                            notePromptQueued(msg.meta);
                                return null;
                            }
                            // When a permission request is pending (e.g. AskUserQuestion),
                            // the SDK is blocked on canCallTool.  The input loop pushes
                            // messages into the SDK's input stream, but the SDK won't
                            // consume them until canCallTool resolves.  If the turn fails,
                            // those messages are permanently lost.  Defer to the next turn
                            // so they are safely re-processed via the pending path above.
                            if (permissionHandler.hasPendingRequests()) {
                                // The mode change rides on the message we are about to defer.
                                // Apply it before waiting: permission mode is session state,
                                // not turn state, and switching to an auto-approving mode is
                                // exactly the user's way out of the request blocking the turn.
                                // Without this the wait below can never end on its own — the
                                // message that would unblock it stays deferred.
                                permissionHandler.handleModeChange(msg.mode.permissionMode);
                                logger.debug('[remote] nextMessage deferring message (permission request pending)');
                                pending = { message: msg.message, mode: msg.mode, meta: msg.meta, hash: msg.hash };
                            notePromptQueued(msg.meta);
                                // Wait for the permission to settle instead of returning null: null
                                // ends the turn, and ending the turn resets the permission handler —
                                // which rejects the very request the user is about to confirm
                                // ("Session reset"), aborting the tool call they were answering.
                                // The message is held in `pending` and handed over once the request
                                // resolves, still within this turn.
                                while (permissionHandler.hasPendingRequests()) {
                                    await delay(PERMISSION_SETTLE_POLL_MS);
                                }
                                // The input loop discards a return that races a turn end; keep the
                                // message for the next turn rather than losing it.
                                if (turnStopping) {
                                    return null;
                                }
                                const held = pending;
                                pending = null;
                                if (held) {
                                    markBridgeTurn(held.meta);
                                    const heldPromptId = queueMetaOf(held.meta)?.appMessageId as string | undefined;
                                    if (heldPromptId) {
                                        session.client.noteTurnPrompt(heldPromptId);
                                        notePromptStarted(held.meta);
                                    }
                                }
                                return held;
                            }
                            if (session.claudeTurnActiveRef) {
                                session.claudeTurnActiveRef.current = true;
                            }
                            // A prompt is a steer when the harness is actually inside a turn, not
                            // merely because this launch has already carried one. `modeHash`
                            // stays set after the SDK's result arrives, so using it alone
                            // labelled a prompt sent just after a turn as "steered"; the open
                            // turn (plus the short window before its first assistant record) is
                            // the state that decides how Claude Code will absorb the prompt.
                            const wasSteering = isSteeringPrompt({
                                turnOpen: session.client.hasOpenClaudeTurn(),
                                launchedTurnActive: modeHash !== null,
                                thinking: session.client.getPresence().thinking,
                            });
                            modeHash = msg.hash;
                            logger.info(`[remote] nextMessage kept in-process: msgHash=${msg.hash?.slice(0,8)} appMessageId=${queueMetaOf(msg.meta)?.appMessageId ?? 'none'} origin=${queueMetaOf(msg.meta)?.origin ?? 'none'} steering=${wasSteering}`);
                            mode = msg.mode;
                            permissionHandler.handleModeChange(mode.permissionMode);
                            // Signal thinking immediately on message receipt, before SDK is invoked
                            session.onThinkingChange(true);
                            // Cron/auto-continuation: send user message envelope at dequeue time.
                            // No echoedMessageId — there's no App outbox to clear.
                            if (queueMetaOf(msg.meta)?.origin === 'auto-continuation') {
                                session.client.sendSessionProtocolMessage(
                                    createEnvelope('user', { t: 'text', text: msg.message }, {
                                        meta: { origin: 'auto-continuation', cronId: queueMetaOf(msg.meta)?.cronId },
                                    }),
                                );
                                logger.debug(`[remote] cron envelope sent for ${queueMetaOf(msg.meta)?.cronId}`);
                            }
                            // Pop echo for App messages: deferred to first SDK response so the
                            // App sees the green check when Claude starts processing.
                            const appMessageId = queueMetaOf(msg.meta)?.appMessageId as string | undefined;
                            if (appMessageId) {
                                if (wasSteering) {
                                    session.client.noteTurnSteer();
                                } else {
                                    // The next turn the mapper opens belongs to this prompt.
                                    session.client.noteTurnPrompt(appMessageId);
                                }
                                pendingPopEcho = {
                                    echoedMessageId: appMessageId,
                                    text: msg.message,
                                    ...(wasSteering ? { delivery: 'steer' as const } : {}),
                                };
                                logger.debug(`[remote] popEcho pending for appMessageId=${appMessageId} steering=${wasSteering}`);
                            }
                            const wrapperMeta = msg.meta as { meta?: unknown; files?: unknown[] } | undefined;
                            markBridgeTurn(msg.meta);
                            return {
                                message: msg.message,
                                mode: msg.mode,
                                meta: msg.meta,
                                files: wrapperMeta?.files as any[] | undefined,
                            }
                        }

                        // Exit
                        return null;
                    },
                    onSessionFound: (sessionId) => {
                        // Update converter's session ID when new session is found
                        sdkToLogConverter.updateSessionId(sessionId);
                        session.onSessionFound(sessionId);
                        goalStatusScanner.onNewSession(sessionId);
                    },
                    onModelInit: (info) => {
                        session.onModelInit(info);
                    },
                    onModelFallback: (info) => {
                        session.onModelFallback(info);
                    },
                    onThinkingChange: (t) => {
                        session.onThinkingChange(t);
                    },
                    onFailed: (error) => {
                        // The SDK process is gone; close the protocol turn so the App does not
                        // keep a live line open for a process that cannot answer.
                        logger.debug('[remote]: session failed', formatLaunchError(error));
                        session.client.closeClaudeSessionTurn('failed');
                        session.client.sendSessionEvent({
                            type: 'message',
                            message: 'Process exited unexpectedly',
                        });
                    },
                    claudeEnvVars: session.claudeEnvVars,
                    claudeEnvVarsGeneration: session.claudeEnvVarsGeneration,
                    getClaudeEnvVarsGeneration: () => session.claudeEnvVarsGeneration,
                    claudeArgs: session.claudeArgs,
                    onMessage,
                    onCompletionEvent: (message: string) => {
                        logger.debug(`[remote]: Completion event: ${message}`);
                        session.client.sendSessionEvent({ type: 'message', message });
                        // Tag compact turns so the subsequent /context fetch is skipped.
                        // Compact forks the session; the next turn should be a fresh user
                        // message, not an inline context query on the old extras.
                        if (message === 'Compaction completed') {
                            wasCompactTurn = true;
                        }
                    },
                    onSessionReset: () => {
                        logger.debug('[remote]: Session reset');
                        session.clearSessionId();
                    },
                    onEnvChanged: (msg: { message: string; mode: EnhancedMode; meta?: unknown; hash?: string | null; files?: unknown[] }) => {
                        logger.debug('[remote]: Env changed, re-queuing message as pending');
                        pending = msg;
                    },
                    onReady: async (result) => {
                        // Assistant records are delivered through the ordering queue; the
                        // turn-end below goes straight to the client. Without this flush the
                        // turn-end can overtake the final answer, and the mapper then opens a
                        // promptless turn for text that belongs to the turn just closed.
                        await messageQueue.flush();

                        const isError = result.is_error === true;
                        turnSucceeded = !isError;
                        const usage = buildClaudeTurnUsagePayload(result, lastMainThreadUsage);
                        if (!result.is_error) session.onTurnResultModel(usage?.model_key);
                        const extras: Record<string, unknown> = {};
                        // Prefer the real provider-reported model (from assistant messages) over
                        // modelUsage's key, which is just the configured model code and can be
                        // any operator-chosen string (e.g. a custom ANTHROPIC_DEFAULT_*_MODEL).
                        if (usage) extras.usage = lastRealModel ? { ...usage, model: lastRealModel } : usage;
                        if (typeof result.total_cost_usd === 'number') extras.costUsd = result.total_cost_usd;
                        if (typeof result.duration_ms === 'number') extras.durationMs = result.duration_ms;

                        if (isError) {
                            session.client.closeClaudeSessionTurn('failed');
                            const msg = typeof result.result === 'string' && result.result.trim().length > 0
                                ? result.result.trim()
                                : 'Claude exited with an error';
                            session.client.sendSessionEvent({ type: 'message', message: msg });
                        } else {
                            // A local command (/usage, /cost, …) runs inside the CLI, not the model,
                            // and a provider may put the whole answer in the result instead of an
                            // assistant text block. In either case the result is the only copy, so
                            // it has to be forwarded before the turn closes.
                            const textToForward = resultTextToForward({
                                turnHadText: turnHadMainText,
                                localCommand: (result as unknown as { local_command?: unknown }).local_command,
                                result: result.result,
                            });
                            if (textToForward) {
                                session.client.sendClaudeSessionMessage({
                                    type: 'assistant',
                                    uuid: randomUUID(),
                                    message: {
                                        role: 'assistant',
                                        content: [{ type: 'text', text: textToForward }],
                                    },
                                } as RawJSONLines);
                            }
                            session.client.closeClaudeSessionTurn('completed', extras);
                        }
                        turnHadMainText = false;
                        if (session.claudeTurnActiveRef) {
                            session.claudeTurnActiveRef.current = false;
                        }
                        // A result ends the turn for every bridge message it carried. An errored
                        // result is a failed turn; a later reply through the bridge is still
                        // matched by its own msg id.
                        if (bridgeTurnIds.length > 0) {
                            const reason = typeof result.result === 'string' && result.result.trim().length > 0
                                ? result.result.trim()
                                : 'the Claude turn reported an error';
                            for (const msgId of bridgeTurnIds.splice(0)) {
                                if (isError) session.bridgeTurn?.failed(msgId, reason);
                                else session.bridgeTurn?.completed(msgId);
                            }
                        }
                        if (wasInboxTurn) {
                            session.a2aInboxTurn?.setInboxTurnActive(false);
                            session.a2aInboxTurn?.onTurnEnd({
                                succeeded: !isError,
                                cancelled: false,
                                wasInboxTurn: true,
                            });
                            wasInboxTurn = false;
                            turnSucceeded = false;
                        }
                        wasCompactTurn = false;
                        if (!pending && session.queue.size() === 0) {
                            // Notify every connected App, not only the one that sent the turn:
                            // ready is a property of the process, and the next prompt may come
                            // from another device.
                            session.client.sendSessionEvent({ type: 'ready' });
                            session.api.push().sendToAllDevices(
                                'It\'s ready!',
                                `Claude is waiting for your command`,
                                { sessionId: session.client.sessionId }
                            );
                        }
                    },
                    onContextOutput: undefined,
                    onDisplayCrons: (crons) => {
                        // Display only: the scheduler below is driven by the authoritative Stop
                        // snapshot. This reaches the App as soon as the tool call streams.
                        const state: Record<string, { schedule: string; recurring: boolean; nextFireAt?: number; prompt?: string }> = {};
                        for (const c of crons) {
                            const at = nextCronFire(c.schedule, Date.now());
                            state[c.id] = { schedule: c.schedule, recurring: c.recurring, ...(c.prompt ? { prompt: c.prompt.slice(0, 200) } : {}), ...(at !== null ? { nextFireAt: at } : {}) };
                        }
                        session.client.updateAgentState(s => ({ ...s, crons: state }));
                    },
                    onSessionCrons: (crons) => {
                        if (!session.pendingCrons) {
                            session.pendingCrons = new Map();
                        }
                        if (!session.firedCronIds) {
                            session.firedCronIds = new Set();
                        }
                        for (const c of crons) {
                            // Skip one-shot crons that already fired — the Stop hook
                            // re-reports them from Claude's in-memory state.
                            if (session.firedCronIds.has(c.id)) continue;
                            session.pendingCrons.set(c.id, {
                                id: c.id,
                                schedule: c.schedule,
                                recurring: c.recurring,
                                prompt: c.prompt,
                                nextFireAt: 0, // computed by nextCronFire on each loop iteration
                            });
                        }
                        // Sync compact cron list to agentState so the App can show
                        // a badge / count in the session list without downloading full prompts.
                        const cronState: Record<string, { schedule: string; recurring: boolean; nextFireAt?: number; prompt?: string }> = {};
                        for (const c of crons) {
                            if (session.firedCronIds?.has(c.id)) continue;
                            cronState[c.id] = { schedule: c.schedule, recurring: c.recurring, ...(c.prompt ? { prompt: c.prompt.slice(0, 200) } : {}), ...(nextCronFire(c.schedule, Date.now()) !== null ? { nextFireAt: nextCronFire(c.schedule, Date.now())! } : {}) };
                        }
                        session.client.updateAgentState(s => ({ ...s, crons: cronState }));
                        logger.debug(`[remote] stored ${crons.length} crons from Stop hook`);
                    },
                    onBackgroundTasks: (tasks) => {
                        // A task past the deadline its tool declared is not running, whatever the
                        // snapshot says: a missed completion event left two such shell entries in
                        // this session's agentState for days, and every client drew them as live.
                        const now = Date.now();
                        const fresh = tasks.filter((task) => !(
                            task.status === 'running'
                            && typeof task.deadlineAt === 'number'
                            && task.deadlineAt + 60_000 < now
                        ));
                        // Sub-agents have their own canonical list. The background list keeps only
                        // the work that is not addressable as an agent (shells, monitors, wakeups),
                        // so the badge and the agents page cannot disagree about what a sub-agent is.
                        const subagentCalls = new Set<string>();
                        for (const task of fresh) {
                            if (task.type !== 'subagent' || !task.taskCall) continue;
                            subagentCalls.add(task.taskCall);
                            session.client.updateSubagentByTaskCall(task.taskCall, {
                                description: task.description,
                                ...(task.agentType !== undefined ? { agentType: task.agentType } : {}),
                                status: normalizeSubagentStatus(task.status),
                            });
                        }
                        for (const call of previousSubagentTaskCalls) {
                            if (!subagentCalls.has(call)) {
                                session.client.updateSubagentByTaskCall(call, { status: 'completed' }, { onlyIfActive: true });
                            }
                        }
                        previousSubagentTaskCalls = subagentCalls;
                        const backgroundOnly = fresh.filter((task) => task.type !== 'subagent');
                        session.client.updateAgentState(s => ({ ...s, backgroundTasks: backgroundOnly }));
                    },
                    onBeforeStop: () => { turnStopping = true; },
                    tryConsumeInboxTurn: () => {
                        const inboxHooks = session.a2aInboxTurn;
                        if (!inboxHooks) return null;
                        const claimed = session.queue.tryConsumeIsolated();
                        if (!claimed || !inboxHooks.isInboxTurnMeta(claimed.meta)) return null;
                        inboxHooks.setInboxTurnActive(true);
                        const inboxPrompt = inboxHooks.prepareInboxTurnPrompt();
                        if (!inboxPrompt) {
                            inboxHooks.setInboxTurnActive(false);
                            return null;
                        }
                        wasInboxTurn = true;
                        if (session.claudeTurnActiveRef) {
                            session.claudeTurnActiveRef.current = true;
                        }
                        session.client.suppressNextMapperUserText();
                        logger.debug('[remote]: processing A2A inbox turn in-process');
                        return inboxPrompt;
                    },
                });
                
                // Consume one-time Claude flags after spawn
                session.consumeOneTimeFlags();
                
                if (!exitReason && abortController.signal.aborted) {
                    // Same ordering rule as onReady: records already in the queue belong to this
                    // turn and must land before its end.
                    await messageQueue.flush();
                    session.client.closeClaudeSessionTurn('cancelled');
                    session.client.sendSessionEvent({ type: 'message', message: 'Aborted by user' });
                }
            } catch (e) {
                logger.debug('[remote]: launch error', formatLaunchError(e));
                if (!exitReason) {
                    await messageQueue.flush();
                    session.client.closeClaudeSessionTurn('failed');
                    session.client.sendSessionEvent({ type: 'message', message: 'Process exited unexpectedly' });
                    continue;
                }
            } finally {

                logger.debug(`[remote]: launch #${turnId} finally`);

                // Terminate all ongoing tool calls
                for (let [toolCallId, { parentToolCallId }] of ongoingToolCalls) {
                    const converted = sdkToLogConverter.generateInterruptedToolResult(toolCallId, parentToolCallId);
                    if (converted) {
                        logger.debug('[remote]: terminating tool call ' + toolCallId + ' parent: ' + parentToolCallId);
                        session.client.sendClaudeSessionMessage(converted);
                    }
                }
                ongoingToolCalls.clear();

                // Flush any remaining messages in the queue
                logger.debug('[remote]: flushing message queue');
                await messageQueue.flush();
                messageQueue.destroy();
                logger.debug('[remote]: message queue flushed');

                const turnCancelled = abortController?.signal.aborted ?? false;
                // Reset abort controller and future
                abortController = null;
                abortFuture?.resolve(undefined);
                abortFuture = null;
                logger.debug(`[remote]: launch #${turnId} done`);
                permissionHandler.reset();
                if (session.claudeTurnActiveRef) {
                    session.claudeTurnActiveRef.current = false;
                }
                // A turn that ends without a result (abort, re-spawn, unexpected exit) still owes
                // the bridge an outcome for every message it carried.
                if (bridgeTurnIds.length > 0) {
                    const reason = turnCancelled ? 'the turn was cancelled' : 'the turn ended without a result';
                    for (const msgId of bridgeTurnIds.splice(0)) {
                        session.bridgeTurn?.failed(msgId, reason);
                    }
                }
                // onReady pops inbox-turn MCP scope on the happy path. When claudeRemote()
                // returns without ever delivering a result (env-changed re-spawn, abort,
                // unexpected exit), the scope leaks and every future peekInbox() sees
                // hasScope('inbox-turn') === true and defers forever, deadlocking the inbox.
                if (wasInboxTurn && session.a2aInboxTurn?.isInboxTurnActive()) {
                    session.a2aInboxTurn.setInboxTurnActive(false);
                }
                session.a2aInboxTurn?.onTurnEnd({
                    succeeded: turnSucceeded && !turnCancelled,
                    cancelled: turnCancelled,
                    wasInboxTurn,
                });
                modeHash = null;
                mode = null;
            }
        }
    } finally {

        // The launcher is done with these sessions; their processes were kept alive across turns
        // and would otherwise outlive the CLI that spawned them.
        endClaudeSessions();

        // Clean up permission handler
        permissionHandler.reset();

        // Stop tailing the session file for goal-status attachments
        await goalStatusScanner.cleanup();

        // Reset Terminal
        process.stdin.off('data', abort);
        if (process.stdin.isTTY) {
            process.stdin.setRawMode(false);
        }
        if (inkInstance) {
            inkInstance.unmount();
        }
        messageBuffer.clear();

        // Stop the cron loop and resolve abort future
        cronLoopPromise?.catch(() => {});
        if (abortFuture) { // Just in case of error
            abortFuture.resolve(undefined);
        }
    }

    return exitReason || 'exit';
}

/**
 * Whether a prompt handed to the SDK now will be injected into the turn already running.
 *
 * `turnOpen` is the mapper's own open-turn state and covers every turn, including the ones
 * Claude Code starts by itself for a background-task notification. `launchedTurnActive` plus
 * `thinking` covers the brief window between handing over a launch's first prompt and the
 * assistant record that opens its turn. A result clears all three: a prompt read after it
 * starts a new turn, however recently the previous one ended.
 */
export function isSteeringPrompt(args: {
    turnOpen: boolean;
    launchedTurnActive: boolean;
    thinking: boolean;
}): boolean {
    return args.turnOpen || (args.launchedTurnActive && args.thinking);
}

/**
 * A signal that aborts as soon as any of these does.
 *
 * The queue read takes one signal and two things can end it: the turn being aborted, and the input
 * loop walking away from the read it started. Both have to reach the queue, or the read stays
 * behind holding a place the next one needs.
 */
function linkedAbort(signals: Array<AbortSignal | undefined>): AbortSignal {
    const controller = new AbortController();
    for (const signal of signals) {
        if (!signal) continue;
        if (signal.aborted) {
            controller.abort();
            break;
        }
        signal.addEventListener('abort', () => controller.abort(), { once: true });
    }
    return controller.signal;
}
