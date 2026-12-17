/**
 * Offline Session Stub
 *
 * An `ApiSessionClient`-shaped object used when the CLI wrapper loses (or has not yet
 * established) its connection to the Happy server at startup.
 *
 * Outbound messages are NOT dropped: they are encrypted and appended to the same durable
 * outbox a connected session uses, so reconnecting -- which builds a real client for the
 * same tag -- picks them up and delivers them. Everything that requires a live server
 * (metadata/state writes, A2A reconciliation, presence) stays a no-op, because those
 * methods go through `emitWithAck`, which on a socket that never connects would hang
 * rather than fail.
 *
 * Lifecycle:
 *   1. `setupOfflineReconnection` creates the stub when `api.getOrCreateSession`
 *      returns null (server unreachable at startup), handing it the session key so it can
 *      encrypt. That key is persisted before the create attempt, so it exists even though
 *      the create failed.
 *   2. A background task retries; on success it calls `onSessionSwap(realSession)` in the
 *      runner, which replaces the stub. The new client seeds the same outbox file and
 *      drains it over HTTP.
 *
 * Note on the cast: `ApiSessionClient` is a concrete class with private members.
 * TypeScript's structural check for class types requires those private members to be
 * present, so we cannot avoid `as unknown as ApiSessionClient` without either extending
 * `ApiSessionClient` (heavyweight) or extracting a shared interface (large refactor). The
 * cast is intentional and safe because all public methods are explicitly implemented below.
 */

import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import { decodeBase64, decrypt, encodeBase64, encrypt } from '@/api/encryption';
import { loadOutbox, saveOutbox, type OutboxEntry } from '@/api/outboxPersistence';
import { appendSessionLog, sessionLogIdentity, type SessionLogEntry } from '@/api/sessionLog';
import { sessionEnvelopeForWire } from '@/api/sessionWireCompat';
import { SubagentRegistry, isTerminalSubagentStatus, type SubagentPatch } from '@/api/subagents';
import {
    buildAgentMessagePayload,
    buildCodexPayload,
    buildCursorPayload,
    buildLifecyclePayload,
    buildOutputFormatPayload,
    buildSessionEventPayload,
    buildSessionProtocolPayload,
    stampAgentRecord,
    type SessionEventPayload,
    type SessionRecord,
} from '@/api/sessionPayloads';
import type { ApiSessionClient, ACPMessageData, ACPProvider, OutputFormatData } from '@/api/apiSession';
import {
    sanitizeSessionMetadataForApp,
    UserMessageSchema,
    type AgentState,
    type A2AInboxMessage,
    type A2AInboxState,
    type Metadata,
    type SubagentState,
    type UserMessage,
} from '@/api/types';
import { RpcHandlerManager } from '@/api/rpc/RpcHandlerManager';
import { hydrateClaudeSubagentState, mapClaudeLogMessageToSessionEnvelopes, takeClaudeSubagentMetadata, type ClaudeSessionProtocolState } from '@/claude/utils/sessionProtocolMapper';
import { forwardSessionEventToDaemon } from '@/daemon/unixSocketClient';
import { logger } from '@/ui/logger';
import { createEnvelope, type SessionEnvelope } from '@slopus/happy-wire';
import type { RawJSONLines } from '@/claude/types';

export type OfflineSessionStubOptions = {
    /** Client-owned session identity. The outbox is keyed by it, so the reconnected client finds these messages. */
    tag: string;
    /** The public lineage name; the session is addressed by it until the server names it. */
    sessionUid: string;
    /** Writer identity, stamped onto envelopes as `site`. */
    site?: string;
    /** The session's local metadata/state, so the runner and the LAN mirror have real values. */
    metadata?: Metadata;
    agentState?: AgentState | null;
    encryptionKey: Uint8Array;
    encryptionVariant: 'legacy' | 'dataKey';
};

class OfflineSessionStub extends EventEmitter {
    readonly sessionId: string;
    readonly sessionEncryptionKey: Uint8Array;
    readonly rpcHandlerManager: RpcHandlerManager;

