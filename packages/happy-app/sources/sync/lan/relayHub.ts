/**
 * One connection to the relay, for every machine behind it.
 *
 * The relay is a hub, the way the server is: it holds a connection to each daemon that dialled in,
 * knows which machines those are, and what sessions each published. So the App holds *one*
 * connection to it and addresses machines on that connection, instead of one connection per
 * machine, a probe per machine to find out whether it is up, and a per-machine address it has to
 * derive or be told.
 *
 * What that buys, concretely:
 *
 * - **Machines are discovered, not guessed.** `{t:'machines'}` answers with every daemon that is
 *   dialled in, and the relay pushes an update when one comes or goes. A machine being online is
 *   then a fact the App is told rather than one it infers from a probe that may not have run yet.
 * - **Sessions come with them.** Each machine publishes its session summary, so listing sessions
 *   costs no round trips at all when the server cannot say.
 * - **Streams are demultiplexed here.** A stream is opened by tag and behaves like a socket: the
 *   relay routes its frames to that one daemon and back. That is what lets the live channel work
 *   for several machines without the App holding several sockets.
 *
 * The relay still authenticates nothing about the App — it cannot, it holds no account — so every
 * request that reaches a daemon is authenticated by that daemon exactly as it would be on the LAN.
 * Nothing here is a credential.
 */
import { fetchWithTimeout } from '@/utils/fetchWithTimeout';
import { decodeBase64, encodeBase64 } from '@/encryption/base64';
import { encodeUTF8 } from '@/encryption/text';

/** A machine the relay is holding, and what it published about itself. */
export type HubMachine = {
    tag: string;
    /** The daemon's own session summary — the same shape `GET /lan/sessions` returns. */
    sessions: unknown[];
    /**
     * Where the machine says it can be reached, as it published it.
     *
     * Carried for the case the relay exists for: an App whose server is unreachable cannot read the
     * server's copy of a machine's metadata, so without this it would have no LAN address for a
     * machine that is sitting on the same network. Untyped on purpose — the relay stores the
     * daemon's blob and does not read it, and neither does this: it is handed to the same parser
     * the server's copy goes through.
     */
    reachable?: unknown;
    /** Daemon vault public key + machine-key HMAC proof, when the daemon published one. */
    vaultKey?: { publicKey: string; proof: string };
};

/** The bit of a WebSocket a relay stream has to look like, so `openLanSocket` can use either. */
export type SocketLike = {
    readyState: number;
    send: (data: string) => void;
    close: () => void;
    onopen: ((event?: unknown) => void) | null;
    onmessage: ((event: { data: unknown }) => void) | null;
    onclose: ((event: { code?: number; reason?: string }) => void) | null;
    onerror: ((event?: unknown) => void) | null;
};

export type RelayHubHandle = {
    /** What the relay is holding right now. */
    machines: () => HubMachine[];
    /** Called whenever the set of machines, or a machine's sessions, changes. */
    onMachines: (listener: (machines: HubMachine[]) => void) => () => void;
    /** Called when the connection comes up or goes down, so a reader can tell "no machines" from "no relay". */
    onStatus: (listener: (connected: boolean) => void) => () => void;
    /** Called when any publisher updates a profile vault, so the App can reconcile old snapshots. */
    onVaultUpdated: (listener: () => void) => () => void;
    /** Called when any account-scoped KV document changed; the nudge carries no identity. */
    onKvUpdated: (listener: () => void) => () => void;
    /**
     * The tag of the machine whose key derives this tag, for opening a stream to it.
     *
     * `probe`, when given, is written on the stream the moment the relay routes it. A daemon's LAN
     * socket answers an upgrade with its snapshot, but only when it has one — a machine with no
     * sessions says nothing at all, and a stream's openness is decided by its first frame. The LAN
     * protocol already has the right question for that (`{event:'ping'}`), and asking it is what
     * makes the stream open on a pong instead of waiting out the timeout on a peer that is, in
     * fact, answering.
     */
    stream: (tag: string, path: string, probe?: string) => SocketLike;
    /** Whether the hub connection is up; false means nothing behind it can be reached. */
    isConnected: () => boolean;
    close: () => void;
};

/** A stream that has not been opened by the time a socket is usable is not going to be. */
const STREAM_OPEN_TIMEOUT_MS = 5_000;
/**
 * How often this App asks the relay for a pong, and how long it may take.
 *
 * One check for one connection, and the only liveness check that belongs to this side: whether the
 * *machines* are up is the relay's business — it holds their connections and says so in the
 * directory — while whether this connection is still carrying anything is knowable only here. A
 * socket killed silently (iOS suspending the App) looks open from JS, so without this the App would
 * keep believing it has a relay.
 */
const HUB_BEAT_INTERVAL_MS = 15_000;
const HUB_BEAT_TIMEOUT_MS = 25_000;
/**
 * The foreground watchdog's floor between destructive resets. A failed reconnect attempt should
 * be retried quickly, but not on every tick of the shared maintenance interval.
 */
const HUB_FRESH_RESET_COOLDOWN_MS = 15_000;
/**
 * How long the relay has to answer a probe sent when the App comes back from a suspension.
 *
 * One RTT, not the heartbeat's 45 seconds: a hub that survived the suspension reads as connected
 * here even when the OS tore its socket down, and the beats that would notice are frozen for as
 * long as the App is suspended.
 *
 * Five seconds rather than two: this is the phone's first round trip after waking, and on cellular
 * the radio itself can take a second or two to come back. Two seconds judged that wake-up, not the
 * relay, and closed a hub that was still there — which fails every stream behind it.
 */
const HUB_RESUME_PROBE_MS = 5_000;
/** Long enough not to hammer a relay that is restarting, short enough to recover quickly. */
/** How long a relay handshake may take before the socket is abandoned and retried. */
const RELAY_HUB_OPEN_TIMEOUT_MS = 15_000;
/**
 * How long the socket may stay open without the relay's first frame.
 *
 * `onopen` only proves the WebSocket handshake reached the relay; the app-level `ok` is what says
 * this connection is actually registered as a hub client. Without this bound an open socket whose
 * first frame was lost sat on "connecting" (the blue badge) forever, because the heartbeat only
 * starts once that frame has arrived.
 */
const RELAY_HUB_ACCEPT_TIMEOUT_MS = 10_000;

const RECONNECT_MIN_MS = 1_000;
const RECONNECT_MAX_MS = 30_000;
/**
 * How long a burst of "the directory moved" nudges is gathered into one read.
 *
 * The relay coalesces its own broadcasts, so this is only the last hop: several changes inside one
 * turn are one state, and reading it once is the same answer as reading it several times.
 */
const DIRECTORY_FETCH_DEBOUNCE_MS = 50;
/** One directory read, bounded like every other request: a stalled read must fail and retry. */
const DIRECTORY_READ_TIMEOUT_MS = 5_000;
/** A read that failed is retried, because the directory is what decides where sessions are read. */
const DIRECTORY_RETRY_MAX_MS = 15_000;

/**
 * A stream, presented as the socket the LAN channel already knows how to speak.
 *
 * The relay answers `open` only implicitly — a frame arrives for that id, or a close does — so
 * "opened" here means "the first frame or close arrived", and a stream that produces neither is
 * closed rather than left as a socket that never resolves. A peer that stays silent is therefore
 * indistinguishable from a stream that was never routed; `stream()`'s probe is how the LAN channel
 * makes the daemon answer, so silence only means failure.
 */
