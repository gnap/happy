import type { AgentWireDraft, AgentWireDraftValue, AgentWireMessage } from '@slopus/happy-wire';
import { AgentApiError, HappyAgentApiClient, type AgentApiClientOptions, type AgentApiFetch, type AgentApiSendBody, type AgentApiSendEndpoint } from './client';
import {
    AgentApiSessionStore,
    createAgentApiInitialState,
    createFailedPendingSendState,
    sendBodyFromPendingMessage,
    type AgentApiAvailability,
    type AgentApiPendingMessage,
    type AgentApiSessionState,
} from './store';
import { AgentApiEventStream, type AgentApiEventStreamOptions, type AgentApiStreamState } from './stream';
import { clearAgentApiCachedState, loadAgentApiCachedState, saveAgentApiCachedState } from './cache';

export type AgentApiSessionTarget = {
    /** The App's row key; keeps store/subscription identity stable across daemon id aliases. */
    sessionId: string;
    /** The daemon-resolvable agent identity used for `/v0/agents/:id`; defaults to sessionId. */
    agentId?: string;
    /** Optional child agent id; routes use the parent session id with `?subagent=` reads. */
    subagentId?: string;
    baseUrl: string;
    /** Resolved daemon route (lan/relay), kept for error diagnostics. */
    route?: string;
    /** Ordered daemon addresses a send may walk when `baseUrl` goes silent; defaults to `baseUrl`. */
    sendEndpoints?: readonly AgentApiSendEndpoint[];
    machineKey: Uint8Array;
    fetchImpl: AgentApiFetch;
    getToken: (baseUrl: string, machineKey: Uint8Array) => Promise<{ token: string }>;
    invalidateToken: (baseUrl: string) => void;
    clientVersion?: string;
};

export type AgentApiSessionControllerOptions = {
    /** Test seam: overrides the stream constructor without changing the controller policy. */
    createStream?: (options: AgentApiEventStreamOptions) => AgentApiEventStream;
    streamOptions?: Partial<Pick<
        AgentApiEventStreamOptions,
        'connectTimeoutMs' | 'idleTimeoutMs' | 'staleTimeoutMs' | 'reconnectMinMs' | 'reconnectMaxMs' | 'log'
    >>;
    onUnsupported?: (reason: string) => void;
    now?: () => number;
    /** Last snapshot for this session from the visibility cache, used until the fresh load lands. */
    initialState?: AgentApiSessionState;
};

function clientOptionsFor(target: AgentApiSessionTarget): AgentApiClientOptions {
    return {
        baseUrl: target.baseUrl,
        ...(target.route ? { route: target.route } : {}),
        machineKey: target.machineKey,
        ...(target.subagentId ? { subagentId: target.subagentId } : {}),
        fetchImpl: target.fetchImpl,
        getToken: target.getToken,
        invalidateToken: target.invalidateToken,
        ...(target.clientVersion ? { clientVersion: target.clientVersion } : {}),
        ...(target.sendEndpoints && target.sendEndpoints.length > 0 ? { sendEndpoints: target.sendEndpoints } : {}),
    };
}

/**
 * One Happy Harness session's Agent API lifecycle: load the v0 snapshot, then hold its SSE
 * stream and feed events into the per-session store.
 *
 * Only callers that have already established the session is `happy-agent` may construct this.
 * Legacy harness sessions remain entirely on the old session protocol and reducer.
 */
export class AgentApiSessionController {
    readonly store: AgentApiSessionStore;
    private readonly client: HappyAgentApiClient;
    private static readonly PENDING_RECONCILE_INTERVAL_MS = 10_000;
    private static readonly PENDING_RECONCILE_DELAY_MS = 1_000;
    private stream: AgentApiEventStream | null = null;
    private streamState: AgentApiStreamState = 'closed';
    private started = false;
    private stopped = false;
    private pendingRefreshInFlight = false;
    private lastPendingReconcileAt = 0;
    private pendingReconcileTimer: ReturnType<typeof setTimeout> | null = null;