    private readonly tag: string;
    private readonly site: string | undefined;
    private readonly encryptionVariant: 'legacy' | 'dataKey';
    /** Mirrors the persisted queue so each append does not re-read the file. */
    private readonly queued: OutboxEntry[];
    /** Next value of the per-writer envelope counter; seeded from disk, see `queueRecord`. */
    private nextN: number;
    private metadata: Metadata;
    private metadataVersion = 0;
    private agentState: AgentState | null;
    private agentStateVersion = 0;
    private readonly subagents = new SubagentRegistry();
    private subagentTracking = false;
    private presence: { thinking: boolean; thinkingAt: number; startedAt: number };
    private pendingMessages: UserMessage[] = [];
    private pendingMessageCallback: ((data: UserMessage) => void) | null = null;
    private readonly routedMessageIds = new Set<string>();
    private claudeSessionProtocolState: ClaudeSessionProtocolState = {
        currentTurnId: null,
        uuidToProviderSubagent: new Map<string, string>(),
        taskPromptToSubagents: new Map<string, string[]>(),
        providerSubagentToSessionSubagent: new Map<string, string>(),
        subagentTitles: new Map<string, string>(),
        bufferedSubagentMessages: new Map<string, RawJSONLines[]>(),
        hiddenParentToolCalls: new Set<string>(),
        startedSubagents: new Set<string>(),
        activeSubagents: new Set<string>(),
    };

    constructor(opts: OfflineSessionStubOptions) {
        super();
        this.sessionId = opts.sessionUid;
        this.tag = opts.tag;
        this.site = opts.site;
        this.sessionEncryptionKey = opts.encryptionKey;
        this.encryptionVariant = opts.encryptionVariant;
        this.metadata = opts.metadata ?? ({} as Metadata);
        this.agentState = opts.agentState ?? null;
        this.subagents.hydrate(this.agentState?.subagents);
        hydrateClaudeSubagentState(this.claudeSessionProtocolState, this.agentState?.subagents);
        this.presence = { thinking: false, thinkingAt: 0, startedAt: Date.now() };
        this.rpcHandlerManager = new RpcHandlerManager({
            scopePrefix: this.sessionId,
            encryptionKey: opts.encryptionKey,
            encryptionVariant: opts.encryptionVariant,
            logger: (message, data) => {
                // The stub must not depend on the UI logger for request failures; keep the
                // diagnostics available to the daemon log without throwing in tests.
                try {
                    logger.debug(message, data);
                } catch {
                    /* logging must never break an RPC */
                }
            },
        });
        const restored = loadOutbox(opts.tag);
        this.queued = restored.entries;
        // Continue the counter rather than restarting it: the reconnected client reads this
        // same file, so the two must agree on what comes next.
        this.nextN = restored.site !== undefined && restored.site !== opts.site ? 0 : restored.nextN;
    }

    /**
     * Encrypt and queue a record exactly as a connected client would, so the file this
     * leaves behind is indistinguishable from one built online. `localId` is stored with
     * it, so a later resend is deduped by the server rather than duplicated.
     */
    private queueRecord(record: unknown, localId: string, identity?: Partial<SessionLogEntry>): void {
        const encrypted = encodeBase64(encrypt(this.sessionEncryptionKey, this.encryptionVariant, record));
        this.queued.push({ localId, content: encrypted });
        // Same ciphertext string as the outbox entry, so the log and the queue agree on bytes.
        const anchor = appendSessionLog(this.tag, this.site, {
            id: localId,
            localId,
            dir: 'out',
            at: Date.now(),
            c: encrypted,
            ...(identity ?? {}),
        });
        saveOutbox(this.tag, { entries: this.queued, nextN: this.nextN, site: this.site });
        // A live LAN reader learns that the log moved; the entry itself is then fetched by
        // `(site,n)`/byte anchor. Without this a local-first session's output is only visible on
        // the next explicit read, which reads as "the agent is silent".
        forwardSessionEventToDaemon({ t: 'log-grew', id: this.sessionId, head: anchor });
    }

    private withWriterIdentity(envelope: SessionEnvelope): SessionEnvelope {
        return {
            ...envelope,
            ...(this.tag ? { sid: this.tag } : {}),
            ...(this.site ? { site: this.site } : {}),
        };
    }

    // ── Outbound messages (queued for delivery on reconnect) ─────────────────