class HubSocket implements SocketLike {
    readyState = 0;
    onopen: ((event?: unknown) => void) | null = null;
    onmessage: ((event: { data: unknown }) => void) | null = null;
    onclose: ((event: { code?: number; reason?: string }) => void) | null = null;
    onerror: ((event?: unknown) => void) | null = null;

    private inbound: string[] = [];
    private timer: ReturnType<typeof setTimeout> | null = null;

    constructor(
        private readonly hub: RelayHub,
        readonly id: number,
        readonly tag: string,
    ) {
        // The daemon answers an upgrade with its first frame, so a stream that stays silent is one
        // the daemon refused or that never arrived. Waiting forever would hand the caller a socket
        // that never opens and never reports a failure.
        this.timer = setTimeout(() => {
            if (this.readyState === 0) {
                this.hub.send({ t: 'close', id: this.id });
                this.fail(4408, 'stream did not open');
            }
        }, STREAM_OPEN_TIMEOUT_MS);
        (this.timer as unknown as { unref?: () => void }).unref?.();
    }

    private opened(): void {
        if (this.readyState !== 0) {
            return;
        }
        this.readyState = 1;
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
        this.onopen?.();
        for (const data of this.inbound.splice(0)) {
            this.onmessage?.({ data });
        }
    }

    /** A frame from the daemon. */
    deliver(data: string): void {
        if (this.readyState === 3) {
            return;
        }
        if (this.readyState === 0) {
            // A frame *is* the stream being open: the daemon answered the upgrade.
            this.inbound.push(data);
            this.opened();
            return;
        }
        this.onmessage?.({ data });
    }

    fail(code: number, reason: string): void {
        if (this.readyState === 3) {
            return;
        }
        const wasOpen = this.readyState === 1;
        this.readyState = 3;
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
        if (wasOpen) {
            this.onclose?.({ code, reason });
        } else {
            // Never opened: the caller is waiting on a handshake, and `onclose` before `onopen` is
            // what a WebSocket that failed to connect reports.
            this.onerror?.();
            this.onclose?.({ code, reason });
        }
    }

    send(data: string): void {
        if (this.readyState !== 1) {
            throw new Error('stream is not open');
        }
        // A hub that cannot take the frame is this write failing. Ignoring the answer made the
        // caller's socket report a success for bytes nothing carried — and then wait out the whole
        // delivery deadline to learn what the hub had already said.
        if (!this.hub.send({ t: 'msg', id: this.id, data })) {
            throw new Error('the relay hub is not connected');
        }
    }

    close(): void {
        if (this.readyState === 3) {
            return;
        }
        this.readyState = 3;
        if (this.timer) {
            clearTimeout(this.timer);
            this.timer = null;
        }
        this.hub.send({ t: 'close', id: this.id });
        this.hub.forget(this.id);
    }
}

/**
 * The relay a machine published, as an origin: `https://host/r/<tag>` → `https://host`.
 *
 * This is how the App learns where the relay is. A daemon is configured with it (`HAPPY_RELAY_URL`)
 * and publishes the route it built from it, so the address travels with the machines — the App is
 * not told it by a person, and does not have to be. Null for anything that is not that shape, since
 * a malformed value must not become a URL the App connects to.
 */
export function relayOriginOf(relayBaseUrl: string): string | null {
    const match = /^(https?:\/\/[^/]+)\/r\/[0-9a-f]{32}$/.exec(relayBaseUrl.replace(/\/+$/, ''));
    return match ? match[1] : null;
}

/**
 * The relay deployment this App is built against, used only until a machine has published one.
 *
 * Every daemon in a deployment is pointed at the same relay, so the first published route is the
 * truth and this is the seed for a device that has never synced with the server: without *some*
 * address there is nothing to connect to, and the whole point of the relay is the case where the
 * server cannot say.
 */
export const DEFAULT_RELAY_URL = 'https://47.80.241.214';

/**
 * The relay addresses a machine by tag; this is the one place that turns it into a URL.
 *
 * `?dir=http` is this client saying it will read the directory over HTTP. The relay serves the
 * same directory to clients that do not ask — as a frame on this connection — because a client
 * that cannot fetch must keep working; asking is how this one stops receiving a state snapshot on
 * the connection its session streams ride. An older relay ignores the query and sends the
 * directory anyway, which `RelayHub` still accepts.
 *
 * `&http=chunked` says the client understands credit-windowed `http-res-head` / `http-res-chunk`
 * / `http-res-end` frames, so a multi-megabyte roster no longer blocks the same connection's
 * heartbeat and send traffic. Older relays ignore it and keep sending the single `http-res`.
 */
export function relayHubUrl(relayUrl: string): string {
    return relayUrl.replace(/\/+$/, '').replace(/^http/, 'ws') + '/client?dir=http&http=chunked';
}

/** Where the directory is read from, given the hub URL this App connects to. */
export function relayMachinesUrl(hubUrl: string): string {
    return hubUrl.replace(/\?.*$/, '').replace(/^ws/, 'http').replace(/\/client$/, '') + '/machines';
}

/** Hub capability names acknowledging that HTTP requests / streaming responses can ride the hub WS. */
export const RELAY_HUB_HTTP_FEATURE = 'hub-http';
export const RELAY_HUB_STREAM_FEATURE = 'hub-http-stream';
/** Must match the relay/daemon SSE credit window for multiplexed stream responses. */
export const RELAY_HUB_STREAM_WINDOW_BYTES = 256 * 1024;
const RELAY_HUB_STREAM_MAX_QUEUE_BYTES = RELAY_HUB_STREAM_WINDOW_BYTES * 2;

export function canEncodeRelayRequestBody(body: unknown): boolean {
    if (body === undefined || body === null) return true;
    if (typeof body === 'string') return true;
    if (typeof Uint8Array !== 'undefined' && body instanceof Uint8Array) return true;
    if (typeof ArrayBuffer !== 'undefined' && body instanceof ArrayBuffer) return true;
    if (typeof ArrayBuffer !== 'undefined' && ArrayBuffer.isView(body)) return true;
    if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) return true;
    if (typeof Blob !== 'undefined' && body instanceof Blob) return true;
    return false;
}

function headerRecord(headers: HeadersInit | undefined): Record<string, string> {
    const out: Record<string, string> = {};
    if (!headers) return out;
    if (typeof Headers !== 'undefined' && headers instanceof Headers) {
        headers.forEach((value, key) => { out[key] = value; });
        return out;
    }
    if (Array.isArray(headers)) {
        for (const [key, value] of headers) out[String(key).toLowerCase()] = String(value);
        return out;
    }
    for (const [key, value] of Object.entries(headers as Record<string, unknown>)) {
        if (value !== undefined && value !== null) out[key] = String(value);
    }
    return out;
}

async function encodeRelayRequestBody(body: unknown): Promise<string | null> {
    if (body === undefined || body === null) return null;
    if (typeof body === 'string') return encodeBase64(encodeUTF8(body));
    if (typeof URLSearchParams !== 'undefined' && body instanceof URLSearchParams) {
        return encodeBase64(encodeUTF8(body.toString()));
    }
    if (body instanceof Uint8Array) return encodeBase64(body);
    if (body instanceof ArrayBuffer) return encodeBase64(new Uint8Array(body));
    if (ArrayBuffer.isView(body)) {
        const view = body as ArrayBufferView;
        return encodeBase64(new Uint8Array(view.buffer, view.byteOffset, view.byteLength));
    }
    if (typeof Blob !== 'undefined' && body instanceof Blob) {
        return encodeBase64(new Uint8Array(await body.arrayBuffer()));
    }
    throw new Error('relay hub request body type is not supported');
}

