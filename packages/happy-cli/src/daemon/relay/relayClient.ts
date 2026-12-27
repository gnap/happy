/**
 * Keeps one outbound connection to a public relay and serves the local LAN API through it.
 *
 * The relay is only a pipe: every request it hands us is replayed against 127.0.0.1:<lanPort>, so
 * the LAN server's own challenge-response auth still decides who gets in. Nothing here widens what
 * the LAN API exposes -- it only changes how the bytes arrive.
 */
import type { Duplex } from 'node:stream';
import { logger } from '@/ui/logger';
import { deriveRelayIdentity, signRegistration, type RelayIdentity } from './identity';
import { RelayEgressStream } from './egressStream';

export type RelayClientOptions = {
  /** `wss://host[:port]` of the relay. */
  relayUrl: string;
  machineKey: Uint8Array;
  lanPort: number;
  /** Fired when registration succeeds / the connection drops. */
  onStatus?: (connected: boolean) => void;
  /**
   * What this daemon has, for the relay's directory.
   *
   * The relay answers "which machines, and what sessions" for every App that asks, the way the
   * server does — and it can only do that because each daemon publishes its own summary. It is the
   * same list the LAN API serves, so this says nothing the relay could not already fetch through
   * itself; publishing it is what saves every App a per-machine round trip and a per-machine socket.
   */
  getSessions?: () => unknown[];
  /**
   * Where this machine says it can be reached, from its own log.
   *
   * The relay's directory carries it for the same reason it carries the session list — a client
   * should not have to ask each machine — and for one more: an App whose server is unreachable has
   * no other way to learn a LAN address, which is exactly the client that wants one. The relay
   * stores the blob without reading it, so nothing here needs the relay to know the shape.
   */
  getReachable?: () => { endpoints: unknown[]; at: number; rev: number } | null;
  /** Vault public key + machine-key proof published in the control registration. */
  getVaultKey?: () => { publicKey: string; proof: string } | null;
  /** Called when the relay says a vault changed, so the daemon can refresh immediately. */
  onVaultUpdated?: () => void;
  minBackoffMs?: number;
  maxBackoffMs?: number;
  /** Number of egress lanes this client opens (defaults to HAPPY_RELAY_EGRESS_LANES / 2). */
  egressLanes?: number;
  /**
   * Egress-only client: no control connection, no directory/App routes; only egress lanes.
   * Used by the local services proxy process so it never replaces the daemon's control lane.
   */
  egressOnly?: boolean;
};

export type RelayClientHandle = {
  identity: RelayIdentity;
  isConnected: () => boolean;
  /**
   * Publishes the directory now instead of at the next tick.
   *
   * Called when the machine's log moves — a session starting, an address changing — so the relay's
   * answer is as fresh as the machine's own state is, without a client polling for it.
   */
  publishDirectory: () => void;
  /**
   * Opens a raw TCP pipe through the relay to `host:port`, as a duplex byte stream.
   *
   * The relay is the only party that can reach some of the machines a session's proxy is pointed
   * at; this is how the daemon reaches them without a second connection or a second address. The
   * stream is the transport, not the protocol: the caller speaks SOCKS5 over it.
   *
   * With `route`, the relay dials that route's own hop and speaks SOCKS5 on the daemon's behalf —
   * the hop, its address and its credentials stay on the relay, and the bytes here are already the
   * target's.
   */
  openEgress: (host: string, port: number, route?: string) => Promise<Duplex>;
  stop: () => void;
};

/** The relay closes a connection rather than deliver a frame larger than this. */
const RELAY_MAX_FRAME_BYTES = 8 * 1024 * 1024;

/**
 * How often to check whether this daemon's session list changed.
 *
 * A poll rather than a hook into the session lifecycle: the list is already computed on demand for
 * the LAN API, comparing it costs one stringify, and a session appearing is not urgent enough to
 * justify threading a notification through every path that starts or ends one.
 */
const DIRECTORY_PUBLISH_INTERVAL_MS = 5_000;
/**
 * How often the local end of a relayed stream is pinged.
 *
 * The relay's own pings stop at its multiplexed connection, and the App deliberately does not
 * heartbeat relay routes — the relay is the one holding them, so liveness there is the relay's to
 * know. That leaves this socket carrying nothing at all while a session is quiet, and this hop's
 * runtime ended such a stream after two minutes of it: the LAN server logged the close as
 * "WebSocket timed out from inactivity". Every quiet stream would then die every two minutes, its
 * next message waiting for the reconnect. A protocol-level ping half a minute apart keeps the hop
 * from ever being silent, and because the LAN server answers it, it gives this side something to
 * hear as well. It is handled by the stack at either end, so it never becomes a frame the relay or
 * the App has to understand.
 */
const LOCAL_SOCKET_PING_INTERVAL_MS = 30_000;
/**
 * How much queued output means this socket is not keeping up.
 *
 * The directory frames — every session's summary, every five seconds — are this client's own
 * traffic, and on a slow or flapping uplink they are what fills the queue first. Once queued
 * output passes this, there is no point adding more: it would sit behind the backlog and make
 * every egress frame behind it later still.
 */
