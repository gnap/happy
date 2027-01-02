/**
 * A relay for the daemon's LAN API, addressed two ways.
 *
 * A daemon dials out to `/daemon` and proves ownership of a tag (the hash of an ed25519 public key
 * derived from its machine key). From there:
 *
 * - `/r/<tag>/<lan path>` — one connection per tag, which is how an App reaches one machine. This
 *   is the original shape and is kept exactly as it was.
 * - `/client` — **one** connection for the whole App, which addresses any machine on it with
 *   `{t:'open', tag, path}` and asks for the directory with `{t:'machines'}`. This is the shape the
 *   App wants: the relay is a hub over machines and their sessions, the way the server is, so the
 *   App does not have to hold a connection per machine, probe each one to find out whether it is
 *   up, or derive per-machine addresses.
 *
 * The relay still stores nothing durable and never holds a credential: the LAN protocol's own HMAC
 * challenge-response decides access, session content is ciphertext end to end, and what it caches is
 * only what the daemons themselves publish as a directory (session ids, their summary lines, and the
 * addresses each machine says it can be reached at — the same things the daemon's own LAN API
 * already returns through this relay).
 *
 * The addresses belong here because the relay is the one party still holding them when the server is
 * gone, which is the situation the relay exists for: an App that cannot read the server's copy of a
 * machine's metadata can still learn where that machine is on the LAN and go straight to it.
 */
import nacl from 'tweetnacl';
import { createHash, randomBytes } from 'node:crypto';
import { mkdirSync, writeFileSync } from 'node:fs';
import { connect as connectTcp, type Socket as TcpSocket } from 'node:net';
import { parseSocks5Url, socks5Connect, type Socks5Endpoint } from './socks5';
import { routesReadMessage, verifyRoutesReadProof } from './routes';
import { isVaultEnvelope, VaultStore, VAULT_ID_RE, vaultIdOf, verifyVaultProof, verifyVaultReadProof } from './vault';
import { isKvEnvelope, KvStore, KV_KEY_RE, KV_VAULT_RE, verifyKvProof, verifyKvReadProof } from './kv';
import {
    AccountAuthStore,
    ACCOUNT_AUTH_DOC_ID_RE,
    ACCOUNT_AUTH_VAULT_RE,
    accountAuthReadMessage,
    isAccountAuthEnvelope,
    isAccountAuthNamespace,
    verifyAccountAuthProof,
    verifyAccountAuthReadProof,
    type AccountAuthNamespace,
    type AccountAuthProof,
} from './accountAuth';
import {
    REFRESH_ID_RE,
    RefreshLeaseStore,
    USAGE_REFRESH_LEASE_TTL_MS,
    refreshLeaseAcquireMessage,
    refreshLeaseReleaseMessage,
    verifyRefreshLeaseProof,
    type RefreshLeaseProvider,
} from './refreshLease';

export const REGISTER_CONTEXT = 'happy-relay-v1.register.';

export type RelayOptions = {
    port: number;
    hostname?: string;
    tls?: { certFile: string; keyFile: string };
    /** Max request/response body in bytes. */
    maxBodyBytes?: number;
    /**
     * Max WebSocket frame in bytes. Separate from the body limit because the two carry different
     * things: a request body is one message the App chose to send, while a frame may be a page of a
     * session's log, which the daemon sizes. Bun closes the whole connection when a frame exceeds
     * it, so this must stay comfortably above the daemon's page size.
     */
    maxFrameBytes?: number;
    httpTimeoutMs?: number;
    /** Requests per IP per minute on the public side. */
    ratePerMinute?: number;
    /**
     * Named egress routes: `name -> socks5://…`. A daemon can ask for `eg-open {route, host, port}`
     * instead of naming the hop itself, so the hop's address and credentials stay on this relay and
     * never reach a machine. Absent or empty means the relay only dials targets the daemon names.
     */
    routes?: Record<string, string | null>;
    /**
     * Durable directory for the versioned profile vault. Omitted means process-local storage,
     * which is only useful in tests; production passes a directory so the version cannot reset
     * across a relay restart.
     */
    vaultDir?: string;
    /**
     * Durable directory for the account-scoped encrypted KV store. Omitted means process-local
     * storage (tests only); production passes a directory so versions survive relay restarts.
     */
    kvDir?: string;
    /**
     * Durable directory for account-scoped provider login documents (Codex, Antigravity).
     * Omitted means process-local storage (tests only).
     */
    accountAuthDir?: string;
    /**
     * Transitional rollout switch: accept unsigned vault reads alongside signed ones.
     * Defaults to false (strict); set only while older vault-aware clients are still rolling out.
     */
    allowUnsignedVaultReads?: boolean;
    /** How long an App holds a provider refresh lease before another App may take over. */
    refreshLeaseTtlMs?: number;
};

export type RelayHandle = { port: number; stop: () => void; daemonCount: () => number };

/**
 * One streamable HTTP response forwarded over the relay's independent AgentWire path.
 *
 * The streaming route is deliberately separate from the full-request/response `http` frame used
 * by `/r/<tag>/lan/...`: an SSE response stays open for minutes, cannot be buffered into one
 * base64 body, and needs its own abort and credit window. Legacy routes never touch this type.
 */
type PendingStream = {
    /** Present for `/r/<tag>` streaming responses; hub streaming writes frames instead. */
    body?: ReadableStream<Uint8Array>;
    controller?: ReadableStreamDefaultController<Uint8Array> | null;
    queue: Uint8Array[];
    queuedBytes: number;
    started: boolean;
    ended: boolean;
    closed: boolean;
};

/**
 * A large unary HTTP response being chunked to one hub client.
 *
 * Unary responses used to be sent as one base64 `http-res` frame. On a slow link that queued the
 * whole payload — often several megabytes of `/lan/sessions` — in front of the hub's own `pong`
 * and subsequent `/send` frames. Chunking with a bounded outstanding window lets the client pull
 * the body in pieces while control frames go out between them.
 */
type PendingHubHttpChunks = {
    status: number;
    headers: Record<string, unknown>;
    body: Buffer;
    offset: number;
    outstanding: number;
};

/** An HTTP request awaiting its answer. One of the two consumers owns the reply. */
type Pending = {
    timer: ReturnType<typeof setTimeout>;
    /** The `/r/<tag>/…` path answers by resolving the fetch with a Response. */
    resolve?: (res: Response) => void;
    /**
     * The hub path answers with frames on the client connection.
     *
     * `credit` is present for streaming responses: how many more bytes relay may send to this
     * client before it returns credit. A unary `http` request leaves it undefined.
     */
    hub?: { client: any; clientId: number; credit?: number; onClosed?: () => void };
    /** Streaming responses keep their body open until the daemon ends it. */
    stream?: PendingStream;
    /** What was asked, so the answer can be reported without the caller having to log anything. */
    request?: { tag: string; method: string; path: string; ip?: string; clientVersion?: string };
};

/**
 * One line per read of a session's own routes, written when the daemon answers.
 *
 * The App's reads leave no trace anywhere an operator can see: they travel a socket to the machine
 * and the answer comes back the same way. When a screen that reads from a session is empty, the
 * question is always the same — did the request go out, and what did the machine say — and this is
 * the only place the whole exchange is visible. Session routes and a preview's own documents, and
 * never the body itself: a listing's file count is enough to tell an empty directory from an
 * unanswered request.
 */
function clientVersionFromHeaders(headers: unknown): string | undefined {
    if (headers instanceof Headers) return headers.get('x-happy-client-version') ?? undefined;
    if (headers && typeof headers === 'object') {
        const value = (headers as Record<string, unknown>)['x-happy-client-version'];
        return typeof value === 'string' && value.length > 0 ? value : undefined;
    }
    return undefined;
}

function logSessionRead(request: Pending['request'], status: number, bodyBase64: string | null): void {
    if (!request || !request.path.startsWith('/lan/')) return;
    const body = bodyBase64 ? Buffer.from(bodyBase64, 'base64') : null;
    const bytes = body?.length ?? 0;
    // A preview's document URL is its credential; the log gets the shape of the path, not the token.
    const shownPath = request.path.split('?')[0].replace(/^(\/lan\/preview\/)[^/]+/, '$1<token>');
    let detail = '';
    if (body && status === 200 && request.path.includes('/listing')) {
        const sessionId = request.path.split('/lan/sessions/')[1]?.split('/')[0] ?? 'session';
        try {
            const parsed = JSON.parse(body.toString('utf8')) as {
                files?: unknown; gitRepo?: unknown; gitStatus?: unknown; gitDiff?: unknown; filesTruncated?: unknown;
            };
            const files = typeof parsed.files === 'string' ? parsed.files.split('\n').filter(Boolean).length : -1;
            const gitStatus = typeof parsed.gitStatus === 'string' ? parsed.gitStatus : '';
            const gitDiff = typeof parsed.gitDiff === 'string' ? parsed.gitDiff : '';
            detail = ` files=${files} fileBytes=${typeof parsed.files === 'string' ? parsed.files.length : -1}`
                + ` statusBytes=${gitStatus.length} diffBytes=${gitDiff.length}`
                + ` repo=${parsed.gitRepo === true} truncated=${parsed.filesTruncated === true}`
                // The paths in `git status` name the working tree the daemon actually answered for.
                + ` tree=${gitStatus.replace(/\n/g, ' | ').slice(0, 300)}`;
            mkdirSync('/tmp/relay-listings', { recursive: true });
            writeFileSync(`/tmp/relay-listings/${sessionId}.json`, body);
        } catch {
            // Not the listing's JSON — the status and size still say what happened.
        }
    }
    const rosterClient = request.path.split('?')[0] === '/lan/sessions'
        ? ` ip=${request.ip ?? '?'}${request.clientVersion ? ` v=${request.clientVersion}` : ''}`
        : '';
    console.log(`[read] ${request.tag.slice(0, 8)} ${request.method} ${shownPath} -> ${status} ${bytes}B${detail}${rosterClient}`);
}

/**
 * What the directory says about one session.
 *
 * Deliberately not the daemon's whole summary. A client asks the directory for two facts — that a
 * session exists on this machine, and whether it is running — and everything larger (the encrypted
 * metadata and agent state) is what a read pulls over the session's own channel. Carrying those
 * here bought nothing and cost a megabyte per broadcast, sent to every connected App each time any
 * daemon's list moved: frames that large delay whatever is queued behind them on the same
 * connection, including the first frame of a stream being opened. The relay is also not the place
 * to hold a copy of state it never uses.
 */
type DirectorySession = {
    happySessionId?: string;
    /** The CLI's own tag, for a session the server has not named yet. */
    tag?: string;
    /**
     * The lineage's public name, minted by the CLI per tag.
     *
     * Relayed as an opaque string, like the phase: it lets an App keep one conversation's row
     * together across a server id change, and a deletion recorded against it mean the lineage
     * rather than one id. An older daemon sends none, which is simply a row the reader keys the
     * older way.
     */
    sessionUid?: string;
    isAlive: boolean;
    /** Which machine the row is about: this one, or the daemon's import of the server's record. */
    origin?: 'daemon' | 'server';
    /**
     * When the owning daemon began restarting this session, if it is mid-restart right now.
     *
     * A restart reads as `isAlive: false` in the directory, and without this field the reader
     * cannot tell a restart from a crash — so it draws the session offline for the duration
     * instead of saying it is coming back.
     */
    restartingSince?: number;
    /**
     * The machine's projection of the session: what phase it is in, at which spec revision.
     *
     * Relayed as-is, like the rest of the row. The relay does not interpret a phase — a newer
     * daemon may name one this build has not heard of, and the App is the party that draws it.
     */
    phase?: string;
    generation?: number;
    observedGeneration?: number;
    // `observedAt` from a daemon is deliberately not carried: it advances with heartbeats and
    // with `now` for unknown rows, so it would change the directory etag without changing any
    // fact a client can act on. Readers get the timestamp from a roster or live update.
    reason?: string;
    /**
     * What the owning machine wants the row to be, when it has stated a want.
     *
     * Relayed like the phase: the relay does not decide what a lifecycle means, and a value this
     * build has not heard of is passed through for the App to draw or ignore.
     */
    desiredLifecycle?: string;
    /**
     * A want the machine's facts do not reflect yet. `blocked: true` is the machine saying it has
     * stopped trying; a directory reader should draw the row as stuck rather than as working.
     */
    divergence?: {
        desired: string;
        generation: number;
        reason: string;
        since: number;
        attempts?: number;
        blocked?: boolean;
    };
    /** Whether the session needs the user's desktop session, and whether one is available now. */
    desktop?: { required: boolean; available: boolean };
};

/**
 * Narrows one published summary to a directory row, dropping anything unaddressable.
 *
 * A row without either name cannot be asked for by a client, so there is nothing it would add.
 */
/**
 * One divergence as relayed: the fields with the types they must have, and nothing else.
 *
 * A row is republished to every App, so a malformed object is dropped rather than passed through
 * as untyped JSON. The optional fields are only copied when they are the type they claim; a
 * `blocked` that is the string `"false"` is not a verdict anyone should render.
 */
function divergence(entry: unknown): DirectorySession['divergence'] {
    if (!entry || typeof entry !== 'object') return undefined;
    const value = entry as {
        desired?: unknown; generation?: unknown; reason?: unknown; since?: unknown;
        attempts?: unknown; blocked?: unknown;
    };
    if (typeof value.desired !== 'string' || typeof value.reason !== 'string') return undefined;
    if (typeof value.generation !== 'number' || !Number.isFinite(value.generation)) return undefined;
    if (typeof value.since !== 'number' || !Number.isFinite(value.since)) return undefined;
    const row: NonNullable<DirectorySession['divergence']> = {
        desired: value.desired,
        generation: value.generation,
        reason: value.reason,
        since: value.since,
    };
    if (typeof value.attempts === 'number' && Number.isFinite(value.attempts)) row.attempts = value.attempts;
    if (typeof value.blocked === 'boolean') row.blocked = value.blocked;
    return row;
}