    private now(): number {
        return this.options.now ? this.options.now() : Date.now();
    }

    constructor(
        private readonly target: AgentApiSessionTarget,
        private readonly options: AgentApiSessionControllerOptions = {},
    ) {
        this.client = new HappyAgentApiClient(clientOptionsFor(target));
        this.store = new AgentApiSessionStore({
            sessionId: target.sessionId,
            agentId: target.agentId ?? target.sessionId,
            client: this.client,
            ...(options.now ? { now: options.now } : {}),
            ...(options.initialState ? { initialState: options.initialState } : {}),
        });
    }

    getSessionId(): string {
        return this.target.sessionId;
    }

    getStreamState(): AgentApiStreamState {
        return this.streamState;
    }

    /** Drop the current SSE connection and resume from the saved cursor (after resume/network). */
    reconnectNow(): void {
        if (this.stopped) return;
        this.stream?.reconnectNow();
    }

    /**
     * Foreground health pass: hard-reset a silent/stuck SSE stream, and reconcile pending user
     * bubbles through a snapshot even when the stream never delivers an acceptance event.
     */
    maintainConnection(now = this.now()): void {
        if (this.stopped) return;
        this.stream?.maintainConnection(now);
        this.reconcilePending(now);
    }

    private schedulePendingReconcile(delayMs = AgentApiSessionController.PENDING_RECONCILE_DELAY_MS): void {
        if (this.stopped || this.pendingReconcileTimer !== null) return;
        const timer = setTimeout(() => {
            this.pendingReconcileTimer = null;
            this.reconcilePending();
        }, delayMs);
        (timer as unknown as { unref?: () => void }).unref?.();
        this.pendingReconcileTimer = timer;
    }

    private reconcilePending(now = this.now(), force = false): void {
        if (this.stopped || this.pendingRefreshInFlight) return;
        const state = this.store.getState();
        if (state.availability !== 'available' || state.pending.length === 0) return;
        const elapsed = now - this.lastPendingReconcileAt;
        if (!force && elapsed < AgentApiSessionController.PENDING_RECONCILE_INTERVAL_MS) {
            if (this.pendingReconcileTimer === null) {
                this.schedulePendingReconcile(AgentApiSessionController.PENDING_RECONCILE_INTERVAL_MS - elapsed);
            }
            return;
        }
        this.lastPendingReconcileAt = now;
        this.pendingRefreshInFlight = true;
        void this.store.refreshMessages().catch(() => undefined).finally(() => {
            this.pendingRefreshInFlight = false;
            if (!this.stopped && this.store.getState().pending.length > 0) {
                this.schedulePendingReconcile(AgentApiSessionController.PENDING_RECONCILE_INTERVAL_MS);
            }
        });
    }

    /** Force an immediate pending reconciliation (e.g. after relay recovery), bypassing the throttle. */
    reconcilePendingNow(): void {
        this.reconcilePending(this.now(), true);
    }

    /** What the foreground watchdog and Network Diagnostics need to tell a stuck stream from a healthy one. */
    getDiagnostics(): {
        state: AgentApiStreamState;
        pending: number;
        pendingRefreshInFlight: boolean;
        lastPendingReconcileAt: number | null;
        pendingReconcileScheduled: boolean;
        stream: ReturnType<AgentApiEventStream['getDiagnostics']> | null;
    } {
        return {
            state: this.streamState,
            pending: this.store.getState().pending.length,
            pendingRefreshInFlight: this.pendingRefreshInFlight,
            lastPendingReconcileAt: this.lastPendingReconcileAt > 0 ? this.lastPendingReconcileAt : null,
            pendingReconcileScheduled: this.pendingReconcileTimer !== null,
            stream: this.stream?.getDiagnostics() ?? null,
        };
    }

