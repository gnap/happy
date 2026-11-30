/**
 * The daemon's server sink for a local-first session's metadata and agent state.
 *
 * The registrar already replays the create transaction and the outbox, so a dead session
 * process does not stop the server from catching up on messages. State is the remaining half:
 * the session mirrors its encrypted metadata/agentState to the daemon for LAN readers, and the
 * daemon can hand the same ciphertext to the server over the session-scoped socket the real
 * client would use. It cannot read any of it — the key belongs to the session — and does not
 * need to: the server stores ciphertext, and readers decrypt it with the key they already have.
 *
 * The version axes are different. The mirror's `version` is the session process's local counter;
 * the server has its own counter for the same row. `expectedVersion` therefore always comes from
 * the server (0 for a fresh create, then whatever an ack or a mismatch reports), never from the
 * mirror. The mirror's value is only compared for "has the ciphertext changed".
 *
 * This stops as soon as the session process adopts its real client: from then on the process
 * writes its own state and two writers would only fight over the server's version.
 */

import { io } from 'socket.io-client';
import { configuration, serverHttpsAgent } from '@/configuration';
import { isNode } from '@/utils/runtime';
import { logger } from '@/ui/logger';

export type MirroredStateField = { version: number; value: string | null };

export type MirroredSessionState = {
    metadata?: { version: number; value: string };
    agentState?: MirroredStateField;
};

/** The part of a socket this sink uses. Kept small so a test can stand in for it. */
export type SessionStateSocket = {
    connected: boolean;
    on(event: 'connect' | 'disconnect' | 'connect_error', handler: (...args: unknown[]) => void): void;
    timeout(ms: number): {
        emit(event: string, payload: unknown, callback: (error: unknown, answer: unknown) => void): void;
    };
    close(): void;
};

export type SessionStateSinkOptions = {
    token: string;
    sessionId: string;
    getState: () => MirroredSessionState | undefined;
    serverUrl?: string;
    /** How often the mirror is re-read; changes are deduped by ciphertext. */
    intervalMs?: number;
    /** Test seam. */
    connect?: (url: string, options: Record<string, unknown>) => SessionStateSocket;
};

type Ack = {
    result?: string;
    version?: number;
} | null | undefined;

const DEFAULT_INTERVAL_MS = 2_000;
const ACK_TIMEOUT_MS = 10_000;

export class SessionStateSink {
    private readonly token: string;
    private readonly sessionId: string;
    private readonly getState: () => MirroredSessionState | undefined;
    private readonly serverUrl: string;
    private readonly intervalMs: number;
    private readonly connectSocket: (url: string, options: Record<string, unknown>) => SessionStateSocket;

    private socket: SessionStateSocket | null = null;
    private timer: ReturnType<typeof setInterval> | null = null;
    private stopped = false;
    private metadataVersion = 0;
    private agentStateVersion = 0;
    private sentMetadata: string | undefined;
    private sentAgentState: string | null | undefined;
    private sendingMetadata = false;
    private sendingAgentState = false;

    constructor(options: SessionStateSinkOptions) {
        this.token = options.token;
        this.sessionId = options.sessionId;
        this.getState = options.getState;
        this.serverUrl = (options.serverUrl ?? configuration.serverUrl).replace(/\/+$/, '');
        this.intervalMs = options.intervalMs ?? DEFAULT_INTERVAL_MS;
        this.connectSocket = options.connect
            ?? ((url, options) => io(url, options) as unknown as SessionStateSocket);
    }

    start(): void {
        if (this.socket || this.stopped) return;
        this.socket = this.connectSocket(this.serverUrl, {
            auth: {
                token: this.token,
                clientType: 'session-scoped',
                sessionId: this.sessionId,
            },
            path: '/v1/updates',
            reconnection: true,
            reconnectionAttempts: Infinity,
            reconnectionDelay: 1_000,
            reconnectionDelayMax: 5_000,
            timeout: 20_000,
            requestTimeout: 30_000,
            transports: ['websocket'],
            withCredentials: true,
            ...(isNode() ? { agent: serverHttpsAgent } : {}),
        });
        this.socket.on('connect', () => {
            logger.debug(`[state-sink] connected for ${this.sessionId}`);
            void this.flush();
        });
        this.socket.on('disconnect', (reason) => {
            logger.debug(`[state-sink] disconnected for ${this.sessionId}: ${String(reason)}`);
        });
        this.socket.on('connect_error', (error) => {
            logger.debug(`[state-sink] connection error for ${this.sessionId}: ${String(error)}`);
        });
        this.timer = setInterval(() => void this.flush(), this.intervalMs);
        this.timer.unref?.();
        void this.flush();
    }

