/**
 * Writing to a session, over whichever channel is carrying it.
 *
 * The three transports were three branches of one function body in the sync engine, each with its
 * own idea of what a successful write means — and the differences are real, not incidental:
 *
 * - the **server's socket** echoes the message back, so handing it over *is* the acknowledgement;
 * - the **server's HTTP route** answers with the seqs it assigned, which is both an acknowledgement
 *   and where the App now stands;
 * - a **daemon's socket** acknowledges nothing. A write proves only that this side handed bytes to a
 *   socket whose peer may already be gone — and treating that write as the delivery is what made
 *   the first message of a connection disappear while the second went through.
 *
 * So the outcome says which of those happened, and the caller acts on it. A lowest-common-
 * denominator "did it work" would have to answer *yes* for the daemon's write, which is the bug
 * this shape exists to keep out.
 *
 * The transports are handed in rather than imported, so what each one does with a batch can be
 * pinned down without a device: this file is the ops half of the channel layer, and the half that
 * sync owns.
 */

import type { SessionChannel } from '@/sync/lan/types';

/** One message on its way out, already encrypted. */
export type OutgoingMessage = { localId: string; content: string };

/** What happened to a batch handed to a channel. */
export type SendOutcome =
    /**
     * The channel took it and stands behind it. `advanceTo` is where the session now stands, when
     * the channel says — the server's HTTP route knows the seq it assigned; its socket does not,
     * and says so by leaving it out.
     */
    | { kind: 'acked'; advanceTo?: number; advanceFrom?: number }
    /**
     * The channel took it and nothing has confirmed it. The caller waits for the session's own
     * verdict; on the daemon channels that is the only thing that ever proves delivery.
     */
    | { kind: 'unconfirmed'; awaitVerdict: (localId: string) => void }
    /**
     * This channel cannot take it at all — no socket, or the write was refused. The caller does
     * not substitute another channel; it keeps the message queued for a new resolution.
     */
    | { kind: 'unavailable' }
    /** The channel tried and failed in a way worth reporting. */
    | { kind: 'failed'; error: unknown };

/** The daemon's socket, as far as sending is concerned. */
export type DaemonSendSocket = {
    send(message: { sessionId: string; localId: string; content: string }): boolean;
};

/** The server's transports, as far as sending is concerned. */
export type ServerSendTransport = {
    isConnected: boolean;
    send(event: string, payload: unknown): void;
    request(path: string, init: {
        method: string;
        body: string;
        headers: Record<string, string>;
        signal?: AbortSignal;
    }): Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;
};

/**
 * Hand a batch to the session over the machine's own channel.
 *
 * Unconfirmed by construction: the session's log entry is the only proof, and it arrives later —
 * so the caller is given the wait to register rather than a verdict this cannot give.
 */
export function sendOverDaemonSocket(args: {
    socket: DaemonSendSocket;
    sessionId: string;
    batch: readonly OutgoingMessage[];
    /** Registered by the caller for each entry: how it waits for the session's verdict. */
    awaitVerdict: (localId: string) => void;
}): SendOutcome {
    const written = args.batch.filter((message) => args.socket.send({
        sessionId: args.sessionId,
        localId: message.localId,
        content: message.content,
    }));
    if (written.length !== args.batch.length) {
        // A socket that refused part of the batch is not carrying this session: the caller falls
        // through to the server, and the entries stay queued either way.
        return { kind: 'unavailable' };
    }
    return { kind: 'unconfirmed', awaitVerdict: args.awaitVerdict };
}

/**
 * Hand a batch to the session over the server's socket.
 *
 * The echo is the acknowledgement: the server sends the message back, and the session's own copy
 * follows. Nothing to wait for beyond that, which is why the entries are settled here.
 */
export function sendOverServerSocket(args: {
    transport: ServerSendTransport;
    sessionId: string;
    batch: readonly OutgoingMessage[];
}): SendOutcome {
    if (!args.transport.isConnected) {
        return { kind: 'unavailable' };
    }
    try {
        for (const message of args.batch) {
            args.transport.send('message', {
                sid: args.sessionId,
                message: message.content,
                localId: message.localId,
            });
        }
        return { kind: 'acked' };
    } catch (error) {
        // A socket that threw mid-batch may have taken some of it: the caller falls through to the
        // HTTP route, which is idempotent on `localId`.
        return { kind: 'failed', error };
    }
}

/**
 * Hand a batch to the session over the server's HTTP route.
 *
 * The acknowledgement carries the seqs the server assigned, so this is the one path that also says
 * where the session now stands — the App's receive cursor moves with it rather than being pulled.
 */
export async function sendOverServerHttp(args: {
    transport: ServerSendTransport;
    sessionId: string;
    batch: readonly OutgoingMessage[];
    signal?: AbortSignal;
}): Promise<SendOutcome> {
    try {
        const response = await args.transport.request(`/v3/sessions/${args.sessionId}/messages`, {
            method: 'POST',
            body: JSON.stringify({
                messages: args.batch.map((message) => ({
                    localId: message.localId,
                    content: message.content,
                })),
            }),
            headers: { 'Content-Type': 'application/json' },
            signal: args.signal,
        });
        if (!response.ok) {
            return { kind: 'failed', error: new Error(`Failed to send messages for ${args.sessionId}: ${response.status}`) };
        }
        const data = await response.json() as { messages?: { seq: number }[] };
        const seqs = (data.messages ?? []).map((message) => message.seq).filter((seq) => typeof seq === 'number');
        return seqs.length > 0
            ? { kind: 'acked', advanceFrom: Math.min(...seqs), advanceTo: Math.max(...seqs) }
            : { kind: 'acked' };
    } catch (error) {
        return { kind: 'failed', error };
    }
}