    /**
     * Probe and load the session. On capability refusal the store records `unsupported` and no
     * stream is opened, which is the equivalent of telling callers to stay on the legacy path.
     */
    async start(): Promise<AgentApiAvailability> {
        if (this.stopped) return this.store.getState().availability;
        if (this.started) return this.store.getState().availability;
        this.started = true;
        const availability = await this.store.initialize();
        if (this.stopped) return this.store.getState().availability;
        if (availability === 'available') {
            this.openStream();
        }
        return availability;
    }

    private openStream(): void {
        const state = this.store.getState();
        const create = this.options.createStream ?? ((options) => new AgentApiEventStream(options));
        const stream = create({
            // If the snapshot's primary address was silent and a later endpoint answered, keep the
            // stream on the address that actually worked rather than re-opening the dead one.
            baseUrl: this.client.getPreferredBaseUrl(),
            agentId: this.target.agentId ?? this.target.sessionId,
            machineKey: this.target.machineKey,
            fetchImpl: this.target.fetchImpl,
            getToken: this.target.getToken,
            invalidateToken: this.target.invalidateToken,
            ...(this.target.clientVersion ? { clientVersion: this.target.clientVersion } : {}),
            initialCursor: state.lastCursor,
            ...this.options.streamOptions,
            onEvent: (event) => {
                if (this.stream === stream && !this.stopped) {
                    this.store.applyEvent(event);
                }
            },
            onState: (streamState) => {
                if (this.stream === stream && !this.stopped) {
                    this.streamState = streamState;
                }
            },
            onLive: (reconnected) => {
                if (this.stream !== stream || this.stopped) return;
                // The daemon replays from Last-Event-ID inside its ring; a reconnect that fell
                // outside the replay window has no signal, so refreshing the snapshot closes it.
                if (reconnected) {
                    this.lastPendingReconcileAt = this.now();
                    void this.store.refreshMessages();
                    void this.store.refreshConfig();
                }
            },
            onUnsupported: (reason) => {
                if (this.stream !== stream || this.stopped) return;
                this.options.streamOptions?.log?.(`[agent-api] stream unavailable: ${reason}`);
                this.options.onUnsupported?.(reason);
            },
        });
        this.stream = stream;
        stream.start();
    }

    async send(
        body: AgentApiSendBody,
        options?: { sendEndpoints?: readonly AgentApiSendEndpoint[] },
    ): Promise<AgentWireMessage | null> {
        const result = await this.store.send(body, options);
        if (this.store.getState().pending.length > 0) {
            this.schedulePendingReconcile();
        }
        return result;
    }

    async retrySend(
        messageId: string,
        options?: { sendEndpoints?: readonly AgentApiSendEndpoint[] },
    ): Promise<AgentWireMessage | null> {
        const result = await this.store.retrySend(messageId, options);
        if (this.store.getState().pending.length > 0) {
            this.schedulePendingReconcile();
        }
        return result;
    }

    async answerQuestion(questionId: string, answers: Record<string, string[]>): Promise<void> {
        await this.store.answerQuestion(questionId, answers);
    }

    async saveDraft(draft: AgentWireDraftValue | null, updatedAt?: number): Promise<AgentWireDraft | null> {
        return await this.store.saveDraft(draft, updatedAt);
    }

    async abort(expectedRunId?: string): Promise<void> {
        await this.store.abort(expectedRunId);
    }

    async retryFailedTurn(messageId: string): Promise<void> {
        await this.store.retryFailedTurn(messageId);
    }

    async switchAndContinue(
        messageId: string,
        providerId: string,
        modelId: string,
        modelLabel?: string,
        mutationId?: string,
    ): Promise<void> {
        await this.store.switchAndContinue(messageId, providerId, modelId, modelLabel, mutationId);
    }

    async compact(): Promise<void> {
        await this.store.compact();
    }

    async invokeSlashCommand(name: string, body: { arguments?: string; mode: unknown }): Promise<void> {
        await this.store.invokeSlashCommand(name, body);
    }

    async refresh(): Promise<void> {
        await this.store.refreshMessages();
        await this.store.refreshConfig();
        this.lastPendingReconcileAt = this.now();
    }

    async loadOlder(): Promise<void> {
        await this.store.loadOlder();
    }