    stop(): void {
        this.stopped = true;
        if (this.timer) {
            clearInterval(this.timer);
            this.timer = null;
        }
        try {
            this.socket?.close();
        } catch {
            /* closing a socket that never connected is not a failure */
        }
        this.socket = null;
    }

    /** Read the mirror and send whichever half has ciphertext this sink has not sent yet. */
    async flush(): Promise<void> {
        if (this.stopped) return;
        const state = this.getState();
        if (!state) return;
        if (state.metadata
            && state.metadata.value !== this.sentMetadata
            && !this.sendingMetadata) {
            void this.sendMetadata(state.metadata.value);
        }
        if (state.agentState
            && state.agentState.value !== this.sentAgentState
            && !this.sendingAgentState) {
            void this.sendAgentState(state.agentState.value);
        }
    }

    private async sendMetadata(value: string): Promise<void> {
        this.sendingMetadata = true;
        let accepted = false;
        try {
            const answer = await this.emit('update-metadata', {
                sid: this.sessionId,
                expectedVersion: this.metadataVersion,
                metadata: value,
            }) as Ack;
            if (answer?.result === 'success' && typeof answer.version === 'number') {
                this.metadataVersion = answer.version;
                this.sentMetadata = value;
                accepted = true;
                logger.debug(`[state-sink] metadata for ${this.sessionId} at server version ${answer.version}`);
            } else if (answer?.result === 'version-mismatch' && typeof answer.version === 'number') {
                // The server has its own counter; adopt it and send the same ciphertext again on
                // the next poll. No local version is authoritative here. Do not retry inline: a
                // writer that keeps moving would turn this into a hot loop.
                this.metadataVersion = answer.version;
                logger.debug(`[state-sink] metadata version mismatch for ${this.sessionId}; server is at ${answer.version}`);
            }
        } finally {
            this.sendingMetadata = false;
        }
        // The mirror may have moved while the ack was in flight; send the newer value now rather
        // than waiting for the next poll.
        if (accepted) void this.flush();
    }

    private async sendAgentState(value: string | null): Promise<void> {
        this.sendingAgentState = true;
        let accepted = false;
        try {
            const answer = await this.emit('update-state', {
                sid: this.sessionId,
                expectedVersion: this.agentStateVersion,
                agentState: value,
            }) as Ack;
            if (answer?.result === 'success' && typeof answer.version === 'number') {
                this.agentStateVersion = answer.version;
                this.sentAgentState = value;
                accepted = true;
                logger.debug(`[state-sink] agentState for ${this.sessionId} at server version ${answer.version}`);
            } else if (answer?.result === 'version-mismatch' && typeof answer.version === 'number') {
                this.agentStateVersion = answer.version;
                logger.debug(`[state-sink] agentState version mismatch for ${this.sessionId}; server is at ${answer.version}`);
            }
        } finally {
            this.sendingAgentState = false;
        }
        if (accepted) void this.flush();
    }

    private emit(event: string, payload: unknown): Promise<unknown> {
        const socket = this.socket;
        if (!socket?.connected) return Promise.resolve(null);
        return new Promise((resolve) => {
            const timer = setTimeout(() => resolve(null), ACK_TIMEOUT_MS);
            timer.unref?.();
            try {
                socket.timeout(ACK_TIMEOUT_MS).emit(event, payload, (error, answer) => {
                    clearTimeout(timer);
                    resolve(error ? null : answer);
                });
            } catch {
                clearTimeout(timer);
                resolve(null);
            }
        });
    }
}