    /**
     * Queue a legacy `role:'agent'` record, stamped exactly as a connected client stamps it.
     * Counter on the line above the write, same reason as the envelope paths below.
     */
    private queueAgentRecord(record: SessionRecord, localId: string = randomUUID()): void {
        this.queueRecord(stampAgentRecord(record, { sid: this.tag, site: this.site, n: this.nextN++ }), localId);
    }

    sendCodexMessage(body: unknown): void {
        this.queueAgentRecord(buildCodexPayload(body));
    }

    sendCursorMessage(body: unknown): void {
        this.queueAgentRecord(buildCursorPayload(body));
    }

    sendOutputFormatMessage(data: OutputFormatData): void {
        this.queueAgentRecord(buildOutputFormatPayload(data));
    }

    sendAgentMessage(provider: ACPProvider, body: ACPMessageData): void {
        this.queueAgentRecord(buildAgentMessagePayload(provider, body));
    }

    noteTurnPrompt(promptId: string | null | undefined): void {
        this.claudeSessionProtocolState.turnPromptId = promptId ?? null;
    }

    noteTurnSteer(): void {
        this.claudeSessionProtocolState.turnWasSteered = true;
    }

    hasOpenClaudeTurn(): boolean {
        return this.claudeSessionProtocolState.currentTurnId !== null
            || this.claudeSessionProtocolState.pendingTurnOrigin !== undefined;
    }

    sendClaudeSessionMessage(body: RawJSONLines): void {
        // The real client's mapper is the one place that knows a Claude transcript line's turn,
        // subagent and tool structure. Reuse it so an offline session's log is byte-for-byte the
        // shape a reconnected client would have written.
        const mapped = mapClaudeLogMessageToSessionEnvelopes(body, this.claudeSessionProtocolState);
        this.claudeSessionProtocolState.currentTurnId = mapped.currentTurnId;
        for (const metadata of takeClaudeSubagentMetadata(this.claudeSessionProtocolState)) {
            this.updateSubagentById(metadata.id, {
                ...(metadata.prompt !== undefined ? { prompt: metadata.prompt } : {}),
                ...(metadata.startModel !== undefined ? { startModel: metadata.startModel } : {}),
                ...(metadata.model !== undefined ? { model: metadata.model } : {}),
            });
        }
        for (const envelope of mapped.envelopes) {
            this.sendSessionProtocolMessage(envelope);
        }
    }

    sendSessionProtocolMessage(envelope: SessionEnvelope, extraMeta?: Record<string, unknown>): void {
        // Counter issued on the line above the enqueue, as in ApiSessionClient: an `n`
        // without a matching durable write would be a permanent gap.
        const withN: SessionEnvelope = { ...sessionEnvelopeForWire(this.withWriterIdentity(envelope)), n: this.nextN++ };
        if (withN.subagent !== undefined) {
            this.ensureSubagentTracking();
            this.subagents.observeEnvelope(withN);
        }
        const identity = sessionLogIdentity(withN);
        const metadata = identity.subagent !== undefined ? this.subagents.logMetadata(identity.subagent) : undefined;
        this.queueRecord(buildSessionProtocolPayload(withN, extraMeta), withN.id, {
            ...identity,
            ...(metadata ?? {}),
        });
    }

    /** Publish or update one canonical sub-agent record. */
    updateSubagent(record: SubagentState): void {
        this.ensureSubagentTracking();
        this.subagents.upsert(record);
    }

    /** Merge mapper-derived launch/actual model metadata into one sub-agent by stream id. */
    updateSubagentById(id: string, patch: SubagentPatch): void {
        this.ensureSubagentTracking();
        this.subagents.updateById(id, patch);
    }