    stop(): void {
        this.stopped = true;
        if (this.pendingReconcileTimer !== null) {
            clearTimeout(this.pendingReconcileTimer);
            this.pendingReconcileTimer = null;
        }
        this.stream?.close();
        this.stream = null;
        this.streamState = 'closed';
    }
}

/**
 * Reconciles the set of live Happy Harness Agent API sessions, the same way AgentWireConnections
 * owns the legacy-envelope AgentWire streams. Target changes close the old controller before a
 * new one starts so two transports never feed one session.
 */
export type AgentApiTarget = {
    /** The App's own row key. */
    sessionId: string;
    /** The daemon-resolvable agent identity; defaults to sessionId when omitted. */
    agentId?: string;
    machineId: string;
    route: string;
    baseUrl: string;
    /** Ordered daemon addresses the Agent API message may walk, best first. */
    sendEndpoints?: readonly AgentApiSendEndpoint[];
    machineKey: Uint8Array;
};

export type AgentApiSessionsDeps = {
    fetchImpl: AgentApiFetch;
    getToken: (baseUrl: string, machineKey: Uint8Array) => Promise<{ token: string }>;
    invalidateToken: (baseUrl: string) => void;
    clientVersion?: string;
    onAvailability?: (sessionId: string, availability: AgentApiAvailability) => void;
    onUnsupported?: (sessionId: string, reason: string) => void;
    /** A capability/transient cooldown elapsed; reconcile may try this session again. */
    onRetryWanted?: () => void;
    log?: (message: string) => void;
    cooldownMs?: number;
    createController?: (target: AgentApiSessionTarget, options?: AgentApiSessionControllerOptions) => AgentApiSessionController;
};

function targetKey(target: AgentApiTarget): string {
    const agentId = target.agentId ?? target.sessionId;
    return `${target.sessionId}\u0000${agentId}\u0000${target.machineId}\u0000${target.route}\u0000${target.baseUrl}`;
}

const DEFAULT_COOLDOWN_MS = 60_000;

type BlockedEntry = {
    key: string;
    until: number;
    timer: ReturnType<typeof setTimeout>;
};

export class AgentApiSessions {
    private active = new Map<string, {
        key: string;
        target: AgentApiTarget;
        controller: AgentApiSessionController;
        unsubscribeStore: () => void;
    }>();
    private blocked = new Map<string, BlockedEntry>();
    /**
     * Last rendered snapshot per session, kept after the controller is dropped on navigation.
     * Returning to the session can paint the Happy Harness transcript immediately instead of
     * briefly falling back to the legacy renderer (which shows a different history).
     */
    private retainedStates = new Map<string, { key: string; state: AgentApiSessionState }>();
    private readonly persistTimers = new Map<string, ReturnType<typeof setTimeout>>();
    private readonly persistMaxTimers = new Map<string, ReturnType<typeof setTimeout>>();
    private readonly listeners = new Set<() => void>();
    private version = 0;

    constructor(private readonly deps: AgentApiSessionsDeps) {}

    subscribe(listener: () => void): () => void {
        this.listeners.add(listener);
        return () => { this.listeners.delete(listener); };
    }

    getVersion(): number {
        return this.version;
    }

    private notify(): void {
        this.version += 1;
        for (const listener of this.listeners) listener();
    }

    private readControllerState(controller: AgentApiSessionController): AgentApiSessionState | undefined {
        const read = (controller.store as { getState?: () => AgentApiSessionState } | undefined)?.getState;
        return typeof read === 'function' ? read.call(controller.store) : undefined;
    }

    private rememberState(sessionId: string, key: string, controller: AgentApiSessionController): void {
        const state = this.readControllerState(controller);
        if (!state) return;
        this.clearPersistTimers(sessionId);
        saveAgentApiCachedState(sessionId, state);
        this.retainedStates.delete(sessionId);
        this.retainedStates.set(sessionId, { key, state });
        while (this.retainedStates.size > 24) {
            const oldest = this.retainedStates.keys().next();
            if (oldest.done) break;
            this.retainedStates.delete(oldest.value);
        }
    }