/**
 * What the batch's walk came to, in the caller's terms.
 *
 * `over` matters because the two acknowledged transports say different things: the socket's echo is
 * an acknowledgement and nothing about where the session stands; the HTTP route's seqs are both.
 */
export type SendResult =
    /** Taken, nothing confirms it. The caller waits on the session's own verdict. */
    | { kind: 'unconfirmed' }
    | { kind: 'acked'; over: 'socket' | 'http'; advanceTo?: number; advanceFrom?: number }
    | { kind: 'failed'; error: unknown }
    /**
     * The channel this device selected has no writable transport right now.
     *
     * Not a reason to write somewhere else: the selection is the channel layer's answer, and the
     * fix is for that answer to change — an availability failure, a reconnect, a new resolution —
     * not for the send to go around it. The message stays queued until it does.
     */
    | { kind: 'channel-unavailable'; channel: SessionChannel };

/**
 * Hands the batch to the channel this device selected — one channel, not a preference order.
 *
 * The decision was made before this call, by the same resolver that chooses where the session is
 * read from. This function's job is to use that answer and to say what happened: a daemon write is
 * not a delivery (the caller waits on the session's verdict); a channel with no writable socket is
 * its own answer, and the message stays queued for the layer that can change the selection. Only
 * within the *server* channel is there a second transport, and that is not a second channel: the
 * HTTP route is idempotent on `localId`, so a half-written socket batch is safe to repeat there.
 * Kept pure and here, so what each answer means can be pinned down without a device.
 */
export async function sendBatch(args: {
    /**
     * The channel this device has selected for the session.
     *
     * One channel, because sending and reading must agree: the resolver chose where this session
     * lives, and a send that quietly walked to another route would put the message somewhere the
     * session on screen is not being read from. If this channel cannot be written to, the answer
     * is an availability change and a new resolution — not a substitution made here.
     */
    channel: SessionChannel;
    /** The selected channel's socket, when it is a daemon one and it is writable. */
    daemon?: DaemonSendSocket | null;
    server: ServerSendTransport;
    /** The row's stable address (uid for a local-first session), used by the daemon path. */
    sessionId: string;
    /** The server's name for the row, when it differs; used by the server transports only. */
    serverSessionId?: string;
    batch: readonly OutgoingMessage[];
    signal?: AbortSignal;
    /**
     * Whether a selected daemon channel with no writable socket may hand this batch to the server
     * instead of keeping it queued. Only the auto-resolved, non-pinned path enables this: a pinned
     * daemon channel remains a deliberate choice, and the server must be enabled to be used.
     */
    allowServerFallback?: boolean;
}): Promise<SendResult> {
    const sendThroughServer = async (): Promise<SendResult> => {
        // A local-first row is addressed by uid on the wire; the server knows it by its own id.
        const serverSessionId = args.serverSessionId ?? args.sessionId;
        const overSocket = sendOverServerSocket({
            transport: args.server,
            sessionId: serverSessionId,
            batch: args.batch,
        });
        if (overSocket.kind === 'acked') {
            return { kind: 'acked', over: 'socket' };
        }

        // Never connected, or the write threw part-way. The route below is idempotent on `localId`, so
        // repeating a partial batch there is safe — a genuinely unusable server is reported by that
        // attempt failing, not by this one declining to try.
        const overHttp = await sendOverServerHttp({
            transport: args.server,
            sessionId: serverSessionId,
            batch: args.batch,
            signal: args.signal,
        });
        if (overHttp.kind !== 'acked') {
            return {
                kind: 'failed',
                error: overHttp.kind === 'failed' ? overHttp.error : new Error('send: the HTTP route did not acknowledge'),
            };
        }
        return { kind: 'acked', over: 'http', advanceTo: overHttp.advanceTo, advanceFrom: overHttp.advanceFrom };
    };

    if (args.channel !== 'server') {
        if (!args.daemon) {
            if (args.allowServerFallback === true) {
                return sendThroughServer();
            }
            return { kind: 'channel-unavailable', channel: args.channel };
        }
        const overDaemon = sendOverDaemonSocket({
            socket: args.daemon,
            sessionId: args.sessionId,
            batch: args.batch,
            // Unused by this walk: the caller registers the wait itself, because how long to wait
            // and what a missing verdict means are its business, not this walk's.
            awaitVerdict: () => {},
        });
        if (overDaemon.kind === 'unconfirmed') {
            return { kind: 'unconfirmed' };
        }
        if (overDaemon.kind === 'failed') {
            return { kind: 'failed', error: overDaemon.error };
        }
        // The selected channel's socket refused the batch. Falling to another channel would be
        // this walk overruling the resolver; the message stays queued instead.
        return { kind: 'channel-unavailable', channel: args.channel };
    }

    return sendThroughServer();
}