function responseHeaders(raw: unknown): Headers {
    const headers = new Headers();
    if (raw && typeof raw === 'object') {
        for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
            if (typeof value !== 'string') continue;
            try { headers.set(key, value); } catch { /* ignore invalid header */ }
        }
    }
    headers.delete('content-length');
    return headers;
}

/**
 * A Response-shaped view over a complete hub response body.
 *
 * React Native's global Response is the whatwg-fetch polyfill. When constructed with a
 * Uint8Array it keeps the raw bytes and decodes `.text()`/`.json()` with
 * `String.fromCharCode`, which is Latin-1 rather than UTF-8. A Chinese or emoji Agent API
 * snapshot then arrives as mojibake on iOS even though the daemon sent valid UTF-8. Decode the
 * bytes ourselves for unary hub responses just like the stream view does.
 */
function responseFromBytes(status: number, headers: Headers, body: Uint8Array | null): Response {
    if (status === 204 || status === 205 || status === 304) {
        return new Response(null, { status, headers });
    }
    const bytes = body ?? new Uint8Array(0);
    let bodyUsed = false;
    const markUsed = (): void => {
        bodyUsed = true;
    };
    const response = {
        ok: status >= 200 && status < 300,
        status,
        statusText: '',
        headers,
        body: null,
        get bodyUsed() {
            return bodyUsed;
        },
        url: '',
        redirected: false,
        type: 'basic',
        arrayBuffer: async () => {
            markUsed();
            return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        },
        bytes: async () => {
            markUsed();
            return bytes;
        },
        blob: async () => {
            markUsed();
            return new Blob([bytes as unknown as BlobPart], { type: headers.get('content-type') ?? '' });
        },
        json: async () => {
            markUsed();
            return JSON.parse(new TextDecoder().decode(bytes));
        },
        text: async () => {
            markUsed();
            return new TextDecoder().decode(bytes);
        },
    };
    return response as unknown as Response;
}

function responseFromRelayFrame(frame: RelayFrame): Response {
    const status = typeof frame.status === 'number' && frame.status >= 200 && frame.status <= 599
        ? frame.status
        : 502;
    const headers = responseHeaders(frame.headers);
    if (status === 204 || status === 205 || status === 304) {
        return new Response(null, { status, headers });
    }
    const body = typeof frame.body === 'string' && frame.body.length > 0
        ? decodeBase64(frame.body)
        : null;
    return responseFromBytes(status, headers, body);
}

function abortError(message = 'Request aborted'): Error {
    const error = new Error(message);
    error.name = 'AbortError';
    return error;
}

/**
 * A Response-shaped view over a hub stream.
 *
 * React Native's global Response is the whatwg-fetch polyfill, which does not preserve an
 * arbitrary ReadableStream body. The SSE readers only need `status`/`headers`/`body.getReader()`,
 * so keep the stream directly on a Response-compatible object instead of letting that polyfill
 * stringify it. Unary hub responses use `responseFromBytes` for the same reason.
 */
function streamingResponse(status: number, headers: Headers, stream: ReadableStream<Uint8Array>): Response {
    let consumed: Promise<Uint8Array> | null = null;
    const readAll = (): Promise<Uint8Array> => {
        if (!consumed) {
            consumed = (async () => {
                const reader = stream.getReader();
                const chunks: Uint8Array[] = [];
                let total = 0;
                for (;;) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    if (value) {
                        chunks.push(value);
                        total += value.byteLength;
                    }
                }
                const out = new Uint8Array(total);
                let offset = 0;
                for (const chunk of chunks) {
                    out.set(chunk, offset);
                    offset += chunk.byteLength;
                }
                return out;
            })();
        }
        return consumed;
    };
    const response = {
        ok: status >= 200 && status < 300,
        status,
        statusText: '',
        headers,
        body: stream,
        bodyUsed: false,
        url: '',
        redirected: false,
        type: 'basic',
        arrayBuffer: async () => {
            const bytes = await readAll();
            return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength);
        },
        blob: async () => new Blob([await readAll() as unknown as BlobPart], { type: headers.get('content-type') ?? '' }),
        json: async () => JSON.parse(new TextDecoder().decode(await readAll())),
        text: async () => new TextDecoder().decode(await readAll()),
    };
    return response as unknown as Response;
}

type RelayFrame = {
    t?: string;
    id?: number;
    data?: string;
    d?: string;
    tag?: string;
    path?: string;
    method?: string;
    status?: number;
    headers?: Record<string, string>;
    body?: string | null;
    message?: string;
    m?: unknown;
    machines?: HubMachine[];
    etag?: string;
    code?: number;
    reason?: string;
    features?: unknown;
    n?: number;
};

type PendingHttpRequest = {
    tag: string;
    resolve: (response: Response) => void;
    reject: (error: Error) => void;
    cleanup: () => void;
    /** A chunked response has arrived its head and is waiting for all chunks and its end frame. */
    chunkHead?: {
        status: number;
        headers: Headers;
        chunks: Uint8Array[];
        total: number;
    };
};

type HubHttpStream = {
    id: number;
    tag: string;
    path: string;
    stream: ReadableStream<Uint8Array>;
    controller: ReadableStreamDefaultController<Uint8Array> | null;
    queue: Uint8Array[];
    queuedBytes: number;
    started: boolean;
    ended: boolean;
    closed: boolean;
    pulling: boolean;
    resolve: (response: Response) => void;
    reject: (error: Error) => void;
    cleanup: () => void;
};

export class RelayHub {
    private socket: WebSocket | null = null;
    private streams = new Map<number, HubSocket>();
    private pendingHttp = new Map<number, PendingHttpRequest>();
    private httpStreams = new Map<number, HubHttpStream>();
    private hubFeatures = new Set<string>();
    private nextId = 1;
    private connected = false;
    private known: HubMachine[] = [];
    private listeners = new Set<(machines: HubMachine[]) => void>();
    private statusListeners = new Set<(connected: boolean) => void>();
    private vaultListeners = new Set<() => void>();
    private kvListeners = new Set<() => void>();
    private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    private backoff = RECONNECT_MIN_MS;
    private stopped = false;
    private beatTimer: ReturnType<typeof setTimeout> | null = null;
    private beatTimeoutTimer: ReturnType<typeof setTimeout> | null = null;
    private acceptTimer: ReturnType<typeof setTimeout> | null = null;
    private awaitingBeatSince: number | null = null;
    private lastConnectedAt: number | null = null;
    private lastDisconnectedAt: number | null = null;
    private lastFailureAt: number | null = null;
    private notConnectedSince: number | null = null;
    private lastFreshResetAt: number | null = null;
    private freshResetCount = 0;
    private reconnectAttempts = 0;
    private lastReconnectAttemptAt: number | null = null;
    /** Where the directory is read from when the relay serves it over HTTP. */
    private readonly machinesUrl: string;
    /** The HTTP origin of this relay, used to match `/r/<tag>/...` URLs to this hub. */
    private readonly originUrl: string;
    /** Whether this connection's relay answered with an etag, i.e. it serves the directory over HTTP. */
    private directoryOverHttp = false;
    /** The version of the directory this client holds; null when it has to read the body. */
    private lastEtag: string | null = null;
    private directoryRequestTimer: ReturnType<typeof setTimeout> | null = null;
    private directoryRetryTimer: ReturnType<typeof setTimeout> | null = null;
    private directoryFetching = false;
    /** A nudge that arrived while a read was in flight; the state it named is not in that answer. */
    private directoryPending = false;
    private directoryBackoff = RECONNECT_MIN_MS;

