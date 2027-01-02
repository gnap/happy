/**
 * The daemon's end of the sidecar control channel.
 *
 * Listens on a unix socket the sidecar dials. One sidecar at a time: the socket file is 0600 in the
 * user's Happy home, so only that user can connect; a second connection replaces the first (the
 * sidecar restarted), and the old socket is closed rather than left half-supervised.
 *
 * The hub owns no policy: it validates frames, tracks presence, and forwards spawn/signal requests
 * and sidecar events to the daemon. Whether GUI work is allowed is `SidecarPresence`'s answer, and
 * what a spawn means is the daemon's.
 */

import { createServer, type Server, type Socket } from 'node:net';
import { chmodSync, existsSync, unlinkSync } from 'node:fs';
import {
    SIDECAR_PROTOCOL_VERSION,
    SIDECAR_TIMEOUT_MS,
    SidecarPresence,
    decodeSidecarFrame,
    encodeSidecarFrame,
    sidecarCapabilityProvider,
    type SidecarFrame,
} from './sidecar';
import type { CapabilityProviderRegistration } from './machineCapabilities';

export type SpawnRequest = {
    requestId: string;
    sessionId: string;
    cwd: string;
    argv: string[];
    /** Extra environment for the spawned session (for example the machine SSH agent socket). */
    env?: Record<string, string>;
};

export type SidecarHubOptions = {
    socketPath: string;
    /** The uid allowed to talk to this daemon — the owner of Happy's home directory. */
    expectedUid: number;
    onSpawn: (request: SpawnRequest) => void;
    onSignal: (sessionId: string, signal: 'SIGTERM' | 'SIGKILL') => void;
    /** `spawned`, `error` and `exit` frames, for the daemon's session bookkeeping. */
    onEvent: (frame: SidecarFrame) => void;
    /**
     * Called whenever the sidecar's presence or advertised capabilities change. A `null` provider
     * means no sidecar is connected; the daemon removes the GUI provider from its capability
     * registry rather than leaving a stale available entry.
     */
    onCapabilityProvider?: (provider: CapabilityProviderRegistration | null) => void;
    log: (message: string) => void;
};

const HEARTBEAT_INTERVAL_MS = 5_000;

export class SidecarHub {
    private server: Server | null = null;
    private client: Socket | null = null;
    private buffer = '';
    private heartbeat: ReturnType<typeof setInterval> | null = null;
    private readonly presence = new SidecarPresence();
    /**
     * Spawn requests waiting for the sidecar's verdict, by requestId.
     *
     * A spawn is only real once the sidecar reports a pid: the daemon has to record that pid before
     * the session registers, or it supervises a session it cannot signal. So the request waits for
     * `spawned`/`error` rather than returning on write.
     */
    private readonly pendingSpawns = new Map<string, { resolve: (value: { pid: number } | { error: string }) => void; timer: ReturnType<typeof setTimeout> }>();

    constructor(private readonly options: SidecarHubOptions) {}

    get state() {
        return this.presence.current;
    }

    get usable(): boolean {
        return this.presence.usable;
    }

    get keychainUsable(): boolean {
        return this.presence.keychainUsable;
    }

    /** The provider registration this sidecar currently represents, if connected. */
    get providerRegistration(): CapabilityProviderRegistration | null {
        return sidecarCapabilityProvider(this.presence.current, this.options.expectedUid);
    }

    start(): void {
        if (this.server) return;
        try {
            if (existsSync(this.options.socketPath)) {
                unlinkSync(this.options.socketPath);
            }
        } catch {
            // A socket another process is using is not ours to remove; listen() reports it.
        }
        this.server = createServer((socket) => this.accept(socket));
        this.server.on('error', (error) => {
            this.options.log(`[SIDECAR] hub error: ${String(error)}`);
        });
        this.server.listen(this.options.socketPath, () => {
            try {
                chmodSync(this.options.socketPath, 0o600);
            } catch {
                this.options.log('[SIDECAR] could not restrict the socket permissions');
            }
            this.options.log(`[SIDECAR] listening on ${this.options.socketPath}`);
        });
        this.heartbeat = setInterval(() => this.tick(), HEARTBEAT_INTERVAL_MS);
        (this.heartbeat as unknown as { unref?: () => void }).unref?.();
    }

    stop(): void {
        if (this.heartbeat) {
            clearInterval(this.heartbeat);
            this.heartbeat = null;
        }
        this.client?.destroy();
        this.client = null;
        this.server?.close();
        this.server = null;
        this.options.onCapabilityProvider?.(null);
        try {
            if (existsSync(this.options.socketPath)) unlinkSync(this.options.socketPath);
        } catch {
            // best effort
        }
    }

    /**
     * Asks the sidecar to spawn a process and waits for its pid.
     *
     * Returns an error rather than throwing when the sidecar is absent or does not answer in time —
     * the caller decides what to tell the user, and every GUI operation has the same shape.
     */
    requestSpawn(request: SpawnRequest, timeoutMs = 10_000): Promise<{ pid: number } | { error: string }> {
        if (!this.usable) {
            return Promise.resolve({ error: this.presence.refusal().message });
        }
        if (!this.client || this.client.destroyed) {
            return Promise.resolve({ error: 'the desktop session is not connected' });
        }
        return new Promise((resolve) => {
            const timer = setTimeout(() => {
                this.pendingSpawns.delete(request.requestId);
                resolve({ error: 'the desktop session did not acknowledge the spawn' });
            }, timeoutMs);
            this.pendingSpawns.set(request.requestId, { resolve, timer });
            if (!this.send({ t: 'spawn', ...request })) {
                clearTimeout(timer);
                this.pendingSpawns.delete(request.requestId);
                resolve({ error: 'the desktop session is not connected' });
            }
        });
    }

