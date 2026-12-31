import { lanProofFor } from './client';
import { fetchThroughDaemonTransport } from '@/sync/transport/daemonTransport';
import type { SocketLike } from './relayHub';
import type { LanSnapshotKnownVersions } from './types';
import { bump } from '@/sync/metrics';

/**
 * The live LAN channel.
 *
 * The daemon pushes the *same* `update` envelopes its server socket carries, so whatever consumes
 * this feeds them to the App's ordinary update handler — the LAN channel is transparent at the
 * protocol level rather than a parallel path with its own parsing.
 *
 * One socket carries every session on that machine, which is why this is opened per machine
 * rather than per session: the daemon's socket is machine-wide, and the App demultiplexes on
 * `body.sid` exactly as it does for the server channel.
 *
 * Authentication is a challenge proof spent at the upgrade — no bearer token, because a socket
 * does not need one: it authenticates once and then *is* the authenticated channel, so there is
 * no short-lived credential to leak or expire. It is deliberately not the read path's credential
 * either; see `openLanSocket`.
 *
 * Recovery is deliberately blunt: any close or error simply means "not live right now". The
 * caller keeps its polling fallback, so a socket that cannot stay up degrades to what the channel
 * did before it existed rather than going dark.
 */

/** Frames the daemon sends: an event name plus the payload that name routes. */
type LanSocketFrame = {
    event: string;
    payload: unknown;
};

/** An upgrade that has not completed by now is not going to be useful this tick. */
const LAN_SOCKET_OPEN_TIMEOUT_MS = 5_000;

export type { LanSnapshotKnownVersions } from './types';

export type LanSocketHandle = {
    baseUrl: string;
    /**
     * Writes a user message back over the live channel. False when the socket is not open, which
     * the caller treats as "not this channel" rather than as a failure — the outbox still holds
     * the message, and the server path is still there.
     *
     * `content` is the ciphertext the server route carries: the LAN is plain HTTP, so the payload
     * must stay unreadable here and is decrypted only by the session that owns the key.
     */
    send: (message: { sessionId: string; localId: string; content: string }) => boolean;
    /**
     * Ask the daemon to prove the connection is alive. False when the socket is not open; a true
     * return only means the frame was written, so liveness is the `onBeat` callback, not this.
     */
    ping: () => boolean;
    close: () => void;
};

/** `http://host:port` → `ws://host:port`; the path is appended by the caller. */
function toWebSocketBase(baseUrl: string): string {
    return baseUrl.replace(/^http/, 'ws');
}

type LanFrameHandlers = {
    onBeat?: () => void;
    onUpdate?: (payload: unknown) => void;
    onDelivered?: (result: { sessionId: string; localId: string; delivered: boolean }) => void;
    /**
     * An ephemeral update — currently a session's activity (including whether it is thinking).
     *
     * The server channel has always carried these; the LAN only had the turn boundaries the
     * session writes into its log. Routing the frame here is what lets both channels feed the same
     * handler instead of the LAN guessing.
     */
    onEphemeral?: (payload: unknown) => void;
};

/**
 * What one frame means, if anything.
 *
 * Exported so the routing — which event goes to which handler, and that an unknown event is
 * ignored rather than guessed at — can be pinned without a socket.
 */
export function dispatchLanFrame(frame: unknown, handlers: LanFrameHandlers): void {
    const parsed = frame as LanSocketFrame;
    if (!parsed || typeof parsed.event !== 'string') {
        return;
    }
    if (parsed.event === 'pong') {
        handlers.onBeat?.();
        return;
    }
    if (parsed.event === 'update') {
        handlers.onUpdate?.(parsed.payload);
        return;
    }
    if (parsed.event === 'ephemeral') {
        handlers.onEphemeral?.(parsed.payload);
        return;
    }
    if (parsed.event === 'delivered') {
        const result = parsed.payload as { sessionId?: unknown; localId?: unknown; delivered?: unknown };
        if (typeof result?.localId === 'string') {
            handlers.onDelivered?.({
                sessionId: typeof result.sessionId === 'string' ? result.sessionId : '',
                localId: result.localId,
                delivered: result.delivered === true,
            });
        }
    }
}