    constructor(
        private readonly url: string,
        private readonly log: (message: string) => void = () => {},
    ) {
        this.machinesUrl = relayMachinesUrl(url);
        this.originUrl = new URL(this.machinesUrl).origin;
    }

    isConnected(): boolean {
        return this.connected;
    }

    /** The relay origin whose `/r/<tag>/...` routes belong to this hub. */
    getOrigin(): string {
        return this.originUrl;
    }

    matchesOrigin(origin: string): boolean {
        return origin === this.originUrl;
    }

    supportsFeature(feature: string): boolean {
        return this.hubFeatures.has(feature);
    }

    /** Whether the connected relay advertised the multiplexed hub request transports. */
    supportsHttp(): boolean {
        return this.hubFeatures.has(RELAY_HUB_HTTP_FEATURE);
    }

    supportsHttpStream(): boolean {
        return this.hubFeatures.has(RELAY_HUB_STREAM_FEATURE);
    }

    getFeatures(): string[] {
        return [...this.hubFeatures];
    }

    getDiagnostics(): {
        connected: boolean;
        socketReadyState: number | null;
        awaitingBeatSince: number | null;
        backoff: number;
        reconnectScheduled: boolean;
        acceptPending: boolean;
        beatTimerArmed: boolean;
        beatTimeoutArmed: boolean;
        directoryOverHttp: boolean;
        machines: number;
        streams: number;
        httpRequests: number;
        httpStreams: number;
        features: string[];
        lastConnectedAt: number | null;
        lastDisconnectedAt: number | null;
        lastFailureAt: number | null;
        notConnectedSince: number | null;
        lastFreshResetAt: number | null;
        freshResetCount: number;
        reconnectAttempts: number;
        lastReconnectAttemptAt: number | null;
    } {
        return {
            connected: this.connected,
            socketReadyState: this.socket?.readyState ?? null,
            awaitingBeatSince: this.awaitingBeatSince,
            backoff: this.backoff,
            reconnectScheduled: this.reconnectTimer !== null,
            acceptPending: this.acceptTimer !== null,
            beatTimerArmed: this.beatTimer !== null,
            beatTimeoutArmed: this.beatTimeoutTimer !== null,
            directoryOverHttp: this.directoryOverHttp,
            machines: this.known.length,
            streams: this.streams.size,
            httpRequests: this.pendingHttp.size,
            httpStreams: this.httpStreams.size,
            features: [...this.hubFeatures],
            lastConnectedAt: this.lastConnectedAt,
            lastDisconnectedAt: this.lastDisconnectedAt,
            lastFailureAt: this.lastFailureAt,
            notConnectedSince: this.notConnectedSince,
            lastFreshResetAt: this.lastFreshResetAt,
            freshResetCount: this.freshResetCount,
            reconnectAttempts: this.reconnectAttempts,
            lastReconnectAttemptAt: this.lastReconnectAttemptAt,
        };
    }

    /** What the relay is holding right now. */
    machines(): HubMachine[] {
        return this.known;
    }

    onMachines(listener: (machines: HubMachine[]) => void): () => void {
        this.listeners.add(listener);
        return () => { this.listeners.delete(listener); };
    }

    onStatus(listener: (connected: boolean) => void): () => void {
        this.statusListeners.add(listener);
        listener(this.connected);
        return () => { this.statusListeners.delete(listener); };
    }

    onVaultUpdated(listener: () => void): () => void {
        this.vaultListeners.add(listener);
        return () => { this.vaultListeners.delete(listener); };
    }

    onKvUpdated(listener: () => void): () => void {
        this.kvListeners.add(listener);
        return () => { this.kvListeners.delete(listener); };
    }

    connect(): void {
        if (this.stopped) {
            return;
        }
        if (this.socket && (this.socket.readyState === 0 || this.socket.readyState === 1)) {
            return;
        }
        // A socket stuck in CLOSING/CLOSED is not a connection; replace it rather than refusing to
        // ever reconnect.
        this.socket = null;
        this.awaitingBeatSince = null;
        this.clearBeatTimeout();
        this.lastFailureAt = null;
        this.notConnectedSince = Date.now();
        let socket: WebSocket;
        try {
            socket = new WebSocket(this.url);
        } catch (error) {
            this.log(`🔁 relay hub could not open: ${String(error)}`);
            this.lastFailureAt = Date.now();
            this.scheduleReconnect();
            return;
        }
        this.socket = socket;
        // The OS can take over a minute to give up on a black-holed connect, and until it does
        // there is no close and no reconnect: every machine behind the relay reads as unreachable
        // while the hub sits on a socket that will never open. Bound the handshake.
        let opened = false;
        const openTimer = setTimeout(() => {
            if (opened || this.socket !== socket) {
                return;
            }
            this.log('🔁 relay hub did not open in time; reconnecting');
            this.lastFailureAt = Date.now();
            try {
                socket.close();
            } catch {
                /* already gone */
            }
            // Some runtimes do not fire onclose for a socket closed mid-handshake.
            if (this.socket === socket) {
                this.socket = null;
                this.scheduleReconnect();
            }
        }, RELAY_HUB_OPEN_TIMEOUT_MS);
        (openTimer as unknown as { unref?: () => void }).unref?.();
        socket.onopen = () => {
            if (this.socket !== socket) {
                try { socket.close(); } catch { /* gone */ }
                return;
            }
            opened = true;
            clearTimeout(openTimer);
            if (this.acceptTimer) {
                clearTimeout(this.acceptTimer);
            }
            this.acceptTimer = setTimeout(() => {
                this.acceptTimer = null;
                if (this.socket === socket && !this.connected) {
                    this.log('🔁 relay hub opened but sent no acknowledgement; reconnecting');
                    this.reconnectNow();
                }
            }, RELAY_HUB_ACCEPT_TIMEOUT_MS);
            (this.acceptTimer as unknown as { unref?: () => void }).unref?.();
            this.log('🔁 relay hub connected');
        };
        socket.onmessage = (event) => {
            if (this.socket !== socket) {
                return;
            }
            if (typeof event.data !== 'string') {
                return;
            }
            let frame: RelayFrame;
            try {
                frame = JSON.parse(event.data) as RelayFrame;
            } catch {
                return;
            }
            if (frame.t === 'pong') {
                this.awaitingBeatSince = null;
                this.clearBeatTimeout();
                return;
            }
            if (frame.t === 'ok') {
                const features = Array.isArray(frame.features)
                    ? frame.features.filter((value): value is string => typeof value === 'string')
                    : [];
                this.hubFeatures = new Set(features);
            }
            if (frame.t === 'ok' || frame.t === 'machines') {
                if (this.acceptTimer) {
                    clearTimeout(this.acceptTimer);
                    this.acceptTimer = null;
                }
                const wasConnected = this.connected;
                this.connected = true;
                this.awaitingBeatSince = null;
                this.clearBeatTimeout();
                this.backoff = RECONNECT_MIN_MS;
                this.lastConnectedAt = Date.now();
                this.lastFailureAt = null;
                this.notConnectedSince = null;
                if (!wasConnected) {
                    for (const listener of this.statusListeners) {
                        listener(true);
                    }
                    this.beatLoop();
                }
                if (frame.t === 'ok' && typeof frame.etag === 'string') {
                    // The relay serves the directory over HTTP. Its etag is only a version: if this
                    // client holds that version, the copy it has is still the answer and no body
                    // needs to move. With nothing held, the etag is cleared so the read cannot come
                    // back 304 to a client that has nothing to keep.
                    this.directoryOverHttp = true;
                    if (frame.etag !== this.lastEtag) {
                        this.requestDirectory();
                    } else if (this.known.length === 0) {
                        this.lastEtag = null;
                        this.requestDirectory();
                    }
                }
                if (frame.machines) {
                    this.setMachines(frame.machines);
                }
                return;
            }
            if (frame.t === 'dir') {
                // A machine came or went, or a roster changed. The frame carries only the new
                // version; the directory itself is a read, so it does not queue behind streams.
                if (typeof frame.etag === 'string' && frame.etag !== this.lastEtag) {
                    this.requestDirectory();
                }
                return;
            }
            if (frame.t === 'vault-updated') {
                for (const listener of this.vaultListeners) {
                    listener();
                }
                return;
            }
            if (frame.t === 'kv-updated') {
                for (const listener of this.kvListeners) {
                    listener();
                }
                return;
            }
            if (typeof frame.id !== 'number') {
                return;
            }
            if (this.handleHttpFrame(frame)) {
                return;
            }
            const stream = this.streams.get(frame.id);
            if (!stream) {
                return;
            }
            if (frame.t === 'msg' && typeof frame.data === 'string') {
                stream.deliver(frame.data);
                return;
            }
            if (frame.t === 'close') {
                this.streams.delete(frame.id);
                stream.fail(frame.code ?? 1006, frame.reason ?? '');
            }
        };
        socket.onclose = () => {
            clearTimeout(openTimer);
            if (this.socket !== socket) {
                return;
            }
            this.socket = null;
            if (this.acceptTimer) {
                clearTimeout(this.acceptTimer);
                this.acceptTimer = null;
            }
            if (this.beatTimer) {
                clearTimeout(this.beatTimer);
                this.beatTimer = null;
            }
            this.clearBeatTimeout();
            this.awaitingBeatSince = null;
            const closedAt = Date.now();
            this.lastDisconnectedAt = closedAt;
            this.lastFailureAt = closedAt;
            this.notConnectedSince = closedAt;
            this.endDirectoryReads();
            this.markDisconnected();
            this.log('🔁 relay hub closed');
            // Every stream died with it. Reporting that is what turns a relay restart into a
            // reconnect per machine rather than a set of sockets that look alive and deliver
            // nothing.
            this.failAllStreams(1006, 'relay hub closed');
            this.failAllHttpTransfers('relay hub closed');
            // The last directory stays. This socket going away is *this side's* interface — a
            // network change, a relay restart of the hub endpoint — and says nothing about what the
            // relay still holds; the machine's daemon is connected to the relay, not to us. Only a
            // directory frame from a connected hub replaces it, and until then the reader keeps
            // using what the relay last said while the HTTP route is still there to try.
            this.scheduleReconnect();
        };
        socket.onerror = () => {
            this.lastFailureAt = Date.now();
        };
    }