    /** Sends a frame to the sidecar; false when there is nobody to send it to. */
    send(frame: SidecarFrame): boolean {
        if (!this.client || this.client.destroyed) {
            return false;
        }
        try {
            this.client.write(encodeSidecarFrame(frame));
            return true;
        } catch {
            return false;
        }
    }

    private tick(): void {
        const now = Date.now();
        if (this.presence.timedOut(now)) {
            this.options.log('[SIDECAR] no pong; treating the sidecar as gone');
            this.drop('heartbeat timeout', now);
            return;
        }
        if (this.client && !this.client.destroyed) {
            this.send({ t: 'ping' });
        }
    }

    private accept(socket: Socket): void {
        // One supervisor: a reconnecting sidecar replaces the old connection instead of leaving a
        // stale socket that would keep receiving spawn requests nothing answers.
        if (this.client && this.client !== socket) {
            this.client.destroy();
        }
        this.client = socket;
        this.buffer = '';

        socket.setEncoding('utf8');
        // `now` must be read per frame, not captured when the socket was accepted: a pong stamped
        // with the connection time never moves `lastPongAt`, so a healthy sidecar was being
        // declared dead every timeout and re-dialling for no reason.
        socket.on('data', (chunk: string) => this.consume(chunk, Date.now()));
        socket.on('error', () => { /* close handles it */ });
        socket.on('close', () => {
            if (this.client === socket) {
                this.drop('socket closed', Date.now());
            }
        });
    }

    private consume(chunk: string, now: number): void {
        this.buffer += chunk;
        for (;;) {
            const newline = this.buffer.indexOf('\n');
            if (newline === -1) {
                // A client that never sends a newline is not sending control frames.
                if (this.buffer.length > 64 * 1024) {
                    this.drop('oversized frame', now);
                }
                return;
            }
            const line = this.buffer.slice(0, newline);
            this.buffer = this.buffer.slice(newline + 1);
            const frame = decodeSidecarFrame(line);
            if (!frame) {
                continue;
            }
            this.handle(frame, now);
        }
    }

    private handle(frame: SidecarFrame, now: number): void {
        switch (frame.t) {
            case 'hello': {
                if (frame.protocol !== SIDECAR_PROTOCOL_VERSION) {
                    this.options.log(`[SIDECAR] rejected protocol ${frame.protocol}`);
                    this.send({ t: 'error', requestId: 'hello', code: 'protocol', message: `expected ${SIDECAR_PROTOCOL_VERSION}` });
                    this.client?.destroy();
                    return;
                }
                if (frame.uid !== this.options.expectedUid) {
                    this.options.log(`[SIDECAR] rejected uid ${frame.uid}`);
                    this.client?.destroy();
                    return;
                }
                this.presence.hello(frame.capabilities, now);
                this.notifyCapabilityProvider();
                this.options.log(`[SIDECAR] ready: gui=${frame.capabilities.gui} keychain=${frame.capabilities.keychain}`);
                return;
            }
            case 'state':
                this.presence.capabilitiesChanged(frame.capabilities, now);
                this.notifyCapabilityProvider();
                this.options.log(`[SIDECAR] state: keychain=${frame.capabilities.keychain}`);
                return;
            case 'pong':
                this.presence.pong(now);
                return;
            case 'spawn':
                if (!this.presence.usable) {
                    this.send({ t: 'error', requestId: frame.requestId, code: 'sidecar-unavailable', message: this.presence.refusal().message });
                    return;
                }
                this.options.onSpawn({ requestId: frame.requestId, sessionId: frame.sessionId, cwd: frame.cwd, argv: frame.argv });
                return;
            case 'signal':
                this.options.onSignal(frame.sessionId, frame.signal);
                return;
            case 'spawned': {
                const pending = this.pendingSpawns.get(frame.requestId);
                if (pending) {
                    clearTimeout(pending.timer);
                    this.pendingSpawns.delete(frame.requestId);
                    pending.resolve({ pid: frame.pid });
                }
                this.options.onEvent(frame);
                return;
            }
            case 'error': {
                const pending = this.pendingSpawns.get(frame.requestId);
                if (pending) {
                    clearTimeout(pending.timer);
                    this.pendingSpawns.delete(frame.requestId);
                    pending.resolve({ error: frame.message });
                }
                this.options.onEvent(frame);
                return;
            }
            case 'exit':
                this.options.onEvent(frame);
                return;
            default:
                return;
        }
    }

    private drop(reason: string, now: number): void {
        for (const [id, pending] of this.pendingSpawns) {
            clearTimeout(pending.timer);
            pending.resolve({ error: `the desktop session disconnected (${reason})` });
            this.pendingSpawns.delete(id);
        }
        this.presence.lose(reason, now);
        this.client?.destroy();
        this.client = null;
        this.notifyCapabilityProvider();
        this.options.log(`[SIDECAR] lost: ${reason}`);
    }

    private notifyCapabilityProvider(): void {
        this.options.onCapabilityProvider?.(this.providerRegistration);
    }
}