    private clearPersistTimers(sessionId: string): void {
        const timer = this.persistTimers.get(sessionId);
        if (timer !== undefined) {
            clearTimeout(timer);
            this.persistTimers.delete(sessionId);
        }
        const maxTimer = this.persistMaxTimers.get(sessionId);
        if (maxTimer !== undefined) {
            clearTimeout(maxTimer);
            this.persistMaxTimers.delete(sessionId);
        }
    }

    private saveActiveState(sessionId: string, controller?: AgentApiSessionController): void {
        const active = this.active.get(sessionId);
        if (controller && active?.controller !== controller) return;
        if (!active) return;
        const state = this.readControllerState(active.controller);
        if (state) saveAgentApiCachedState(sessionId, state);
    }

    /**
     * Write the snapshot once the stream has been quiet for a moment, with a hard cap so a
     * session that streams for a long time never leaves hours-old data on disk.
     *
     * Debounced rather than throttled: serializing a large transcript on the JS thread every
     * fraction of a second while tokens stream made live updates stall. The max-wait timer keeps
     * the persisted snapshot fresh within a bounded interval even while updates stay continuous.
     * Switching away, losing the controller, or going to the background still saves immediately.
     */
    private schedulePersist(sessionId: string, controller: AgentApiSessionController): void {
        const existing = this.persistTimers.get(sessionId);
        if (existing !== undefined) clearTimeout(existing);
        const timer = setTimeout(() => {
            this.persistTimers.delete(sessionId);
            this.clearPersistTimers(sessionId);
            this.saveActiveState(sessionId, controller);
        }, 1200);
        (timer as unknown as { unref?: () => void }).unref?.();
        this.persistTimers.set(sessionId, timer);
        if (!this.persistMaxTimers.has(sessionId)) {
            const maxTimer = setTimeout(() => {
                this.persistMaxTimers.delete(sessionId);
                this.clearPersistTimers(sessionId);
                this.saveActiveState(sessionId, controller);
            }, 15_000);
            (maxTimer as unknown as { unref?: () => void }).unref?.();
            this.persistMaxTimers.set(sessionId, maxTimer);
        }
    }

    /** Write every active snapshot now — the App is about to suspend or be killed. */
    flushPendingPersists(): void {
        for (const [sessionId, active] of this.active) {
            this.clearPersistTimers(sessionId);
            this.saveActiveState(sessionId, active.controller);
        }
    }

    private removeActive(sessionId: string, controller: AgentApiSessionController): boolean {
        const active = this.active.get(sessionId);
        if (!active || active.controller !== controller) return false;
        active.unsubscribeStore();
        this.active.delete(sessionId);
        this.notify();
        return true;
    }