    private markDisconnected(): void {
        if (this.connected) {
            for (const listener of this.statusListeners) {
                listener(false);
            }
        }
        this.connected = false;
    }

    private failAllStreams(code: number, reason: string): void {
        for (const [id, stream] of this.streams) {
            this.streams.delete(id);
            stream.fail(code, reason);
        }
    }

    /**
     * Drop whatever socket we hold and dial again, without waiting out a frozen backoff timer.
     *
     * Local state is torn down before the old socket is closed. Waiting for its `close` event is
     * exactly the failure this avoids: a socket whose task the OS already destroyed can accept a
     * `close` call and never report back, leaving the hub disconnected with no reconnect scheduled
     * — the blue badge that never clears.
     */
    private reconnectNow(): void {
        if (this.stopped) {
            return;
        }
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
        // A fresh attempt after a resume or a network move starts from the shortest delay rather
        // than inheriting the 30s backoff an earlier failure grew while the network was gone.
        this.backoff = RECONNECT_MIN_MS;
        const socket = this.socket;
        this.socket = null;
        if (socket) {
            try { socket.close(); } catch { /* gone */ }
        }
        if (this.acceptTimer) {
            clearTimeout(this.acceptTimer);
            this.acceptTimer = null;
        }
        if (this.beatTimer) {
            clearTimeout(this.beatTimer);
            this.beatTimer = null;
        }
        this.clearBeatTimeout();
        this.awaitingBeatSince = null;
        this.lastFreshResetAt = Date.now();
        this.freshResetCount += 1;
        this.lastFailureAt = null;
        this.notConnectedSince = this.lastFreshResetAt;
        this.endDirectoryReads();
        this.markDisconnected();
        this.failAllStreams(1006, 'relay hub connection reset');
        this.failAllHttpTransfers('relay hub connection reset');
        this.connect();
    }

    /**
     * The OS reports that the network moved under this connection (Wi-Fi → cellular, or a new
     * Wi-Fi network). TCP sockets do not survive that; a fresh hub connection is cheaper and more
     * honest than probing a socket that may still accept writes locally.
     */
    networkMoved(): void {
        if (this.stopped) {
            return;
        }
        this.log('🔁 relay hub: network moved; reconnecting');
        this.reconnectNow();
    }

    /** The exact reset a background wake performs, callable from Dev Tools. */
    forceReconnectNow(reason = 'manual'): void {
        if (this.stopped) {
            return;
        }
        this.log(`🔁 relay hub: ${reason}; reconnecting`);
        this.reconnectNow();
    }

    /**
     * Re-proves the hub after the App comes back from a suspension.
     *
     * A suspended App freezes the 15s beat timer, and the socket the relay saw die is still
     * `connected` here when the App returns. Every stream through it looks alive for the same
     * reason, so without this the recovery of each machine waits for the heartbeat timeout.
     *
     * `force` is for a real suspension: the connection is rebuilt rather than trusted. A queued
     * pong from before the suspension can else arrive after the probe and clear the wait, leaving
     * the stale socket in place.
     */
    probeAfterResume(options: { force?: boolean } = {}): void {
        if (this.stopped) {
            return;
        }
        if (options.force) {
            this.reconnectNow();
            return;
        }
        const socket = this.socket;
        // A suspended app can wake with no socket, a socket the OS already killed, or a reconnect
        // timer that never fired. Sitting on "connecting" forever is worse than one fresh attempt;
        // a healthy connected socket is still probed with a ping below.
        if (!socket || !this.connected || socket.readyState !== 1) {
            this.reconnectNow();
            return;
        }
        // The directory may have moved while the App was suspended, and the nudge for it is exactly
        // the kind of frame a suspended socket does not keep. Reading it again costs a 304.
        this.requestDirectory();
        if (this.awaitingBeatSince !== null) {
            // The beat in flight was suspended with the App; its pong is not coming.
            this.reconnectNow();
            return;
        }
        if (!this.send({ t: 'ping' }) || this.socket !== socket || !this.connected) {
            if (this.socket === socket) {
                this.reconnectNow();
            }
            return;
        }
        const sentAt = Date.now();
        this.awaitingBeatSince = sentAt;
        const timer = setTimeout(() => {
            if (this.socket === socket && this.connected && this.awaitingBeatSince === sentAt) {
                this.log('🔁 relay hub did not answer the resume probe; reconnecting');
                this.reconnectNow();
            }
        }, HUB_RESUME_PROBE_MS);
        (timer as unknown as { unref?: () => void }).unref?.();
    }