    /** Join provider task metadata to a sub-agent stream by the tool call that spawned it. */
    updateSubagentByTaskCall(taskCall: string | undefined, patch: SubagentPatch, options?: { onlyIfActive?: boolean }): void {
        this.ensureSubagentTracking();
        const before = new Map(
            this.subagents.listByTaskCall(taskCall).map((record) => [record.id, record.status] as const),
        );
        this.subagents.updateByTaskCall(taskCall, patch, options);
        if (!isTerminalSubagentStatus(patch.status)) return;
        for (const record of this.subagents.listByTaskCall(taskCall)) {
            const prior = before.get(record.id);
            if (prior === undefined || isTerminalSubagentStatus(prior) || !isTerminalSubagentStatus(record.status)) {
                continue;
            }
            this.sendSessionProtocolMessage(createEnvelope('agent', { t: 'stop' }, {
                subagent: record.id,
                ...(record.taskCall !== undefined ? { taskCall: record.taskCall } : {}),
            }));
        }
    }

    /** Drop every record; a new conversation has no sub-agents yet. */
    clearSubagents(): void {
        this.ensureSubagentTracking();
        this.subagents.clear();
    }

    private ensureSubagentTracking(): void {
        if (this.subagentTracking) return;
        this.subagentTracking = true;
        this.subagents.hydrate(this.agentState?.subagents);
        hydrateClaudeSubagentState(this.claudeSessionProtocolState, this.agentState?.subagents);
        this.subagents.setListener((subagents) => {
            this.updateAgentState((state) => ({ ...state, subagents }));
        });
    }

    sendSessionLifecycleEnvelope(envelope: SessionEnvelope): void {
        const withN: SessionEnvelope = { ...sessionEnvelopeForWire(this.withWriterIdentity(envelope)), n: this.nextN++ };
        this.queueRecord(buildLifecyclePayload(withN), withN.id);
    }

    sendSessionEvent(event: SessionEventPayload, id?: string): void {
        const eventId = id ?? randomUUID();
        this.queueAgentRecord(buildSessionEventPayload(eventId, event), eventId);
    }

    sendSessionDeath(): void {
        // No socket exists yet, but the daemon's LAN view is what other clients see; tell it the
        // session is over rather than leaving the last presence snapshot claiming otherwise.
        forwardSessionEventToDaemon({ t: 'session-end', id: this.sessionId, time: Date.now() });
    }

    setThinking(thinking: boolean): boolean {
        if (this.presence.thinking === thinking) {
            return false;
        }
        this.presence = {
            ...this.presence,
            thinking,
            thinkingAt: thinking ? Date.now() : 0,
        };
        forwardSessionEventToDaemon({
            t: 'session-alive',
            id: this.sessionId,
            time: Date.now(),
            ...this.presence,
        });
        return true;
    }

    getPresence(): { thinking: boolean; thinkingAt: number; startedAt: number } {
        return { ...this.presence };
    }
    sendUsageData(_usage: unknown, _model?: string): void {}
    sendCursorQuotaReport(_payload: unknown): void {}
    closeClaudeSessionTurn(_status?: unknown): void {}

    // ── Lazy tool content (pass-through while offline) ────────────────────────

    maybeLazyEncodeResult(_toolName: string, _callId: string, output: unknown): unknown {
        return output;
    }

    // ── Metadata / state (local, mirrored to the daemon while offline) ───────

    getMetadata(): Metadata | null { return this.metadata; }

    updateMetadata(handler: (metadata: Metadata) => Metadata): Promise<void> {
        const next = sanitizeSessionMetadataForApp(handler(this.metadata)) as Metadata;
        this.metadata = next;
        this.metadataVersion += 1;
        try {
            // The daemon cannot decrypt this; it only has to carry the ciphertext to LAN readers
            // and (through the create record) to the server sink later.
            forwardSessionEventToDaemon({
                t: 'update-session',
                id: this.sessionId,
                metadata: {
                    version: this.metadataVersion,
                    value: encodeBase64(encrypt(this.sessionEncryptionKey, this.encryptionVariant, next)),
                },
            });
        } catch {
            /* a best-effort LAN mirror must not break the runner */
        }
        // Mirror the real client's notification so runners that follow metadata changes (Cursor
        // model/max-mode) see local-first edits the same way.
        this.emit('metadata-updated', next);
        return Promise.resolve();
    }

    getAgentState(): AgentState | null { return this.agentState; }

