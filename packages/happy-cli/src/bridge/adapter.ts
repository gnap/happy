/**
 * The session's side of the bus.
 *
 * It registers this session under its peer id (and re-registers when the bridge restarts or the
 * thread changes), exposes the token the session's inbound route checks, and reports turn
 * lifecycle. Registration is retried on a timer rather than at agent start only, so a bridge
 * started after the session still picks it up, and a bridge restart costs one retry interval.
 *
 * The peer id is the daemon-minted session tag: it exists before the server names the session and
 * survives reconnects and thread changes, which is what makes it a usable address on the bus.
 *
 * The timer is unref'd: an adapter must never keep a finished session process alive.
 */

import { logger } from '@/ui/logger';
import { readBridgeState } from './control';
import type { BridgeAgent, BridgeEventType, BridgeState } from './types';

const REGISTRATION_RETRY_MS = 5_000;
const REQUEST_TIMEOUT_MS = 3_000;

export type BridgeSessionAdapterOptions = {
    /** Stable address of this session: its daemon-minted session tag. */
    peerId: string;
    agent: BridgeAgent;
    /** The session's bridge HTTP endpoint (the happy MCP server's base URL). */
    inboundUrl: string;
    /** Shown to other sessions' models, so they can tell this one apart. */
    directory?: string;
    /** Known immediately for a resumed Codex thread; set later with setThread otherwise. */
    threadId?: string;
    /** Test seam; production reads the on-disk state file. */
    readState?: () => BridgeState | null;
};

export class BridgeSessionAdapter {
    /** Minted by the bridge; read by the inbound route for each request. */
    token: string | null = null;

    private readonly readState: () => BridgeState | null;
    private threadId: string | undefined;
    private registeredBridgePid: number | null = null;
    private registrationDirty = false;
    private timer: NodeJS.Timeout | null = null;
    private inFlight = false;
    private stopped = false;

    constructor(private readonly options: BridgeSessionAdapterOptions) {
        this.threadId = options.threadId;
        this.readState = options.readState ?? readBridgeState;
    }

    start(): void {
        this.registrationDirty = true;
        void this.tick();
        this.timer = setInterval(() => void this.tick(), REGISTRATION_RETRY_MS);
        this.timer.unref?.();
    }

    /** The agent's thread became known or changed. It is part of the registration, not the address. */
    setThread(threadId: string): void {
        if (!threadId || threadId === this.threadId) return;
        this.threadId = threadId;
        this.registrationDirty = true;
        void this.tick();
    }

    turnStarted(msgId: string, threadId?: string): void {
        void this.sendEvent({ msgId, type: 'turn_started', ...(threadId ? { threadId } : {}) });
    }

    turnCompleted(msgId: string, threadId?: string): void {
        void this.sendEvent({ msgId, type: 'turn_completed', ...(threadId ? { threadId } : {}) });
    }

    turnFailed(msgId: string, error: string, threadId?: string): void {
        void this.sendEvent({ msgId, type: 'failed', error, ...(threadId ? { threadId } : {}) });
    }

    /** Unregisters best effort; the bridge prunes a dead pid even if this never lands. */
    async stop(): Promise<void> {
        this.stopped = true;
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
        const token = this.token;
        const state = this.readState();
        this.token = null;
        this.registeredBridgePid = null;
        if (!state || !token) return;
        try {
            await fetch(`http://127.0.0.1:${state.port}/peers/unregister`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({ peerId: this.options.peerId, token }),
                signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            });
        } catch {
            // The session is going away; an unregister that does not land is not an error.
        }
    }

    private async tick(): Promise<void> {
        if (this.stopped || this.inFlight) return;
        // A Codex registration is only useful once its thread is known: the thread is where a turn
        // is injected, and the bridge refuses a Codex registration without one.
        if (this.options.agent === 'codex' && !this.threadId) return;
        const state = this.readState();
        if (!state) {
            this.token = null;
            this.registeredBridgePid = null;
            return;
        }
        if (
            this.token
            && this.registeredBridgePid === state.pid
            && !this.registrationDirty
        ) return;
        await this.register(state);
    }

    private async register(state: BridgeState): Promise<void> {
        if (this.stopped || this.inFlight) return;
        if (this.options.agent === 'codex' && !this.threadId) return;
        this.inFlight = true;
        const threadId = this.threadId;
        // Consume the dirty flag for this attempt; only a thread change arriving while this
        // request is in flight should request an immediate retry. Leaving it set on a refusal or
        // failure made the finally-block retry tight-loop until the bridge accepted the peer.
        this.registrationDirty = false;
        try {
            const response = await fetch(`http://127.0.0.1:${state.port}/peers/register`, {
                method: 'POST',
                headers: { 'content-type': 'application/json' },
                body: JSON.stringify({
                    peerId: this.options.peerId,
                    agent: this.options.agent,
                    pid: process.pid,
                    ...(threadId ? { threadId } : {}),
                    ...(this.options.directory ? { directory: this.options.directory } : {}),
                    inboundUrl: this.options.inboundUrl,
                }),
                signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
            });
            if (!response.ok) {
                const detail = await response.text().catch(() => '');
                logger.debug(`[bridge] registration refused: HTTP ${response.status} ${detail.slice(0, 200)}`);
                this.token = null;
                this.registeredBridgePid = null;
                return;
            }
            const body = await response.json() as { inboundToken?: unknown };
            if (typeof body.inboundToken !== 'string' || body.inboundToken.length === 0) {
                logger.debug('[bridge] registration answered without a token');
                this.token = null;
                this.registeredBridgePid = null;
                return;
            }
            this.token = body.inboundToken;
            this.registeredBridgePid = state.pid;
            this.registrationDirty = false;
            logger.debug(`[bridge] registered ${this.options.agent} peer ${this.options.peerId} (bridge pid ${state.pid}${threadId ? `, thread ${threadId}` : ''})`);
        } catch (error) {
            logger.debug('[bridge] registration failed', error);
            this.token = null;
            this.registeredBridgePid = null;
        } finally {
            this.inFlight = false;
            // A thread that arrived while this request was in flight, or a bridge that restarted
            // inside the same window, gets one immediate retry instead of waiting a full interval.
            if (this.registrationDirty && !this.stopped) void this.tick();
        }
    }

    private async sendEvent(body: {
        msgId: string;
        type: BridgeEventType;
        threadId?: string;
        turnId?: string;
        error?: string;
    }): Promise<void> {
        const state = this.readState();
        const token = this.token;
        if (!state || !token) {
            if (!state) {
                this.token = null;
                this.registeredBridgePid = null;
            }
            return;
        }
        try {
            const response = await fetch(
                `http://127.0.0.1:${state.port}/peers/${encodeURIComponent(this.options.peerId)}/events`,
                {
                    method: 'POST',
                    headers: { 'content-type': 'application/json', 'x-bridge-token': token },
                    body: JSON.stringify(body),
                    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
                },
            );
            if (response.status === 401) {
                // The bridge restarted and no longer knows this registration; the next tick
                // registers again with a fresh token.
                this.token = null;
                this.registeredBridgePid = null;
            }
        } catch {
            // Events are best-effort; the message record simply stays at its previous status.
        }
    }
}