const PUBLISH_HOLD_BYTES = 256 * 1024;
/**
 * How long a backed-up socket is given before it is treated as dead.
 *
 * A socket that drops without a close event — a WiFi hop that forgets the flow, a NAT that
 * expired the mapping — keeps accepting writes into its kernel buffer forever. Nothing in the
 * WebSocket API notices; the daemon's own traffic just stops arriving. Three checks at this
 * interval is long enough for a genuinely slow link to drain and short enough that a session is
 * not left mute for minutes.
 */
const BACKLOG_CHECK_INTERVAL_MS = 10_000;
const BACKLOG_DEAD_BYTES = 512 * 1024;
const BACKLOG_DEAD_CHECKS = 3;
/**
 * Heartbeat cadence and deadline, used only when the relay advertises support.
 *
 * Application-level rather than WebSocket control frames: the Bun client answers pings but exposes
 * no pong event, so a control-frame ping is a liveness check the daemon cannot read the answer to.
 * A frame back from the relay is proof both directions still carry traffic.
 */
const HEARTBEAT_INTERVAL_MS = 20_000;
const HEARTBEAT_TIMEOUT_MS = 45_000;
/**
 * How long an egress open is given before it is called a failure.
 *
 * The open is a frame on a socket shared with everything else this daemon sends, and the largest
 * thing on it is a model request's context. On a lossy uplink a frame can therefore sit behind
 * megabytes of older frames for tens of seconds — not because the relay or the hop is slow, but
 * because the link is. Fifteen seconds called that a dead relay; a minute lets the backlog clear.
 *
 * A genuinely unreachable target is still answered quickly: the relay's own connect deadline is
 * ten seconds and it sends `eg-err`, which ends the wait immediately.
 */
const EGRESS_OPEN_TIMEOUT_MS = 60_000;
/**
 * How many egress connections this daemon keeps beside the control one.
 *
 * One connection is one queue: a model request's context upload holds the head while another
 * request's open waits behind it. A small pool puts independent streams on independent sockets.
 * Two is the default because it is the smallest number that removes the common collision (a
 * foreground turn and a background one); more is available for machines that run many at once.
 */
const EGRESS_LANES = (() => {
  const raw = Number(process.env.HAPPY_RELAY_EGRESS_LANES ?? '2');
  return Number.isInteger(raw) && raw >= 1 && raw <= 8 ? raw : 2;
})();

/** One egress connection: its socket, its stream count, and its own reconnect state. */
type EgressLane = {
  slot: number;
  ws: WebSocket | null;
  ready: boolean;
  streams: number;
  backoff: number;
  retry: ReturnType<typeof setTimeout> | null;
  ping: ReturnType<typeof setInterval> | null;
  lastFrameAt: number;
};
const STRIP_REQUEST_HEADERS = new Set(['host', 'connection', 'content-length', 'accept-encoding']);
const STRIP_RESPONSE_HEADERS = new Set(['content-length', 'content-encoding', 'transfer-encoding', 'connection']);

/** Versioned streaming path for Happy Harness SSE; keeps legacy `/lan/...` on the buffered `http` frame. */
const AGENTWIRE_PATH_PREFIX = '/agentwire/';
const AGENTWIRE_SSE_FEATURE = 'agentwire-sse';
const AGENT_API_SSE_FEATURE = 'agent-api-sse';
const AGENT_API_STREAM_PATH = '/v0/events/stream';
/** Must match the relay's window so credit is returned against the same bound. */
const AGENTWIRE_STREAM_WINDOW_BYTES = 256 * 1024;
const AGENTWIRE_STREAM_MAX_CHUNK_BYTES = 64 * 1024;

type AgentStreamKind = 'agentwire' | 'agent-api';

function agentStreamKind(path: unknown): AgentStreamKind | null {
  if (typeof path !== 'string') return null;
  const pathname = path.split('?')[0];
  if (pathname === '/agentwire' || pathname.startsWith(AGENTWIRE_PATH_PREFIX)) return 'agentwire';
  if (pathname === AGENT_API_STREAM_PATH) return 'agent-api';
  return null;
}

function agentStreamFeature(kind: AgentStreamKind): string {
  return kind === 'agentwire' ? AGENTWIRE_SSE_FEATURE : AGENT_API_SSE_FEATURE;
}

function agentWireUnsupportedResponse(id: number, kind: AgentStreamKind = 'agentwire'): unknown {
  const feature = agentStreamFeature(kind);
  return {
    t: 'http-res',
    id,
    status: 501,
    headers: { 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify({
      error: `${feature}-unsupported`,
      requiredFeature: feature,
    })).toString('base64'),
  };
}

function agentWireErrorFrame(id: number, status: number, body: unknown): unknown {
  return {
    t: 'shttp-error',
    id,
    status,
    headers: { 'content-type': 'application/json' },
    body: Buffer.from(JSON.stringify(body)).toString('base64'),
  };
}

type StreamingHttpEntry = {
  readonly key: string;
  readonly id: number;
  readonly connectionId: number;
  readonly controller: AbortController;
  credit: number;
  aborted: boolean;
  wake: (() => void) | null;
  abort: (reason: string) => void;
};