    /**
     * Opens a stream to one machine. The socket it returns is not usable until the daemon answers,
     * exactly like a WebSocket, so the caller's handshake logic does not change.
     */
    stream(tag: string, path: string, probe?: string): SocketLike {
        const id = this.nextId++;
        const socket = new HubSocket(this, id, tag);
        this.streams.set(id, socket);
        if (!this.send({ t: 'open', id, tag, path })) {
            this.streams.delete(id);
            // Reported on the next tick, not now: a failure that arrives before the caller has the
            // socket in hand is a failure nobody hears, which is exactly how a socket ends up
            // waiting forever for a connection that was never made.
            void Promise.resolve().then(() => socket.fail(4502, 'relay hub is not connected'));
            return socket;
        }
        // The relay registers the stream while handling `open`, and this connection is ordered, so
        // the probe is routed to the same daemon. It may arrive before that daemon's local socket
        // has finished opening; the daemon's relay client queues frames until it has, which is why
        // this can be written without waiting for a handshake the relay never reports.
        if (probe !== undefined) {
            this.send({ t: 'msg', id, data: probe });
        }
        return socket;
    }

    forget(id: number): void {
        this.streams.delete(id);
    }

    /**
     * Unary HTTP through the one hub connection.
     *
     * The relay proxies this to the daemon's ordinary `http` frame. Keeping it on the hub means a
     * read, a handshake and the live sockets all share the same liveness and reset boundary.
     */
    async fetchHttp(tag: string, path: string, init: RequestInit = {}): Promise<Response> {
        if (!canEncodeRelayRequestBody(init.body)) {
            throw new Error('relay hub request body type is not supported');
        }
        if (!this.connected || !this.socket || this.socket.readyState !== 1) {
            throw new Error('relay hub is not connected');
        }
        const signal = init.signal;
        if (signal?.aborted) throw abortError();
        const body = await encodeRelayRequestBody(init.body);
        if (!this.connected || !this.socket || this.socket.readyState !== 1) {
            throw new Error('relay hub is not connected');
        }
        if (signal?.aborted) throw abortError();
        const id = this.nextId++;
        return await new Promise<Response>((resolve, reject) => {
            const onAbort = () => {
                const pending = this.pendingHttp.get(id);
                if (!pending) return;
                this.pendingHttp.delete(id);
                pending.cleanup();
                reject(abortError());
            };
            const cleanup = () => signal?.removeEventListener('abort', onAbort);
            const pending: PendingHttpRequest = { tag, resolve, reject, cleanup };
            this.pendingHttp.set(id, pending);
            signal?.addEventListener('abort', onAbort, { once: true });
            const sent = this.send({
                t: 'http',
                id,
                tag,
                method: init.method ?? 'GET',
                path,
                headers: headerRecord(init.headers),
                body,
            });
            if (!sent) {
                if (this.pendingHttp.delete(id)) {
                    cleanup();
                    reject(new Error('relay hub is not connected'));
                }
            }
        });
    }

    /**
     * A multiplexed streaming HTTP request (SSE) through the one hub connection.
     *
     * The returned Response carries a ReadableStream body fed by `stream-data` frames, with credit
     * returned to the relay as the consumer pulls chunks. It uses the same connection and
     * generation as the hub, so a hub reset aborts the stream with the rest of the transport.
     */
    openHttpStream(tag: string, path: string, init: RequestInit = {}): Promise<Response> {
        if (!canEncodeRelayRequestBody(init.body)) {
            return Promise.reject(new Error('relay hub request body type is not supported'));
        }
        if (!this.connected || !this.socket || this.socket.readyState !== 1) {
            return Promise.reject(new Error('relay hub is not connected'));
        }
        const signal = init.signal;
        if (signal?.aborted) return Promise.reject(abortError());
        return encodeRelayRequestBody(init.body).then((body) => {
            if (!this.connected || !this.socket || this.socket.readyState !== 1) {
                throw new Error('relay hub is not connected');
            }
            if (signal?.aborted) throw abortError();
            const id = this.nextId++;
            return new Promise<Response>((resolve, reject) => {
                let initialController: ReadableStreamDefaultController<Uint8Array> | null = null;
                let state: HubHttpStream | null = null;
                const onAbort = () => {
                    this.abortHttpStream(id, 'client aborted');
                };
                const cleanup = () => signal?.removeEventListener('abort', onAbort);
                const stream = new ReadableStream<Uint8Array>({
                    start(controller) {
                        initialController = controller;
                    },
                    pull: () => {
                        if (!state) return;
                        state.pulling = true;
                        this.drainHttpStream(state);
                    },
                    cancel: (reason) => {
                        this.abortHttpStream(id, `client cancelled:${String(reason ?? '')}`);
                    },
                }, { highWaterMark: 0 });
                state = {
                    id,
                    tag,
                    path,
                    stream,
                    controller: initialController,
                    queue: [],
                    queuedBytes: 0,
                    started: false,
                    ended: false,
                    closed: false,
                    pulling: false,
                    resolve,
                    reject,
                    cleanup,
                };
                this.httpStreams.set(id, state);
                signal?.addEventListener('abort', onAbort, { once: true });
                const sent = this.send({
                    t: 'stream-open',
                    id,
                    tag,
                    method: init.method ?? 'GET',
                    path,
                    headers: headerRecord(init.headers),
                    body,
                    credit: RELAY_HUB_STREAM_WINDOW_BYTES,
                });
                if (!sent) {
                    const current = this.httpStreams.get(id);
                    if (current) {
                        this.httpStreams.delete(id);
                        current.closed = true;
                        current.cleanup();
                        reject(new Error('relay hub is not connected'));
                    }
                }
            });
        });
    }

    private drainHttpStream(state: HubHttpStream): void {
        if (state.closed || !state.started) return;
        if (state.pulling && state.controller && state.queue.length > 0) {
            const chunk = state.queue.shift()!;
            state.queuedBytes -= chunk.byteLength;
            state.pulling = false;
            try {
                state.controller.enqueue(chunk);
            } catch {
                this.abortHttpStream(state.id, 'enqueue failed');
                return;
            }
            if (!this.send({ t: 'stream-credit', id: state.id, n: chunk.byteLength })) {
                this.abortHttpStream(state.id, 'relay hub is not connected');
                return;
            }
            if (state.ended && state.queue.length === 0) {
                this.finishHttpStream(state);
            }
            return;
        }
        if (state.ended && state.queue.length === 0) {
            this.finishHttpStream(state);
        }
    }

    private finishHttpStream(state: HubHttpStream): void {
        if (state.closed) return;
        state.closed = true;
        this.httpStreams.delete(state.id);
        state.cleanup();
        try { state.controller?.close(); } catch { /* already closed */ }
    }

    private abortHttpStream(id: number, reason: string): void {
        const state = this.httpStreams.get(id);
        if (!state || state.closed) return;
        this.httpStreams.delete(id);
        state.closed = true;
        state.cleanup();
        this.send({ t: 'stream-abort', id, reason });
        const error = abortError(`relay stream aborted: ${reason}`);
        if (!state.started) {
            state.reject(error);
        } else {
            try { state.controller?.error(error); } catch { /* already closed */ }
        }
    }

    private failAllHttpTransfers(reason: string): void {
        const error = new Error(reason);
        for (const [id, pending] of this.pendingHttp) {
            this.pendingHttp.delete(id);
            pending.cleanup();
            pending.reject(error);
        }
        for (const [id, state] of this.httpStreams) {
            this.httpStreams.delete(id);
            state.closed = true;
            state.cleanup();
            if (!state.started) {
                state.reject(error);
            } else {
                try { state.controller?.error(error); } catch { /* already closed */ }
            }
        }
    }