function desktopState(entry: unknown): DirectorySession['desktop'] {
    if (!entry || typeof entry !== 'object') return undefined;
    const value = entry as { required?: unknown; available?: unknown };
    if (typeof value.required !== 'boolean' || typeof value.available !== 'boolean') return undefined;
    return { required: value.required, available: value.available };
}

function directorySession(entry: unknown): DirectorySession | null {
    if (!entry || typeof entry !== 'object') return null;
    const session = entry as { happySessionId?: unknown; tag?: unknown; sessionUid?: unknown; isAlive?: unknown; origin?: unknown; restartingSince?: unknown; phase?: unknown; generation?: unknown; observedGeneration?: unknown; reason?: unknown; desiredLifecycle?: unknown; divergence?: unknown; desktop?: unknown };
    const row: DirectorySession = { isAlive: session.isAlive === true };
    if (typeof session.happySessionId === 'string') row.happySessionId = session.happySessionId;
    if (typeof session.tag === 'string') row.tag = session.tag;
    if (typeof session.sessionUid === 'string') row.sessionUid = session.sessionUid;
    if (row.happySessionId === undefined && row.tag === undefined) return null;
    if (session.origin === 'daemon' || session.origin === 'server') row.origin = session.origin;
    if (typeof session.restartingSince === 'number') row.restartingSince = session.restartingSince;
    if (typeof session.phase === 'string') row.phase = session.phase;
    for (const key of ['generation', 'observedGeneration'] as const) {
        const value = session[key];
        if (typeof value === 'number' && Number.isFinite(value)) row[key] = value;
    }
    if (typeof session.reason === 'string') row.reason = session.reason;
    if (typeof session.desiredLifecycle === 'string') row.desiredLifecycle = session.desiredLifecycle;
    const narrowed = divergence(session.divergence);
    if (narrowed !== undefined) row.divergence = narrowed;
    const desktop = desktopState(session.desktop);
    if (desktop !== undefined) row.desktop = desktop;
    return row;
}

/**
 * One raw TCP pipe a daemon opened through this relay.
 *
 * The relay accepts these only because the daemon is authenticated: it does not parse the bytes
 * and does not decide what may be reached. What it does own is the resource: the socket is closed
 * when the daemon goes away, when it is idle, and when the daemon asks.
 *
 * Flow control is credit-based in both directions. A window is granted when the stream opens and
 * replenished as bytes are consumed, so a fast producer cannot grow an unbounded queue on the
 * other side of a slow consumer — the relay's WebSocket is shared with every session and directory
 * frame, and one stream filling it would delay all of them.
 */
type Egress = {
    /** The daemon's id for this pipe, echoed on every frame about it. */
    id: number;
    /** The named route this pipe left through, when the daemon named one. Never an address. */
    route?: string;
    /** What the daemon asked for, for logs. */
    target: string;
    socket: TcpSocket;
    /** How many more bytes this relay may send toward the daemon. */
    credit: number;
    /** Bytes read from the target but held back by the credit window. */
    pending: Buffer[];
    /** target → daemon */
    received: number;
    /** daemon → target */
    sent: number;
    openedAt: number;
    opened: boolean;
    closed: boolean;
};

type DaemonLane = 'control' | 'egress';

/** The map key for one lane of a machine; the control lane keeps the bare tag. */
function daemonKey(tag: string, lane: DaemonLane, slot = 0): string {
    return lane === 'egress' ? `${tag}:egress:${slot}` : tag;
}

/**
 * How many egress connections one machine may hold.
 *
 * A pool, not a single pipe: the data plane's head-of-line problem is solved by giving concurrent
 * streams independent sockets. The bound is this relay's resource: every connection is a socket
 * and a handshake, and a machine asking for more than this is misconfigured rather than busy.
 */
const EGRESS_POOL_MAX = 8;

type Daemon = {
    tag: string;
    /**
     * Which of the machine's two connections this is.
     *
     * The directory, the App's HTTP and websocket routes and the egress pipes used to share one
     * socket, and that is a queue with one head: a model request's context upload could sit in
     * front of another stream's open for tens of seconds on a slow link. Splitting them keeps the
     * control plane answerable while the data plane is busy. A daemon that predates the split
     * registers without a lane, and its single connection is the control lane exactly as before.
     */
    lane: DaemonLane;
    ws: any;
    pending: Map<number, Pending>;
    /** Proxied sockets opened through `/r/<tag>/…`, keyed by the id this relay handed the daemon. */
    clients: Map<number, any>;
    /** Streams opened through `/hub`, keyed the same way, each remembering which client wants it. */
    hub: Map<number, { client: any; clientId: number }>;
    /**
     * Where this daemon last said it can be reached, for the directory.
     *
     * Stored as it arrived and never decoded, like the session summary beside it: the relay is a
     * pipe, and the shape of an address is the daemon's business. What it buys is the case the
     * relay exists for — an App whose server is unreachable can still learn where the machine is
     * on the LAN, and connect to it directly.
     */
    reachable: unknown | null;
    /** Daemon vault public key + machine-key HMAC proof, verified by Apps before wrapping keys. */
    vaultKey: { publicKey: string; proof: string } | null;
    /** Additive feature names the daemon advertised at registration (e.g. agentwire-sse). */
    capabilities: string[];
    /**
     * The session roster this daemon last published, narrowed to what the directory is for.
     *
     * The daemon publishes whole summaries — metadata and agent state included, because the same
     * list serves a LAN reader that opens a session's name from it. The directory serves a
     * different question: *which* sessions this machine holds and whether they are running. Keeping
     * the blobs here made the directory a megabyte and every hub client paid for it on each
     * republish, which is how a stream's first frame ended up queued behind them. See
     * `directorySession`.
     */
    sessions: DirectorySession[];

    /**
     * Egress pipes, keyed by the id the daemon chose. Separate from the ids this relay hands out
     * for HTTP and websocket routes: those name things on this side, these name things on the
     * daemon's, and mixing the two would let either side talk about the wrong object.
     */
    egress: Map<number, Egress>;

    nextId: number;
};

type SocketData =
    | { kind: 'daemon'; nonce: string; tag: string | null; lane?: DaemonLane; slot?: number }
    | { kind: 'client'; tag: string; id: number; path: string; ip: string }
    | {
          kind: 'hub';
          ip: string;
          /** Every websocket stream this client has open, by the id *it* chose: where its frames go. */
          streams: Map<number, { tag: string; daemonId: number }>;
          /** Every multiplexed HTTP stream this client has open (SSE over the hub connection). */
          httpStreams: Map<number, { tag: string; daemonId: number }>;
          /**
           * This client reads the directory over HTTP; the hub only tells it when that changed.
           *
           * A client says so by connecting to `/client?dir=http`. Older clients do not, and keep
           * receiving the directory as a frame — the hub is one connection for both shapes, and a
           * client that cannot ask must not be handed a protocol it does not speak.
           */
          directory?: 'http';
          /**
           * This client asked for chunked large HTTP responses (`/client?http=chunked`) and can
           * return `http-credit` as it consumes them.
           */
          httpChunked?: boolean;
          /** Large unary responses in flight to this client, keyed by its request id. */
          httpChunks?: Map<number, PendingHubHttpChunks>;
      };

export function tagOfPublicKey(pub: Uint8Array): string {
    return createHash('sha256').update(pub).digest('hex').slice(0, 32);
}

const TAG_RE = /^[0-9a-f]{32}$/;
/**
 * How long to gather a burst of per-machine republishes into one directory frame.
 *
 * The daemons' publish timers are independent, so several land together; 50ms is below anything a
 * reader could read as stale and above the burst. It is not a rate limit — an unchanged directory
 * is not sent at all, and a real change still goes out on the first tick after it happens.
 */
const DIRECTORY_BROADCAST_DELAY_MS = 50;
const HOP_HEADERS = new Set(['host', 'connection', 'content-length', 'transfer-encoding', 'upgrade', 'keep-alive']);
const RELAY_FEATURES = ['agentwire-sse', 'agent-api-sse'] as const;
/** What the hub `/client` connection itself can carry; advertised in its `ok` frame. */
const HUB_FEATURES = ['hub-http', 'hub-http-stream', 'hub-http-chunked'] as const;
/** Above this size a hub HTTP response is chunked for clients that negotiated chunking. */
const HUB_HTTP_CHUNK_THRESHOLD_BYTES = 64 * 1024;
/** Raw bytes carried by one chunk frame (base64 grows this by about a third on the wire). */
const HUB_HTTP_CHUNK_BYTES = 16 * 1024;
/** Uncredited bytes relay may have in flight to one client before it waits for `http-credit`. */
const HUB_HTTP_CHUNK_WINDOW_BYTES = 64 * 1024;

/** The Happy Harness-only path namespace; legacy `/lan/...` forwarding is untouched. */
const AGENTWIRE_PATH_PREFIX = '/agentwire/';
/** Official Happy Harness Agent API event stream path. */
const AGENT_API_STREAM_PATH = '/v0/events/stream';
type AgentStreamKind = 'agentwire' | 'agent-api';
/** Flow-control window for one streamed response; the daemon stops sending past this credit. */
const AGENTWIRE_STREAM_WINDOW_BYTES = 256 * 1024;
const AGENTWIRE_STREAM_MAX_CHUNK_BYTES = 128 * 1024;
const AGENTWIRE_MAX_STREAMS_PER_DAEMON = 32;

function agentStreamKind(path: string): AgentStreamKind | null {
    const pathname = path.split('?')[0];
    if (pathname === '/agentwire' || pathname.startsWith(AGENTWIRE_PATH_PREFIX)) return 'agentwire';
    if (pathname === AGENT_API_STREAM_PATH) return 'agent-api';
    return null;
}

function agentStreamFeature(kind: AgentStreamKind): typeof RELAY_FEATURES[number] {
    return kind === 'agentwire' ? 'agentwire-sse' : 'agent-api-sse';
}

/**
 * Limits for the raw pipes a daemon can open through this relay.
 *
 * A daemon is trusted to choose the destination — it is the machine's own daemon, and its operator
 * chose to point it there. What is not trusted is volume: a leaked key must not turn the relay into
 * a high-concurrency dialer, and a pipe that never carries anything is a socket someone forgot.
 * The window matches the daemon's own constant; see `egressStream.ts` there.
 */
const EGRESS_MAX_STREAMS_PER_DAEMON = 32;
const EGRESS_CONNECT_TIMEOUT_MS = 10_000;
const EGRESS_IDLE_TIMEOUT_MS = 120_000;
const EGRESS_CHUNK_BYTES = 32 * 1024;
const EGRESS_WINDOW_BYTES = 512 * 1024;
/** A credit frame is a promise to send; anything larger is a mistake or a probe. */
const EGRESS_MAX_CREDIT = 4 * 1024 * 1024;