    wantOnly(targets: readonly AgentApiTarget[]): void {
        const desired = new Map(targets.map((target) => [target.sessionId, target]));
        for (const [sessionId, current] of [...this.active]) {
            const next = desired.get(sessionId);
            if (!next || targetKey(next) !== current.key) {
                // Keep the last snapshot in memory and on disk even when only the route changed
                // (LAN ↔ relay): it is the same conversation and the new controller replaces it
                // once the fresh snapshot lands. Dropping it made session switches start blank
                // whenever the selected address moved.
                this.rememberState(sessionId, current.key, current.controller);
                current.controller.stop();
                current.unsubscribeStore();
                this.active.delete(sessionId);
                this.clearBlocked(sessionId);
                this.notify();
            }
        }
        for (const target of targets) {
            const key = targetKey(target);
            const blocked = this.blocked.get(target.sessionId);
            if (blocked) {
                if (blocked.key === key && blocked.until > Date.now()) continue;
                this.clearBlocked(target.sessionId);
            }
            if (this.active.get(target.sessionId)?.key === key) continue;
            let controller: AgentApiSessionController | undefined;
            const stopAndCooldown = (reason: string, notifyUnsupported: boolean): void => {
                if (!controller) return;
                const active = this.active.get(target.sessionId);
                if (!active || active.controller !== controller) return;
                this.rememberState(target.sessionId, key, controller);
                if (notifyUnsupported) this.deps.onUnsupported?.(target.sessionId, reason);
                active.unsubscribeStore();
                this.active.delete(target.sessionId);
                this.block(target.sessionId, key);
                controller.stop();
                this.notify();
            };
            let cached = this.retainedStates.get(target.sessionId);
            if (!cached) {
                const persisted = loadAgentApiCachedState(target.sessionId);
                if (persisted) {
                    cached = { key, state: persisted };
                    this.retainedStates.set(target.sessionId, cached);
                }
            }
            const initialState = cached
                && cached.state.bootstrap !== null
                && (cached.state.availability === 'available' || cached.state.availability === 'unavailable')
                ? cached.state
                : undefined;
            const controllerOptions: AgentApiSessionControllerOptions = {
                streamOptions: {
                    ...(this.deps.log ? { log: this.deps.log } : {}),
                },
                onUnsupported: (reason: string) => stopAndCooldown(reason, true),
                ...(initialState ? { initialState } : {}),
            };
            const targetInput: AgentApiSessionTarget = {
                sessionId: target.sessionId,
                agentId: target.agentId ?? target.sessionId,
                baseUrl: target.baseUrl,
                ...(target.route ? { route: target.route } : {}),
                ...(target.sendEndpoints && target.sendEndpoints.length > 0 ? { sendEndpoints: target.sendEndpoints } : {}),
                machineKey: target.machineKey,
                fetchImpl: this.deps.fetchImpl,
                getToken: this.deps.getToken,
                invalidateToken: this.deps.invalidateToken,
                ...(this.deps.clientVersion ? { clientVersion: this.deps.clientVersion } : {}),
            };
            controller = this.deps.createController
                ? this.deps.createController(targetInput, controllerOptions)
                : new AgentApiSessionController(targetInput, controllerOptions);
            const startedController = controller;
            const unsubscribeStore = startedController.store.subscribe(() => {
                if (this.active.get(target.sessionId)?.controller === startedController) {
                    this.schedulePersist(target.sessionId, startedController);
                    this.notify();
                }
            });
            this.active.set(target.sessionId, { key, target, controller: startedController, unsubscribeStore });
            this.notify();
            void startedController.start().then((availability) => {
                if (this.active.get(target.sessionId)?.controller !== startedController) return;
                this.deps.onAvailability?.(target.sessionId, availability);
                if (availability !== 'available') {
                    // An old daemon/relay or a transient outage must not pin the session to
                    // `unsupported` forever: cool down, then let reconciliation try again.
                    this.rememberState(target.sessionId, key, startedController);
                    const removed = this.removeActive(target.sessionId, startedController);
                    if (removed) {
                        startedController.stop();
                        this.block(target.sessionId, key);
                    }
                }
            }).catch((error) => {
                if (this.active.get(target.sessionId)?.controller !== startedController) return;
                const message = error instanceof AgentApiError ? error.message : error instanceof Error ? error.message : String(error);
                stopAndCooldown(message, true);
            });
        }
    }

    get(sessionId: string): AgentApiSessionController | undefined {
        return this.active.get(sessionId)?.controller;
    }

    /** The active store when open, else the last snapshot kept across a visibility switch. */
    getState(sessionId: string): AgentApiSessionState | undefined {
        const active = this.active.get(sessionId);
        if (active) {
            const state = this.readControllerState(active.controller);
            if (state) return state;
        }
        const retained = this.retainedStates.get(sessionId);
        if (retained) return retained.state;
        // A cold start has no in-memory snapshot yet. Read the synchronous disk copy once and keep
        // it as the retained state so repeated snapshots return the same object.
        const persisted = loadAgentApiCachedState(sessionId);
        if (!persisted) return undefined;
        this.retainedStates.set(sessionId, { key: 'disk', state: persisted });
        return persisted;
    }