    send(frame: unknown): boolean {
        const socket = this.socket;
        if (!socket || socket.readyState !== 1) {
            return false;
        }
        try {
            socket.send(JSON.stringify(frame));
            return true;
        } catch {
            return false;
        }
    }

    close(): void {
        this.stopped = true;
        if (this.reconnectTimer) {
            clearTimeout(this.reconnectTimer);
            this.reconnectTimer = null;
        }
        if (this.acceptTimer) {
            clearTimeout(this.acceptTimer);
            this.acceptTimer = null;
        }
        if (this.beatTimer) {
            clearTimeout(this.beatTimer);
            this.beatTimer = null;
        }
        this.clearBeatTimeout();
        this.awaitingBeatSince = null;
        this.endDirectoryReads();
        const socket = this.socket;
        this.socket = null;
        if (socket) {
            try { socket.close(); } catch { /* gone */ }
        }
        this.markDisconnected();
        this.failAllStreams(1006, 'relay hub closed');
        this.failAllHttpTransfers('relay hub closed');
    }

    /**
     * Ask the relay, on a timer, whether this connection is still carrying anything.
     *
     * A pong that never comes ends the connection and lets the ordinary reconnect take over. Only
     * this connection is checked: a machine's liveness is the relay's to know, and asking a daemon
     * through the relay would be this App re-deriving a fact the hub already holds — and getting it
     * wrong for any daemon that cannot answer, which reads as a channel that drops every 45 seconds.
     */
    private beatLoop(): void {
        if (this.stopped) {
            return;
        }
        this.beatTimer = setTimeout(() => {
            this.beatTimer = null;
            if (!this.connected) {
                return;
            }
            if (this.awaitingBeatSince !== null && Date.now() - this.awaitingBeatSince >= HUB_BEAT_TIMEOUT_MS) {
                this.log('🔁 relay hub stopped answering; reconnecting');
                this.reconnectNow();
                return;
            }
            if (this.awaitingBeatSince === null) {
                const socket = this.socket;
                if (!socket || !this.send({ t: 'ping' }) || this.socket !== socket || !this.connected) {
                    if (this.socket === socket) {
                        this.reconnectNow();
                    }
                    return;
                }
                this.awaitingBeatSince = Date.now();
                this.armBeatTimeout(socket, this.awaitingBeatSince);
            }
            this.beatLoop();
        }, HUB_BEAT_INTERVAL_MS);
        (this.beatTimer as unknown as { unref?: () => void }).unref?.();
    }

    private armBeatTimeout(socket: WebSocket, sentAt: number): void {
        this.clearBeatTimeout();
        this.beatTimeoutTimer = setTimeout(() => {
            this.beatTimeoutTimer = null;
            if (this.socket === socket && this.connected && this.awaitingBeatSince === sentAt) {
                this.log('🔁 relay hub stopped answering; reconnecting');
                this.reconnectNow();
            }
        }, HUB_BEAT_TIMEOUT_MS);
        (this.beatTimeoutTimer as unknown as { unref?: () => void }).unref?.();
    }

    private clearBeatTimeout(): void {
        if (this.beatTimeoutTimer) {
            clearTimeout(this.beatTimeoutTimer);
            this.beatTimeoutTimer = null;
        }
    }

    /**
     * Foreground liveness watchdog, called on the same cadence as the server socket's.
     *
     * Background resume already rebuilds this connection. Weak cellular links can stall while the
     * App stays in the foreground too, and a frozen retry loop or a schedule that has decayed to
     * the 30s backoff can leave every relay-backed stream dead long after the network is usable
     * again. This is the foreground equivalent: detect a missed heartbeat or a wedged attempt and
     * do the same tear-down-and-dial (`reconnectNow`) as a background wake.
     */
    maintainConnection(): boolean {
        if (this.stopped) {
            return false;
        }
        const now = Date.now();
        if (this.connected) {
            const socket = this.socket;
            if (!socket || socket.readyState !== 1) {
                this.log('🔁 relay hub socket died without close; reconnecting');
                this.reconnectNow();
                return true;
            }
            if (this.awaitingBeatSince !== null && now - this.awaitingBeatSince >= HUB_BEAT_TIMEOUT_MS) {
                this.log('🔁 relay hub heartbeat overdue; reconnecting');
                this.reconnectNow();
                return true;
            }
            if (!this.beatTimer && this.awaitingBeatSince === null) {
                this.beatLoop();
                return true;
            }
            return false;
        }
        if (this.lastFreshResetAt !== null && now - this.lastFreshResetAt < HUB_FRESH_RESET_COOLDOWN_MS) {
            return false;
        }
        const socket = this.socket;
        const socketDead = !socket || socket.readyState === 2 || socket.readyState === 3;
        const failedSinceReset = this.lastFailureAt !== null
            && (this.lastFreshResetAt === null || this.lastFailureAt > this.lastFreshResetAt);
        const notConnectedFor = this.notConnectedSince === null ? 0 : now - this.notConnectedSince;
        const stalledAttempt = !socketDead
            && notConnectedFor >= Math.max(RELAY_HUB_OPEN_TIMEOUT_MS, RELAY_HUB_ACCEPT_TIMEOUT_MS) + 5_000;
        if ((socketDead && !this.reconnectTimer) || failedSinceReset || stalledAttempt) {
            this.log(`🔁 relay hub fresh reconnect (${failedSinceReset ? 'after failure' : stalledAttempt ? 'stalled attempt' : 'detached socket'})`);
            this.reconnectNow();
            return true;
        }
        return false;
    }

    /**
     * Asks for the current directory after a burst of nudges.
     *
     * The read itself is HTTP because the directory is state: it has one complete answer, it can be
     * revalidated with an etag, and it does not belong in the ordered connection the session
     * streams ride — a snapshot queued there delays every frame behind it.
     */
    private requestDirectory(): void {
        if (this.stopped || !this.directoryOverHttp || this.directoryRequestTimer) {
            return;
        }
        this.directoryRequestTimer = setTimeout(() => {
            this.directoryRequestTimer = null;
            void this.fetchDirectory();
        }, DIRECTORY_FETCH_DEBOUNCE_MS);
        (this.directoryRequestTimer as unknown as { unref?: () => void }).unref?.();
    }

    private async fetchDirectory(): Promise<void> {
        if (this.stopped || !this.directoryOverHttp) {
            return;
        }
        if (this.directoryFetching) {
            // A second read while one is in flight would answer with the same state; remembering
            // the nudge is enough, and the answer is fetched again once this one lands.
            this.directoryPending = true;
            return;
        }
        this.directoryFetching = true;
        try {
            const headers: Record<string, string> = this.lastEtag ? { 'if-none-match': this.lastEtag } : {};
            const response = await fetchWithTimeout(this.machinesUrl, { headers }, DIRECTORY_READ_TIMEOUT_MS);
            const etag = response.headers.get('etag');
            if (etag) {
                this.lastEtag = etag;
            }
            if (response.status === 304) {
                // The version this client holds is still current: nothing to apply.
                this.directoryReadOk();
                return;
            }
            if (!response.ok) {
                throw new Error(`the relay answered ${response.status}`);
            }
            const body = await response.json() as { machines?: HubMachine[] };
            if (Array.isArray(body.machines)) {
                this.setMachines(body.machines);
            }
            this.directoryReadOk();
        } catch (error) {
            if (this.stopped) {
                return;
            }
            // Keep the copy this client has: a failed read says nothing about what the relay holds,
            // and the last answer is still the best available. Retried, because this directory is
            // what decides which channel a session is read from.
            this.log(`🔁 relay directory read failed: ${String(error)}`);
            this.scheduleDirectoryRetry();
        } finally {
            this.directoryFetching = false;
            if (this.directoryPending) {
                this.directoryPending = false;
                this.requestDirectory();
            }
        }
    }