export function startRelayClient(options: RelayClientOptions): RelayClientHandle {
  const identity = deriveRelayIdentity(options.machineKey);
  const minBackoff = options.minBackoffMs ?? 1_000;
  const maxBackoff = options.maxBackoffMs ?? 60_000;
  const laneCount = options.egressLanes ?? EGRESS_LANES;
  const control = options.relayUrl.replace(/\/+$/, '').replace(/^http/, 'ws') + '/daemon';
  let stopped = false;
  let connected = false;
  let socket: WebSocket | null = null;
  let backoff = minBackoff;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  /** The summary last published, so an unchanged one is not re-sent every tick. */
  let publishedSessions: string | null = null;
  /** The address set last published, deduped the same way. */
  let publishedReachable: string | null = null;
  let directoryTimer: ReturnType<typeof setInterval> | null = null;
  /** Consecutive health checks that found the socket backed up past the point of recovery. */
  let backlogChecks = 0;
  /**
   * How to write to the *registered* connection, or null while there is none.
   *
   * Set once registration completes rather than captured per attempt: the session list is published
   * on a timer that outlives any one connection, and writing through a stale socket would report
   * success for a frame nobody received.
   */
  let publishFrame: ((frame: unknown) => void) | null = null;
  /** Egress pipes currently open through the registered connection, by the id we chose. */
  const egressStreams = new Map<number, RelayEgressStream>();
  /**
   * Egress opens waiting for the relay's `eg-ok`/`eg-err`.
   *
   * Kept apart from `egressStreams` so a failed connect can reject its caller with the reason the
   * relay gave, rather than surfacing later as a stream that closes for no visible cause.
   */
  const egressOpening = new Map<number, {
    resolve: (stream: RelayEgressStream) => void;
    reject: (error: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  }>();
  let nextEgressId = 1;
  /** Set once the relay says it keeps a pool; until then everything rides the control socket. */
  let egressPool = false;
  const egressLanes: EgressLane[] = [];
  /** Which socket each pipe rides, so a lane's death only takes its own pipes with it. */
  const laneOfStream = new Map<number, EgressLane | 'control'>();

  /** The egress connection a new pipe should use: the ready one with the fewest pipes on it. */
  const pickEgressLane = (): EgressLane | 'control' | null => {
    const ready = egressLanes.filter((lane) => lane.ready && lane.ws);
    if (ready.length > 0) {
      return ready.reduce((best, lane) => (lane.streams < best.streams ? lane : best));
    }
    return publishFrame ? 'control' : null;
  };

  const openEgress = (host: string, port: number, route?: string): Promise<Duplex> => {
    if (stopped) return Promise.reject(new Error('relay is not connected'));
    const lane = pickEgressLane();
    if (!lane) return Promise.reject(new Error('relay is not connected'));
    const send = lane === 'control'
      ? publishFrame!
      : (frame: unknown) => { try { lane.ws?.send(JSON.stringify(frame)); } catch { /* the lane's close handler tears it down */ } };
    const id = nextEgressId++;
    return new Promise<Duplex>((resolve, reject) => {
      const stream = new RelayEgressStream(id, (frame) => {
        try { send(frame); } catch { /* the close handler tears it down */ }
      });
      egressStreams.set(id, stream);
      laneOfStream.set(id, lane);
      if (lane !== 'control') lane.streams += 1;
      logger.debug(`[relay] egress ${lane === 'control' ? 'control' : `lane#${lane.slot}`} streams=${lane === 'control' ? '-' : lane.streams} -> ${host}:${port}`);
      stream.once('close', () => {
        egressStreams.delete(id);
        const used = laneOfStream.get(id);
        laneOfStream.delete(id);
        if (used && used !== 'control') used.streams = Math.max(0, used.streams - 1);
      });
      const timer = setTimeout(() => {
        if (!egressOpening.delete(id)) return;
        egressStreams.delete(id);
        stream.destroy();
        reject(new Error('relay egress timed out'));
      }, EGRESS_OPEN_TIMEOUT_MS);
      (timer as unknown as { unref?: () => void }).unref?.();
      egressOpening.set(id, {
        resolve: (open) => { clearTimeout(timer); resolve(open); },
        reject: (error) => { clearTimeout(timer); egressStreams.delete(id); stream.destroy(); reject(error); },
        timer,
      });
      try {
        send(route ? { t: 'eg-open', id, host, port, route } : { t: 'eg-open', id, host, port });
      } catch (error) {
        clearTimeout(timer);
        egressOpening.delete(id);
        egressStreams.delete(id);
        stream.destroy();
        reject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  };

  /** Whether this connection is too backed up to take another directory frame. */
  const publishHeld = (): boolean => {
    const buffered = (socket as unknown as { bufferedAmount?: number } | null)?.bufferedAmount;
    return typeof buffered === 'number' && buffered > PUBLISH_HOLD_BYTES;
  };

  /** Sends the session list the relay publishes, if it is different from the last one. */
  const publishSessions = () => {
    const send = publishFrame;
    if (!send || stopped || publishHeld()) return;
    let sessions: unknown[];
    try {
      sessions = options.getSessions?.() ?? [];
    } catch (error) {
      logger.debug(`[relay] could not read the session list: ${String(error)}`);
      return;
    }
    const encoded = JSON.stringify(sessions);
    if (encoded === publishedSessions) return;
    publishedSessions = encoded;
    try { send({ t: 'sessions', sessions }); } catch { /* the close handler reconnects */ }
  };

  /**
   * Sends where this machine can be reached, if it is different from the last one.
   *
   * Read from the machine's log rather than from the publisher directly: the log is what a LAN
   * reader replays, so the relay's answer and the LAN answer come from the same entry, and a
   * machine that has recorded an address has it on every channel or on none.
   */
  const publishReachable = () => {
    const send = publishFrame;
    if (!send || stopped || publishHeld()) return;
    let reachable: { endpoints: unknown[]; at: number; rev: number } | null;
    try {
      reachable = options.getReachable?.() ?? null;
    } catch (error) {
      logger.debug(`[relay] could not read the endpoints: ${String(error)}`);
      return;
    }
    if (!reachable) return;
    const encoded = JSON.stringify(reachable);
    if (encoded === publishedReachable) return;
    publishedReachable = encoded;
    try { send({ t: 'reachable', ...reachable }); } catch { /* the close handler reconnects */ }
  };

  /**
   * Watches the socket for the failure a close event does not report: a connection that is dead
   * underneath but still writable. Closing it is what starts the existing reconnect path.
   */
  const healthTimer = setInterval(() => {
    const ws = socket;
    if (stopped || !ws) { backlogChecks = 0; return; }
    const buffered = (ws as unknown as { bufferedAmount?: number }).bufferedAmount ?? 0;
    backlogChecks = buffered > BACKLOG_DEAD_BYTES ? backlogChecks + 1 : 0;
    if (backlogChecks < BACKLOG_DEAD_CHECKS) return;
    backlogChecks = 0;
    logger.warn(`[relay] uplink stalled with ${buffered} bytes queued; reconnecting`);
    try { ws.close(4001, 'uplink stalled'); } catch { /* onclose follows */ }
  }, BACKLOG_CHECK_INTERVAL_MS);
  (healthTimer as unknown as { unref?: () => void }).unref?.();

  /** Everything the relay's directory is built from. */
  const publishDirectory = () => {
    publishSessions();
    publishReachable();
  };

  const setConnected = (value: boolean) => {
    if (connected !== value) {
      connected = value;
      options.onStatus?.(value);
    }
  };


  /** The egress frames, handled the same wherever they arrive — control socket or a lane. */
  const handleEgressFrame = (msg: any): void => {
    if (msg.t === 'eg-ok') {
        const id = Number(msg.id);
        const opening = egressOpening.get(id);
        const stream = egressStreams.get(id);
        if (opening) {
          egressOpening.delete(id);
          if (stream) opening.resolve(stream);
          else opening.reject(new Error('relay egress closed while opening'));
        }
      } else if (msg.t === 'eg-err') {
        const opening = egressOpening.get(Number(msg.id));
        if (opening) {
          egressOpening.delete(Number(msg.id));
          opening.reject(new Error(String(msg.message ?? 'relay egress failed')));
        }
      } else if (msg.t === 'eg-data') {
        const stream = egressStreams.get(Number(msg.id));
        if (stream && typeof msg.d === 'string') stream.receiveData(Buffer.from(msg.d, 'base64'));
      } else if (msg.t === 'eg-credit') {
        const stream = egressStreams.get(Number(msg.id));
        stream?.addCredit(Number(msg.n) || 0);
      } else if (msg.t === 'eg-half') {
        egressStreams.get(Number(msg.id))?.remoteHalf();
      } else if (msg.t === 'eg-close') {
        const id = Number(msg.id);
        const stream = egressStreams.get(id);
        egressStreams.delete(id);
        stream?.remoteClose();
        const opening = egressOpening.get(id);
        if (opening) {
          egressOpening.delete(id);
          opening.reject(new Error('relay egress closed'));
        }
    }
  };

  /** Relay connection generation; keeps stream ids from colliding across a reconnect. */
  let nextConnectionId = 0;
  /** Whether the registered relay advertised the independent AgentWire streaming path. */
  let relayAgentWireSse = false;
  /** Whether the registered relay advertised the official Agent API event-stream path. */
  let relayAgentApiSse = false;
  const streamingHttp = new Map<string, StreamingHttpEntry>();

  /**
   * Replays one streamed AgentWire response against the local LAN server.
   *
   * Chunks go out as independent `shttp-data` frames rather than one buffered body, and the
   * relay's byte credit applies backpressure so a slow App cannot grow either side's queue.
   * Aborting the controller cancels the local SSE fetch when the App disconnects.
   */
  const forwardStreamingHttp = async (
    msg: any,
    connectionId: number,
    send: (frame: unknown) => void,
  ): Promise<void> => {
    const id = Number(msg.id);
    const path = typeof msg.path === 'string' ? msg.path : '';
    const pathKind = agentStreamKind(path);
    if (!Number.isInteger(id) || id < 0 || !pathKind) {
      if (Number.isInteger(id) && id >= 0) {
        send(agentWireErrorFrame(id, 400, { error: 'bad agentwire request' }));
      }
      return;
    }
    const key = `${connectionId}:${id}`;
    if (streamingHttp.has(key)) return;
    const initialCredit = Number(msg.credit);
    const controller = new AbortController();
    const entry: StreamingHttpEntry = {
      key,
      id,
      connectionId,
      controller,
      credit: Number.isFinite(initialCredit) && initialCredit > 0
        ? Math.min(initialCredit, AGENTWIRE_STREAM_WINDOW_BYTES)
        : AGENTWIRE_STREAM_WINDOW_BYTES,
      aborted: false,
      wake: null,
      abort: () => { /* replaced below */ },
    };
    const abort = (reason: string): void => {
      if (entry.aborted) return;
      entry.aborted = true;
      const wake = entry.wake;
      entry.wake = null;
      streamingHttp.delete(key);
      wake?.();
      try { entry.controller.abort(new Error(reason)); } catch { /* already closed */ }
    };
    entry.abort = abort;
    streamingHttp.set(key, entry);

    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(msg.headers ?? {})) {
      if (!STRIP_REQUEST_HEADERS.has(k.toLowerCase())) headers[k] = String(v);
    }
    if (msg.ip) headers['x-happy-client-ip'] = String(msg.ip);
    const method = typeof msg.method === 'string' && msg.method.length > 0 ? msg.method : 'GET';
    const body = method === 'GET' || method === 'HEAD' || !msg.body
      ? undefined
      : Buffer.from(String(msg.body), 'base64');

    let res: Response;
    try {
      res = await fetch(`http://127.0.0.1:${options.lanPort}${path}`, {
        method,
        headers,
        ...(body ? { body } : {}),
        signal: controller.signal,
      });
    } catch (error) {
      streamingHttp.delete(key);
      if (!entry.aborted) send(agentWireErrorFrame(id, 502, { error: String(error) }));
      return;
    }
    if (entry.aborted) {
      streamingHttp.delete(key);
      return;
    }

    const outHeaders: Record<string, string> = {};
    res.headers.forEach((v, k) => { if (!STRIP_RESPONSE_HEADERS.has(k)) outHeaders[k] = v; });
    send({ t: 'shttp-head', id, status: res.status, headers: outHeaders });
    if (!res.body) {
      streamingHttp.delete(key);
      send({ t: 'shttp-end', id });
      return;
    }

    const reader = res.body.getReader();
    try {
      while (!entry.aborted) {
        if (entry.credit <= 0) {
          await new Promise<void>((resolve) => { entry.wake = resolve; });
          entry.wake = null;
          continue;
        }
        const { done, value } = await reader.read();
        if (entry.aborted) break;
        if (done) {
          streamingHttp.delete(key);
          send({ t: 'shttp-end', id });
          return;
        }
        if (!value || value.byteLength === 0) continue;
        let offset = 0;
        while (offset < value.byteLength && !entry.aborted) {
          if (entry.credit <= 0) {
            await new Promise<void>((resolve) => { entry.wake = resolve; });
            entry.wake = null;
            continue;
          }
          const take = Math.min(value.byteLength - offset, entry.credit, AGENTWIRE_STREAM_MAX_CHUNK_BYTES);
          if (take <= 0) break;
          send({
            t: 'shttp-data',
            id,
            d: Buffer.from(value.subarray(offset, offset + take)).toString('base64'),
          });
          entry.credit -= take;
          offset += take;
        }
      }
    } catch (error) {
      if (!entry.aborted) {
        streamingHttp.delete(key);
        send({ t: 'shttp-error', id, message: String(error) });
      }
    } finally {
      try { await reader.cancel(); } catch { /* gone */ }
      if (!entry.aborted) streamingHttp.delete(key);
    }
  };

  const connect = () => {
    if (stopped) return;
    const ws = new WebSocket(control);
    socket = ws;
    const connectionId = ++nextConnectionId;
    const locals = new Map<number, { ws: WebSocket; queue: string[]; open: boolean; keepAlive: ReturnType<typeof setInterval> }>();
    let opened = false;

    const send = (frame: unknown) => {
      try { ws.send(JSON.stringify(frame)); } catch { /* the close handler reconnects */ }
    };

    let lastFrameAt = Date.now();
    let pingTimer: ReturnType<typeof setInterval> | null = null;

    ws.onmessage = (event) => {
      lastFrameAt = Date.now();
      let msg: any;
      try { msg = JSON.parse(String(event.data)); } catch { return; }

      if (msg.t === 'challenge') {
        let vaultKey: { publicKey: string; proof: string } | null = null;
        try { vaultKey = options.getVaultKey?.() ?? null; } catch { /* key publication is best-effort */ }
        send({
          t: 'register',
          pub: Buffer.from(identity.publicKey).toString('base64'),
          sig: signRegistration(identity, msg.nonce),
          ...(vaultKey ? { vaultKey: vaultKey.publicKey, vaultKeyProof: vaultKey.proof } : {}),
          capabilities: [AGENTWIRE_SSE_FEATURE, AGENT_API_SSE_FEATURE],
        });
      } else if (msg.t === 'vault-updated') {
        try { options.onVaultUpdated?.(); } catch { /* vault refresh is best-effort */ }
      } else if (msg.t === 'ok') {
        opened = true;
        backoff = minBackoff;
        setConnected(true);
        // Only when the relay says it answers: an older relay would let every ping go unanswered
        // and this client would reconnect on a schedule for nothing.
        const features: unknown = (msg as { features?: unknown }).features;
        relayAgentWireSse = Array.isArray(features) && features.includes(AGENTWIRE_SSE_FEATURE);
        relayAgentApiSse = Array.isArray(features) && features.includes(AGENT_API_SSE_FEATURE);
        logger.debug(`[relay] registered as ${identity.tag} via ${control} agentwire-sse=${relayAgentWireSse} agent-api-sse=${relayAgentApiSse}`);
        // The directory the relay answers with is built from what daemons publish, so it is sent on
        // registration and again whenever it changes — a session starting or ending is exactly the
        // change an App wants to hear about.
        publishFrame = send;
        publishedSessions = null;
        publishedReachable = null;
        publishDirectory();
        if (Array.isArray(features) && features.includes('ping') && pingTimer === null) {
          pingTimer = setInterval(() => {
            if (stopped || ws.readyState !== WebSocket.OPEN) return;
            if (Date.now() - lastFrameAt > HEARTBEAT_TIMEOUT_MS) {
              logger.warn(`[relay] no frame from the relay in ${Math.round((Date.now() - lastFrameAt) / 1000)}s; reconnecting`);
              try { ws.close(4002, 'heartbeat lost'); } catch { /* onclose follows */ }
              return;
            }
            send({ t: 'ping' });
          }, HEARTBEAT_INTERVAL_MS);
          (pingTimer as any).unref?.();
          logger.debug(`[relay] heartbeat started (every ${HEARTBEAT_INTERVAL_MS / 1000}s, reconnecting after ${HEARTBEAT_TIMEOUT_MS / 1000}s of silence)`);
        }
        // The relay says it keeps a pool: put the data plane on its own sockets, so a large model
        // request no longer queues another stream's open behind itself.
        if (Array.isArray(features) && features.includes('egress-pool') && !egressPool) {
          egressPool = true;
          logger.debug(`[relay] egress pool armed: ${laneCount} lane(s) beside the control connection`);
          for (let slot = 0; slot < laneCount; slot++) connectEgressLane(slot);
        }
        if (directoryTimer === null) {
          directoryTimer = setInterval(publishDirectory, DIRECTORY_PUBLISH_INTERVAL_MS);
          (directoryTimer as any).unref?.();
        }
      } else if (msg.t === 'eg-ok' || msg.t === 'eg-err' || msg.t === 'eg-data' || msg.t === 'eg-credit' || msg.t === 'eg-half' || msg.t === 'eg-close') {
        handleEgressFrame(msg);
      } else if (msg.t === 'http') {
        const bufferedKind = agentStreamKind(msg.path);
        if (bufferedKind) {
          // An older relay forwards every `/r/<tag>/...` request through its buffered HTTP
          // frame. Agent SSE routes cannot be delivered that way, so answer immediately with a
          // structured unsupported response instead of hitting the legacy 12s timeout.
          logger.debug(`[relay] ${bufferedKind} request on legacy relay: ${msg.method} ${msg.path}`);
          send(agentWireUnsupportedResponse(msg.id, bufferedKind));
          return;
        }
        // The query is part of the picture for a history read: `since` is what says whether the
        // reader is taking pages or re-reading the log from the start every time. The client
        // address is what says *who*: every relayed request arrives from the relay's loopback, so
        // without the forwarded address a handshake storm from four devices is indistinguishable
        // from one device doing it four times as often.
        logger.debug(`[relay] http ${msg.method} ${msg.path} from=${msg.ip ?? '-'}`);
        void forwardHttp(msg, options.lanPort).then((res) => {
          if (res && typeof res === 'object' && 'status' in res && (res as { status: number }).status >= 400) {
            logger.debug(`[relay] http-res ${(res as { status: number }).status} ${msg.method} ${msg.path}`);
          }
          const size = JSON.stringify(res).length;
          // Mirrors the relay's maxFrameBytes. A larger frame does not fail cleanly: the relay's
          // runtime drops the whole connection, which reads as a phantom network fault and makes
          // every reader on it retry. Saying so here is what turns that into a diagnosable bug.
          if (size > RELAY_MAX_FRAME_BYTES) {
            logger.warn(`[relay] response too large for the relay: ${msg.method} ${msg.path} bytes=${size}`);
          }
          send(res);
        });
      } else if (msg.t === 'shttp-open') {
        const kind = agentStreamKind(msg.path);
        const negotiated = kind === 'agentwire' ? relayAgentWireSse : kind === 'agent-api' ? relayAgentApiSse : false;
        if (!kind || !negotiated) {
          const id = Number(msg.id);
          if (Number.isInteger(id) && id >= 0) {
            send(agentWireErrorFrame(id, 501, {
              error: kind === 'agent-api' ? 'agent-api-sse-not-negotiated' : 'agentwire-sse-not-negotiated',
            }));
          }
          return;
        }
        logger.debug(`[relay] shttp-open ${String(msg.path).split('?')[0]} from=${msg.ip ?? '-'}`);
        void forwardStreamingHttp(msg, connectionId, send);
      } else if (msg.t === 'shttp-credit') {
        const entry = streamingHttp.get(`${connectionId}:${Number(msg.id)}`);
        const amount = Number(msg.n);
        if (!entry || entry.aborted || !Number.isFinite(amount) || amount <= 0) return;
        entry.credit = Math.min(entry.credit + amount, AGENTWIRE_STREAM_WINDOW_BYTES);
        const wake = entry.wake;
        entry.wake = null;
        wake?.();
      } else if (msg.t === 'shttp-abort') {
        streamingHttp.get(`${connectionId}:${Number(msg.id)}`)?.abort(`relay:${String(msg.reason ?? 'abort')}`);
      } else if (msg.t === 'ws-open') {
        logger.debug(`[relay] ws-open ${String(msg.path).split('?')[0]} from=${msg.ip ?? '-'}`);
        const local = new WebSocket(`ws://127.0.0.1:${options.lanPort}${msg.path}`);
        // Keeps a quiet stream from being closed by the runtime's idle timeout. Only protocol
        // frames are sent: the LAN server answers them itself, so neither the relay nor the App
        // ever sees this. Kept on the entry so every way a stream can end stops it too — a runtime
        // that drops a socket without firing `onclose` must not leave a timer pinging it forever.
        const keepAlive = setInterval(() => {
          try { (local as unknown as { ping?: () => void }).ping?.(); } catch { /* onclose follows */ }
        }, LOCAL_SOCKET_PING_INTERVAL_MS);
        (keepAlive as any).unref?.();
        const entry = { ws: local, queue: [] as string[], open: false, keepAlive };
        locals.set(msg.id, entry);
        local.onopen = () => {
          entry.open = true;
          for (const m of entry.queue) local.send(m);
          entry.queue = [];
        };
        local.onmessage = (e) => { if (typeof e.data === 'string') send({ t: 'ws-msg', id: msg.id, data: e.data }); };
        local.onclose = (e) => {
          clearInterval(keepAlive);
          if (locals.delete(msg.id)) send({ t: 'ws-close', id: msg.id, code: e.code, reason: e.reason });
        };
        local.onerror = () => { /* onclose follows */ };
      } else if (msg.t === 'ws-msg') {
        const entry = locals.get(msg.id);
        if (!entry) {
          logger.debug(`[relay] ws-msg for unknown socket ${String(msg.id)}, dropped`);
          return;
        }
        logger.debug(`[relay] ws-msg -> local socket ${String(msg.id)} bytes=${String(msg.data).length} open=${entry.open}`);
        if (entry.open) entry.ws.send(String(msg.data));
        else entry.queue.push(String(msg.data));
      } else if (msg.t === 'ws-close') {
        const entry = locals.get(msg.id);
        locals.delete(msg.id);
        if (entry) clearInterval(entry.keepAlive);
        try { entry?.ws.close(); } catch { /* gone */ }
      }
    };

    const onGone = (event: any) => {
      logger.debug(`[relay] control closed code=${event?.code} reason=${event?.reason ?? ''} opened=${opened} wasCurrent=${socket === ws}`);
      for (const entry of [...streamingHttp.values()]) {
        if (entry.connectionId === connectionId) entry.abort('relay connection closed');
      }
      if (socket !== ws) return;
      socket = null;
      publishFrame = null;
      relayAgentWireSse = false;
      for (const entry of locals.values()) {
        clearInterval(entry.keepAlive);
        try { entry.ws.close(); } catch { /* gone */ }
      }
      locals.clear();
      // Pipes that rode the control socket are gone with it. Pipes on an egress lane are the
      // lane's own business — its close handler ends those, and the pool reconnects independently.
      for (const [id, opening] of [...egressOpening]) {
        if (laneOfStream.get(id) !== 'control') continue;
        clearTimeout(opening.timer);
        opening.reject(new Error('relay connection closed'));
        egressOpening.delete(id);
      }
      for (const [id, stream] of [...egressStreams]) {
        if (laneOfStream.get(id) !== 'control') continue;
        laneOfStream.delete(id);
        stream.remoteClose();
      }
      setConnected(false);
      if (stopped) return;
      if (pingTimer !== null) { clearInterval(pingTimer); pingTimer = null; }
      // Jitter so a fleet of machines that lost the relay together does not return in lockstep.
      const delay = opened ? minBackoff : backoff;
      const wait = Math.round(delay * (0.75 + Math.random() * 0.5));
      backoff = Math.min(backoff * 2, maxBackoff);
      retryTimer = setTimeout(connect, wait);
      (retryTimer as any).unref?.();
    };
    ws.onclose = onGone;
    ws.onerror = () => { /* onclose follows */ };
  };

  /**
   * One egress connection. It carries pipes and nothing else: no directory, no App routes, no
   * session list. Its own heartbeat and its own backoff, so it can die and return without the
   * control plane noticing anything but the pipes it was carrying.
   */
  const connectEgressLane = (slot: number): void => {
    if (stopped) return;
    const lane: EgressLane = egressLanes[slot] ?? {
      slot, ws: null, ready: false, streams: 0, backoff: minBackoff, retry: null, ping: null, lastFrameAt: Date.now(),
    };
    egressLanes[slot] = lane;
    const ws = new WebSocket(control);
    lane.ws = ws;
    lane.lastFrameAt = Date.now();
    const send = (frame: unknown) => {
      try { ws.send(JSON.stringify(frame)); } catch { /* this lane's close handler reconnects */ }
    };

    ws.onmessage = (event) => {
      lane.lastFrameAt = Date.now();
      let msg: any;
      try { msg = JSON.parse(String(event.data)); } catch { return; }
      if (msg.t === 'challenge') {
        send({
          t: 'register',
          lane: 'egress',
          slot,
          pub: Buffer.from(identity.publicKey).toString('base64'),
          sig: signRegistration(identity, msg.nonce),
        });
      } else if (msg.t === 'ok') {
        lane.ready = true;
        lane.backoff = minBackoff;
        logger.debug(`[relay] egress lane#${slot} registered (pool=${laneCount})`);
        const features: unknown = (msg as { features?: unknown }).features;
        if (Array.isArray(features) && features.includes('ping') && lane.ping === null) {
          lane.ping = setInterval(() => {
            if (stopped || ws.readyState !== WebSocket.OPEN) return;
            if (Date.now() - lane.lastFrameAt > HEARTBEAT_TIMEOUT_MS) {
              logger.warn(`[relay] egress lane#${slot} heard nothing for ${Math.round((Date.now() - lane.lastFrameAt) / 1000)}s; reconnecting`);
              try { ws.close(4002, 'heartbeat lost'); } catch { /* onclose follows */ }
              return;
            }
            send({ t: 'ping' });
          }, HEARTBEAT_INTERVAL_MS);
          (lane.ping as any).unref?.();
        }
      } else {
        handleEgressFrame(msg);
      }
    };

    const onGone = (event: any) => {
      lane.ready = false;
      lane.ws = null;
      if (lane.ping !== null) { clearInterval(lane.ping); lane.ping = null; }
      // Pipes that rode this socket end with it; the relay has already torn its ends down.
      for (const [id, used] of [...laneOfStream]) {
        if (used !== lane) continue;
        const opening = egressOpening.get(id);
        if (opening) { egressOpening.delete(id); clearTimeout(opening.timer); opening.reject(new Error('relay egress lane closed')); }
      }
      logger.debug(`[relay] egress lane#${slot} closed code=${event?.code ?? '-'}; reconnecting`);
      if (stopped) return;
      const wait = Math.round(lane.backoff * (0.75 + Math.random() * 0.5));
      lane.backoff = Math.min(lane.backoff * 2, maxBackoff);
      lane.retry = setTimeout(() => connectEgressLane(slot), wait);
      (lane.retry as any).unref?.();
    };
    ws.onclose = onGone;
    ws.onerror = () => { /* onclose follows */ };
  };

  if (options.egressOnly) {
    // No control registration: open the egress lanes directly under our own slots. The daemon
    // opens zero egress lanes, so these do not replace its control connection or data lanes.
    for (let slot = 0; slot < laneCount; slot++) connectEgressLane(slot);
  } else {
    connect();
  }

  return {
    identity,
    isConnected: () => connected,
    publishDirectory,
    openEgress,
    stop: () => {
      stopped = true;
      for (const entry of [...streamingHttp.values()]) entry.abort('relay client stopped');
      if (retryTimer) clearTimeout(retryTimer);
      if (directoryTimer) { clearInterval(directoryTimer); directoryTimer = null; }
      try { socket?.close(); } catch { /* gone */ }
      for (const lane of egressLanes) {
        if (lane.retry !== null) clearTimeout(lane.retry);
        if (lane.ping !== null) clearInterval(lane.ping);
        try { lane.ws?.close(); } catch { /* gone */ }
      }
      setConnected(false);
    },
  };
}

async function forwardHttp(msg: any, lanPort: number): Promise<unknown> {
  try {
    const headers: Record<string, string> = {};
    for (const [k, v] of Object.entries(msg.headers ?? {})) {
      if (!STRIP_REQUEST_HEADERS.has(k.toLowerCase())) headers[k] = String(v);
    }
    // The request is replayed from loopback, so without this the LAN server sees every relayed
    // client as 127.0.0.1 — and its per-address rate limits then share one bucket between every
    // device arriving through the relay, which is enough to lock a client out of its own daemon.
    if (msg.ip) {
      headers['x-happy-client-ip'] = String(msg.ip);
    }
    const res = await fetch(`http://127.0.0.1:${lanPort}${msg.path}`, {
      method: msg.method,
      headers,
      body: msg.body ? Buffer.from(String(msg.body), 'base64') : undefined,
      signal: AbortSignal.timeout(12_000),
    });
    const out: Record<string, string> = {};
    res.headers.forEach((v, k) => { if (!STRIP_RESPONSE_HEADERS.has(k)) out[k] = v; });
    return { t: 'http-res', id: msg.id, status: res.status, headers: out, body: Buffer.from(await res.arrayBuffer()).toString('base64') };
  } catch (error) {
    return { t: 'http-res', id: msg.id, status: 502, headers: { 'content-type': 'application/json' }, body: Buffer.from(JSON.stringify({ error: String(error) })).toString('base64') };
  }
}