export function startRelay(options: RelayOptions): RelayHandle {
    const maxBody = options.maxBodyBytes ?? 4 * 1024 * 1024;
    const maxFrame = options.maxFrameBytes ?? 8 * 1024 * 1024;
    const httpTimeout = options.httpTimeoutMs ?? 15_000;
    const rate = options.ratePerMinute ?? 600;
    const daemons = new Map<string, Daemon>();
    const vaults = new VaultStore(options.vaultDir);
    const kvs = new KvStore(options.kvDir);
    const accountAuthDocs = new AccountAuthStore(options.accountAuthDir);
    const refreshLeases = new RefreshLeaseStore(options.refreshLeaseTtlMs);

    const isRegisteredDaemonTag = (tag: string): boolean => {
        for (const daemon of daemons.values()) {
            if (daemon.tag === tag) return true;
        }
        return false;
    };

    /** Verify `x-happy-daemon-pub/at/sig` over `message` for a currently registered daemon. */
    const verifyDaemonRequest = (req: Request, message: string, now: number): string | null => {
        const daemonPub = req.headers.get('x-happy-daemon-pub');
        const daemonAt = Number(req.headers.get('x-happy-daemon-at'));
        const daemonSig = req.headers.get('x-happy-daemon-sig');
        if (!daemonPub || !daemonSig || !Number.isFinite(daemonAt)) return null;
        try {
            const pub = Buffer.from(daemonPub, 'base64');
            const tag = tagOfPublicKey(pub);
            if (!isRegisteredDaemonTag(tag)) return null;
            const ok = nacl.sign.detached.verify(
                new TextEncoder().encode(message),
                Buffer.from(daemonSig, 'base64'),
                pub,
            );
            if (!ok || Math.abs(now - daemonAt) > 60_000) return null;
            return tag;
        } catch {
            return null;
        }
    };
    /**
     * Route name -> hop. Parsed once at startup: a route that cannot be parsed is refused here,
     * loudly, rather than turning every request through it into a runtime failure.
     */
    const routes = new Map<string, Socks5Endpoint | null>();
    for (const [name, raw] of Object.entries(options.routes ?? {})) {
        // A route with no hop: the relay dials the target itself, which is the relay's own way out.
        // Named, because a profile chooses it exactly like the others.
        if (raw === null || raw.trim() === '') {
            routes.set(name, null);
            continue;
        }
        const endpoint = parseSocks5Url(raw);
        if (!endpoint) {
            console.error(`[relay] ignoring route "${name}": neither empty nor a socks5:// URL`);
            continue;
        }
        routes.set(name, endpoint);
    }
    /** Hub connections, so the directory can be pushed the moment a machine comes or goes. */
    const hubClients = new Set<any>();
    /** The directory frame last pushed to hub clients, so a no-op republish sends nothing. */
    let lastDirectoryFrame: string | null = null;
    /** The one coalesced broadcast waiting to go out, if any. */
    let directoryBroadcastTimer: ReturnType<typeof setTimeout> | null = null;
    const hits = new Map<string, { count: number; reset: number }>();

    const limited = (ip: string): boolean => {
        const now = Date.now();
        const entry = hits.get(ip);
        if (!entry || entry.reset < now) {
            hits.set(ip, { count: 1, reset: now + 60_000 });
            return false;
        }
        entry.count += 1;
        return entry.count > rate;
    };
    const sweep = setInterval(() => {
        const now = Date.now();
        for (const [ip, e] of hits) {
            if (e.reset < now) hits.delete(ip);
        }
    }, 60_000);
    sweep.unref?.();

    /**
     * The headers a browser needs to be allowed to make the request at all. On every response. The
     * proof headers are here because an account-signed request is a browser POST carrying them, and
     * a preflight that does not name them is a refusal the daemon never sees — the caller reads it
     * as a machine that will not answer, and the action falls to a channel that cannot carry it.
     *
     * `x-happy-client-version` rides every LAN request for observation only, and the relay answers
     * the preflight itself: omitting it here fails the whole relayed channel on desktop even when
     * the daemon behind it would allow the header. A header that is never required must still be
     * allowed. `if-none-match` is the directory revalidation: the App sends it once it holds an
     * etag, and a preflight that does not name it turns every revalidation into `Load failed` —
     * the client then runs on a directory it can never refresh.
     */
    const CORS = {
        'access-control-allow-origin': '*',
        'access-control-allow-headers':
            'authorization,content-type,last-event-id,x-happy-client-version,x-happy-proof-nonce,x-happy-proof-at,x-happy-proof-signature,'
            + 'x-happy-account-pub,x-happy-account-at,x-happy-account-sig,x-happy-daemon-pub,x-happy-daemon-at,x-happy-daemon-sig,'
            + 'if-none-match',
        'access-control-allow-methods': 'GET,POST,PUT,DELETE,OPTIONS',
        'access-control-expose-headers': 'etag',
        'access-control-max-age': '600',
    };

    const json = (status: number, body: unknown) =>
        new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json', ...CORS } });

    const forwardedRequestHeaders = (req: Request): Record<string, string> => {
        const headers: Record<string, string> = {};
        req.headers.forEach((v, k) => {
            if (!HOP_HEADERS.has(k)) headers[k] = v;
        });
        // The path the caller actually used, before this relay stripped the `/r/<tag>` prefix.
        // A proof an older App signed covers that path — it cannot cover the stripped one, which
        // it never saw — and this relay is the only party that knows it. The daemon falls back to
        // it when the newer, path-independent proof does not verify.
        headers['x-happy-forwarded-path'] = new URL(req.url, 'http://relay.invalid').pathname;
        return headers;
    };

    const agentWireResponseHeaders = (rawHeaders: unknown): Headers => {
        const headers = new Headers();
        if (rawHeaders && typeof rawHeaders === 'object') {
            for (const [key, value] of Object.entries(rawHeaders as Record<string, unknown>)) {
                if (typeof value !== 'string') continue;
                try { headers.set(key, value); } catch { /* skip invalid daemon header names */ }
            }
        }
        headers.set('access-control-allow-origin', '*');
        headers.delete('content-length');
        headers.delete('content-encoding');
        headers.delete('transfer-encoding');
        headers.delete('connection');
        // Keep SSE chunks moving through common reverse proxies even if the daemon omitted it.
        if (!headers.has('cache-control')) headers.set('cache-control', 'no-cache, no-transform');
        if (!headers.has('x-accel-buffering')) headers.set('x-accel-buffering', 'no');
        return headers;
    };

    const server = Bun.serve<SocketData>({
        port: options.port,
        hostname: options.hostname,
        tls: options.tls ? { cert: Bun.file(options.tls.certFile), key: Bun.file(options.tls.keyFile) } : undefined,
        maxRequestBodySize: maxBody,
        async fetch(req, srv) {
            const url = new URL(req.url);
            const ip = srv.requestIP(req)?.address ?? 'unknown';

            // A preflight is a question about the origin, not about a route, and it is asked before
            // the request it is about — including for paths this relay does not serve, and for tags
            // it has never heard of. Answering it only on the routes that exist refuses the request
            // in the browser, so the client sees an opaque network failure where the truth was a
            // 404 or a 502, and a read that would have been retried on a real answer instead looks
            // like a dead channel.
            if (req.method === 'OPTIONS') {
                return new Response(null, { status: 204, headers: CORS });
            }

            if (url.pathname === '/health') {
                return json(200, { ok: true, daemons: daemons.size, features: [...RELAY_FEATURES, ...HUB_FEATURES] });
            }
            /**
             * The directory, as a plain resource.
             *
             * It is state, not an event: an idempotent read that a client may repeat whenever it
             * likes, whose unchanged answer costs a 304. The hub still pushes the directory to
             * clients that cannot ask, but a client that can is not made to receive it on the same
             * ordered connection its session streams ride — a snapshot queued there delays the
             * frames behind it, which is a delay a read would never impose.
             */
            if (url.pathname === '/machines') {
                if (limited(ip)) return json(429, { error: 'rate' });
                if (req.method !== 'GET' && req.method !== 'HEAD') return json(405, { error: 'method' });
                const snapshot = directorySnapshot();
                const headers = {
                    'content-type': 'application/json',
                    // Revalidated, not cached blindly: the etag is the one fact a client needs to
                    // skip a body it already has.
                    'cache-control': 'no-cache',
                    etag: snapshot.etag,
                    ...CORS,
                };
                if (req.headers.get('if-none-match') === snapshot.etag) {
                    return new Response(null, { status: 304, headers });
                }
                return new Response(req.method === 'HEAD' ? null : snapshot.body, { status: 200, headers });
            }
            if (url.pathname === '/routes') {
                if (limited(ip)) return json(429, { error: 'rate' });
                if (req.method !== 'GET' && req.method !== 'HEAD') return json(405, { error: 'method' });
                const now = Date.now();
                let authorized = false;
                const accountPub = req.headers.get('x-happy-account-pub');
                const accountAt = Number(req.headers.get('x-happy-account-at'));
                const accountSig = req.headers.get('x-happy-account-sig');
                if (accountPub && accountSig && Number.isFinite(accountAt)) {
                    try {
                        authorized = verifyRoutesReadProof({
                            at: accountAt,
                            publicKey: Buffer.from(accountPub, 'base64'),
                            signature: Buffer.from(accountSig, 'base64'),
                            now,
                        });
                    } catch {
                        authorized = false;
                    }
                }
                if (!authorized) {
                    const daemonAt = Number(req.headers.get('x-happy-daemon-at'));
                    if (Number.isFinite(daemonAt)) {
                        authorized = verifyDaemonRequest(req, routesReadMessage(daemonAt), now) !== null;
                    }
                }
                if (!authorized) return json(401, { error: 'unauthorized' });
                const names = [...routes.keys()].sort();
                return new Response(req.method === 'HEAD' ? null : JSON.stringify({ routes: names }), {
                    status: 200,
                    headers: { 'content-type': 'application/json', ...CORS },
                });
            }
            const vaultMatch = url.pathname.match(/^\/vault\/([^/]+)$/);
            if (vaultMatch) {
                if (limited(ip)) return json(429, { error: 'rate' });
                const vaultId = vaultMatch[1];
                if (!VAULT_ID_RE.test(vaultId)) return json(404, { error: 'not found' });
                if (req.method === 'GET' || req.method === 'HEAD') {
                    const accountPub = req.headers.get('x-happy-account-pub');
                    const accountAt = Number(req.headers.get('x-happy-account-at'));
                    const accountSig = req.headers.get('x-happy-account-sig');
                    let authorized = false;
                    if (accountPub && accountSig && Number.isFinite(accountAt)) {
                        try {
                            const pub = Buffer.from(accountPub, 'base64');
                            if (vaultIdOf(pub) === vaultId && verifyVaultReadProof({
                                vaultId,
                                at: accountAt,
                                publicKey: pub,
                                signature: Buffer.from(accountSig, 'base64'),
                            })) {
                                authorized = true;
                            }
                        } catch { /* malformed auth headers are just unauthorized */ }
                    }
                    if (!authorized) {
                        const daemonPub = req.headers.get('x-happy-daemon-pub');
                        const daemonAt = Number(req.headers.get('x-happy-daemon-at'));
                        const daemonSig = req.headers.get('x-happy-daemon-sig');
                        if (daemonPub && daemonSig && Number.isFinite(daemonAt)) {
                            try {
                                const pub = Buffer.from(daemonPub, 'base64');
                                const tag = tagOfPublicKey(pub);
                                const registered = [...daemons.values()].some((daemon) => daemon.tag === tag);
                                if (registered && verifyVaultReadProof({
                                    vaultId,
                                    at: daemonAt,
                                    publicKey: pub,
                                    signature: Buffer.from(daemonSig, 'base64'),
                                })) {
                                    authorized = true;
                                }
                            } catch { /* malformed auth headers are just unauthorized */ }
                        }
                    }
                    if (!authorized && !options.allowUnsignedVaultReads) return json(401, { error: 'unauthorized' });
                    let stored;
                    try {
                        stored = vaults.get(vaultId);
                    } catch (error) {
                        console.error(`[vault] ${error instanceof Error ? error.message : String(error)}`);
                        return json(500, { error: 'vault-store' });
                    }
                    if (!stored) return json(404, { error: 'no-vault' });
                    const etag = `"v${stored.version}"`;
                    const headers = { 'content-type': 'application/json', 'cache-control': 'no-cache', etag, ...CORS };
                    if (req.headers.get('if-none-match') === etag) {
                        return new Response(null, { status: 304, headers });
                    }
                    return new Response(
                        req.method === 'HEAD' ? null : JSON.stringify(stored),
                        { status: 200, headers },
                    );
                }
                if (req.method !== 'PUT' && req.method !== 'POST') return json(405, { error: 'method' });
                let body: any;
                try {
                    body = await req.json();
                } catch {
                    return json(400, { error: 'bad-json' });
                }
                const expectedVersion = body?.expectedVersion;
                if (typeof expectedVersion !== 'number' || !Number.isInteger(expectedVersion) || expectedVersion < 0) {
                    return json(400, { error: 'bad-expected-version' });
                }
                if (typeof body?.accountPublicKey !== 'string' || typeof body?.proof !== 'string' || !isVaultEnvelope(body?.envelope)) {
                    return json(400, { error: 'bad-vault-body' });
                }
                let accountPublicKey: Uint8Array;
                let signature: Uint8Array;
                try {
                    accountPublicKey = Buffer.from(body.accountPublicKey, 'base64');
                    signature = Buffer.from(body.proof, 'base64');
                } catch {
                    return json(400, { error: 'bad-base64' });
                }
                if (vaultIdOf(accountPublicKey) !== vaultId) return json(403, { error: 'vault-id-mismatch' });
                const envelope = body.envelope;
                if (envelope.vaultId !== vaultId) return json(400, { error: 'vault-id-mismatch' });
                if (envelope.version !== expectedVersion + 1) return json(400, { error: 'bad-version' });
                if (!verifyVaultProof(envelope, accountPublicKey, signature)) {
                    return json(403, { error: 'bad-proof' });
                }
                let stored;
                try {
                    stored = vaults.put(vaultId, expectedVersion, envelope, body.proof);
                } catch (error) {
                    console.error(`[vault] put failed: ${error instanceof Error ? error.message : String(error)}`);
                    return json(500, { error: 'vault-store' });
                }
                if (!stored) {
                    const current = vaults.get(vaultId);
                    return json(409, {
                        error: 'version-mismatch',
                        version: current?.version ?? 0,
                        envelope: current?.envelope ?? null,
                        ...(current ? { proof: current.proof } : {}),
                    });
                }
                // Wake connected daemons so they fetch the new ciphertext immediately instead of
                // waiting for their next poll, and tell hub clients a publisher moved so an App
                // with a cached recipient set can restore missing wraps quickly. The ping names
                // no vault: which one changed is the receiver's own business, so accounts sharing
                // this relay learn nothing about each other.
                const vaultUpdated = JSON.stringify({ t: 'vault-updated' });
                for (const daemon of daemons.values()) {
                    if (daemon.lane !== 'control') continue;
                    try {
                        daemon.ws.send(vaultUpdated);
                    } catch {
                        // A dying socket is cleaned up by its own close handler.
                    }
                }
                for (const client of hubClients) {
                    try {
                        client.send(vaultUpdated);
                    } catch {
                        // A dying client is cleaned up by its own close handler.
                    }
                }
                return json(200, { version: stored.version });
            }
            const accountAuthGenericMatch = url.pathname.match(/^\/account-auth\/([^/]+)\/([^/]+)\/([^/]+)$/);
            const legacyCodexAuthMatch = accountAuthGenericMatch
                ? null
                : url.pathname.match(/^\/codex-auth\/([^/]+)\/([^/]+)$/);
            let accountAuthNamespace: AccountAuthNamespace | null = null;
            let accountAuthVaultId = '';
            let accountAuthDocId = '';
            if (accountAuthGenericMatch) {
                if (!isAccountAuthNamespace(accountAuthGenericMatch[1])) {
                    return json(404, { error: 'not found' });
                }
                accountAuthNamespace = accountAuthGenericMatch[1];
                accountAuthVaultId = accountAuthGenericMatch[2]!;
                accountAuthDocId = accountAuthGenericMatch[3]!;
            } else if (legacyCodexAuthMatch) {
                accountAuthNamespace = 'codex';
                accountAuthVaultId = legacyCodexAuthMatch[1]!;
                accountAuthDocId = legacyCodexAuthMatch[2]!;
            }
            if (accountAuthNamespace) {
                if (limited(ip)) return json(429, { error: 'rate' });
                const namespace = accountAuthNamespace;
                const vaultId = accountAuthVaultId;
                const docId = accountAuthDocId;
                if (!ACCOUNT_AUTH_VAULT_RE.test(vaultId) || !ACCOUNT_AUTH_DOC_ID_RE.test(docId)) {
                    return json(404, { error: 'not found' });
                }
                if (req.method === 'GET' || req.method === 'HEAD') {
                    let authorized = false;
                    let requesterTag: string | null = null;
                    const accountPub = req.headers.get('x-happy-account-pub');
                    const accountAt = Number(req.headers.get('x-happy-account-at'));
                    const accountSig = req.headers.get('x-happy-account-sig');
                    const now = Date.now();
                    if (accountPub && accountSig && Number.isFinite(accountAt)) {
                        try {
                            const pub = Buffer.from(accountPub, 'base64');
                            authorized = vaultIdOf(pub) === vaultId && verifyAccountAuthReadProof({
                                namespace,
                                vaultId,
                                docId,
                                at: accountAt,
                                publicKey: pub,
                                signature: Buffer.from(accountSig, 'base64'),
                                now,
                            });
                        } catch { /* unauthorized */ }
                    }
                    if (!authorized) {
                        requesterTag = verifyDaemonRequest(
                            req,
                            accountAuthReadMessage(namespace, vaultId, docId, Number(req.headers.get('x-happy-daemon-at'))),
                            now,
                        );
                        authorized = requesterTag !== null;
                    }
                    if (!authorized) return json(401, { error: 'unauthorized' });
                    let stored;
                    try {
                        stored = accountAuthDocs.get(namespace, vaultId, docId);
                    } catch (error) {
                        console.error(`[account-auth] get failed: ${error instanceof Error ? error.message : String(error)}`);
                        return json(500, { error: 'account-auth-store' });
                    }
                    if (!stored) return json(404, { error: 'no-doc' });
                    if (requesterTag && !stored.envelope.wraps.some((wrap) => wrap.kind === 'daemon' && wrap.recipient === requesterTag)) {
                        return json(403, { error: 'not-a-recipient' });
                    }
                    const etag = `"v${stored.version}"`;
                    const headers = { 'content-type': 'application/json', 'cache-control': 'no-cache', etag, ...CORS };
                    if (req.headers.get('if-none-match') === etag) {
                        return new Response(null, { status: 304, headers });
                    }
                    return new Response(
                        req.method === 'HEAD' ? null : JSON.stringify(stored),
                        { status: 200, headers },
                    );
                }
                if (req.method !== 'PUT' && req.method !== 'POST') return json(405, { error: 'method' });
                let body: any;
                try {
                    body = await req.json();
                } catch {
                    return json(400, { error: 'bad-json' });
                }
                const expectedVersion = body?.expectedVersion;
                if (typeof expectedVersion !== 'number' || !Number.isInteger(expectedVersion) || expectedVersion < 0) {
                    return json(400, { error: 'bad-expected-version' });
                }
                const envelope = body?.envelope;
                const proof = body?.proof;
                if (!isAccountAuthEnvelope(envelope)
                    || envelope.vaultId !== vaultId
                    || envelope.docId !== docId
                    || envelope.version !== expectedVersion + 1
                    || !proof || typeof proof !== 'object'
                    || typeof proof.publicKey !== 'string'
                    || typeof proof.signature !== 'string') {
                    return json(400, { error: 'bad-account-auth-body' });
                }
                const writer = proof as Partial<AccountAuthProof> & { publicKey: string; signature: string };
                let authorized = false;
                let storedProof: AccountAuthProof | null = null;
                try {
                    const pub = Buffer.from(writer.publicKey, 'base64');
                    const sig = Buffer.from(writer.signature, 'base64');
                    if (writer.kind === 'account') {
                        authorized = vaultIdOf(pub) === vaultId && verifyAccountAuthProof(namespace, envelope, pub, sig);
                        storedProof = { kind: 'account', publicKey: writer.publicKey, signature: writer.signature };
                    } else if (writer.kind === 'daemon') {
                        const tag = tagOfPublicKey(pub);
                        authorized = (typeof writer.tag !== 'string' || writer.tag === tag)
                            && isRegisteredDaemonTag(tag)
                            && envelope.wraps.some((wrap) => wrap.kind === 'daemon' && wrap.recipient === tag)
                            && verifyAccountAuthProof(namespace, envelope, pub, sig);
                        storedProof = {
                            kind: 'daemon',
                            tag,
                            publicKey: writer.publicKey,
                            signature: writer.signature,
                        };
                    }
                } catch { /* malformed proof is unauthorized */ }
                if (!authorized || !storedProof) return json(403, { error: 'bad-proof' });
                let stored;
                try {
                    stored = accountAuthDocs.put(namespace, vaultId, docId, expectedVersion, envelope, storedProof);
                } catch (error) {
                    console.error(`[account-auth] put failed: ${error instanceof Error ? error.message : String(error)}`);
                    return json(500, { error: 'account-auth-store' });
                }
                if (!stored) {
                    const current = accountAuthDocs.get(namespace, vaultId, docId);
                    return json(409, {
                        error: 'version-mismatch',
                        version: current?.version ?? 0,
                        ...(current ? { envelope: current.envelope, proof: current.proof } : {}),
                    });
                }
                return json(200, { version: stored.version });
            }
            if (url.pathname === '/oauth/refresh/lease' || url.pathname === '/oauth/refresh/release') {
                if (limited(ip)) return json(429, { error: 'rate' });
                if (req.method !== 'POST') return json(405, { error: 'method' });
                let body: any;
                try {
                    body = await req.json();
                } catch {
                    return json(400, { error: 'bad-json' });
                }
                const vaultId = typeof body?.vaultId === 'string' ? body.vaultId : '';
                const provider = typeof body?.provider === 'string' ? body.provider : '';
                const refreshId = typeof body?.refreshId === 'string' ? body.refreshId : '';
                const leaseId = typeof body?.leaseId === 'string' ? body.leaseId : '';
                if (
                    !KV_VAULT_RE.test(vaultId)
                    || (provider !== 'github' && provider !== 'bitbucket' && provider !== 'codex' && provider !== 'grok' && provider !== 'usage')
                    || !REFRESH_ID_RE.test(refreshId)
                    || !REFRESH_ID_RE.test(leaseId)
                ) {
                    return json(400, { error: 'bad-request' });
                }
                const accountPub = req.headers.get('x-happy-account-pub');
                const accountAt = Number(req.headers.get('x-happy-account-at'));
                const accountSig = req.headers.get('x-happy-account-sig');
                const now = Date.now();
                let authorized = false;
                if (accountPub && accountSig && Number.isFinite(accountAt)) {
                    try {
                        const pub = Buffer.from(accountPub, 'base64');
                        const message = url.pathname.endsWith('/acquire') || url.pathname === '/oauth/refresh/lease'
                            ? refreshLeaseAcquireMessage({ vaultId, provider: provider as RefreshLeaseProvider, refreshId, leaseId, at: accountAt })
                            : refreshLeaseReleaseMessage({ vaultId, provider: provider as RefreshLeaseProvider, refreshId, leaseId, at: accountAt });
                        authorized = vaultIdOf(pub) === vaultId && verifyRefreshLeaseProof({
                            message,
                            publicKey: pub,
                            signature: Buffer.from(accountSig, 'base64'),
                            at: accountAt,
                            now,
                        });
                    } catch { /* malformed auth headers are unauthorized */ }
                }
                // Codex refreshes are coordinated by daemons, which hold the machine key and
                // never the account signing key. Accept a registered daemon's signature for the
                // codex provider; the lease id is derived from the account's wrapped DEK, which
                // only holders of the login document know.
                if (!authorized && (provider === 'codex' || provider === 'grok' || provider === 'usage')) {
                    const daemonPub = req.headers.get('x-happy-daemon-pub');
                    const daemonAt = Number(req.headers.get('x-happy-daemon-at'));
                    const daemonSig = req.headers.get('x-happy-daemon-sig');
                    if (daemonPub && daemonSig && Number.isFinite(daemonAt)) {
                        try {
                            const pub = Buffer.from(daemonPub, 'base64');
                            const message = url.pathname === '/oauth/refresh/lease'
                                ? refreshLeaseAcquireMessage({ vaultId, provider: provider as RefreshLeaseProvider, refreshId, leaseId, at: daemonAt })
                                : refreshLeaseReleaseMessage({ vaultId, provider: provider as RefreshLeaseProvider, refreshId, leaseId, at: daemonAt });
                            authorized = isRegisteredDaemonTag(tagOfPublicKey(pub)) && verifyRefreshLeaseProof({
                                message,
                                publicKey: pub,
                                signature: Buffer.from(daemonSig, 'base64'),
                                at: daemonAt,
                                now,
                            });
                        } catch { /* malformed daemon auth is unauthorized */ }
                    }
                }
                if (!authorized) return json(401, { error: 'unauthorized' });
                const target = { vaultId, provider: provider as RefreshLeaseProvider, refreshId, leaseId };
                if (url.pathname === '/oauth/refresh/lease') {
                    const result = refreshLeases.acquire(
                        target,
                        now,
                        provider === 'usage' ? USAGE_REFRESH_LEASE_TTL_MS : undefined,
                    );
                    if (!result.granted) return json(409, { error: 'lease-held', expiresAt: result.expiresAt });
                    return json(200, { leaseId, expiresAt: result.expiresAt });
                }
                const released = refreshLeases.release(target, now);
                return json(200, { released });
            }
            const kvMatch = url.pathname.match(/^\/kv\/([^/]+)\/([^/]+)$/);
            if (kvMatch) {
                if (limited(ip)) return json(429, { error: 'rate' });
                const vaultId = kvMatch[1];
                const key = kvMatch[2];
                if (!KV_VAULT_RE.test(vaultId) || !KV_KEY_RE.test(key)) return json(404, { error: 'not found' });
                if (req.method === 'GET' || req.method === 'HEAD') {
                    const accountPub = req.headers.get('x-happy-account-pub');
                    const accountAt = Number(req.headers.get('x-happy-account-at'));
                    const accountSig = req.headers.get('x-happy-account-sig');
                    let authorized = false;
                    if (accountPub && accountSig && Number.isFinite(accountAt)) {
                        try {
                            const pub = Buffer.from(accountPub, 'base64');
                            if (vaultIdOf(pub) === vaultId && verifyKvReadProof({
                                vaultId,
                                key,
                                at: accountAt,
                                publicKey: pub,
                                signature: Buffer.from(accountSig, 'base64'),
                            })) {
                                authorized = true;
                            }
                        } catch { /* malformed auth headers are just unauthorized */ }
                    }
                    if (!authorized) return json(401, { error: 'unauthorized' });
                    let stored;
                    try {
                        stored = kvs.get(vaultId, key);
                    } catch (error) {
                        console.error(`[kv] ${error instanceof Error ? error.message : String(error)}`);
                        return json(500, { error: 'kv-store' });
                    }
                    if (!stored) return json(404, { error: 'no-key' });
                    const etag = `"v${stored.version}"`;
                    const headers = { 'content-type': 'application/json', 'cache-control': 'no-cache', etag, ...CORS };
                    if (req.headers.get('if-none-match') === etag) {
                        return new Response(null, { status: 304, headers });
                    }
                    return new Response(
                        req.method === 'HEAD' ? null : JSON.stringify(stored),
                        { status: 200, headers },
                    );
                }
                if (req.method !== 'PUT' && req.method !== 'POST' && req.method !== 'DELETE') {
                    return json(405, { error: 'method' });
                }
                let body: any;
                try {
                    body = await req.json();
                } catch {
                    return json(400, { error: 'bad-json' });
                }
                const expectedVersion = body?.expectedVersion;
                if (typeof expectedVersion !== 'number' || !Number.isInteger(expectedVersion) || expectedVersion < 0) {
                    return json(400, { error: 'bad-expected-version' });
                }
                if (typeof body?.accountPublicKey !== 'string' || typeof body?.proof !== 'string' || !isKvEnvelope(body?.envelope)) {
                    return json(400, { error: 'bad-kv-body' });
                }
                let accountPublicKey: Uint8Array;
                let signature: Uint8Array;
                try {
                    accountPublicKey = Buffer.from(body.accountPublicKey, 'base64');
                    signature = Buffer.from(body.proof, 'base64');
                } catch {
                    return json(400, { error: 'bad-base64' });
                }
                if (vaultIdOf(accountPublicKey) !== vaultId) return json(403, { error: 'vault-id-mismatch' });
                const envelope = body.envelope;
                if (envelope.vaultId !== vaultId || envelope.key !== key) return json(400, { error: 'kv-key-mismatch' });
                if (envelope.version !== expectedVersion + 1) return json(400, { error: 'bad-version' });
                if (req.method === 'DELETE' && envelope.deleted !== true) return json(400, { error: 'delete-needs-tombstone' });
                if (!verifyKvProof(envelope, accountPublicKey, signature)) {
                    return json(403, { error: 'bad-proof' });
                }
                let stored;
                try {
                    stored = kvs.put(vaultId, key, expectedVersion, envelope, body.proof);
                } catch (error) {
                    console.error(`[kv] put failed: ${error instanceof Error ? error.message : String(error)}`);
                    return json(500, { error: 'kv-store' });
                }
                if (!stored) {
                    const current = kvs.get(vaultId, key);
                    return json(409, {
                        error: 'version-mismatch',
                        version: current?.version ?? 0,
                        envelope: current?.envelope ?? null,
                        ...(current ? { proof: current.proof } : {}),
                    });
                }
                const kvUpdated = JSON.stringify({ t: 'kv-updated' });
                for (const client of hubClients) {
                    try {
                        client.send(kvUpdated);
                    } catch {
                        // A dying client is cleaned up by its close handler.
                    }
                }
                return json(200, { version: stored.version });
            }
            if (url.pathname === '/client') {
                if (limited(ip)) return json(429, { error: 'rate' });
                const directory = url.searchParams.get('dir') === 'http' ? 'http' as const : undefined;
                const httpChunked = url.searchParams.get('http') === 'chunked' ? true : undefined;
                const ok = srv.upgrade(req, {
                    data: {
                        kind: 'hub', ip, streams: new Map(), httpStreams: new Map(), directory,
                        ...(httpChunked ? { httpChunked, httpChunks: new Map() } : {}),
                    } as SocketData,
                });
                return ok ? undefined : json(400, { error: 'upgrade' });
            }
            if (url.pathname === '/daemon') {
                if (limited(ip)) return json(429, { error: 'rate' });
                const ok = srv.upgrade(req, { data: { kind: 'daemon', nonce: randomBytes(24).toString('base64url'), tag: null } as SocketData });
                return ok ? undefined : json(400, { error: 'upgrade' });
            }

            const match = url.pathname.match(/^\/r\/([^/]+)(\/.*)?$/);
            if (!match) return json(404, { error: 'not found' });
            const tag = match[1];
            const rest = (match[2] ?? '/') + url.search;
            if (!TAG_RE.test(tag)) return json(404, { error: 'not found' });

            if (limited(ip)) return json(429, { error: 'rate' });
            const daemon = daemons.get(tag);
            if (!daemon) return json(502, { error: 'offline' });

            if (req.headers.get('upgrade')?.toLowerCase() === 'websocket') {
                // The Agent API / AgentWire streams are SSE-only; legacy socket proxying stays on `/lan/...`.
                const upgradeStreamKind = agentStreamKind(rest);
                if (upgradeStreamKind === 'agentwire') return json(426, { error: 'agentwire-sse-only' });
                if (upgradeStreamKind === 'agent-api') return json(426, { error: 'agent-api-sse-only' });
                const ok = srv.upgrade(req, { data: { kind: 'client', tag, id: 0, path: rest, ip } as SocketData });
                return ok ? undefined : json(400, { error: 'upgrade' });
            }

            const streamKind = agentStreamKind(rest);
            if (streamKind) {
                // Capability negotiation is explicit: an older daemon that did not advertise the
                // streaming feature gets a clean unsupported answer instead of the legacy buffered
                // path, which would sit until its 12s/15s timeout and never deliver SSE chunks.
                const streamFeature = agentStreamFeature(streamKind);
                if (!daemon.capabilities.includes(streamFeature)) {
                    return json(501, { error: `${streamFeature}-unsupported` });
                }
                const activeStreams = [...daemon.pending.values()].filter((pending) => pending.stream && !pending.stream.closed).length;
                if (activeStreams >= AGENTWIRE_MAX_STREAMS_PER_DAEMON) {
                    return json(429, { error: 'too-many-streams' });
                }
                // Bun's default HTTP idle timeout is 10s, shorter than the SSE keepalive (15s).
                // Disable it for this long-lived response only; legacy routes keep the default.
                try {
                    (srv as unknown as { timeout?: (request: Request, seconds: number) => void }).timeout?.(req, 0);
                } catch { /* older Bun runtime; the daemon keepalive still applies */ }
                const bodyBuf = req.method === 'GET' || req.method === 'HEAD' ? null : new Uint8Array(await req.arrayBuffer());
                const headers = forwardedRequestHeaders(req);
                const id = daemon.nextId++;
                return new Promise<Response>((resolve) => {
                    const state: PendingStream = {
                        body: null as unknown as ReadableStream<Uint8Array>,
                        controller: null,
                        queue: [],
                        queuedBytes: 0,
                        started: false,
                        ended: false,
                        closed: false,
                    };
                    state.body = new ReadableStream<Uint8Array>({
                        start(controller) {
                            state.controller = controller;
                        },
                        pull() {
                            const pending = daemon.pending.get(id);
                            if (pending?.stream) flushAgentWireStream(daemon, id, pending);
                        },
                        cancel(reason) {
                            abortAgentWireStream(daemon, id, `client_cancel:${String(reason ?? '')}`);
                        },
                    }, { highWaterMark: AGENTWIRE_STREAM_WINDOW_BYTES, size: (chunk) => chunk?.byteLength ?? 0 });
                    const timer = setTimeout(() => {
                        if (!daemon.pending.delete(id)) return;
                        state.closed = true;
                        state.queue.length = 0;
                        state.queuedBytes = 0;
                        resolve(json(504, { error: 'timeout' }));
                        try { daemon.ws.send(JSON.stringify({ t: 'shttp-abort', id, reason: 'headers timeout' })); } catch { /* gone */ }
                        try { state.controller?.close(); } catch { /* gone */ }
                    }, httpTimeout);
                    daemon.pending.set(id, { resolve, timer, stream: state, request: { tag, method: req.method, path: rest } });
                    req.signal.addEventListener('abort', () => {
                        abortAgentWireStream(daemon, id, 'client_aborted');
                    }, { once: true });
                    try {
                        daemon.ws.send(JSON.stringify({
                            t: 'shttp-open', id, method: req.method, path: rest, headers, ip,
                            body: bodyBuf ? Buffer.from(bodyBuf).toString('base64') : null,
                            credit: AGENTWIRE_STREAM_WINDOW_BYTES,
                        }));
                    } catch {
                        clearTimeout(timer);
                        daemon.pending.delete(id);
                        state.closed = true;
                        resolve(json(502, { error: 'offline' }));
                    }
                });
            }

            const bodyBuf = req.method === 'GET' || req.method === 'HEAD' ? null : new Uint8Array(await req.arrayBuffer());
            const headers = forwardedRequestHeaders(req);
            const id = daemon.nextId++;
            return new Promise<Response>((resolve) => {
                const timer = setTimeout(() => {
                    daemon.pending.delete(id);
                    resolve(json(504, { error: 'timeout' }));
                }, httpTimeout);
                daemon.pending.set(id, {
                    resolve,
                    timer,
                    request: {
                        tag,
                        method: req.method,
                        path: rest,
                        ip,
                        clientVersion: clientVersionFromHeaders(req.headers),
                    },
                });
                try {
                    daemon.ws.send(JSON.stringify({
                        t: 'http', id, method: req.method, path: rest, headers, ip,
                        body: bodyBuf ? Buffer.from(bodyBuf).toString('base64') : null,
                    }));
                } catch {
                    clearTimeout(timer);
                    daemon.pending.delete(id);
                    resolve(json(502, { error: 'offline' }));
                }
            });
        },
        websocket: {
            maxPayloadLength: maxFrame,
            idleTimeout: 120,
            sendPings: true,
            open(ws) {
                const data = ws.data;
                if (data.kind === 'daemon') {
                    ws.send(JSON.stringify({ t: 'challenge', nonce: data.nonce }));
                    // An unauthenticated control socket must not linger.
                    setTimeout(() => { if (ws.data.kind === 'daemon' && !ws.data.tag) ws.close(4401, 'auth timeout'); }, 5_000);
                    return;
                }
                if (data.kind === 'hub') {
                    // The connection itself carries no credential — the daemons authenticate every
                    // request that reaches them — so there is nothing to prove here and nothing to
                    // wait for. The directory comes first because it is what a client is for.
                    hubClients.add(ws);
                    const snapshot = directorySnapshot();
                    if (data.directory === 'http') {
                        // The etag is the whole handshake: the client fetches the directory over
                        // HTTP and needs neither a copy here nor a reason to fetch one it already
                        // has.
                        ws.send(JSON.stringify({ t: 'ok', etag: snapshot.etag, features: [...HUB_FEATURES] }));
                    } else {
                        ws.send(JSON.stringify({ t: 'ok', machines: snapshot.machines, etag: snapshot.etag, features: [...HUB_FEATURES] }));
                    }
                    return;
                }
                const daemon = daemons.get(data.tag);
                if (!daemon) {
                    ws.close(4502, 'offline');
                    return;
                }
                data.id = daemon.nextId++;
                daemon.clients.set(data.id, ws);
                daemon.ws.send(JSON.stringify({ t: 'ws-open', id: data.id, path: data.path, ip: data.ip }));
            },
            message(ws, raw) {
                const data = ws.data;
                if (data.kind === 'client') {
                    const daemon = daemons.get(data.tag);
                    if (!daemon || typeof raw !== 'string') return;
                    daemon.ws.send(JSON.stringify({ t: 'ws-msg', id: data.id, data: raw }));
                    return;
                }
                if (data.kind === 'hub') {
                    if (typeof raw !== 'string') return;
                    let frame: any;
                    try { frame = JSON.parse(raw); } catch { return; }
                    hubFrame(ws, data, frame);
                    return;
                }
                let msg: any;
                try { msg = JSON.parse(String(raw)); } catch { return; }

                if (!data.tag) {
                    if (msg.t !== 'register' || typeof msg.pub !== 'string' || typeof msg.sig !== 'string') {
                        ws.close(4401, 'bad register');
                        return;
                    }
                    const pub = Buffer.from(msg.pub, 'base64');
                    const sig = Buffer.from(msg.sig, 'base64');
                    const valid = pub.length === 32 && sig.length === 64 &&
                        nacl.sign.detached.verify(Buffer.from(REGISTER_CONTEXT + data.nonce), sig, pub);
                    if (!valid) {
                        ws.close(4401, 'bad signature');
                        return;
                    }
                    const tag = tagOfPublicKey(pub);
                    const lane: DaemonLane = msg.lane === 'egress' ? 'egress' : 'control';
                    const slot = lane === 'egress' && Number.isInteger(msg.slot) && msg.slot >= 0 && msg.slot < EGRESS_POOL_MAX
                        ? Number(msg.slot)
                        : 0;
                    const key = daemonKey(tag, lane, slot);
                    // The signature proves key ownership, so a newer connection in the same lane
                    // legitimately replaces a stale one (daemon restart / NAT rebinding). The other
                    // lane is a different connection and is left alone.
                    const previous = daemons.get(key);
                    const vaultKey = lane === 'control'
                        && typeof msg.vaultKey === 'string' && msg.vaultKey.length > 0 && msg.vaultKey.length <= 256
                        && typeof msg.vaultKeyProof === 'string' && msg.vaultKeyProof.length > 0 && msg.vaultKeyProof.length <= 256
                        ? { publicKey: msg.vaultKey, proof: msg.vaultKeyProof }
                        : null;
                    const capabilities = Array.isArray(msg.capabilities)
                        ? msg.capabilities
                            .filter((value: unknown): value is string => typeof value === 'string' && value.length > 0 && value.length <= 64)
                            .slice(0, 16)
                        : [];
                    const daemon: Daemon = { tag, lane, ws, pending: new Map(), clients: new Map(), hub: new Map(), sessions: [], reachable: null, vaultKey, capabilities, egress: new Map(), nextId: 1 };
                    daemons.set(key, daemon);
                    data.tag = tag;
                    data.lane = lane;
                    data.slot = slot;
                    if (previous && previous.ws !== ws) {
                        teardown(previous);
                        try { previous.ws.close(4000, 'replaced'); } catch { /* gone */ }
                    }
                    // `features` is how a daemon learns what this relay can answer. A daemon that
                    // sees "ping" may use the heartbeat; one that sees "egress-lane" may keep its
                    // data plane off the socket that carries the directory. Both stay additive.
                    const features = lane === 'control'
                        ? ['ping', 'egress-lane', 'egress-pool', ...RELAY_FEATURES]
                        : ['ping'];
                    ws.send(JSON.stringify({ t: 'ok', tag, lane, features }));
                    if (lane === 'control') {
                        // Names only. A machine needs to know which routes exist so it can offer
                        // them and refuse an unknown one early; what a route points at stays here.
                        ws.send(JSON.stringify({ t: 'routes', names: [...routes.keys()] }));
                        // A machine coming online is the event an App is waiting for, so it is
                        // pushed rather than left for the client to notice on a timer.
                        broadcastDirectory();
                    }
                    return;
                }

                const daemon = daemons.get(daemonKey(data.tag, (data.lane as DaemonLane) ?? 'control', Number(data.slot) || 0));
                if (!daemon || daemon.ws !== ws) return;
                if (msg.t === 'shttp-head') {
                    const id = Number(msg.id);
                    const p = daemon.pending.get(id);
                    const state = p?.stream;
                    if (!p || !state || state.closed || state.started) return;
                    clearTimeout(p.timer);
                    const status = Number.isInteger(Number(msg.status)) && Number(msg.status) >= 200 && Number(msg.status) <= 599
                        ? Number(msg.status)
                        : 502;
                    const headers = agentWireResponseHeaders(msg.headers);
                    state.started = true;
                    if (p.hub && p.hub.credit !== undefined) {
                        const send = (frame: unknown) => {
                            try { p.hub!.client.send(JSON.stringify(frame)); return true; } catch { return false; }
                        };
                        if (status === 204 || status === 205 || status === 304) {
                            state.closed = true;
                            daemon.pending.delete(id);
                            send({ t: 'stream-head', id: p.hub.clientId, status, headers: headersToRecord(headers) });
                            send({ t: 'stream-end', id: p.hub.clientId });
                            p.hub.onClosed?.();
                            try { daemon.ws.send(JSON.stringify({ t: 'shttp-abort', id, reason: 'bodyless response' })); } catch { /* gone */ }
                            return;
                        }
                        if (!send({ t: 'stream-head', id: p.hub.clientId, status, headers: headersToRecord(headers) })) {
                            abortAgentWireStream(daemon, id, 'hub client gone');
                        }
                        return;
                    }
                    if (status === 204 || status === 205 || status === 304) {
                        state.closed = true;
                        daemon.pending.delete(id);
                        p.resolve?.(new Response(null, { status, headers }));
                        try { state.controller?.close(); } catch { /* gone */ }
                        try { daemon.ws.send(JSON.stringify({ t: 'shttp-abort', id, reason: 'bodyless response' })); } catch { /* gone */ }
                        return;
                    }
                    p.resolve?.(new Response(state.body, { status, headers }));
                } else if (msg.t === 'shttp-data') {
                    const id = Number(msg.id);
                    const p = daemon.pending.get(id);
                    const state = p?.stream;
                    if (!p || !state || state.closed || state.ended || typeof msg.d !== 'string' || msg.d.length === 0) return;
                    if (!state.started) return;
                    const bytes = new Uint8Array(Buffer.from(msg.d, 'base64'));
                    if (bytes.length === 0) return;
                    if (bytes.length > AGENTWIRE_STREAM_MAX_CHUNK_BYTES
                        || state.queuedBytes + bytes.length > AGENTWIRE_STREAM_WINDOW_BYTES * 2) {
                        abortAgentWireStream(daemon, id, 'flow-control violation');
                        return;
                    }
                    state.queue.push(bytes);
                    state.queuedBytes += bytes.length;
                    flushAgentWireStream(daemon, id, p);
                } else if (msg.t === 'shttp-end') {
                    const id = Number(msg.id);
                    const p = daemon.pending.get(id);
                    const state = p?.stream;
                    if (!p || !state || state.closed) return;
                    if (!state.started) {
                        clearTimeout(p.timer);
                        daemon.pending.delete(id);
                        state.closed = true;
                        if (p.hub && p.hub.credit !== undefined) {
                            hubStreamError(p.hub.client, p.hub.clientId, 502, { error: 'stream ended before headers' });
                            p.hub.onClosed?.();
                            return;
                        }
                        p.resolve?.(json(502, { error: 'stream ended before headers' }));
                        try { state.controller?.close(); } catch { /* gone */ }
                        return;
                    }
                    state.ended = true;
                    flushAgentWireStream(daemon, id, p);
                } else if (msg.t === 'shttp-error') {
                    const id = Number(msg.id);
                    const p = daemon.pending.get(id);
                    const state = p?.stream;
                    if (!p || !state || state.closed) return;
                    clearTimeout(p.timer);
                    daemon.pending.delete(id);
                    state.closed = true;
                    state.queue.length = 0;
                    state.queuedBytes = 0;
                    if (p.hub && p.hub.credit !== undefined) {
                        const status = Number.isInteger(Number(msg.status)) && Number(msg.status) >= 200 && Number(msg.status) <= 599
                            ? Number(msg.status)
                            : 502;
                        if (!state.started) {
                            try {
                                p.hub.client.send(JSON.stringify({
                                    t: 'stream-error',
                                    id: p.hub.clientId,
                                    status,
                                    headers: headersToRecord(agentWireResponseHeaders(msg.headers)),
                                    body: typeof msg.body === 'string' ? msg.body : null,
                                }));
                            } catch { /* client gone */ }
                        } else {
                            try {
                                p.hub.client.send(JSON.stringify({
                                    t: 'stream-error',
                                    id: p.hub.clientId,
                                    message: 'stream failed',
                                }));
                            } catch { /* client gone */ }
                        }
                        p.hub.onClosed?.();
                        return;
                    }
                    if (!state.started) {
                        const status = Number.isInteger(Number(msg.status)) && Number(msg.status) >= 200 && Number(msg.status) <= 599
                            ? Number(msg.status)
                            : 502;
                        const headers = agentWireResponseHeaders(msg.headers);
                        const body = typeof msg.body === 'string' ? Buffer.from(msg.body, 'base64') : null;
                        p.resolve?.(new Response(body, { status, headers }));
                        try { state.controller?.close(); } catch { /* gone */ }
                    } else {
                        try { state.controller?.close(); } catch { /* gone */ }
                    }
                } else if (msg.t === 'http-res') {
                    const p = daemon.pending.get(msg.id);
                    if (!p) return;
                    clearTimeout(p.timer);
                    daemon.pending.delete(msg.id);
                    logSessionRead(p.request, Number(msg.status) || 502, msg.body ? String(msg.body) : null);
                    if (p.hub) {
                        const hubData = p.hub.client?.data as Extract<SocketData, { kind: 'hub' }> | undefined;
                        if (hubData?.kind === 'hub') {
                            sendHubHttpResponse(
                                p.hub.client,
                                hubData,
                                p.hub.clientId,
                                Number(msg.status) || 502,
                                msg.headers ?? {},
                                msg.body ?? null,
                            );
                        } else {
                            try {
                                p.hub.client.send(JSON.stringify({
                                    t: 'http-res',
                                    id: p.hub.clientId,
                                    status: Number(msg.status) || 502,
                                    headers: msg.headers ?? {},
                                    body: msg.body ?? null,
                                }));
                            } catch { /* the client is gone; its own close handler cleans up */ }
                        }
                        return;
                    }
                    const headers = new Headers(msg.headers ?? {});
                    headers.set('access-control-allow-origin', '*');
                    headers.delete('content-length');
                    const body = msg.body ? Buffer.from(String(msg.body), 'base64') : null;
                    p.resolve?.(new Response(body, { status: Number(msg.status) || 502, headers }));
                } else if (msg.t === 'ws-msg') {
                    const stream = daemon.hub.get(msg.id);
                    if (stream) {
                        try { stream.client.send(JSON.stringify({ t: 'msg', id: stream.clientId, data: msg.data })); } catch { /* gone */ }
                        return;
                    }
                    daemon.clients.get(msg.id)?.send(String(msg.data));
                } else if (msg.t === 'ws-close') {
                    const stream = daemon.hub.get(msg.id);
                    if (stream) {
                        daemon.hub.delete(msg.id);
                        try { stream.client.send(JSON.stringify({ t: 'close', id: stream.clientId, code: msg.code, reason: msg.reason })); } catch { /* gone */ }
                        return;
                    }
                    const c = daemon.clients.get(msg.id);
                    daemon.clients.delete(msg.id);
                    try { c?.close(Number(msg.code) >= 4000 ? Number(msg.code) : 1000, String(msg.reason ?? '')); } catch { /* gone */ }
                } else if (msg.t === 'sessions') {
                    // What the machine publishes for the directory. It is the daemon's own summary of
                    // its sessions — no content, nothing this relay could not already read off the
                    // wire — and it is what lets an App list sessions without asking each machine.
                    // Narrowed on the way in: see `DirectorySession` for why the blobs stop here.
                    const published: unknown[] = Array.isArray(msg.sessions) ? msg.sessions : [];
                    daemon.sessions = published
                        .map(directorySession)
                        .filter((session): session is DirectorySession => session !== null);
                    broadcastDirectory();
                } else if (msg.t === 'reachable') {
                    // Same deal as the session list: the machine's own claim about itself, carried so
                    // a client can reach it without asking it. Sent on registration and whenever the
                    // machine's log records a new address.
                    daemon.reachable = msg.endpoints ? { endpoints: msg.endpoints, at: msg.at, rev: msg.rev } : null;
                    broadcastDirectory();
                } else if (msg.t === 'ping') {
                    // Application-level liveness: the daemon cannot see WebSocket control-frame
                    // pongs, so the round trip has to be made of something it can read. Any frame
                    // back proves both directions; this one is cheap and has no other meaning.
                    try { ws.send(JSON.stringify({ t: 'pong', at: Date.now() })); } catch { /* closing */ }
                } else if (msg.t === 'eg-open') {
                    openEgress(daemon, msg);
                } else if (msg.t === 'eg-data') {
                    const egress = daemon.egress.get(Number(msg.id));
                    if (!egress || !egress.opened || egress.closed || typeof msg.d !== 'string') return;
                    const bytes = Buffer.from(msg.d, 'base64');
                    if (bytes.length === 0) return;
                    egress.sent += bytes.length;
                    // Credit is returned only once the bytes have actually left for the target; a
                    // write that is still buffered is still this relay's memory, not the daemon's.
                    egress.socket.write(bytes, (error) => {
                        if (!error && !egress.closed) {
                            egressSend(daemon, { t: 'eg-credit', id: egress.id, n: bytes.length });
                        }
                    });
                } else if (msg.t === 'eg-credit') {
                    const egress = daemon.egress.get(Number(msg.id));
                    const amount = Number(msg.n);
                    if (!egress || !egress.opened || egress.closed) return;
                    if (!Number.isFinite(amount) || amount <= 0 || amount > EGRESS_MAX_CREDIT) return;
                    // The window is replenished, never inflated: credits beyond what the stream
                    // could possibly have consumed are not memory this relay is willing to hold.
                    egress.credit = Math.min(egress.credit + amount, EGRESS_MAX_CREDIT);
                    flushEgress(daemon, egress);
                } else if (msg.t === 'eg-half') {
                    const egress = daemon.egress.get(Number(msg.id));
                    if (egress && !egress.closed) egress.socket.end();
                } else if (msg.t === 'eg-close') {
                    const id = Number(msg.id);
                    const egress = daemon.egress.get(id);
                    if (egress) destroyEgress(daemon, id, egress, false, 'closed by daemon');
                }
            },
            close(ws) {
                const data = ws.data;
                if (data.kind === 'hub') {
                    hubClients.delete(ws);
                    // What was last sent is only a record of what *connected* clients already
                    // know. With none connected, the directory can move and move back; forgetting
                    // it means the next client's `ok` is the baseline, and no later change can be
                    // suppressed for matching a frame that client never saw.
                    if (hubClients.size === 0) lastDirectoryFrame = null;
                    // Every stream this client opened is a socket on some daemon; the daemon has to be
                    // told, or it keeps a reader that will never be read from again.
                    for (const stream of data.streams.values()) {
                        const daemon = daemons.get(stream.tag);
                        if (!daemon) continue;
                        daemon.hub.delete(stream.daemonId);
                        try { daemon.ws.send(JSON.stringify({ t: 'ws-close', id: stream.daemonId })); } catch { /* gone */ }
                    }
                    data.streams.clear();
                    // Multiplexed HTTP streams are open local fetches on the daemons. Abort each so
                    // no daemon keeps producing into a client that is gone.
                    for (const entry of [...data.httpStreams.values()]) {
                        const daemon = daemons.get(entry.tag);
                        if (!daemon) continue;
                        abortAgentWireStream(daemon, entry.daemonId, 'hub client closed');
                    }
                    data.httpStreams.clear();
                    data.httpChunks?.clear();
                    return;
                }
                if (data.kind === 'client') {
                    const daemon = daemons.get(data.tag);
                    if (daemon?.clients.delete(data.id)) {
                        try { daemon.ws.send(JSON.stringify({ t: 'ws-close', id: data.id })); } catch { /* gone */ }
                    }
                    return;
                }
                if (data.tag) {
                    const key = daemonKey(data.tag, (data.lane as DaemonLane) ?? 'control', Number(data.slot) || 0);
                    const daemon = daemons.get(key);
                    if (daemon && daemon.ws === ws) {
                        daemons.delete(key);
                        teardown(daemon);
                        if (daemon.lane === 'control') broadcastDirectory();
                    }
                }
            },
        },
    });

    /**
     * What a client can reach: every daemon that is dialled in, with what it published — its
     * sessions, and where it says it can be reached.
     */
    function directory(): { tag: string; sessions: DirectorySession[]; reachable: unknown | null; vaultKey?: { publicKey: string; proof: string } }[] {
        return [...daemons.values()]
            .filter((daemon) => daemon.lane === 'control')
            .map((daemon) => ({
                tag: daemon.tag,
                sessions: daemon.sessions,
                reachable: daemon.reachable,
                ...(daemon.vaultKey ? { vaultKey: daemon.vaultKey } : {}),
            }));
    }

    /**
     * The directory as one value: what it says, and the fingerprint that says whether it says the
     * same thing as before.
     *
     * HTTP and the hub serve the same value, so the etag is computed from the HTTP body and reused
     * on the hub. That is what lets a client that reads the directory over HTTP act on a nudge
     * without ever receiving a second copy of something it already has.
     */
    function directorySnapshot(): {
        machines: { tag: string; sessions: DirectorySession[]; reachable: unknown | null; vaultKey?: { publicKey: string; proof: string } }[];
        body: string;
        etag: string;
    } {
        const machines = directory();
        const body = JSON.stringify({ machines });
        return { machines, body, etag: `"${createHash('sha256').update(body).digest('hex').slice(0, 16)}"` };
    }

    /**
     * Tells every hub client the directory changed.
     *
     * Pushed rather than left to be polled: a machine coming online is exactly the event an App
     * wants to hear about, and asking for it on a timer is the probing this connection exists to
     * replace.
     *
     * Coalesced and deduplicated, because the events are not edges. Every daemon re-reads its list
     * on a timer and publishes it whenever *anything* in it moved — a heartbeat, a version — so a
     * six-machine deployment can produce a burst of frames that all say the same thing to a client.
     * Sending each one would put that burst on the same connection a stream's handshake is waiting
     * on. One frame per burst, and only when an App could tell the difference, is the same
     * information without the queue.
     */
    function broadcastDirectory(): void {
        if (hubClients.size === 0 || directoryBroadcastTimer) return;
        directoryBroadcastTimer = setTimeout(() => {
            directoryBroadcastTimer = null;
            if (hubClients.size === 0) return;
            const snapshot = directorySnapshot();
            const frame = JSON.stringify({ t: 'machines', machines: snapshot.machines });
            if (frame === lastDirectoryFrame) return;
            lastDirectoryFrame = frame;
            for (const client of hubClients) {
                try {
                    // Two shapes of the same news. A client that reads the directory over HTTP is
                    // told only that it moved; one that cannot ask gets the directory itself. The
                    // state is the same either way, and neither client waits on the other's copy.
                    client.send(client.data?.directory === 'http'
                        ? JSON.stringify({ t: 'dir', etag: snapshot.etag })
                        : frame);
                } catch { /* gone */ }
            }
        }, DIRECTORY_BROADCAST_DELAY_MS);
        (directoryBroadcastTimer as unknown as { unref?: () => void }).unref?.();
    }

    /**
     * Sends one unary HTTP answer to a hub client.
     *
     * Small answers keep the single `http-res` frame. A large answer for a client that negotiated
     * chunking becomes `http-res-head` / `http-res-chunk`… / `http-res-end`, with at most one
     * window of raw bytes outstanding before waiting for `http-credit`. The bounded window is what
     * keeps a multi-megabyte roster from parking itself in front of the hub heartbeat and Agent
     * API sends on the same ordered connection.
     */
    function sendHubHttpResponse(
        ws: any,
        data: Extract<SocketData, { kind: 'hub' }>,
        clientId: number,
        status: number,
        headers: unknown,
        bodyBase64: string | null,
    ): void {
        const headerRecord = headers && typeof headers === 'object' ? headers as Record<string, unknown> : {};
        const rawBody = typeof bodyBase64 === 'string' && bodyBase64.length > 0
            ? Buffer.from(bodyBase64, 'base64')
            : null;
        if (data.httpChunked && rawBody && rawBody.byteLength > HUB_HTTP_CHUNK_THRESHOLD_BYTES) {
            const chunks = data.httpChunks ?? (data.httpChunks = new Map());
            console.log(`[chunk] ${data.ip} id=${clientId} status=${status} bytes=${rawBody.byteLength}`);
            chunks.set(clientId, { status, headers: headerRecord, body: rawBody, offset: 0, outstanding: 0 });
            try {
                ws.send(JSON.stringify({
                    t: 'http-res-head',
                    id: clientId,
                    status,
                    headers: headerRecord,
                    length: rawBody.byteLength,
                }));
            } catch {
                chunks.delete(clientId);
                return;
            }
            flushHubHttpChunks(ws, data, clientId);
            return;
        }
        try {
            ws.send(JSON.stringify({
                t: 'http-res',
                id: clientId,
                status,
                headers: headerRecord,
                body: bodyBase64 ?? null,
            }));
        } catch { /* the client is gone; its own close handler cleans up */ }
    }

    /** Writes up to the window of still-credited chunks, then the end frame once all are written. */
    function flushHubHttpChunks(
        ws: any,
        data: Extract<SocketData, { kind: 'hub' }>,
        clientId: number,
    ): void {
        const entry = data.httpChunks?.get(clientId);
        if (!entry) return;
        while (entry.offset < entry.body.byteLength && entry.outstanding < HUB_HTTP_CHUNK_WINDOW_BYTES) {
            const length = Math.min(
                HUB_HTTP_CHUNK_BYTES,
                entry.body.byteLength - entry.offset,
                HUB_HTTP_CHUNK_WINDOW_BYTES - entry.outstanding,
            );
            const chunk = entry.body.subarray(entry.offset, entry.offset + length);
            try {
                ws.send(JSON.stringify({
                    t: 'http-res-chunk',
                    id: clientId,
                    d: chunk.toString('base64'),
                    n: length,
                }));
            } catch {
                data.httpChunks?.delete(clientId);
                return;
            }
            entry.offset += length;
            entry.outstanding += length;
        }
        if (entry.offset >= entry.body.byteLength) {
            try { ws.send(JSON.stringify({ t: 'http-res-end', id: clientId })); } catch { /* gone */ }
            data.httpChunks?.delete(clientId);
        }
    }

    function hubFrame(
        ws: any,
        data: Extract<SocketData, { kind: 'hub' }>,
        frame: any,
    ): void {
        const reply = (body: unknown) => { try { ws.send(JSON.stringify(body)); } catch { /* gone */ } };

        if (frame.t === 'machines') {
            reply({ t: 'machines', machines: directory() });
            return;
        }

        // The client's own liveness check on this one connection. A machine's liveness is this
        // relay's business, not the client's — it holds the daemon's connection — but whether the
        // client's own connection is still carrying anything is only knowable here.
        if (frame.t === 'ping') {
            reply({ t: 'pong' });
            return;
        }

        if (frame.t === 'http-credit' && typeof frame.id === 'number') {
            const entry = data.httpChunks?.get(frame.id);
            if (!entry) return;
            const amount = Number(frame.n);
            if (!Number.isFinite(amount) || amount <= 0) return;
            entry.outstanding = Math.max(0, entry.outstanding - amount);
            flushHubHttpChunks(ws, data, frame.id);
            return;
        }

        if (frame.t === 'open' && typeof frame.id === 'number' && typeof frame.tag === 'string' && typeof frame.path === 'string') {
            const daemon = daemons.get(frame.tag);
            if (!daemon) {
                reply({ t: 'close', id: frame.id, code: 4502, reason: 'offline' });
                return;
            }
            const daemonId = daemon.nextId++;
            daemon.hub.set(daemonId, { client: ws, clientId: frame.id });
            data.streams.set(frame.id, { tag: frame.tag, daemonId });
            daemon.ws.send(JSON.stringify({ t: 'ws-open', id: daemonId, path: frame.path, ip: data.ip }));
            return;
        }

        if (frame.t === 'msg' && typeof frame.id === 'number' && typeof frame.data === 'string') {
            const stream = data.streams.get(frame.id);
            const daemon = stream ? daemons.get(stream.tag) : undefined;
            if (!stream || !daemon) {
                reply({ t: 'close', id: frame.id, code: 4502, reason: 'offline' });
                return;
            }
            daemon.ws.send(JSON.stringify({ t: 'ws-msg', id: stream.daemonId, data: frame.data }));
            return;
        }

        if (frame.t === 'close' && typeof frame.id === 'number') {
            const stream = data.streams.get(frame.id);
            data.streams.delete(frame.id);
            const daemon = stream ? daemons.get(stream.tag) : undefined;
            if (!stream || !daemon) return;
            daemon.hub.delete(stream.daemonId);
            daemon.ws.send(JSON.stringify({ t: 'ws-close', id: stream.daemonId, code: frame.code, reason: frame.reason }));
            return;
        }

        if (frame.t === 'http' && typeof frame.id === 'number' && typeof frame.tag === 'string' && typeof frame.path === 'string') {
            const daemon = daemons.get(frame.tag);
            if (!daemon) {
                reply({ t: 'http-res', id: frame.id, status: 502, headers: {}, body: null });
                return;
            }
            const daemonId = daemon.nextId++;
            const timer = setTimeout(() => {
                daemon.pending.delete(daemonId);
                reply({ t: 'http-res', id: frame.id, status: 504, headers: {}, body: null });
            }, httpTimeout);
            daemon.pending.set(daemonId, {
                timer,
                hub: { client: ws, clientId: frame.id },
                request: {
                    tag: frame.tag,
                    method: String(frame.method ?? 'GET'),
                    path: frame.path,
                    ip: data.ip,
                    clientVersion: clientVersionFromHeaders(frame.headers),
                },
            });
            const headers: Record<string, string> = {};
            for (const [k, v] of Object.entries(frame.headers && typeof frame.headers === 'object' ? frame.headers as Record<string, unknown> : {})) {
                if (!HOP_HEADERS.has(k.toLowerCase()) && typeof v === 'string') headers[k] = v;
            }
            headers['x-happy-forwarded-path'] = `/r/${frame.tag}${frame.path.split('?')[0]}`;
            try {
                daemon.ws.send(JSON.stringify({
                    t: 'http',
                    id: daemonId,
                    method: String(frame.method ?? 'GET'),
                    path: frame.path,
                    headers,
                    ip: data.ip,
                    body: frame.body ?? null,
                }));
            } catch {
                clearTimeout(timer);
                daemon.pending.delete(daemonId);
                reply({ t: 'http-res', id: frame.id, status: 502, headers: {}, body: null });
            }
            return;
        }

        if (frame.t === 'stream-open' && typeof frame.id === 'number' && typeof frame.tag === 'string' && typeof frame.path === 'string') {
            const daemon = daemons.get(frame.tag);
            if (!daemon) {
                hubStreamError(ws, frame.id, 502, { error: 'offline' });
                return;
            }
            const streamKind = agentStreamKind(frame.path);
            if (!streamKind) {
                hubStreamError(ws, frame.id, 400, { error: 'stream-path-unsupported' });
                return;
            }
            const streamFeature = agentStreamFeature(streamKind);
            if (!daemon.capabilities.includes(streamFeature)) {
                hubStreamError(ws, frame.id, 501, {
                    error: `${streamFeature}-unsupported`,
                    requiredFeature: streamFeature,
                });
                return;
            }
            const activeStreams = [...daemon.pending.values()].filter((pending) => pending.stream && !pending.stream.closed).length;
            if (activeStreams >= AGENTWIRE_MAX_STREAMS_PER_DAEMON) {
                hubStreamError(ws, frame.id, 429, { error: 'too-many-streams' });
                return;
            }
            const rawCredit = Number(frame.credit);
            const initialCredit = Number.isFinite(rawCredit) && rawCredit > 0
                ? Math.min(rawCredit, AGENTWIRE_STREAM_WINDOW_BYTES)
                : AGENTWIRE_STREAM_WINDOW_BYTES;
            const method = typeof frame.method === 'string' && frame.method.length > 0 ? frame.method : 'GET';
            const headers: Record<string, string> = {};
            for (const [k, v] of Object.entries(frame.headers && typeof frame.headers === 'object' ? frame.headers as Record<string, unknown> : {})) {
                if (!HOP_HEADERS.has(k.toLowerCase()) && typeof v === 'string') headers[k] = v;
            }
            headers['x-happy-forwarded-path'] = `/r/${frame.tag}${frame.path.split('?')[0]}`;
            const state: PendingStream = {
                controller: null,
                queue: [],
                queuedBytes: 0,
                started: false,
                ended: false,
                closed: false,
            };
            const daemonId = daemon.nextId++;
            const timer = setTimeout(() => {
                if (!daemon.pending.delete(daemonId)) return;
                state.closed = true;
                state.queue.length = 0;
                state.queuedBytes = 0;
                hubStreamError(ws, frame.id, 504, { error: 'timeout' });
                try { daemon.ws.send(JSON.stringify({ t: 'shttp-abort', id: daemonId, reason: 'headers timeout' })); } catch { /* gone */ }
            }, httpTimeout);
            daemon.pending.set(daemonId, {
                timer,
                stream: state,
                hub: {
                    client: ws,
                    clientId: frame.id,
                    credit: initialCredit,
                    onClosed: () => { data.httpStreams.delete(frame.id); },
                },
                request: { tag: frame.tag, method, path: frame.path },
            });
            data.httpStreams.set(frame.id, { tag: frame.tag, daemonId });
            try {
                daemon.ws.send(JSON.stringify({
                    t: 'shttp-open',
                    id: daemonId,
                    method,
                    path: frame.path,
                    headers,
                    ip: data.ip,
                    body: typeof frame.body === 'string' ? frame.body : null,
                    credit: initialCredit,
                }));
            } catch {
                clearTimeout(timer);
                daemon.pending.delete(daemonId);
                data.httpStreams.delete(frame.id);
                state.closed = true;
                hubStreamError(ws, frame.id, 502, { error: 'offline' });
            }
            return;
        }

        if (frame.t === 'stream-credit' && typeof frame.id === 'number') {
            const entry = data.httpStreams.get(frame.id);
            const daemon = entry ? daemons.get(entry.tag) : undefined;
            const pending = entry && daemon ? daemon.pending.get(entry.daemonId) : undefined;
            const hub = pending?.hub;
            const amount = Number(frame.n);
            if (!entry || !daemon || !pending?.stream || !hub || hub.credit === undefined) return;
            if (!Number.isFinite(amount) || amount <= 0) return;
            const before = hub.credit;
            hub.credit = Math.min(hub.credit + amount, AGENTWIRE_STREAM_WINDOW_BYTES);
            const accepted = hub.credit - before;
            if (accepted <= 0) return;
            try {
                daemon.ws.send(JSON.stringify({ t: 'shttp-credit', id: entry.daemonId, n: accepted }));
            } catch { /* gone */ }
            flushAgentWireStream(daemon, entry.daemonId, pending);
            return;
        }

        if (frame.t === 'stream-abort' && typeof frame.id === 'number') {
            const entry = data.httpStreams.get(frame.id);
            data.httpStreams.delete(frame.id);
            const daemon = entry ? daemons.get(entry.tag) : undefined;
            if (!entry || !daemon) return;
            abortAgentWireStream(daemon, entry.daemonId, typeof frame.reason === 'string' ? frame.reason : 'client abort');
        }
    }

    function egressSend(daemon: Daemon, frame: Record<string, unknown>): void {
        try { daemon.ws.send(JSON.stringify(frame)); } catch { /* the close handler tears streams down */ }
    }

    /**
     * Opens one raw TCP pipe for an authenticated daemon.
     *
     * Two shapes. Without a route the relay dials the target the daemon named and moves bytes;
     * with one it dials that route's hop and performs the SOCKS5 handshake itself before any
     * byte reaches the daemon, which is what keeps the hop's address and credentials off every
     * machine. In both, the only judgement made is about resources: per-daemon concurrency, a
     * connect deadline, and an idle deadline.
     */
    function openEgress(daemon: Daemon, msg: any): void {
        const id = Number(msg.id);
        const host = typeof msg.host === 'string' ? msg.host.trim() : '';
        const port = Number(msg.port);
        const routeName = typeof msg.route === 'string' ? msg.route.trim() : '';
        if (!Number.isInteger(id) || id < 0 || !host || host.length > 255 || !Number.isInteger(port) || port < 1 || port > 65535) {
            if (Number.isInteger(id)) egressSend(daemon, { t: 'eg-err', id, message: 'bad request' });
            return;
        }
        // A named route means this relay dials the hop and speaks SOCKS5 on it; the daemon never
        // learns where the hop is or what it needs. An unknown name is refused, never read as
        // "dial the target directly" — that would put the traffic somewhere nobody chose.
        if (routeName && !routes.has(routeName)) {
            egressSend(daemon, { t: 'eg-err', id, message: 'unknown route' });
            return;
        }
        // `null` is a defined route with no hop: the relay dials the target directly.
        const route = routeName ? routes.get(routeName) : undefined;
        if (daemon.egress.has(id)) {
            egressSend(daemon, { t: 'eg-err', id, message: 'duplicate id' });
            return;
        }
        if (daemon.egress.size >= EGRESS_MAX_STREAMS_PER_DAEMON) {
            egressSend(daemon, { t: 'eg-err', id, message: 'too many streams' });
            return;
        }

        const socket = route ? connectTcp({ host: route.host, port: route.port }) : connectTcp({ host, port });
        socket.setNoDelay(true);
        const egress: Egress = {
            id, socket, route: routeName || undefined, target: `${host}:${port}`, credit: EGRESS_WINDOW_BYTES,
            pending: [], received: 0, sent: 0, openedAt: Date.now(), opened: false, closed: false,
        };
        daemon.egress.set(id, egress);

        const connectTimer = setTimeout(() => {
            if (egress.opened || egress.closed) return;
            egressSend(daemon, { t: 'eg-err', id, message: 'connect timeout' });
            destroyEgress(daemon, id, egress, false, 'connect timeout');
        }, EGRESS_CONNECT_TIMEOUT_MS);

        /**
         * The pipe is usable. Told to the daemon only now: a route's handshake bytes are the
         * relay's own conversation with the hop, and letting the daemon's stream start before it
         * finishes would interleave them with the target's.
         */
        const open = (): void => {
            clearTimeout(connectTimer);
            if (egress.closed || egress.opened) return;
            egress.opened = true;
            egressSend(daemon, { t: 'eg-ok', id });
            // Reset by any read or write, so this measures silence on the connection rather than
            // time since it opened — a long download is not idle, an abandoned tunnel is.
            socket.setTimeout(EGRESS_IDLE_TIMEOUT_MS, () => destroyEgress(daemon, id, egress, true, 'idle'));
            socket.on('data', (buf: Buffer) => {
                if (egress.closed) return;
                egress.received += buf.length;
                for (let offset = 0; offset < buf.length; offset += EGRESS_CHUNK_BYTES) {
                    egress.pending.push(Buffer.from(buf.subarray(offset, offset + EGRESS_CHUNK_BYTES)));
                }
                flushEgress(daemon, egress);
            });
            // The target closed its write side. The daemon is told so it can half-close in turn
            // while still reading what the target already sent.
            socket.on('end', () => {
                if (!egress.closed) egressSend(daemon, { t: 'eg-half', id });
            });
            socket.resume();
        };

        socket.on('connect', () => {
            if (egress.closed) { socket.destroy(); return; }
            if (!route) {
                open();
                return;
            }
            socks5Connect(socket, host, port, route).then(open).catch((error: unknown) => {
                clearTimeout(connectTimer);
                if (egress.closed) return;
                egressSend(daemon, {
                    t: 'eg-err', id,
                    message: error instanceof Error ? error.message : 'socks5 failed',
                });
                destroyEgress(daemon, id, egress, false, 'socks5 failed');
            });
        });
        socket.on('close', () => {
            clearTimeout(connectTimer);
            if (egress.closed) return;
            egress.closed = true;
            if (egress.opened) egressSend(daemon, { t: 'eg-close', id });
            daemon.egress.delete(id);
            logEgress(daemon, egress, 'closed');
        });
        socket.on('error', (error) => {
            clearTimeout(connectTimer);
            const code = (error as NodeJS.ErrnoException).code ?? 'error';
            if (!egress.opened && !egress.closed) {
                egressSend(daemon, { t: 'eg-err', id, message: `connect failed: ${code}` });
                destroyEgress(daemon, id, egress, false, `error ${code}`);
                return;
            }
            destroyEgress(daemon, id, egress, true, `error ${code}`);
        });
    }

    /** Sends whatever the credit window allows, and pauses the target while it does not. */
    function flushEgress(daemon: Daemon, egress: Egress): void {
        if (egress.closed) return;
        while (egress.pending.length > 0 && egress.credit >= egress.pending[0].length) {
            const chunk = egress.pending.shift()!;
            egress.credit -= chunk.length;
            egressSend(daemon, { t: 'eg-data', id: egress.id, d: chunk.toString('base64') });
        }
        const backlogged = egress.pending.length > 0;
        if (backlogged && !egress.socket.isPaused()) {
            egress.socket.pause();
        } else if (!backlogged && egress.socket.isPaused()) {
            egress.socket.resume();
        }
    }

    function destroyEgress(daemon: Daemon, id: number, egress: Egress, notifyDaemon: boolean, why: string): void {
        if (!egress.closed) {
            egress.closed = true;
            daemon.egress.delete(id);
            if (notifyDaemon) egressSend(daemon, { t: 'eg-close', id });
            logEgress(daemon, egress, why);
        }
        egress.pending.length = 0;
        try { egress.socket.destroy(); } catch { /* gone */ }
    }

    /** Host, route name, byte counts and lifetime only: the hop and its credentials stay out. */
    function logEgress(daemon: Daemon, egress: Egress, what: string): void {
        const via = egress.route ? ` via ${egress.route}` : '';
        console.log(`[egress] ${daemon.tag.slice(0, 8)} -> ${egress.target}${via} ${what} rx=${egress.received} tx=${egress.sent} ms=${Date.now() - egress.openedAt}`);
    }

    function headersToRecord(headers: Headers): Record<string, string> {
        const record: Record<string, string> = {};
        headers.forEach((value, key) => { record[key] = value; });
        return record;
    }

    function hubStreamError(client: any, clientId: number, status: number, body: unknown): void {
        try {
            client.send(JSON.stringify({
                t: 'stream-error',
                id: clientId,
                status,
                headers: { 'content-type': 'application/json' },
                body: Buffer.from(JSON.stringify(body)).toString('base64'),
            }));
        } catch { /* client gone */ }
    }

    /** Hands queued bytes to the HTTP body and returns credit once they leave this queue. */
    function flushAgentWireStream(daemon: Daemon, id: number, p: Pending): void {
        const state = p.stream;
        if (!state || state.closed) return;
        if (p.hub && p.hub.credit !== undefined) {
            flushHubHttpStream(daemon, id, p);
            return;
        }
        let credited = 0;
        while (state.queue.length > 0 && state.controller && (state.controller.desiredSize ?? 0) > 0) {
            const chunk = state.queue.shift()!;
            state.queuedBytes -= chunk.length;
            try {
                state.controller.enqueue(chunk);
            } catch {
                abortAgentWireStream(daemon, id, 'enqueue failed');
                return;
            }
            credited += chunk.length;
        }
        if (credited > 0) {
            try { daemon.ws.send(JSON.stringify({ t: 'shttp-credit', id, n: credited })); } catch { /* gone */ }
        }
        if (state.queue.length === 0 && state.ended && !state.closed) {
            state.closed = true;
            clearTimeout(p.timer);
            daemon.pending.delete(id);
            try { state.controller?.close(); } catch { /* already closed */ }
        }
    }

    /**
     * Hands queued bytes to a hub client's multiplexed stream, bounded by the client's credit.
     * Credit is returned to the daemon only when the hub client asks for more, so a slow App
     * cannot make either the relay or the daemon buffer without bound.
     */
    function flushHubHttpStream(daemon: Daemon, id: number, p: Pending): void {
        const state = p.stream;
        const hub = p.hub;
        if (!state || state.closed || !hub || hub.credit === undefined) return;
        while (state.queue.length > 0 && hub.credit > 0) {
            const next = state.queue[0]!;
            const take = Math.min(next.length, hub.credit, AGENTWIRE_STREAM_MAX_CHUNK_BYTES);
            if (take <= 0) break;
            let chunk: Uint8Array;
            if (take === next.length) {
                chunk = state.queue.shift()!;
            } else {
                chunk = next.subarray(0, take);
                state.queue[0] = next.subarray(take);
            }
            state.queuedBytes -= take;
            hub.credit -= take;
            try {
                hub.client.send(JSON.stringify({
                    t: 'stream-data',
                    id: hub.clientId,
                    d: Buffer.from(chunk).toString('base64'),
                }));
            } catch {
                abortAgentWireStream(daemon, id, 'hub client gone');
                return;
            }
        }
        if (state.queue.length === 0 && state.ended && !state.closed) {
            state.closed = true;
            clearTimeout(p.timer);
            daemon.pending.delete(id);
            try { hub.client.send(JSON.stringify({ t: 'stream-end', id: hub.clientId })); } catch { /* gone */ }
            hub.onClosed?.();
        }
    }

    /** Ends one streamed response and tells the daemon to stop producing for it. */
    function abortAgentWireStream(daemon: Daemon, id: number, reason: string): void {
        const p = daemon.pending.get(id);
        const state = p?.stream;
        if (!p || !state || state.closed) return;
        state.closed = true;
        state.queue.length = 0;
        state.queuedBytes = 0;
        clearTimeout(p.timer);
        daemon.pending.delete(id);
        try { daemon.ws.send(JSON.stringify({ t: 'shttp-abort', id, reason })); } catch { /* gone */ }
        if (p.hub && p.hub.credit !== undefined) {
            try {
                p.hub.client.send(JSON.stringify({ t: 'stream-error', id: p.hub.clientId, message: reason }));
            } catch { /* client gone */ }
            p.hub.onClosed?.();
            return;
        }
        if (!state.started) {
            p.resolve?.(json(502, { error: 'stream aborted' }));
            try { state.controller?.close(); } catch { /* gone */ }
        } else {
            try { state.controller?.close(); } catch { /* gone */ }
        }
    }

    function terminatePendingStream(p: Pending, status: number, error: string): void {
        clearTimeout(p.timer);
        const state = p.stream;
        if (!state) return;
        if (state.closed) return;
        state.closed = true;
        state.queue.length = 0;
        state.queuedBytes = 0;
        if (p.hub && p.hub.credit !== undefined) {
            if (!state.started) {
                hubStreamError(p.hub.client, p.hub.clientId, status, { error });
            } else {
                try {
                    p.hub.client.send(JSON.stringify({ t: 'stream-error', id: p.hub.clientId, message: error }));
                } catch { /* gone */ }
            }
            p.hub.onClosed?.();
            return;
        }
        if (!state.started) {
            p.resolve?.(json(status, { error }));
            try { state.controller?.close(); } catch { /* gone */ }
        } else {
            try { state.controller?.close(); } catch { /* gone */ }
        }
    }

    function teardown(daemon: Daemon) {
        for (const [id, egress] of [...daemon.egress]) {
            destroyEgress(daemon, id, egress, false, 'daemon gone');
        }
        for (const p of daemon.pending.values()) {
            clearTimeout(p.timer);
            if (p.stream) {
                terminatePendingStream(p, 502, 'offline');
                continue;
            }
            if (p.hub) {
                try { p.hub.client.send(JSON.stringify({ t: 'http-res', id: p.hub.clientId, status: 502, headers: {}, body: null })); } catch { /* gone */ }
                continue;
            }
            p.resolve?.(json(502, { error: 'offline' }));
        }
        daemon.pending.clear();
        for (const stream of daemon.hub.values()) {
            try { stream.client.send(JSON.stringify({ t: 'close', id: stream.clientId, code: 4502, reason: 'offline' })); } catch { /* gone */ }
        }
        daemon.hub.clear();
        for (const c of daemon.clients.values()) {
            try { c.close(4502, 'offline'); } catch { /* gone */ }
        }
        daemon.clients.clear();
    }

    return {
        // Bun reports the bound port only once listening; the requested one is what it bound unless
        // it was 0, in which case the OS chose and `server.port` has it.
        port: server.port ?? options.port,
        stop: () => {
            clearInterval(sweep);
            if (directoryBroadcastTimer) {
                clearTimeout(directoryBroadcastTimer);
                directoryBroadcastTimer = null;
            }
            for (const daemon of daemons.values()) {
                for (const [id, egress] of [...daemon.egress]) {
                    destroyEgress(daemon, id, egress, false, 'relay stopped');
                }
                for (const [id, p] of [...daemon.pending]) {
                    if (!p.stream) continue;
                    terminatePendingStream(p, 502, 'relay stopped');
                    daemon.pending.delete(id);
                }
            }
            server.stop(true);
        },
        daemonCount: () => [...daemons.values()].filter((daemon) => daemon.lane === 'control').length,
    };
}