    private scheduleDirectoryRetry(): void {
        if (this.stopped || !this.directoryOverHttp || this.directoryRetryTimer) {
            return;
        }
        const delay = this.directoryBackoff;
        this.directoryBackoff = Math.min(this.directoryBackoff * 2, DIRECTORY_RETRY_MAX_MS);
        this.directoryRetryTimer = setTimeout(() => {
            this.directoryRetryTimer = null;
            void this.fetchDirectory();
        }, delay);
        (this.directoryRetryTimer as unknown as { unref?: () => void }).unref?.();
    }

    private directoryReadOk(): void {
        this.directoryBackoff = RECONNECT_MIN_MS;
        if (this.directoryRetryTimer) {
            clearTimeout(this.directoryRetryTimer);
            this.directoryRetryTimer = null;
        }
    }

    /** A connection ended: its directory mode and any read it scheduled do not outlive it. */
    private endDirectoryReads(): void {
        if (this.directoryRequestTimer) {
            clearTimeout(this.directoryRequestTimer);
            this.directoryRequestTimer = null;
        }
        if (this.directoryRetryTimer) {
            clearTimeout(this.directoryRetryTimer);
            this.directoryRetryTimer = null;
        }
        this.directoryOverHttp = false;
    }

    private setMachines(machines: HubMachine[]): void {
        this.known = machines;
        // A stream to a machine the relay no longer holds is dead: the relay is the one that knows,
        // so this is where that is acted on rather than waited for.
        const held = new Set(machines.map((machine) => machine.tag));
        for (const [id, stream] of this.streams) {
            if (!held.has(stream.tag)) {
                this.streams.delete(id);
                stream.fail(4502, 'machine is offline');
            }
        }
        for (const [id, pending] of this.pendingHttp) {
            if (!held.has(pending.tag)) {
                this.pendingHttp.delete(id);
                pending.cleanup();
                pending.reject(new Error('machine is offline'));
            }
        }
        for (const [id, state] of this.httpStreams) {
            if (!held.has(state.tag)) {
                this.abortHttpStream(id, 'machine is offline');
            }
        }
        for (const listener of this.listeners) {
            listener(machines);
        }
    }

    private handleHttpFrame(frame: RelayFrame): boolean {
        if (frame.t === 'http-res' && typeof frame.id === 'number') {
            const pending = this.pendingHttp.get(frame.id);
            if (!pending) return true;
            this.pendingHttp.delete(frame.id);
            pending.cleanup();
            pending.resolve(responseFromRelayFrame(frame));
            return true;
        }
        if (frame.t === 'http-res-head' && typeof frame.id === 'number') {
            const pending = this.pendingHttp.get(frame.id);
            if (!pending) return true;
            const status = typeof frame.status === 'number' && frame.status >= 200 && frame.status <= 599
                ? frame.status
                : 502;
            pending.chunkHead = {
                status,
                headers: responseHeaders(frame.headers),
                chunks: [],
                total: 0,
            };
            return true;
        }
        if (frame.t === 'http-res-chunk' && typeof frame.id === 'number') {
            const pending = this.pendingHttp.get(frame.id);
            if (!pending?.chunkHead || typeof frame.d !== 'string' || frame.d.length === 0) {
                return true;
            }
            const bytes = decodeBase64(frame.d);
            if (bytes.byteLength === 0) return true;
            pending.chunkHead.chunks.push(bytes);
            pending.chunkHead.total += bytes.byteLength;
            // Credit as soon as the chunk is in hand; the relay's window is about how much is on
            // the wire ahead of control frames, not how long this response sits in memory.
            this.send({ t: 'http-credit', id: frame.id, n: bytes.byteLength });
            return true;
        }
        if (frame.t === 'http-res-end' && typeof frame.id === 'number') {
            const pending = this.pendingHttp.get(frame.id);
            if (!pending?.chunkHead) return true;
            const head = pending.chunkHead;
            const body = new Uint8Array(head.total);
            let offset = 0;
            for (const chunk of head.chunks) {
                body.set(chunk, offset);
                offset += chunk.byteLength;
            }
            this.pendingHttp.delete(frame.id);
            pending.cleanup();
            pending.resolve(responseFromBytes(head.status, head.headers, body));
            return true;
        }
        if (frame.t === 'stream-head' && typeof frame.id === 'number') {
            const state = this.httpStreams.get(frame.id);
            if (!state || state.closed) return true;
            const status = typeof frame.status === 'number' && frame.status >= 200 && frame.status <= 599
                ? frame.status
                : 502;
            const headers = responseHeaders(frame.headers);
            state.started = true;
            if (status === 204 || status === 205 || status === 304) {
                state.closed = true;
                this.httpStreams.delete(frame.id);
                state.cleanup();
                state.resolve(new Response(null, { status, headers }));
                return true;
            }
            state.resolve(streamingResponse(status, headers, state.stream));
            return true;
        }
        if (frame.t === 'stream-data' && typeof frame.id === 'number') {
            const state = this.httpStreams.get(frame.id);
            if (!state || state.closed || state.ended || typeof frame.d !== 'string' || frame.d.length === 0) {
                return true;
            }
            const bytes = decodeBase64(frame.d);
            if (bytes.byteLength === 0) return true;
            if (state.queuedBytes + bytes.byteLength > RELAY_HUB_STREAM_MAX_QUEUE_BYTES) {
                this.abortHttpStream(frame.id, 'flow-control violation');
                return true;
            }
            state.queue.push(bytes);
            state.queuedBytes += bytes.byteLength;
            this.drainHttpStream(state);
            return true;
        }
        if (frame.t === 'stream-end' && typeof frame.id === 'number') {
            const state = this.httpStreams.get(frame.id);
            if (!state || state.closed) return true;
            if (!state.started) {
                this.httpStreams.delete(frame.id);
                state.closed = true;
                state.cleanup();
                state.reject(new Error('relay stream ended before headers'));
                return true;
            }
            state.ended = true;
            this.drainHttpStream(state);
            return true;
        }
        if (frame.t === 'stream-error' && typeof frame.id === 'number') {
            const state = this.httpStreams.get(frame.id);
            if (!state || state.closed) return true;
            this.httpStreams.delete(frame.id);
            state.closed = true;
            state.cleanup();
            if (!state.started) {
                if (typeof frame.status === 'number') {
                    state.resolve(responseFromRelayFrame(frame));
                } else {
                    state.reject(new Error(frame.message ?? 'relay stream failed'));
                }
            } else {
                try {
                    state.controller?.error(new Error(frame.message ?? 'relay stream failed'));
                } catch { /* already closed */ }
            }
            return true;
        }
        return false;
    }

    private scheduleReconnect(): void {
        if (this.stopped || this.reconnectTimer) {
            return;
        }
        const delay = this.backoff;
        this.backoff = Math.min(this.backoff * 2, RECONNECT_MAX_MS);
        this.reconnectAttempts += 1;
        this.lastReconnectAttemptAt = Date.now();
        this.reconnectTimer = setTimeout(() => {
            this.reconnectTimer = null;
            this.connect();
        }, delay);
        (this.reconnectTimer as unknown as { unref?: () => void }).unref?.();
    }
}