    updateAgentState(handler: (state: AgentState) => AgentState): void {
        const next = handler(this.agentState ?? ({} as AgentState));
        this.agentState = next;
        this.agentStateVersion += 1;
        try {
            forwardSessionEventToDaemon({
                t: 'update-session',
                id: this.sessionId,
                agentState: {
                    version: this.agentStateVersion,
                    value: encodeBase64(encrypt(this.sessionEncryptionKey, this.encryptionVariant, next)),
                },
            });
        } catch {
            /* best effort */
        }
    }

    // ── A2A inbox (empty while offline) ──────────────────────────────────────

    getA2AInbox(): A2AInboxState { return { messages: [] }; }
    getServerA2AUnreadCount(): number | undefined { return 0; }
    shouldEnqueueA2AInboxTurn(): boolean { return false; }
    noteA2ATriggersConsumed(_ids: string[]): void {}
    reconcileLocalA2AInboxWithServerAgentState(): number { return 0; }
    abandonLocalA2AInboxWhenServerDrained(): number { return 0; }
    recordA2AMessage(_message: A2AInboxMessage): void {}
    markA2AMessageRead(_id: string): void {}
    markA2AMessagesRead(_ids: string[]): void {}

    // ── Incoming message handler ──────────────────────────────────────────────

    onUserMessage(callback: (data: UserMessage) => void): void {
        this.pendingMessageCallback = callback;
        while (this.pendingMessages.length > 0) {
            callback(this.pendingMessages.shift()!);
        }
    }

    /**
     * A user message that arrived over the LAN while the server was unavailable.
     *
     * It is handed to the agent through the same callback a server-delivered message would use,
     * recorded in the tag log for LAN readers, and queued in the durable outbox under the App's
     * localId. The server sink (the real client on adoption, or the daemon's registrar) replays
     * it later and dedupes on that localId, so it cannot become two messages.
     */
    deliverLanUserMessage(payload: { localId: string; content: string }): boolean {
        const body = decrypt(this.sessionEncryptionKey, this.encryptionVariant, decodeBase64(payload.content));
        if (body == null || typeof body !== 'object') {
            logger.debug('[stub] LAN user message did not decrypt; dropping', { sessionId: this.sessionId });
            return false;
        }
        const key = `local:${payload.localId}`;
        if (this.routedMessageIds.has(key)) {
            return true;
        }
        this.routedMessageIds.add(key);
        if (this.routedMessageIds.size > 1000) {
            this.routedMessageIds.clear();
            this.routedMessageIds.add(key);
        }

        const entry = {
            id: payload.localId,
            localId: payload.localId,
            dir: 'in' as const,
            at: Date.now(),
            c: payload.content,
        };
        const anchor = appendSessionLog(this.tag, this.site, entry);
        forwardSessionEventToDaemon({ t: 'log-entry', id: this.sessionId, entry, anchor });
        if (!this.queued.some((queued) => queued.localId === payload.localId)) {
            this.queued.push({ localId: payload.localId, content: payload.content });
            saveOutbox(this.tag, { entries: this.queued, nextN: this.nextN, site: this.site });
        }

        const parsed = UserMessageSchema.safeParse(body);
        if (!parsed.success) {
            logger.debug('[stub] LAN user message did not parse as a user message', {
                sessionId: this.sessionId,
                keys: Object.keys(body as Record<string, unknown>),
            });
            return true;
        }
        if (this.pendingMessageCallback) {
            this.pendingMessageCallback(parsed.data);
        } else {
            this.pendingMessages.push(parsed.data);
        }
        return true;
    }

    // ── Connection state ──────────────────────────────────────────────────────

    isSocketConnected(): boolean { return false; }

    // ── Lifecycle ─────────────────────────────────────────────────────────────

    /** Nothing to flush: every send is already on disk. The real client drains it on swap. */
    async flush(): Promise<void> {}
    async close(): Promise<void> {}
}

/**
 * Create an offline session stub that queues outbound messages durably.
 *
 * @param opts - Session identity and the content key to encrypt with. The key must be the
 *   one persisted before the failed create attempt, so the reconnected client can read back
 *   exactly these messages.
 * @returns An `ApiSessionClient` whose outbound messages are queued and whose server-backed
 *   operations are safe no-ops.
 */
export function createOfflineSessionStub(opts: OfflineSessionStubOptions): ApiSessionClient {
    return new OfflineSessionStub(opts) as unknown as ApiSessionClient;
}