    /** Replace a retained snapshot when no active controller is streaming it. */
    private replaceRetainedState(
        sessionId: string,
        state: AgentApiSessionState,
        key: string,
    ): void {
        const next = { ...state, sessionId };
        this.retainedStates.delete(sessionId);
        this.retainedStates.set(sessionId, { key, state: next });
        while (this.retainedStates.size > 24) {
            const oldest = this.retainedStates.keys().next();
            if (oldest.done) break;
            this.retainedStates.delete(oldest.value);
        }
        saveAgentApiCachedState(sessionId, next);
        this.notify();
    }

    /**
     * Send for a Happy Harness session even while its controller is stopped/offline. The
     * transcript renders Agent API pending rows, so falling back to the legacy outbox here made
     * a local send that could not leave the machine invisible. A detached store keeps the
     * optimistic bubble in the retained snapshot and marks it failed with the send body needed
     * for retry; with no reachable target the failure is recorded immediately.
     */
    async send(
        sessionId: string,
        body: AgentApiSendBody,
        target?: AgentApiTarget | null,
        noTargetMessage?: string,
        sendEndpoints?: readonly AgentApiSendEndpoint[],
    ): Promise<AgentWireMessage | null> {
        const active = this.active.get(sessionId)?.controller;
        if (active) return await active.send(body, { ...(sendEndpoints ? { sendEndpoints } : {}) });
        // A daemon that serves the Agent API is sent to even before this session's first snapshot
        // landed: the snapshot is a cache of the conversation, not the permission to write to it.
        // A daemon that does not (no target) is reported through a failed bubble instead.
        const state = this.getState(sessionId) ?? createAgentApiInitialState(sessionId);
        if (!target) {
            const message = noTargetMessage ?? 'No connection to the session';
            const next = createFailedPendingSendState(state, body, message);
            this.replaceRetainedState(sessionId, next, `detached:${sessionId}`);
            throw new AgentApiError(message, 'network');
        }
        const agentId = target.agentId ?? target.sessionId;
        const endpoints = sendEndpoints ?? target.sendEndpoints;
        const client = new HappyAgentApiClient(clientOptionsFor({
            sessionId: target.sessionId,
            agentId,
            baseUrl: target.baseUrl,
            ...(target.route ? { route: target.route } : {}),
            ...(endpoints && endpoints.length > 0 ? { sendEndpoints: endpoints } : {}),
            machineKey: target.machineKey,
            fetchImpl: this.deps.fetchImpl,
            getToken: this.deps.getToken,
            invalidateToken: this.deps.invalidateToken,
            ...(this.deps.clientVersion ? { clientVersion: this.deps.clientVersion } : {}),
        }));
        const store = new AgentApiSessionStore({
            sessionId,
            agentId,
            client,
            initialState: state,
        });
        const key = targetKey(target);
        const unsubscribe = store.subscribe(() => {
            this.replaceRetainedState(sessionId, store.getState(), key);
        });
        try {
            return await store.send(body, endpoints && endpoints.length > 0 ? { sendEndpoints: endpoints } : undefined);
        } finally {
            unsubscribe();
            this.replaceRetainedState(sessionId, store.getState(), key);
        }
    }

    /** Retry a failed Agent API send, using an active controller or a detached retained snapshot. */
    async retrySend(
        sessionId: string,
        messageId: string,
        target?: AgentApiTarget | null,
        noTargetMessage?: string,
        sendEndpoints?: readonly AgentApiSendEndpoint[],
    ): Promise<AgentWireMessage | null> {
        const active = this.active.get(sessionId)?.controller;
        if (active) return await active.retrySend(messageId, { ...(sendEndpoints ? { sendEndpoints } : {}) });
        const state = this.getState(sessionId);
        const pending = state?.pending.find((message) => message.id === messageId) as AgentApiPendingMessage | undefined;
        if (!state || !pending || pending.localSend?.status !== 'failed') return null;
        const body = sendBodyFromPendingMessage(pending);
        return await this.send(sessionId, body, target, noTargetMessage, sendEndpoints);
    }