/**
 * Opens an authenticated socket to a daemon. Returns null when it cannot be established —
 * no challenge, a rejected proof, or a socket that never opens — leaving the caller to carry on
 * with whatever it had.
 */
export async function openLanSocket(options: {
    baseUrl: string;
    machineKey: Uint8Array;
    /** Called for every `update` payload the daemon pushes. */
    onUpdate: (payload: unknown) => void;
    /** Called for every `ephemeral` payload the daemon pushes — session activity, for now. */
    onEphemeral?: (payload: unknown) => void;
    /** Called once the socket closes, for any reason; the caller decides whether to reopen. */
    /**
     * The socket ended, and how. `deliberate` is this App's own close; otherwise the code and
     * reason are what the peer sent — 1006 with no reason means the connection died without one,
     * which is what a network change or a suspension looks like from here, while any other code is
     * the far end saying something.
     */
    onClosed?: (info: { deliberate: boolean; code?: number; reason?: string }) => void;
    /**
     * Called with the session's verdict on a message the App sent this way. A write is not a
     * delivery, and only the session can say whether the message reached the agent.
     */
    onDelivered?: (result: { sessionId: string; localId: string; delivered: boolean }) => void;
    /**
     * The daemon answered a heartbeat. This is the only proof that the connection is alive *now*:
     * a socket killed silently — the usual shape after iOS suspends an app — still reads as open
     * from here, and without this nothing would ever notice, so pushes would simply stop arriving.
     */
    onBeat?: () => void;
    /**
     * Reads the session state versions this device already holds for the target machine.
     *
     * Supplying it opts into the deferred/delta snapshot handshake: the daemon waits for the
     * reader's version map and only sends metadata/agentState whose version moved. An older
     * daemon ignores the query and still pushes a full snapshot, which this reader handles
     * unchanged.
     */
    snapshotKnown?: () => LanSnapshotKnownVersions;
    /**
     * How to reach the daemon at this path, when it is not a plain WebSocket to `baseUrl`.
     *
     * The relay is one connection for every machine, so a socket to a machine behind it is a stream
     * on that connection rather than its own TCP socket — the same protocol, a different transport.
     * Given `path` and `query`, this returns whatever carries the frames; the default is a
     * WebSocket to `baseUrl`, which is what the LAN uses.
     *
     * Null means the transport is not available right now — a hub-backed stream with no hub up.
     * Saying so is what keeps the caller from quietly opening a second, direct connection in its
     * place, which would be a per-machine socket to the relay alongside the hub.
     */
    connect?: (path: string, query: string) => SocketLike | null;
}): Promise<LanSocketHandle | null> {
    // A socket authenticates with a nonce rather than with the bearer token the read path holds,
    // and the daemon spends that nonce at the upgrade. So this is a credential of its own — it
    // cannot borrow the read path's, because the daemon refuses a token whose nonce is gone, and
    // the upgrade is what removes it. One challenge here is the honest price of not having the
    // socket able to invalidate every read on the machine; the way to make it cheap is to open
    // sockets rarely, not to reuse a nonce that is still holding a token up.
    let nonce: string;
    try {
        // Bounded: the socket below has a 5s open timeout, but this request happens *before* the
        // socket exists, so an unreachable daemon would otherwise leave one request pending per
        // attempt — the same shape as a socket left connecting. Relay routes go through the hub
        // transport when it is supported, so the challenge shares the hub's one connection too.
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 10_000);
        let response: Response;
        try {
            response = await fetchThroughDaemonTransport(`${options.baseUrl}/lan/challenge`, {
                method: 'POST',
                signal: controller.signal,
            });
        } finally {
            clearTimeout(timer);
        }
        if (!response.ok) {
            return null;
        }
        nonce = ((await response.json()) as { nonce: string }).nonce;
    } catch {
        return null;
    }

    const proof = await lanProofFor(options.machineKey, nonce);
    const path = '/lan/socket';
    const query = `?nonce=${encodeURIComponent(nonce)}&proof=${encodeURIComponent(proof)}`
        + (options.snapshotKnown ? '&snapshot=deferred' : '');
    // A real WebSocket satisfies the transport this speaks (a cast only because the DOM type's
    // event handlers are narrower than the four lines of the surface used here).
    const socket: SocketLike | null = options.connect
        ? options.connect(path, query)
        : (new WebSocket(`${toWebSocketBase(options.baseUrl)}${path}${query}`) as unknown as SocketLike);
    if (!socket) {
        // The transport is gone, not the address: reporting it as unusable here would be this side's
        // failure charged to an address that answered the challenge.
        return null;
    }
    let deliberatelyClosed = false;

    socket.onmessage = (event) => {
        bump('socketFrames');
        if (typeof event.data !== 'string') {
            return;
        }
        let frame: LanSocketFrame;
        try {
            frame = JSON.parse(event.data) as LanSocketFrame;
        } catch {
            return;
        }
        dispatchLanFrame(frame, options);
    };

    // Wait for the upgrade before handing the socket out, so the caller's two outcomes are
    // unambiguous: null means "not usable", and a close *after* this means a genuine drop worth
    // reopening. Without the wait, a socket that failed immediately would be handed over as if
    // it were live, and the caller would never try again.
    const opened = await new Promise<boolean>((resolve) => {
        const timer = setTimeout(() => resolve(false), LAN_SOCKET_OPEN_TIMEOUT_MS);
        const settle = (value: boolean) => {
            clearTimeout(timer);
            resolve(value);
        };
        socket.onopen = () => settle(true);
        socket.onclose = () => settle(false);
        socket.onerror = () => settle(false);
    });

    if (!opened) {
        socket.onmessage = null;
        socket.onclose = null;
        socket.onerror = null;
        try {
            socket.close();
        } catch {
            /* already gone */
        }
        return null;
    }

    // Open, so from here a close is a drop rather than a failed handshake.
    socket.onclose = (event) => {
        options.onClosed?.({ deliberate: deliberatelyClosed, code: event?.code, reason: event?.reason });
    };
    socket.onerror = () => {
        // An error is followed by a close; reporting both would double-count the same drop.
    };
    if (options.snapshotKnown) {
        let known: LanSnapshotKnownVersions = {};
        try {
            known = options.snapshotKnown();
        } catch {
            /* Fall back to asking for everything rather than leaving a deferred reader waiting. */
        }
        try {
            // Sent after open (and after the relay stream's probe pong), because the deferred
            // snapshot is a request rather than an initial push. A daemon that predates this
            // ignores the unknown frame; it already pushed its snapshot at the upgrade.
            socket.send(JSON.stringify({
                event: 'snapshot',
                payload: { known },
            }));
        } catch {
            /* The close/error handlers already report a socket that cannot write. */
        }
    }

    return {
        baseUrl: options.baseUrl,
        ping: () => {
            if (deliberatelyClosed || socket.readyState !== 1) {
                return false;
            }
            try {
                socket.send(JSON.stringify({ event: 'ping' }));
                return true;
            } catch {
                return false;
            }
        },
        send: (message) => {
            // 1 = OPEN. Checked per send rather than once, because a socket can close between
            // sends and reporting success for a write nobody receives would lose the message.
            if (deliberatelyClosed || socket.readyState !== 1) {
                return false;
            }
            try {
                socket.send(JSON.stringify({ event: 'send', payload: message }));
                return true;
            } catch {
                return false;
            }
        },
        close: () => {
            // Detach first: a deliberate close must not report back as a drop, or the caller
            // would reopen the socket it just asked to shut.
            deliberatelyClosed = true;
            socket.onclose = null;
            socket.onerror = null;
            socket.onmessage = null;
            try {
                socket.close();
            } catch {
                /* already gone */
            }
        },
    };
}