    activeSessionIds(): string[] {
        return [...this.active.keys()];
    }

    reconnectNow(): void {
        for (const entry of this.active.values()) {
            entry.controller.reconnectNow();
        }
    }

    /** Foreground health pass for every active Agent API controller. */
    maintainConnection(now = Date.now()): void {
        for (const entry of this.active.values()) {
            entry.controller.maintainConnection(now);
        }
    }

    /** Live stream and pending reconciliation state for Network Diagnostics. */
    getDiagnostics(): Array<{
        sessionId: string;
        machineId: string;
        route: string;
        baseUrl: string;
        controller: ReturnType<AgentApiSessionController['getDiagnostics']> | null;
    }> {
        return [...this.active.entries()].map(([sessionId, entry]) => ({
            sessionId,
            machineId: entry.target.machineId,
            route: entry.target.route,
            baseUrl: entry.target.baseUrl,
            controller: (entry.controller as { getDiagnostics?: () => ReturnType<AgentApiSessionController['getDiagnostics']> }).getDiagnostics?.() ?? null,
        }));
    }

    private refreshController(controller: AgentApiSessionController): void {
        // A freshly-created controller is still running its initial snapshot load; refreshing it
        // here would fetch the same large transcript twice at once and slow the open down.
        const stream = controller.getStreamState();
        if (stream !== 'live' && stream !== 'retrying' && stream !== 'connecting') return;
        void controller.refresh();
    }

    /** Pull a fresh snapshot for an active session even if its SSE connection looked alive. */
    refresh(sessionId: string): void {
        const controller = this.active.get(sessionId)?.controller;
        if (!controller) return;
        this.refreshController(controller);
    }

    /** Pull fresh snapshots for every active session, e.g. on returning from suspension. */
    refreshActive(): void {
        for (const active of this.active.values()) {
            this.refreshController(active.controller);
        }
    }

    /** Retry pending snapshot reconciliation for every active session (after relay recovery). */
    reconcilePending(): void {
        for (const active of this.active.values()) {
            active.controller.reconcilePendingNow();
        }
    }

    private block(sessionId: string, key: string): void {
        const delay = this.deps.cooldownMs ?? DEFAULT_COOLDOWN_MS;
        const timer = setTimeout(() => {
            const current = this.blocked.get(sessionId);
            if (!current || current.timer !== timer) return;
            this.blocked.delete(sessionId);
            this.deps.onRetryWanted?.();
        }, delay);
        (timer as unknown as { unref?: () => void }).unref?.();
        this.blocked.set(sessionId, { key, until: Date.now() + delay, timer });
    }

    private clearBlocked(sessionId: string): void {
        const blocked = this.blocked.get(sessionId);
        if (!blocked) return;
        clearTimeout(blocked.timer);
        this.blocked.delete(sessionId);
    }

    forget(sessionId: string): void {
        this.clearPersistTimers(sessionId);
        const current = this.active.get(sessionId);
        if (current) {
            current.unsubscribeStore();
            current.controller.stop();
            this.active.delete(sessionId);
            this.notify();
        }
        this.retainedStates.delete(sessionId);
        clearAgentApiCachedState(sessionId);
        this.clearBlocked(sessionId);
    }

    closeAll(reason: string): void {
        const hadActive = this.active.size > 0;
        this.flushPendingPersists();
        for (const timer of this.persistTimers.values()) clearTimeout(timer);
        this.persistTimers.clear();
        for (const timer of this.persistMaxTimers.values()) clearTimeout(timer);
        this.persistMaxTimers.clear();
        for (const entry of this.active.values()) {
            entry.unsubscribeStore();
            entry.controller.stop();
        }
        this.active.clear();
        this.retainedStates.clear();
        for (const blocked of this.blocked.values()) {
            clearTimeout(blocked.timer);
        }
        this.blocked.clear();
        if (hadActive) this.notify();
        this.deps.log?.(`[agent-api] closed all sessions: ${reason}`);
    }
}
