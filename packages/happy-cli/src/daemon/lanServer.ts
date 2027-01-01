/**
 * Read-only, authenticated LAN API.
 *
 * Lets a client on the same network read this machine's session list without going through
 * the Happy server. This is deliberately SEPARATE from the daemon's control server: that
 * one has no authentication at all and is protected only by being bound to loopback, and it
 * exposes mutation routes (`/spawn-session`, `/stop-session`, `/stop`). Nothing here
 * mutates anything, and the control server is untouched.
 *
 * Authentication is a challenge-response over the machine key — the 32-byte symmetric key
 * the CLI generated at auth time and wrapped into the machine record, which the App already
 * fetches and unwraps. So no new key distribution is needed, and the key never goes on the
 * wire: the client proves possession of it and receives a short-lived bearer token.
 *
 * Deliberately plain HTTP. The payload is read-only metadata and the token is short-lived;
 * the tradeoff is that a sniffer on the LAN can steal the token, which is why the TTL is
 * 90s rather than minutes. A client must be built with the platform's local-network
 * cleartext exception (iOS: NSAllowsLocalNetworking).
 *
 * The module takes its configuration as arguments and never reads `configuration`, so it
 * can be exercised directly against an ephemeral port in tests.
 */

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { hostname, platform } from 'node:os';
import fastify, { type FastifyInstance } from 'fastify';
import websocket, { type WebSocket } from '@fastify/websocket';
import { logger } from '@/ui/logger';
import type { AgentApiRequest, AgentApiResponse } from './agentApiTypes';
import type { SessionLogEntry } from '@/api/sessionLog';
import type { SessionLifecycleResult } from './types';
import type { SessionCondition, SessionDesiredLifecycle, SessionDivergence, SessionPhase } from './sessionStatus';
import type { MachineCapabilitySnapshot, SessionCapabilityView, SessionRequirement } from './machineCapabilities';
import type { CliProxyService } from './cliProxyService';
import { legacyLifecycleEnabled } from './legacySurface';
import { filterLanSessionSummaries, parseLanSnapshotKnown, type LanSnapshotKnownVersions } from './lanSnapshot';
import { emptyHappyHarnessDaemonConfig } from '@/happy-agent/daemonConfig';
import {
  handleMemoryV0Assertion,
  handleMemoryV0Entity,
  handleMemoryV0Retract,
  memoryV0ProofTarget,
  type MemoryV0Memory,
} from './memoryV0Write';

/** How long an issued bearer token stays valid. Short because it travels over cleartext. */
const TOKEN_TTL_MS = 90_000;
/** How long a challenge nonce may be redeemed after being issued. */
const NONCE_TTL_MS = 30_000;

/**
 * `/lan/challenge` is unauthenticated, so its store is a remote memory-exhaustion vector
 * unless bounded. The cap plus the per-IP limiter is the mitigation.
 */
const MAX_TRACKED_NONCES = 512;
const MAX_TRACKED_ADDRESSES = 256;
const RATE_LIMIT_WINDOW_MS = 60_000;
const MAX_CHALLENGES_PER_WINDOW = 30;
const MAX_SESSION_ATTEMPTS_PER_WINDOW = 10;

/** Bodies here are a nonce and a proof; anything larger is abuse. */
const BODY_LIMIT_BYTES = 4096;
/**
 * The session roster's version map: a few hundred sessions with their lineage aliases. It is
 * bounded by `parseLanSnapshotKnown` (5,000 keys), so this is about size, not trust.
 */
const SESSIONS_KNOWN_BODY_LIMIT_BYTES = 1024 * 1024;

/**
 * The control route's body is a permission answer, and one of those is a form the App echoes back
 * whole inside its ciphertext — kilobytes, not bytes. The global limit stays small because the
 * handshake routes are unauthenticated; this route is behind a token and an account proof by the
 * time a body is parsed, so its ceiling is about size, not trust. A 413 here reads to the caller
 * as the machine refusing the action, which is not what happened.
 */
const CONTROL_BODY_LIMIT_BYTES = 256 * 1024;

/**
 * The restart route's ceiling.
 *
 * It carries the caller's profile environment, and a Codex login's `auth.json` is kilobytes of
 * base64; the global 4KB is enough for a nonce, not for a credential. Like the control route, this
 * one is behind a token and an account proof before its body is parsed, so the larger ceiling is
 * about size. The caller treats a 413 as this machine refusing the restart, which it is not.
 */
const RESTART_BODY_LIMIT_BYTES = 256 * 1024;
/** Happy Harness Agent API sends may carry inline images. */
const AGENT_API_BODY_LIMIT_BYTES = 20 * 1024 * 1024;

const PROOF_CONTEXT = 'v1.proof';
const TOKEN_CONTEXT = 'v1.token';

export const LAN_PROTOCOL_VERSION = 1;

export type LanSessionSummary = {
  /**
   * The id the server issued. Absent while the session is still waiting for the server — which
   * is precisely when a reader most needs to see it, so this is not the field to key on.
   */
  happySessionId?: string;
  /**
   * The tag the CLI owns: set at spawn, so a session whose server id does not exist yet is still
   * nameable, and `/lan/tags/:tag/history` can serve it. A session with neither is not listed at
   * all — there would be no way for a reader to ask for it.
   */
  tag?: string;
  /**
   * The server-assigned id when it differs from the stable wire address (the uid of a local-first
   * session). Readers that key the row by uid use this only for server-channel calls.
   */
  serverSessionId?: string;
  /**
   * True when this row's stable address is the lineage uid, not a server id: the session was
   * created locally-first, or has not been named by the server yet. The App keys such a row by
   * uid and merges the server attributes into it when they arrive.
   */
  localFirst?: boolean;
  /**
   * The lineage's public name: an opaque, write-once id the CLI mints per tag and the App stores
   * beside the server's id.
   *
   * The tag is this machine's private name and is never published; the uid is the name a reader
   * may keep. It does not change when the server issues a new session id, so a reader can follow
   * one conversation across that — and a deletion recorded against it stays a deletion of the
   * same lineage.
   *
   * Absent when this machine has never minted one for the tag (a spawn that has not started its
   * process yet, or a session from a CLI that predates the uid). A reader that sees no uid simply
   * keys the row the way it did before.
   */
  sessionUid?: string;
  directory: string;
  agent: string;
  startedBy: string;
  isAlive: boolean;
  lastHeartbeat?: number;
  /**
   * The session's own metadata, in the two pieces the reader needs to open it: the revision the
   * ciphertext was sealed at, and the ciphertext — `Session.metadataVersion` and
   * `Session.metadata`, under those names, because the reader already holds the code for them.
   *
   * A reader that can open it — the App holds the account key — can therefore read what the session
   * says about itself without the server: its CLI version above all, which is a build id and changes
   * with every build, so a reader that cannot refresh it shows whichever version it last heard and
   * reports a mismatch it has no way to confirm or clear.
   */
  metadataVersion?: number;
  metadata?: string;
  /**
   * The session key that opens `metadata` (and the message log), wrapped to the account's box
   * public key — the same shape `/history` returns as `dataEncryptionKey`, version byte 0 first.
   *
   * The list needs the name before it needs messages, and a reader that has never seen this
   * session has no key. Carrying it here is what lets the App render a full row from the roster
   * instead of waiting for the server's session record.
   */
  dataEncryptionKey?: string;
  /** The server's encrypted agent state, for a reader that can open it. */
  agentStateVersion?: number;
  agentState?: string | null;
  /** Where the row came from: this machine, or an import of the server's session record. */
  origin?: 'daemon' | 'server';
  createdAt?: number;
  updatedAt?: number;
  /**
   * When this machine's message log last gained an entry.
   *
   * Not `updatedAt`: that moves on every session-state write, so a list labelled by it shows a
   * block of sessions active at the same instant whenever the daemon re-mirrors them. This is
   * read from the tail of the session's log, so it moves when the conversation does.
   */
  lastMessageAt?: number;
  /**
   * Whether this session must run in the user's desktop session, and whether one is available.
   *
   * A session that needs the login keychain cannot be started from the system daemon; `available`
   * is the sidecar's presence, so a reader can say "waiting for login" instead of showing a
   * session that will never start.
   */
  desktop?: { required: boolean; available: boolean };
  /**
   * The session's declared capability requirements compared with machine availability and the
   * process's activation evidence. Additive; absent for sessions with no requirements, so
   * existing behavior and readers are unchanged.
   */
  capabilities?: SessionCapabilityView;
  /**
   * When this daemon began restarting the session, if it is restarting it.
   *
   * A timestamp rather than a flag, and for the same reason the daemon's published state carries
   * one: a reader applies a grace to it, so an entry that outlived the restart it described goes
   * stale on its own. Without it, a restart reads as a session that has ended — which is what it
   * looks like from anywhere else, because nothing reports the session while it happens.
   */
  restartingSince?: number;
  /**
   * What this machine says the session is, projected in one place (`sessionStatusOf`) so every
   * reader gets the same answer.
   *
   * Additive alongside `isAlive` and `restartingSince`, which keep their exact meaning: this is
   * the phase derived from those facts, not a replacement for them. A reader that does not know
   * about it loses nothing, and one that does can say "starting" instead of guessing from an
   * alive-but-unnamed row.
   */
  phase?: SessionPhase;
  /** The spec revision the phase is reconciled against; `0` when this machine has no spec. */
  generation?: number;
  /**
   * The spec revision the phase reflects. Below `generation` means a newer spec is accepted but
   * not converged — a restart in flight, or a process that has not registered yet.
   */
  observedGeneration?: number;
  /** When the phase was last justified by a fact, in epoch milliseconds. */
  observedAt?: number;
  /** A short explanation of the phase. */
  reason?: string;
  /** The lifecycle the machine's log wants, when it has a spec for the row. */
  desiredLifecycle?: SessionDesiredLifecycle;
  /**
   * A want the facts do not reflect yet, with the reason the reconciler last gave.
   *
   * `blocked` is the point at which the machine stopped retrying; a reader should draw the row as
   * stuck rather than as still working. Absent means the want has been realized, or that this is
   * a row the machine has no spec for.
   */
  divergence?: SessionDivergence;
  /** The facts behind the phase, for a reader that wants more than the phase. */
  conditions?: SessionCondition[];
};

/** How a reader names a session: by the id the server issued, or by the tag the CLI owns. */
export type LanSessionAddress = { sessionId: string } | { tag: string };

export type LanHistory = {
  tag: string;
  /**
   * base64 of `version(1) || box(contentKey -> account content public key)` — byte-for-byte
   * the same shape the server hands out as `Session.dataEncryptionKey`, so a client can reuse
   * its unwrapping code unchanged. The machine key plays no part in reading message content.
   */
  dataEncryptionKey: string;
  /** Ciphertext entries exactly as they crossed the wire — only those written after `since`. */
  entries: SessionLogEntry[];
  /**
   * Opaque position to pass back as `?since=` for the next read. Without it a polling client
   * re-fetches and re-decrypts the entire log on every tick, which is the difference between a
   * fallback that is merely slower than the server and one that is unusable.
   */
  cursor: string;
  /** True when `since` could not be honoured, so `entries` is the whole log, not a continuation. */
  reset: boolean;
  /**
   * Boundary before the first entry, to hand back as `before` for the next older page. Every page
   * carries both of its edges, so a reader can walk the log in either direction.
   */
  older: string;
  /** The log continues past this page, which is what tells a reader its page was cut short. */
  hasNewer: boolean;
  /** The log continues before this page, which is the whole "there is older history" signal. */
  hasOlder: boolean;
};

import type { VersionState } from './versionState';
import { accountProofMessage, accountProofMessageV1, verifyAccountProof } from './accountProof';

/** One file from a session's working tree, or why this machine will not send it. */
export type LanSessionFile =
  | { bytes: Buffer; name: string; mime: string }
  /** Larger than this API carries in one response. The App can still open it over the server route. */
  | { error: 'too-large'; size: number }
  /**
   * The path is a directory. A file request for one is a client mistake, not a machine that has
   * lost the file — saying so keeps "not on this machine, or its daemon is too old" from being the
   * answer to a folder tap.
   */
  | { error: 'is-directory' };

/** One directory, already packed: the bytes are a stream because a tree has no length to promise. */
export type LanSessionFolder = {
  stream: NodeJS.ReadableStream;
  /** What the browser should call the download, e.g. `static.tar.gz`. */
  name: string;
};

/**
 * What the file browser needs about a session's working tree, in one answer.
 *
 * The App used to ask the session process over the server for these: two `git` commands and one
 * `rg --files` run in the session's own shell, then a round trip through the slowest link in the
 * system. The same commands run here, on the machine that holds the tree, and travel back over the
 * machine's own channel — the difference between a list that appears and one that spins.
 */
export type LanSessionListing = {
  /** Whether the directory is inside a git work tree; false means the status strings are empty. */
  gitRepo: boolean;
  /** `git status --porcelain=v2 --branch --untracked-files=all` stdout. */
  gitStatus: string;
  /**
   * `git diff --numstat …`, then `---STAGED---`, then the staged diff — byte-for-byte the shape
   * the App's parser was written against.
   */
  gitDiff: string;
  /** `rg --files --follow` stdout: one path per line, relative to the working tree. */
  files: string;
  /** True when the listing hit the size cap and `files` ends at a line boundary early. */
  filesTruncated?: boolean;
};

/**
 * What this daemon can say about itself to an App that has not talked to the server yet.
 *
 * The machine key is wrapped to the account box public key exactly like a session key, and the
 * machine's metadata/daemonState are encrypted with that machine key — the same records the server
 * stores. A device holding the account secret can open the key, then the records, without the
 * server; the machine-scoped operations that need the key stop depending on the server handing it
 * out.
 */
export type LanMachineInfo = {
  dataEncryptionKey?: string;
  metadata?: string;
  metadataVersion: number;
  daemonState?: string | null;
  daemonStateVersion: number;
};

export type LanMachineMetadataUpdateResult =
  | { result: 'success'; version: number; metadata: string }
  | { result: 'version-mismatch'; version: number; metadata: string }
  | { result: 'error'; message: string };

export type LanServerOptions = {
  /** The machine key: a 32-byte symmetric secret shared with the App via the machine record. */
  secret: Uint8Array;
  machineId: string;
  /** Stable non-secret fingerprint of the account, so a client can filter before probing. */
  accountFingerprint: string;
  /**
   * The machine's own record for a client bootstrapping without the server.
   *
   * Returned by an account-proof-only route (no bearer token: the caller does not have the machine
   * key yet). The wrapped key and encrypted records are useless to anyone without the account
   * secret, and the proof is what keeps a LAN peer from even asking.
   */
  getMachine?: () => LanMachineInfo | null;
  getSessions: () => LanSessionSummary[];
  /**
   * The machine's live capability snapshot (providers and availability). Additive to the roster
   * answer and served on its own route; absent on older daemons.
   */
  getCapabilities?: () => MachineCapabilitySnapshot;
  /**
   * The daemon-managed CLIProxyAPI machine service (a `machine-service` capability, managed
   * directly by the App, never a session requirement).
   */
  cliProxyService?: Pick<CliProxyService,
    | 'status'
    | 'start'
    | 'stop'
    | 'restart'
    | 'updateConfig'
    | 'createKey'
    | 'revokeKey'
  >;
  /** Sessions this machine has archived, so a reader can apply deletions from the same state. */
  getTombstones?: () => Array<{ sessionId: string; tag?: string; at: number }>;
  /**
   * Start a session on this machine.
   *
   * Spawn is a machine operation, like restart: the machine owns the directory, the process and
   * the lifecycle log, and the server is only what names the session afterwards. Offering it here
   * is what lets a session be created while the server channel is down — the case that made
   * "create session" fail with no id even though the daemon had started the process.
   */
  spawnSession?: (options: import('@/modules/common/registerCommonHandlers').SpawnSessionOptions) =>
    Promise<import('@/modules/common/registerCommonHandlers').SpawnSessionResult>;
  /** Delete locally and record the tombstone; the daemon replays it to the server. */
  deleteSession?: (sessionId: string) => SessionLifecycleResult;
  /** Stop the session and record that this machine wants it archived; the row stays. */
  archiveSession?: (sessionId: string) => SessionLifecycleResult;
  /**
   * What this machine is running against what it has on disk.
   *
   * Asked per request rather than captured at startup, because the answer changes while the daemon
   * runs — that is the whole point of it.
   */
  versionState?: () => VersionState;
  /**
   * Local history for a session, or null when this machine has none — the session may not
   * have reported its tag yet, or its key may be gone. Injected so this module keeps knowing
   * nothing about configuration or the filesystem.
   *
   * Two addresses, because they become available at different times: the server issues the id,
   * the CLI owns the tag. A client that knows only the tag can still read, which is what keeps
   * a session reachable while it is waiting for the server.
   */
  getHistory: (address: LanSessionAddress, query: {
    since?: string;
    before?: string;
    maxEntries?: number;
    subagent?: string;
    /** Main conversation only; sub-agent streams are read with `subagent=` independently. */
    mainThread?: boolean;
    /**
     * A bounded repair by the log's own coordinates: the writer's stream, counters `[fromN, toN]`.
     *
     * This is the off-server addressing. The machine filters its plaintext `(site, n)` mirror, so
     * a reader that knows what it is missing neither needs the server's sequence nor decrypts a
     * page to find out. When present, the page fields (`cursor`, `hasOlder`) do not apply.
     */
    site?: string;
    fromN?: number;
    toN?: number;
  }) => LanHistory | null;
  /**
   * The sub-agent streams this machine's log holds for a session, or null when it has none.
   *
   * A listing over the same log the history route pages: the sub-agent id is stored beside each
   * entry as plaintext so the daemon can filter and page one stream without opening the ciphertext.
   */
  listSubagents?: (address: LanSessionAddress) => {
    subagent: string;
    taskCall?: string;
    entries: number;
    firstAt: number;
    lastAt: number;
  }[] | null;
  /**
   * The full input and result of one tool call, for a detail view that was opened.
   *
   * The message stream carries a truncated copy — that is what keeps a session's log, its pages and
   * its relay traffic small — and the full payload stays in the session's own directory beside the
   * working tree. Null when this machine has no such session, or no such call on disk.
   */
  getToolContent?: (args: { sessionId: string; callId: string }) => Promise<{ args?: unknown; result?: unknown } | null> | { args?: unknown; result?: unknown } | null;
  /**
   * One file from a session's working tree, for the App's file viewer.
   *
   * The bytes are plaintext, like `getToolContent`, so the route that serves them asks for the
   * account's proof too. The path is resolved against the directory the daemon pinned for the
   * session; anything outside it is not a file this machine offers. Null means "not here" — the
   * session is not this machine's, or there is no such file — which the caller may answer from
   * another channel, where the server still holds the session process.
   */
  getSessionFile?: (args: { sessionId: string; path: string }) => Promise<LanSessionFile | null> | LanSessionFile | null;
  /**
   * One directory of the session's tree, as a gzip stream — what "download this folder" means.
   *
   * The machine that holds the files builds it there, so the App does not have to ask for a file
   * at a time. Null means this machine does not know the session, or the path is not a directory
   * inside it; an entry named `.git` is left out.
   */
  getSessionFolder?: (args: { sessionId: string; path: string }) => Promise<LanSessionFolder | null> | LanSessionFolder | null;
  /**
   * A read-only capability over one session's working tree, for a preview a browser loads by URL.
   *
   * An iframe's subresource requests (`<link>`, `<script>`, a runtime `fetch`) cannot carry the
   * account's proof or even an Authorization header, so the URL itself has to be the grant. The
   * provider mints a random token bound to one directory; null means it will not.
   */
  createPreview?: (args: { sessionId: string; path: string }) => Promise<{ token: string; expiresAt: number } | null> | { token: string; expiresAt: number } | null;
  /**
   * The file a preview token names, confined to the directory it was minted for.
   *
   * The provider owns expiry and containment; this route only forwards the answer. Null is the
   * 404 a browser understands as "this asset is not there", from a bad token or a missing file.
   */
  readPreviewFile?: (args: { token: string; path: string }) => Promise<LanSessionFile | null> | LanSessionFile | null;
  /**
   * The listing behind the App's file browser: git status and the project's file paths.
   *
   * Plaintext, like `getSessionFile` beside it, so it asks for the same account proof. Null means
   * this machine does not know the session — the caller keeps its server fallback for daemons from
   * before this route existed.
   */
  getSessionListing?: (args: { sessionId: string }) => Promise<LanSessionListing | null> | LanSessionListing | null;
  /**
   * One file's unstaged diff, for the viewer's Diff tab.
   *
   * The patch is the same plaintext the file is, produced by the machine that holds the tree; it
   * used to be a `git diff` run inside the session's shell and carried over the server, which is
   * why the tab could take a minute to appear — or never.
   */
  getSessionDiff?: (args: { sessionId: string; path: string }) => Promise<{ diff: string } | null> | { diff: string } | null;
  /**
   * A user message the App sent over the LAN socket. `content` is the same ciphertext the server
   * route carries, so this stays end-to-end encrypted — the LAN is plain HTTP, which is exactly
   * why the payload must not be readable here.
   */
  onSend: (message: { sessionId: string; localId: string; content: string }) => void;
  /**
   * Restart the session process, with the build now on disk.
   *
   * The one write this API offers that is not a message. It is here because the reason a session
   * is restarted is that its machine has been rebuilt — and the machine's own channel is the one
   * that is up when that is true, while the server's is not necessarily. Without it the App could
   * only ask the server to do it, so a restart failed with "socket disconnected" while the machine
   * sat there answering reads on the LAN.
   *
   * Session-scoped, like the control server's own handler: it starts one session's process again
   * and touches nothing else on the machine. Absent means this daemon does not offer it, and a
   * caller falls back to whatever route it has left.
   */
  restartSession?: (
    sessionId: string,
    sandboxConfig?: unknown,
    requiresDesktop?: boolean,
    expectGeneration?: number,
    mode?: 'wait' | 'accept',
    profile?: import('./types').RestartProfileAsk,
  ) => Promise<import('./types').RestartSessionResult>;
  /**
   * Change a session's declared capability requirements without restarting it. The daemon writes
   * the requirement to its records and reports whether the process must be restarted to satisfy it.
   */
  updateSessionRequirements?: (
    sessionId: string,
    requirements: SessionRequirement[],
  ) => Promise<import('./types').UpdateSessionRequirementsResult> | import('./types').UpdateSessionRequirementsResult;
  /**
   * A control call the *session* acts on, forwarded to its process: abort the turn in flight, or
   * answer a permission request it is waiting on.
   *
   * The parameters travel as the same ciphertext the server route carries — the session's own key
   * is what opens them, and this side never holds it — so what the daemon needs from the caller is
   * only which session and which method. `params` is opaque here and stays opaque.
   *
   * Returns false when this machine has no live session by that id, which is the one thing the
   * caller has to be told: it is the difference between "the session acted" and "nobody was asked".
   */
  onSessionControl?: (request: { sessionId: string; method: string; params: string }) => boolean;
  /**
   * A request/response session RPC forwarded to the session process. Unlike control, the caller
   * waits for the handler's encrypted result; 404-like absence is `reason: 'absent'`.
   */
  onSessionRpc?: (request: {
    sessionId: string;
    method: string;
    params: string;
  }) => Promise<{ ok: boolean; result?: unknown; error?: string; reason?: 'absent' | 'timeout' | 'error' }>;
  /**
   * A Happy Harness Agent API operation forwarded to the happy-agent session process.
   * The daemon only routes by session id; the session process owns the plaintext store.
   */
  onAgentApiRequest?: (request: {
    sessionId: string;
    request: AgentApiRequest;
  }) => Promise<AgentApiResponse>;
  /**
   * A machine-scoped RPC forwarded to the daemon's handler table (bash, stop-daemon, …).
   *
   * `params` is ciphertext the daemon's handler manager opens with the machine key and the answer
   * is the same encrypted envelope the server's `rpc-call` path returns — the route carries it
   * unchanged, so a machine-scoped call works off the server with the protocol unchanged.
   */
  onMachineRpc?: (request: { method: string; params: string }) => Promise<{ ok: boolean; result?: unknown; error?: string }>;
  /**
   * A machine metadata update from an App's own channel.
   *
   * The ciphertext is encrypted with the machine key; the daemon forwards it to the server when
   * that socket is up and otherwise queues it locally, so renaming a machine works while the
   * server is unreachable. The answer matches the server's `machine-update-metadata` ack shape.
   */
  onMachineMetadataUpdate?: (request: { metadata: string; expectedVersion: number }) => Promise<LanMachineMetadataUpdateResult>;
  /**
   * Checking that a side-effecting request was made by the account, not merely by a device holding
   * the machine key.
   *
   * The machine key is a transport credential every paired device holds, so without this "can
   * reach the daemon" and "may act on it" would be the same thing — and a key holder can derive the
   * relay tag, so per-channel rules would not help. One check on the route, both channels through
   * it. The material is already here: the account's public key is what the account fingerprint is
   * derived from.
   */
  accountProof?: {
    /** Verifies a detached signature over `accountProofMessage(...)`. */
    verify: (message: string, signature: string) => boolean;
    /** One-shot nonces: a signature that arrives twice is refused the second time. */
    nonceSeen: (nonce: string) => boolean;
    /** Called once a proof has been accepted, so the nonce cannot be used again. */
    rememberNonce: (nonce: string) => void;
  };
  /**
   * Cross-daemon links, when the daemon runs a federation service.
   *
   * The App's own routes are authorised like spawn/control (machine token + account proof); the
   * peer route is authorised by the envelope signature inside the service, because its caller is
   * another daemon, not the App.
   */
  federation?: {
    identity: () => unknown;
    status: () => Promise<unknown> | unknown;
    link: (body: unknown) => Promise<{ status: number; body: unknown }>;
    unlink: (body: unknown) => Promise<{ status: number; body: unknown }>;
    peer: (body: unknown) => Promise<{ status: number; body: unknown }>;
  };
  /**
   * v0 project memory surface. Reads and writes are authenticated like the rest of the LAN API,
   * and writes additionally require the account proof (operation `memory-assert`,
   * `memory-retract` or `memory-entity`, target derived from the body). The live socket carries
   * `memory.changed` events with the new decimal revision.
   */
  memory?: {
    graph: () => unknown | Promise<unknown>;
    entityDetail: (entityId: string) => unknown | undefined | Promise<unknown | undefined>;
    request?: MemoryV0Memory['request'];
    createEntity?: MemoryV0Memory['createEntity'];
  };
  /**
   * This machine's lifecycle log: which sessions it has started and archived, in order.
   *
   * A reader replays it at its own pace — that is what the cursor is for — so the App can be told
   * about a session this machine has, while the server catching up remains a separate progress.
   * Read on demand rather than pushed: the log is small, sessions change rarely, and a reader that
   * has been away asks for everything it missed in one request.
   */
  lifecycle?: {
    /** Where a reader stands after applying everything. */
    revision: () => number;
    entriesSince: (since: number) => unknown[];
  };
  /**
   * Update envelopes to send to a socket reader as soon as it connects, before any live frame.
   * A reader that joins after a session changed its state would otherwise never see that change:
   * the live mirror only carries what happens while it is listening.
   */
  getSnapshot?: (known?: LanSnapshotKnownVersions) => Array<{ event: 'update' | 'ephemeral'; payload: unknown }>;
  /** Defaults to all interfaces. See the binding caveat in the module docs. */
  host?: string;
  /** Defaults to 0 — the OS assigns one, and mDNS advertises it. */
  port?: number;
  /**
   * Overrides for the anti-abuse bounds. Present so the bounded nonce store can actually be
   * proven in a test — at production values the per-IP limiter fires long before the count
   * cap is reached, so the cap would otherwise be untestable. Production never sets this.
   */
  limits?: Partial<{
    maxTrackedNonces: number;
    maxChallengesPerWindow: number;
    maxSessionAttemptsPerWindow: number;
  }>;
};

export type LanServerHandle = {
  port: number;
  /**
   * Pushes one named event to every live socket reader. The daemon calls this with the same
   * envelope shape the server's socket uses, which is what makes the LAN channel transparent to
   * the App's existing update handler.
   */
  broadcast: (event: string, payload: unknown) => void;
  /** Fan out one Happy Harness Agent API event to `/v0/events/stream` subscribers. */
  broadcastAgentApiEvent: (sessionId: string, event: Record<string, unknown>) => void;
  stop: () => Promise<void>;
};

/** Version of the Happy Harness-only SSE path; additive beside the legacy LAN protocol. */
export const AGENTWIRE_SSE_PROTOCOL = 'agentwire-sse-v1';

/** Bounded replay window per happy-agent session, used by Last-Event-ID reconnects. */
const AGENTWIRE_HISTORY_MAX_EVENTS = 256;
const AGENTWIRE_HISTORY_MAX_BYTES = 1024 * 1024;
/** Bound the Node response buffer for a slow SSE reader; it reconnects and resumes from cursor. */
const AGENTWIRE_MAX_BUFFERED_BYTES = 1024 * 1024;
const AGENTWIRE_MAX_SUBSCRIBERS = 64;
const AGENTWIRE_KEEPALIVE_MS = 15_000;

/** Bounded replay window for the official `/v0/events/stream` Agent API SSE path. */
const AGENT_API_STREAM_MAX_EVENTS = 512;
const AGENT_API_STREAM_MAX_BYTES = 1024 * 1024;
const AGENT_API_MAX_BUFFERED_BYTES = 1024 * 1024;
const AGENT_API_MAX_SUBSCRIBERS = 64;
const AGENT_API_KEEPALIVE_MS = 15_000;

type AgentApiBufferedEvent = {
  readonly seq: number;
  readonly sessionId: string;
  readonly type: string;
  readonly data: string;
};

type AgentApiSseSubscriber = {
  readonly sessionKey: string | null;
  readonly aliases: Set<string>;
  readonly write: (chunk: string) => void;
  closed: boolean;
  readonly close: () => void;
  readonly heartbeat: ReturnType<typeof setInterval>;
};

type AgentWireBufferedEvent = {
  readonly seq: number;
  readonly event: string;
  readonly data: string;
};

type AgentWireStreamState = {
  /** Last sequence number allocated for this session; 0 when nothing has been emitted yet. */
  seq: number;
  readonly history: AgentWireBufferedEvent[];
  bytes: number;
  /** Earliest sequence number that may still be replayed; larger than 1 after eviction. */
  droppedBefore: number;
};

type AgentWireSubscriber = {
  readonly sessionKey: string;
  readonly aliases: Set<string>;
  readonly write: (chunk: string) => void;
  closed: boolean;
  readonly close: () => void;
  readonly heartbeat: ReturnType<typeof setInterval>;
};

function agentWireSessionAliases(summary: LanSessionSummary): string[] {
  return [
    summary.happySessionId,
    summary.serverSessionId,
    summary.sessionUid,
    summary.tag,
  ].filter((value): value is string => typeof value === 'string' && value.length > 0);
}

/**
 * The stable key for one happy-agent session across server id assignments. The CLI tag is
 * owned by this machine for the session's whole life; the uid is the stable lineage name.
 */
function agentWireSessionKey(summary: LanSessionSummary, fallback: string): string {
  return summary.tag ?? summary.sessionUid ?? summary.happySessionId ?? summary.serverSessionId ?? fallback;
}

function findAgentWireSummary(sessions: LanSessionSummary[], sessionId: string): LanSessionSummary | undefined {
  return sessions.find((candidate) => (
    candidate.agent === 'happy-agent'
    && (
      candidate.happySessionId === sessionId
      || candidate.serverSessionId === sessionId
      || candidate.sessionUid === sessionId
      || candidate.tag === sessionId
    )
  ));
}

function agentWireEventSessionId(event: string, payload: unknown): string | null {
  if (!payload || typeof payload !== 'object') return null;
  const record = payload as Record<string, unknown>;
  if (typeof record.sessionId === 'string' && record.sessionId.length > 0) return record.sessionId;
  if (event === 'update' && record.body && typeof record.body === 'object') {
    const body = record.body as Record<string, unknown>;
    if (typeof body.id === 'string' && body.id.length > 0) return body.id;
  }
  if (typeof record.id === 'string' && record.id.length > 0) return record.id;
  return null;
}

type NonceRecord = { issuedAt: number; expiresAt: number };
type RateRecord = { count: number; windowStart: number };

function hmac(secret: Uint8Array, message: string): Buffer {
  return createHmac('sha256', secret).update(message).digest();
}

function safeEqual(a: Buffer, b: Buffer): boolean {
  return a.length === b.length && timingSafeEqual(a, b);
}

/**
 * The App reaches this API from a webview on desktop, and a webview enforces CORS where the
 * native fetch on iOS/Android does not. Without these headers the browser discards every
 * response, so the session reads fail with an opaque "Load failed" — the LAN channel looks
 * completely dead on desktop while working fine on a phone.
 *
 * Origin is `*` deliberately. The caller's origin differs per build (the Metro dev server on
 * localhost, `tauri://localhost` once packaged), and an allowlist that misses one reinstates
 * exactly that silent failure. It is affordable here because nothing is cookie-authenticated:
 * every route but `/lan/challenge` and `/lan/ping` requires a bearer token the caller can only
 * obtain by proving possession of the machine key, so a wildcard grants no ambient authority. A
 * hostile page can reach the challenge route and learn that a daemon is present; it cannot mint a
 * token, and the nonce it receives is useless without the key.
 *
 * The proof headers are in the allow list for the same reason as the rest: an account-signed
 * request is a browser POST carrying them, and a preflight that does not name them is a refusal
 * the route never sees — the caller reads it as a machine that will not answer, and the action
 * falls to a channel that cannot carry it.
 *
 * `x-happy-client-version` is the same trap in its quietest form: it rides every LAN request for
 * observation only, so a preflight that omits it makes the entire channel fail on desktop while
 * the phone keeps working. A header that is never required must still be allowed.
 */
const CORS_HEADERS: Record<string, string> = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET, POST, OPTIONS',
  'access-control-allow-headers':
    'authorization, content-type, last-event-id, x-happy-client-version, x-happy-proof-nonce, x-happy-proof-at, x-happy-proof-signature',
  'access-control-max-age': '600',
};

export async function startLanServer(opts: LanServerOptions): Promise<LanServerHandle> {
  const app: FastifyInstance = fastify({ logger: false, bodyLimit: BODY_LIMIT_BYTES });

  await app.register(websocket);

  /**
   * Live LAN readers.
   *
   * The socket is the point of the whole exercise: a reader that holds one open no longer polls,
   * so a message reaches it when it is written rather than up to an interval later. It is also
   * why the bearer token could go — a socket authenticates once at the upgrade and then *is* the
   * authenticated channel, so there is no short-lived credential to sniff or expire.
   */
  const subscribers = new Set<WebSocket>();
  /**
   * Happy Harness-only SSE readers. Separate from the LAN websocket subscribers so the new
   * AgentWire path cannot change the legacy event shape, and every frame is filtered to a single
   * happy-agent session.
   */
  const agentWireSubscribers = new Set<AgentWireSubscriber>();
  /** Per-session event sequence and bounded replay buffer, kept across SSE reconnects. */
  const agentWireStreams = new Map<string, AgentWireStreamState>();

  /** Official Agent API SSE readers (`/v0/events/stream`) and its bounded replay buffer. */
  const agentApiSseSubscribers = new Set<AgentApiSseSubscriber>();
  const agentApiEventHistory: AgentApiBufferedEvent[] = [];
  const agentApiLastSeq = new Map<string, number>();
  /** Child agent id -> the Happy Harness session process that owns it (learned from reads/events). */
  const agentChildOwners = new Map<string, string>();
  /** Last model catalog served by a live Happy Harness runtime, for `/v0/config` fallback. */
  let lastAgentApiConfig: unknown;
  let agentApiEventSeq = 0;
  let agentApiEventBytes = 0;
  let agentApiDroppedBefore = 1;

  const agentWireStreamFor = (sessionKey: string): AgentWireStreamState => {
    let state = agentWireStreams.get(sessionKey);
    if (!state) {
      state = { seq: 0, history: [], bytes: 0, droppedBefore: 1 };
      agentWireStreams.set(sessionKey, state);
    }
    return state;
  };

  const sendAgentWireData = (
    subscriber: AgentWireSubscriber,
    event: string,
    data: string,
    id?: number,
  ): void => {
    if (subscriber.closed) return;
    subscriber.write(`${id === undefined ? '' : `id: ${String(id)}\n`}event: ${event}\ndata: ${data}\n\n`);
  };

  const sendAgentWireEvent = (
    subscriber: AgentWireSubscriber,
    event: string,
    payload: unknown,
    id?: number,
  ): void => {
    sendAgentWireData(subscriber, event, JSON.stringify(payload), id);
  };

  const rememberAgentWireEvent = (
    state: AgentWireStreamState,
    seq: number,
    event: string,
    data: string,
  ): void => {
    // A single frame too large to replay is still delivered live, but a later reconnect cannot
    // claim a contiguous cursor across it. Recording the gap makes the next reconnect resync.
    if (data.length > AGENTWIRE_HISTORY_MAX_BYTES) {
      state.droppedBefore = Math.max(state.droppedBefore, seq + 1);
      return;
    }
    state.history.push({ seq, event, data });
    state.bytes += data.length;
    while (state.history.length > AGENTWIRE_HISTORY_MAX_EVENTS || state.bytes > AGENTWIRE_HISTORY_MAX_BYTES) {
      const evicted = state.history.shift();
      if (!evicted) break;
      state.bytes -= evicted.data.length;
      state.droppedBefore = Math.max(state.droppedBefore, evicted.seq + 1);
    }
  };

  /**
   * Pushes one event to every live reader, in the same envelope shape the server's socket uses.
   * Named `event`/`payload` because a raw socket has no event names of its own, and the names are
   * what let the App route this to the same handler the server channel feeds.
   */
  const broadcast = (event: string, payload: unknown): void => {
    if (subscribers.size > 0) {
      const frame = JSON.stringify({ event, payload });
      for (const socket of subscribers) {
        // 1 = OPEN. A socket mid-close is skipped rather than throwing out of the daemon's
        // session-event handler, which is on a session's forwarding path.
        if (socket.readyState === 1) {
          socket.send(frame);
        }
      }
    }
    // Until a Happy Harness SSE reader has connected even once, do not scan the session list on
    // every legacy broadcast: this path must cost nothing when AgentWire is unused.
    if (agentWireSubscribers.size === 0 && agentWireStreams.size === 0) return;
    const sessionId = agentWireEventSessionId(event, payload);
    if (sessionId === null) return;

    const sessions = opts.getSessions();
    const summary = findAgentWireSummary(sessions, sessionId);
    // A session that is gone from the list can still have a removal/update event, as long as a
    // subscriber already proved it is a happy-agent session by alias. Otherwise only the current
    // happy-agent summaries are eligible for this path.
    const fallbackSubscriber = summary
      ? undefined
      : [...agentWireSubscribers].find((candidate) => candidate.aliases.has(sessionId));
    if (!summary && !fallbackSubscriber) return;

    const sessionKey = summary
      ? agentWireSessionKey(summary, sessionId)
      : fallbackSubscriber!.sessionKey;
    const state = agentWireStreamFor(sessionKey);
    const seq = ++state.seq;
    const data = JSON.stringify(payload);
    rememberAgentWireEvent(state, seq, event, data);

    for (const subscriber of agentWireSubscribers) {
      if (subscriber.sessionKey !== sessionKey && !subscriber.aliases.has(sessionId)) continue;
      if (summary) subscriber.aliases.add(sessionId);
      sendAgentWireData(subscriber, event, data, seq);
    }
  };

  app.addHook('onRequest', async (request, reply) => {
    for (const [name, value] of Object.entries(CORS_HEADERS)) {
      reply.header(name, value);
    }
    if (request.method === 'OPTIONS') {
      // Fastify has no OPTIONS route, so without this the preflight gets a 404 and the browser
      // never sends the request it was asking about — a JSON POST always preflights.
      return reply.code(204).send();
    }
  });
  const MAX_NONCES = opts.limits?.maxTrackedNonces ?? MAX_TRACKED_NONCES;
  const MAX_CHALLENGES = opts.limits?.maxChallengesPerWindow ?? MAX_CHALLENGES_PER_WINDOW;
  const MAX_SESSION_ATTEMPTS = opts.limits?.maxSessionAttemptsPerWindow ?? MAX_SESSION_ATTEMPTS_PER_WINDOW;

  // nonce -> its windows. Insertion-ordered, so eviction drops the oldest first.
  const nonces = new Map<string, NonceRecord>();
  const challenges = new Map<string, RateRecord>();
  const sessionAttempts = new Map<string, RateRecord>();

  const pruneNonces = (now: number) => {
    for (const [nonce, record] of nonces) {
      if (record.expiresAt <= now) {
        nonces.delete(nonce);
      }
    }
  };

  /** Fixed-window limiter, itself bounded so it cannot become the memory-exhaustion vector. */
  /**
   * The address to count this request against.
   *
   * A relayed request arrives from loopback with the client's own address in a header, because the
   * relay is the only thing on loopback: taking the header from anyone else would let a LAN client
   * pick its own bucket, and taking loopback at face value would put every relayed client in one.
   */
  const clientAddress = (request: { ip?: string; headers: Record<string, unknown> }): string => {
    const peer = request.ip ?? 'unknown';
    const forwarded = request.headers['x-happy-client-ip'];
    if (peer === '127.0.0.1' || peer === '::1' || peer === '::ffff:127.0.0.1') {
      return typeof forwarded === 'string' && forwarded.length > 0 ? forwarded : peer;
    }
    return peer;
  };

  const underLimit = (store: Map<string, RateRecord>, address: string, max: number, now: number): boolean => {
    const record = store.get(address);
    if (!record || now - record.windowStart >= RATE_LIMIT_WINDOW_MS) {
      if (store.size >= MAX_TRACKED_ADDRESSES) {
        const oldest = store.keys().next();
        if (!oldest.done) {
          store.delete(oldest.value);
        }
      }
      store.set(address, { count: 1, windowStart: now });
      return true;
    }
    record.count += 1;
    return record.count <= max;
  };

  const issueToken = (nonce: string, expiresAt: number): string => {
    const payload = `${nonce}.${expiresAt}`;
    const mac = hmac(opts.secret, `${TOKEN_CONTEXT}.${payload}`).toString('base64url');
    return Buffer.from(`${payload}.${mac}`).toString('base64url');
  };

  const verifyToken = (token: string, now: number): boolean => {
    const decoded = Buffer.from(token, 'base64url').toString('utf8');
    const parts = decoded.split('.');
    if (parts.length !== 3) {
      return false;
    }
    const [nonce, expiresAtRaw, mac] = parts;
    const expiresAt = Number(expiresAtRaw);
    if (!Number.isFinite(expiresAt) || expiresAt <= now) {
      return false;
    }
    const expected = hmac(opts.secret, `${TOKEN_CONTEXT}.${nonce}.${expiresAt}`).toString('base64url');
    if (!safeEqual(Buffer.from(mac), Buffer.from(expected))) {
      return false;
    }
    // The nonce must still be on record: it is what makes a token single-issued, and it
    // bounds token lifetime to the store's retention even if the payload claims longer.
    const record = nonces.get(nonce);
    return record !== undefined && record.expiresAt > now;
  };

  /**
   * Whether this request carries a usable token, saying so in the log when it does not.
   *
   * A direct LAN request that is refused is otherwise completely invisible: the relay's own logging
   * covers what arrives *through* the relay, so a client on the same network that is re-handshaking
   * every few seconds looks, from this daemon's log, exactly like a client that is doing nothing.
   * The address is what makes a storm attributable to one device.
   */
  const requireToken = (request: { headers: Record<string, unknown>; ip?: string; url?: string }): boolean => {
    const header = request.headers['authorization'];
    const ok =
      typeof header === 'string' && header.startsWith('Bearer ') && verifyToken(header.slice('Bearer '.length), Date.now());
    if (!ok) {
      logger.debug(`[lan] refused ${request.url ?? '-'} from=${clientAddress(request)}`);
    }
    return ok;
  };

  /**
   * The nonce record when `proof` verifies against it, else null. Does not consume the nonce —
   * callers decide that, because the two callers want different things: the token exchange keeps
   * the nonce so the token stays bound to it, while a socket upgrade spends it outright.
   */
  const verifiedNonce = (nonce: string | null, proof: string | null, now: number): NonceRecord | null => {
    if (!nonce || !proof) {
      return null;
    }
    const record = nonces.get(nonce);
    if (!record || now - record.issuedAt > NONCE_TTL_MS || record.expiresAt <= now) {
      return null;
    }
    const expected = hmac(opts.secret, `${PROOF_CONTEXT}.${nonce}`).toString('base64url');
    return safeEqual(Buffer.from(proof), Buffer.from(expected)) ? record : null;
  };

  /**
   * Whether this daemon is answering on this route — and nothing else.
   *
   * A client that holds no key can only prove reachability by asking for something, and the only
   * unauthenticated route used to be `/lan/challenge`. That made a pure reachability question cost
   * a minted nonce: a credential issued and thrown away, counted against the very rate limit that
   * exists to bound challenge floods, and retained in the nonce store until it expires. Answering
   * this costs nothing and allocates nothing, so a periodic probe is free.
   */
  app.get('/lan/ping', async (_request, reply) => reply.send({ ok: true, v: LAN_PROTOCOL_VERSION }));

  app.post('/lan/challenge', async (request, reply) => {
    const now = Date.now();
    if (!underLimit(challenges, clientAddress(request), MAX_CHALLENGES, now)) {
      logger.debug(`[lan] challenge refused (rate) from=${clientAddress(request)}`);
      return reply.code(429).send({ error: 'too many requests' });
    }
    pruneNonces(now);
    if (nonces.size >= MAX_NONCES) {
      const oldest = nonces.keys().next();
      if (!oldest.done) {
        nonces.delete(oldest.value);
      }
    }
    const nonce = randomBytes(32).toString('base64url');
    nonces.set(nonce, { issuedAt: now, expiresAt: now + TOKEN_TTL_MS });
    // Logged because the challenge count is the whole question when a device is re-authenticating
    // more often than a 90-second token should require — and this route is unauthenticated, so the
    // address is the only thing that says which device it is.
    logger.debug(`[lan] challenge issued from=${clientAddress(request)}`);
    return reply.send({ nonce });
  });

  app.post('/lan/session', async (request, reply) => {
    const now = Date.now();
    if (!underLimit(sessionAttempts, clientAddress(request), MAX_SESSION_ATTEMPTS, now)) {
      logger.debug(`[lan] session refused (rate) from=${clientAddress(request)}`);
      return reply.code(429).send({ error: 'too many requests' });
    }
    const body = request.body as { nonce?: unknown; proof?: unknown } | undefined;
    const nonce = typeof body?.nonce === 'string' ? body.nonce : null;
    const proof = typeof body?.proof === 'string' ? body.proof : null;
    if (!nonce || !proof) {
      return reply.code(400).send({ error: 'nonce and proof required' });
    }

    const record = verifiedNonce(nonce, proof, now);
    // Consume the nonce regardless of the outcome: a nonce that survived a failed proof
    // would be a free retry oracle for an attacker guessing at the key.
    nonces.delete(nonce);
    if (!record) {
      // Never echo the proof or the secret into logs or the error body.
      logger.debug(`[lan] proof rejected from=${clientAddress(request)}`);
      return reply.code(401).send({ error: 'invalid or expired nonce' });
    }

    nonces.set(nonce, record);
    // The token exchange, logged with the address: pairing this against `challenge issued` is what
    // separates "handshaking too often" from "minting nonces nobody redeems".
    logger.debug(`[lan] session issued from=${clientAddress(request)}`);
    return reply.send({ token: issueToken(nonce, record.expiresAt), expiresAt: record.expiresAt });
  });

  const resolveAgentApiSession = (
    agentId: string,
  ): { sessionId: string; subagent?: string } | { status: number; error: string } => {
    const sessions = opts.getSessions();
    const childOwner = agentChildOwners.get(agentId);
    const directSummary = findAgentWireSummary(sessions, agentId);
    const summary = directSummary ?? (childOwner ? findAgentWireSummary(sessions, childOwner) : undefined);
    if (!summary) {
      const exists = sessions.some((candidate) => (
        candidate.happySessionId === agentId
        || candidate.serverSessionId === agentId
        || candidate.sessionUid === agentId
        || candidate.tag === agentId
      ));
      return exists
        ? { status: 403, error: 'agent api is only available for happy-agent sessions' }
        : { status: 404, error: 'no such session' };
    }
    const sessionId = summary.happySessionId ?? summary.serverSessionId ?? summary.sessionUid ?? summary.tag ?? agentId;
    return {
      sessionId,
      ...(directSummary === undefined && childOwner !== undefined ? { subagent: agentId } : {}),
    };
  };

  const rememberAgentApiChildren = (owner: string, result: unknown): void => {
    if (!result || typeof result !== 'object') return;
    const subagents = (result as { subagents?: unknown }).subagents;
    if (!Array.isArray(subagents)) return;
    for (const raw of subagents) {
      const id = raw && typeof raw === 'object' && typeof (raw as { id?: unknown }).id === 'string'
        ? (raw as { id: string }).id
        : null;
      if (id) agentChildOwners.set(id, owner);
    }
  };

  const withSubagentQuery = (request: { query: unknown }): { subagent?: string } => {
    const query = request.query as { subagent?: string };
    return typeof query.subagent === 'string' && query.subagent.length > 0
      ? { subagent: query.subagent }
      : {};
  };

  const callAgentApi = async (agentId: string, request: AgentApiRequest): Promise<AgentApiResponse> => {
    if (!opts.onAgentApiRequest) {
      return { ok: false, error: 'agent-api-unsupported', reason: 'invalid' };
    }
    const resolved = resolveAgentApiSession(agentId);
    if ('error' in resolved) {
      return { ok: false, error: resolved.error, reason: resolved.status === 403 ? 'forbidden' : 'absent' };
    }
    const targeted = resolved.subagent !== undefined
      ? { ...request, subagent: (request as { subagent?: string }).subagent ?? resolved.subagent }
      : request;
    const answer = await opts.onAgentApiRequest({ sessionId: resolved.sessionId, request: targeted });
    if (answer.ok && (request.op === 'bootstrap' || request.op === 'messages' || request.op === 'getActivity')) {
      rememberAgentApiChildren(resolved.sessionId, answer.result);
    }
    return answer;
  };

  const agentApiCursorFor = (agentId: string): string => {
    const summary = findAgentWireSummary(opts.getSessions(), agentId);
    const sessionKey = summary ? agentWireSessionKey(summary, agentId) : agentId;
    return String(agentApiLastSeq.get(sessionKey) ?? 0);
  };

  const withAgentApiCursor = (result: unknown, cursor: string): unknown => {
    if (!result || typeof result !== 'object' || Array.isArray(result)) return result ?? {};
    return { ...(result as Record<string, unknown>), cursor };
  };

  const withAgentLastCursor = (result: unknown, cursor: string): unknown => {
    if (!result || typeof result !== 'object' || Array.isArray(result)) return result;
    const record = result as Record<string, unknown>;
    const agent = record.agent;
    if (!agent || typeof agent !== 'object' || Array.isArray(agent)) return result;
    return { ...record, agent: { ...(agent as Record<string, unknown>), lastCursor: cursor } };
  };

  const withActivityCursor = (result: unknown, cursor: string): unknown => {
    if (!result || typeof result !== 'object' || Array.isArray(result)) return result;
    const record = result as Record<string, unknown>;
    const subagents = Array.isArray(record.subagents)
      ? record.subagents.map((agent) => (
        agent && typeof agent === 'object' && !Array.isArray(agent)
          ? { ...(agent as Record<string, unknown>), lastCursor: cursor }
          : agent
      ))
      : record.subagents;
    return { ...record, subagents };
  };

  const resolveConfigAgent = (
    queryAgentId: unknown,
  ): { agentId?: string } | { status: number; error: string } => {
    if (typeof queryAgentId === 'string' && queryAgentId.length > 0) {
      const resolved = resolveAgentApiSession(queryAgentId);
      if ('error' in resolved) return { status: resolved.status, error: resolved.error };
      return { agentId: queryAgentId };
    }
    const live = opts.getSessions().find((candidate) => (
      candidate.agent === 'happy-agent' && candidate.isAlive
    ));
    const agentId = live
      ? (live.happySessionId ?? live.serverSessionId ?? live.sessionUid ?? live.tag)
      : undefined;
    return agentId ? { agentId } : {};
  };

  const sendAgentApiFailure = (reply: any, answer: Extract<AgentApiResponse, { ok: false }>) => {
    const status = answer.error === 'agent-api-unsupported'
      ? 501
      : answer.reason === 'forbidden'
        ? 403
        : answer.reason === 'conflict'
          ? 409
        : answer.reason === 'invalid'
          ? 400
        : answer.reason === 'absent'
          ? 404
          : answer.reason === 'timeout'
            ? 504
            : 502;
    return reply.code(status).send({ error: answer.error });
  };

  // Official Happy Harness Agent API health/capability probe. Non-happy sessions never reach the
  // agent routes; the daemon stays a transport for the session process's own store.
  app.get('/v0/health', async (request, reply) => {
    if (!requireToken(request)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    return reply.send({ ready: true, capabilities: { messagePartials: true } });
  });

  // Official daemon model catalog. The CLI daemon derives it from a live Happy Harness runtime's
  // current profile, so it can answer with the context/auto-compact windows that runtime serves.
  // Explicit `agentId` selects one session's profile; without it the first live happy-agent is used.
  app.get('/v0/config', async (request, reply) => {
    if (!requireToken(request)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    const query = request.query as { agentId?: unknown };
    const target = resolveConfigAgent(query.agentId);
    if ('error' in target) return reply.code(target.status).send({ error: target.error });
    if (target.agentId) {
      const answer = await callAgentApi(target.agentId, { op: 'config' });
      if (answer.ok && answer.result && typeof answer.result === 'object') {
        lastAgentApiConfig = answer.result;
        return reply.send(answer.result);
      }
    }
    return reply.send(lastAgentApiConfig ?? emptyHappyHarnessDaemonConfig());
  });

  app.patch('/v0/config', { bodyLimit: 64 * 1024 }, async (request, reply) => {
    if (!requireToken(request)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    const query = request.query as { agentId?: unknown };
    const target = resolveConfigAgent(query.agentId);
    if ('error' in target) return reply.code(target.status).send({ error: target.error });
    if (!target.agentId) {
      return reply.code(409).send({ error: 'no live Happy Harness runtime to configure' });
    }
    const answer = await callAgentApi(target.agentId, { op: 'patchConfig', body: request.body });
    if (!answer.ok) return sendAgentApiFailure(reply, answer);
    if (answer.result && typeof answer.result === 'object') {
      lastAgentApiConfig = answer.result;
    }
    return reply.send(answer.result ?? {});
  });

  app.get('/v0/agents/:agentId', async (request, reply) => {
    if (!requireToken(request)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    const { agentId } = request.params as { agentId: string };
    const cursor = agentApiCursorFor(agentId);
    const answer = await callAgentApi(agentId, {
      op: 'getAgent',
      ...withSubagentQuery(request),
    });
    if (!answer.ok) return sendAgentApiFailure(reply, answer);
    return reply.send(withAgentLastCursor(answer.result, cursor));
  });

  app.post('/v0/agents/:agentId/read', { bodyLimit: 16 * 1024 }, async (request, reply) => {
    if (!requireToken(request)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    const { agentId } = request.params as { agentId: string };
    const cursor = agentApiCursorFor(agentId);
    const answer = await callAgentApi(agentId, {
      op: 'readAgent',
      body: request.body,
      ...withSubagentQuery(request),
    });
    if (!answer.ok) return sendAgentApiFailure(reply, answer);
    return reply.send(withAgentLastCursor(answer.result ?? {}, cursor));
  });

  for (const [suffix, op] of [
    ['archive', 'archiveAgent'],
    ['unarchive', 'unarchiveAgent'],
  ] as const) {
    app.post(`/v0/agents/:agentId/${suffix}`, { bodyLimit: 16 * 1024 }, async (request, reply) => {
      if (!requireToken(request)) {
        return reply.code(401).send({ error: 'unauthorized' });
      }
      const { agentId } = request.params as { agentId: string };
      const cursor = agentApiCursorFor(agentId);
      const answer = await callAgentApi(agentId, {
        op,
        body: request.body,
        ...withSubagentQuery(request),
      });
      if (!answer.ok) return sendAgentApiFailure(reply, answer);
      return reply.send(withAgentLastCursor(answer.result ?? {}, cursor));
    });
  }

  for (const [suffix, op] of [
    ['reorder', 'reorderAgent'],
    ['subtask-reorder', 'reorderSubtask'],
  ] as const) {
    app.post(`/v0/agents/:agentId/${suffix}`, { bodyLimit: 16 * 1024 }, async (request, reply) => {
      if (!requireToken(request)) {
        return reply.code(401).send({ error: 'unauthorized' });
      }
      const { agentId } = request.params as { agentId: string };
      const cursor = agentApiCursorFor(agentId);
      const answer = await callAgentApi(agentId, {
        op,
        body: request.body,
        ...withSubagentQuery(request),
      });
      if (!answer.ok) return sendAgentApiFailure(reply, answer);
      return reply.send(withAgentLastCursor(answer.result ?? {}, cursor));
    });
  }

  app.get('/v0/agents/:agentId/activity', async (request, reply) => {
    if (!requireToken(request)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    const { agentId } = request.params as { agentId: string };
    const cursor = agentApiCursorFor(agentId);
    const answer = await callAgentApi(agentId, {
      op: 'getActivity',
      ...withSubagentQuery(request),
    });
    if (!answer.ok) return sendAgentApiFailure(reply, answer);
    return reply.send(withActivityCursor(answer.result ?? { subagents: [], processes: [] }, cursor));
  });

  app.get('/v0/agents/:agentId/usage', async (request, reply) => {
    if (!requireToken(request)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    const { agentId } = request.params as { agentId: string };
    const answer = await callAgentApi(agentId, {
      op: 'getUsage',
      ...withSubagentQuery(request),
    });
    if (!answer.ok) return sendAgentApiFailure(reply, answer);
    return reply.send(answer.result ?? { context: null, usage: {} });
  });

  app.delete('/v0/agents/:agentId/processes/:processId', async (request, reply) => {
    if (!requireToken(request)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    const { agentId, processId } = request.params as { agentId: string; processId: string };
    const answer = await callAgentApi(agentId, {
      op: 'stopProcess',
      processId,
      ...withSubagentQuery(request),
    });
    if (!answer.ok) return sendAgentApiFailure(reply, answer);
    return reply.send(answer.result ?? {});
  });

  app.get('/v0/agents/:agentId/bootstrap', async (request, reply) => {
    if (!requireToken(request)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    const { agentId } = request.params as { agentId: string };
    const { subagent } = request.query as { subagent?: string };
    // Snapshot the event cursor before reading: events emitted while the history is being
    // projected keep a larger cursor and replay on the new stream, closing the read/open gap.
    const cursor = agentApiCursorFor(agentId);
    const answer = await callAgentApi(agentId, {
      op: 'bootstrap',
      ...(typeof subagent === 'string' && subagent.length > 0 ? { subagent } : {}),
    });
    if (!answer.ok) return sendAgentApiFailure(reply, answer);
    return reply.send(withAgentApiCursor(withAgentLastCursor(answer.result, cursor), cursor));
  });

  app.get('/v0/agents/:agentId/messages', async (request, reply) => {
    if (!requireToken(request)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    const { agentId } = request.params as { agentId: string };
    const query = request.query as { before?: string; after?: string; limit?: string; omitToolData?: string; subagent?: string };
    const limit = query.limit !== undefined ? Number.parseInt(query.limit, 10) : undefined;
    const cursor = agentApiCursorFor(agentId);
    const answer = await callAgentApi(agentId, {
      op: 'messages',
      ...(query.before ? { before: query.before } : {}),
      ...(query.after ? { after: query.after } : {}),
      ...(limit !== undefined && Number.isFinite(limit) ? { limit } : {}),
      ...(query.omitToolData === 'true' || query.omitToolData === '1' ? { omitToolData: true } : {}),
      ...(typeof query.subagent === 'string' && query.subagent.length > 0 ? { subagent: query.subagent } : {}),
    });
    if (!answer.ok) return sendAgentApiFailure(reply, answer);
    return reply.send(withAgentApiCursor(answer.result ?? { runs: [], hasMore: false }, cursor));
  });

  app.post('/v0/agents/:agentId/send', { bodyLimit: AGENT_API_BODY_LIMIT_BYTES }, async (request, reply) => {
    if (!requireToken(request)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    const { agentId } = request.params as { agentId: string };
    const cursor = agentApiCursorFor(agentId);
    const answer = await callAgentApi(agentId, { op: 'send', body: request.body, ...withSubagentQuery(request) });
    if (!answer.ok) return sendAgentApiFailure(reply, answer);
    return reply.send(withAgentApiCursor(answer.result ?? {}, cursor));
  });

  app.post('/v0/agents/:agentId/slash-commands/:name', { bodyLimit: AGENT_API_BODY_LIMIT_BYTES }, async (request, reply) => {
    if (!requireToken(request)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    const { agentId, name } = request.params as { agentId: string; name: string };
    let commandName: string;
    try {
      commandName = decodeURIComponent(name);
    } catch {
      return reply.code(400).send({ error: 'invalid slash command name' });
    }
    if (!commandName) {
      return reply.code(400).send({ error: 'invalid slash command name' });
    }
    const cursor = agentApiCursorFor(agentId);
    const answer = await callAgentApi(agentId, {
      op: 'invokeSlashCommand',
      name: commandName,
      body: request.body,
      ...withSubagentQuery(request),
    });
    if (!answer.ok) return sendAgentApiFailure(reply, answer);
    return reply.code(202).send(withAgentApiCursor(withAgentLastCursor(answer.result ?? {}, cursor), cursor));
  });

  app.post('/v0/agents/:agentId/abort', async (request, reply) => {
    if (!requireToken(request)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    const { agentId } = request.params as { agentId: string };
    const body = request.body && typeof request.body === 'object'
      ? request.body as { expectedRunId?: unknown }
      : {};
    const answer = await callAgentApi(agentId, {
      op: 'abort',
      ...withSubagentQuery(request),
      ...(typeof body.expectedRunId === 'string' ? { expectedRunId: body.expectedRunId } : {}),
    });
    if (!answer.ok) return sendAgentApiFailure(reply, answer);
    return reply.send(answer.result ?? {});
  });

  app.get('/v0/agents/:agentId/question', async (request, reply) => {
    if (!requireToken(request)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    const { agentId } = request.params as { agentId: string };
    const answer = await callAgentApi(agentId, { op: 'getPendingQuestion', ...withSubagentQuery(request) });
    if (!answer.ok) return sendAgentApiFailure(reply, answer);
    return reply.send(answer.result ?? { question: null });
  });

  // Agent API question answering. The older flat `/question` route stays for existing App
  // builds; the nested path matches the official client contract and is what new clients use.
  app.post('/v0/agents/:agentId/question', { bodyLimit: AGENT_API_BODY_LIMIT_BYTES }, async (request, reply) => {
    if (!requireToken(request)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    const { agentId } = request.params as { agentId: string };
    const cursor = agentApiCursorFor(agentId);
    const answer = await callAgentApi(agentId, { op: 'answerQuestion', body: request.body, ...withSubagentQuery(request) });
    if (!answer.ok) return sendAgentApiFailure(reply, answer);
    return reply.send(withAgentApiCursor(answer.result ?? {}, cursor));
  });

  app.post('/v0/agents/:agentId/question/:questionId/answer', { bodyLimit: AGENT_API_BODY_LIMIT_BYTES }, async (request, reply) => {
    if (!requireToken(request)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    const { agentId, questionId } = request.params as { agentId: string; questionId: string };
    const body = request.body && typeof request.body === 'object'
      ? request.body as { answers?: unknown }
      : {};
    const answer = await callAgentApi(agentId, {
      op: 'answerQuestion',
      body: { questionId, answers: body.answers },
      ...withSubagentQuery(request),
    });
    if (!answer.ok) return sendAgentApiFailure(reply, answer);
    return reply.send(answer.result ?? {});
  });

  app.get('/v0/agents/:agentId/draft', async (request, reply) => {
    if (!requireToken(request)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    const { agentId } = request.params as { agentId: string };
    const answer = await callAgentApi(agentId, { op: 'getDraft', ...withSubagentQuery(request) });
    if (!answer.ok) return sendAgentApiFailure(reply, answer);
    return reply.send(answer.result ?? { draft: null });
  });

  app.put('/v0/agents/:agentId/draft', { bodyLimit: AGENT_API_BODY_LIMIT_BYTES }, async (request, reply) => {
    if (!requireToken(request)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    const { agentId } = request.params as { agentId: string };
    const answer = await callAgentApi(agentId, { op: 'saveDraft', body: request.body, ...withSubagentQuery(request) });
    if (!answer.ok) return sendAgentApiFailure(reply, answer);
    return reply.send(answer.result ?? { draft: null });
  });

  app.get('/v0/agents/:agentId/mode', async (request, reply) => {
    if (!requireToken(request)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    const { agentId } = request.params as { agentId: string };
    const answer = await callAgentApi(agentId, { op: 'getMode', ...withSubagentQuery(request) });
    if (!answer.ok) return sendAgentApiFailure(reply, answer);
    return reply.send(answer.result ?? { mode: null });
  });

  app.post('/v0/agents/:agentId/messages/:messageId/retry', async (request, reply) => {
    if (!requireToken(request)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    const { agentId, messageId } = request.params as { agentId: string; messageId: string };
    const answer = await callAgentApi(agentId, {
      op: 'retryFailedTurn',
      messageId: decodeURIComponent(messageId),
      body: request.body,
      ...withSubagentQuery(request),
    });
    if (!answer.ok) return sendAgentApiFailure(reply, answer);
    return reply.send(answer.result ?? {});
  });

  app.post('/v0/agents/:agentId/messages/:messageId/switch', async (request, reply) => {
    if (!requireToken(request)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    const { agentId, messageId } = request.params as { agentId: string; messageId: string };
    const answer = await callAgentApi(agentId, {
      op: 'switchAndContinue',
      messageId: decodeURIComponent(messageId),
      body: request.body,
      ...withSubagentQuery(request),
    });
    if (!answer.ok) return sendAgentApiFailure(reply, answer);
    return reply.send(answer.result ?? {});
  });

  app.post('/v0/agents/:agentId/compact', async (request, reply) => {
    if (!requireToken(request)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    const { agentId } = request.params as { agentId: string };
    const cursor = agentApiCursorFor(agentId);
    const answer = await callAgentApi(agentId, { op: 'compact', ...withSubagentQuery(request) });
    if (!answer.ok) return sendAgentApiFailure(reply, answer);
    return reply.send(withAgentApiCursor(withAgentLastCursor(answer.result ?? {}, cursor), cursor));
  });

  const sendAgentApiEventToSubscriber = (
    subscriber: AgentApiSseSubscriber,
    event: AgentApiBufferedEvent,
  ): void => {
    if (subscriber.closed) return;
    subscriber.write(`id: ${String(event.seq)}\nevent: ${event.type}\ndata: ${event.data}\n\n`);
  };

  /**
   * Official Happy Harness Agent API event stream (`/v0/events/stream`).
   *
   * SSE frames carry the shared AgentWire event envelopes with `type`/`cursor`/`payload`; the
   * `id:` is the same cursor and accepts `Last-Event-ID` for a bounded replay. Optional `agentId`
   * restricts the stream to one happy-agent session (the App's per-session store uses it), while
   * an unfiltered stream serves every happy-agent session on the machine like the official API.
   */
  app.get('/v0/events/stream', async (request, reply) => {
    if (!requireToken(request)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    if (agentApiSseSubscribers.size >= AGENT_API_MAX_SUBSCRIBERS) {
      return reply.code(429).send({ error: 'too many agent api streams' });
    }
    const query = request.query as { agentId?: string };
    const sessions = opts.getSessions();
    let sessionKey: string | null = null;
    let aliases = new Set<string>();
    if (typeof query.agentId === 'string' && query.agentId.length > 0) {
      const childOwner = agentChildOwners.get(query.agentId);
      const summary = findAgentWireSummary(sessions, query.agentId)
        ?? (childOwner ? findAgentWireSummary(sessions, childOwner) : undefined);
      if (!summary) {
        const exists = sessions.some((candidate) => (
          candidate.happySessionId === query.agentId
          || candidate.serverSessionId === query.agentId
          || candidate.sessionUid === query.agentId
          || candidate.tag === query.agentId
        ));
        return reply.code(exists ? 403 : 404).send({
          error: exists ? 'agent api is only available for happy-agent sessions' : 'no such session',
        });
      }
      sessionKey = agentWireSessionKey(summary, childOwner ?? query.agentId);
      aliases = new Set(agentWireSessionAliases(summary));
    }

    const lastEventHeader = request.headers['last-event-id'];
    const lastEventId = typeof lastEventHeader === 'string'
      && /^\d{1,15}$/.test(lastEventHeader)
      && Number.isSafeInteger(Number(lastEventHeader))
      ? Number(lastEventHeader)
      : null;

    reply.hijack();
    const raw = reply.raw;
    const socket = request.raw.socket;
    raw.writeHead(200, {
      ...CORS_HEADERS,
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      'connection': 'keep-alive',
      'x-accel-buffering': 'no',
    });

    let cleaned = false;
    let subscriber: AgentApiSseSubscriber | undefined;
    const cleanup = (): void => {
      if (cleaned) return;
      cleaned = true;
      if (subscriber) {
        subscriber.closed = true;
        clearInterval(subscriber.heartbeat);
        agentApiSseSubscribers.delete(subscriber);
      }
      raw.off('close', cleanup);
      raw.off('error', cleanup);
      request.raw.off('aborted', cleanup);
      socket?.off('close', cleanup);
      try {
        if (!raw.destroyed) raw.end();
      } catch {
        // The peer is already gone.
      }
    };
    const write = (chunk: string): void => {
      if (!subscriber || subscriber.closed || cleaned || raw.destroyed) return;
      if (raw.writableLength > AGENT_API_MAX_BUFFERED_BYTES) {
        logger.warn('[agent-api] slow sse reader disconnected');
        cleanup();
        return;
      }
      try {
        raw.write(chunk);
      } catch {
        cleanup();
      }
    };
    const heartbeat = setInterval(() => write(': keepalive\n\n'), AGENT_API_KEEPALIVE_MS);
    (heartbeat as unknown as { unref?: () => void }).unref?.();
    subscriber = { sessionKey, aliases, write, closed: false, close: cleanup, heartbeat };
    agentApiSseSubscribers.add(subscriber);

    raw.on('close', cleanup);
    raw.on('error', cleanup);
    request.raw.on('aborted', cleanup);
    socket?.once('close', cleanup);

    write('retry: 2000\n\n');

    if (lastEventId !== null && lastEventId >= 0 && lastEventId >= agentApiDroppedBefore - 1) {
      for (const event of agentApiEventHistory) {
        if (event.seq <= lastEventId) continue;
        if (sessionKey !== null && event.sessionId !== sessionKey && !aliases.has(event.sessionId)) continue;
        sendAgentApiEventToSubscriber(subscriber, event);
      }
    }
    logger.debug(
      `[agent-api] sse open agent=${query.agentId ?? '*'} resumed=${lastEventId !== null} from=${clientAddress(request)}`,
    );
  });

  const broadcastAgentApiEvent = (sessionId: string, event: Record<string, unknown>): void => {
    const type = typeof event.type === 'string' && event.type.length > 0 && !/[\r\n]/.test(event.type)
      ? event.type
      : null;
    if (!type) return;
    const payload = event.payload && typeof event.payload === 'object' && !Array.isArray(event.payload)
      ? event.payload as Record<string, unknown>
      : null;
    if (payload && typeof payload.agentId === 'string' && payload.agentId.length > 0 && payload.agentId !== sessionId) {
      agentChildOwners.set(payload.agentId, sessionId);
    }
    if (event.type === 'question.created' && payload?.question && typeof payload.question === 'object') {
      const questionAgentId = (payload.question as { agentId?: unknown }).agentId;
      if (typeof questionAgentId === 'string' && questionAgentId.length > 0 && questionAgentId !== sessionId) {
        agentChildOwners.set(questionAgentId, sessionId);
      }
    }
    const sessions = opts.getSessions();
    const summary = findAgentWireSummary(sessions, sessionId);
    if (!summary) {
      // The daemon learns the happy-agent flavor from its session summary; events from a process
      // that is not registered as happy-agent are never exposed on this path.
      const known = sessions.find((candidate) => (
        candidate.happySessionId === sessionId
        || candidate.serverSessionId === sessionId
        || candidate.sessionUid === sessionId
        || candidate.tag === sessionId
      ));
      if (known) return;
    }
    const sessionKey = summary ? agentWireSessionKey(summary, sessionId) : sessionId;
    const seq = ++agentApiEventSeq;
    agentApiLastSeq.set(sessionKey, seq);
    const data = JSON.stringify({ ...event, cursor: String(seq) });
    const buffered: AgentApiBufferedEvent = { seq, sessionId: sessionKey, type, data };
    agentApiEventHistory.push(buffered);
    agentApiEventBytes += data.length;
    while (
      agentApiEventHistory.length > AGENT_API_STREAM_MAX_EVENTS
      || agentApiEventBytes > AGENT_API_STREAM_MAX_BYTES
    ) {
      const evicted = agentApiEventHistory.shift();
      if (!evicted) break;
      agentApiEventBytes -= evicted.data.length;
      agentApiDroppedBefore = Math.max(agentApiDroppedBefore, evicted.seq + 1);
    }
    for (const subscriber of agentApiSseSubscribers) {
      if (
        subscriber.sessionKey !== null
        && subscriber.sessionKey !== sessionKey
        && !subscriber.aliases.has(sessionId)
      ) {
        continue;
      }
      sendAgentApiEventToSubscriber(subscriber, buffered);
    }
  };

  /**
   * Happy Harness-only AgentWire event stream over SSE.
   *
   * This is a separate path and framing from `/lan/socket`: the legacy socket continues to carry
   * the old envelope stream unchanged, while this route exposes only happy-agent sessions and
   * uses `text/event-stream`. Relay clients reach it through the independent
   * `/r/<tag>/agentwire/...` streaming path.
   */
  app.get('/agentwire/v1/sessions/:sessionId/events', async (request, reply) => {
    if (!requireToken(request)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    if (agentWireSubscribers.size >= AGENTWIRE_MAX_SUBSCRIBERS) {
      return reply.code(429).send({ error: 'too many agentwire streams' });
    }
    const { sessionId } = request.params as { sessionId: string };
    const sessions = opts.getSessions();
    const summary = findAgentWireSummary(sessions, sessionId);
    if (!summary) {
      const exists = sessions.some((candidate) => (
        candidate.happySessionId === sessionId
        || candidate.serverSessionId === sessionId
        || candidate.sessionUid === sessionId
        || candidate.tag === sessionId
      ));
      return reply.code(exists ? 403 : 404).send({
        error: exists ? 'agentwire is only available for happy-agent sessions' : 'no such session',
      });
    }

    const sessionKey = agentWireSessionKey(summary, sessionId);
    const aliases = new Set([sessionId, ...agentWireSessionAliases(summary)]);
    const state = agentWireStreamFor(sessionKey);
    const lastEventHeader = request.headers['last-event-id'];
    const lastEventId = typeof lastEventHeader === 'string'
      && /^\d{1,15}$/.test(lastEventHeader)
      && Number.isSafeInteger(Number(lastEventHeader))
      ? Number(lastEventHeader)
      : null;
    const resumable = lastEventId !== null
      && lastEventId > 0
      && lastEventId <= state.seq
      && lastEventId + 1 >= state.droppedBefore;

    reply.hijack();
    const raw = reply.raw;
    const socket = request.raw.socket;
    raw.writeHead(200, {
      ...CORS_HEADERS,
      'content-type': 'text/event-stream; charset=utf-8',
      'cache-control': 'no-cache, no-transform',
      'connection': 'keep-alive',
      'x-accel-buffering': 'no',
    });

    let cleaned = false;
    let subscriber: AgentWireSubscriber | undefined;
    const cleanup = (): void => {
      if (cleaned) return;
      cleaned = true;
      if (subscriber) {
        subscriber.closed = true;
        clearInterval(subscriber.heartbeat);
        agentWireSubscribers.delete(subscriber);
      }
      raw.off('close', cleanup);
      raw.off('error', cleanup);
      request.raw.off('aborted', cleanup);
      socket?.off('close', cleanup);
      try {
        if (!raw.destroyed) raw.end();
      } catch {
        // The peer is already gone.
      }
    };
    const write = (chunk: string): void => {
      if (!subscriber || subscriber.closed || cleaned || raw.destroyed) return;
      if (raw.writableLength > AGENTWIRE_MAX_BUFFERED_BYTES) {
        // A slow reader is disconnected rather than allowed to grow the daemon's memory. It
        // reconnects with Last-Event-ID and either replays from the bounded window or resyncs.
        logger.warn(`[agentwire] slow sse reader disconnected session=${sessionKey}`);
        cleanup();
        return;
      }
      try {
        raw.write(chunk);
      } catch {
        cleanup();
      }
    };
    const heartbeat = setInterval(() => write(': keepalive\n\n'), AGENTWIRE_KEEPALIVE_MS);
    (heartbeat as unknown as { unref?: () => void }).unref?.();
    subscriber = {
      sessionKey,
      aliases,
      write,
      closed: false,
      close: cleanup,
      heartbeat,
    };
    agentWireSubscribers.add(subscriber);

    raw.on('close', cleanup);
    raw.on('error', cleanup);
    request.raw.on('aborted', cleanup);
    socket?.once('close', cleanup);

    write('retry: 2000\n\n');
    write(`event: ready\ndata: ${JSON.stringify({
      v: 1,
      protocol: AGENTWIRE_SSE_PROTOCOL,
      sessionId: summary.happySessionId ?? sessionId,
      cursor: state.seq,
      resumed: resumable,
      ...(lastEventId !== null && !resumable ? { reason: 'cursor_expired' } : {}),
    })}\n\n`);

    if (resumable && lastEventId !== null) {
      for (const event of state.history) {
        if (event.seq <= lastEventId) continue;
        sendAgentWireData(subscriber, event.event, event.data, event.seq);
      }
    } else {
      for (const frame of opts.getSnapshot?.() ?? []) {
        const frameSession = agentWireEventSessionId(frame.event, frame.payload);
        if (frameSession === null) continue;
        const frameSummary = findAgentWireSummary(sessions, frameSession);
        const frameKey = frameSummary ? agentWireSessionKey(frameSummary, frameSession) : null;
        if ((frameKey !== null && frameKey === sessionKey) || aliases.has(frameSession)) {
          sendAgentWireEvent(subscriber, frame.event, frame.payload);
        }
      }
    }
    logger.debug(`[agentwire] sse open session=${summary.happySessionId ?? sessionId} resumed=${resumable} from=${clientAddress(request)}`);
  });

  app.get('/lan/identity', async (request, reply) => {
    if (!requireToken(request)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    return reply.send({
      v: LAN_PROTOCOL_VERSION,
      machineId: opts.machineId,
      accountFingerprint: opts.accountFingerprint,
      hostname: hostname(),
      platform: platform(),
      // Which build this machine is running, and whether the one on disk is a different one.
      versions: opts.versionState?.(),
    });
  });

  /**
   * The machine's record, for a client that has the account key but not the machine key yet.
   *
   * Deliberately no bearer token: a LAN token is minted from the machine key, so requiring one
   * here would mean only clients that already hold the key could ask for it — which is the
   * dependency this route removes. Authorisation is the account's own signature instead (it has
   * the account signing key, the daemon verifies against the public key it paired with), and the
   * answer is encrypted to the account's box key, so a passive listener on the LAN learns nothing.
   */
  app.get('/lan/machine', async (request, reply) => {
    if (!opts.getMachine) {
      return reply.code(404).send({ error: 'this daemon does not describe its machine' });
    }
    if (!requireAccountProof(request, { operation: 'machine', target: opts.machineId })) {
      return reply.code(403).send({ error: 'account proof required' });
    }
    const machine = opts.getMachine();
    if (!machine) {
      return reply.code(503).send({ error: 'machine is not ready' });
    }
    return reply.send({
      v: LAN_PROTOCOL_VERSION,
      machineId: opts.machineId,
      accountFingerprint: opts.accountFingerprint,
      ...machine,
    });
  });

  /**
   * Update this machine's metadata from the App's own channel (rename, etc.).
   *
   * Same trust boundary as control/restart: the machine token plus the account's proof of the
   * action. The metadata travels encrypted with the machine key, exactly as it does to the
   * server, and the answer keeps the server's ack shape so the App's optimistic-concurrency
   * retry loop works down either channel.
   */
  app.post('/lan/machine/metadata', { bodyLimit: CONTROL_BODY_LIMIT_BYTES }, async (request, reply) => {
    if (!requireToken(request)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    if (!opts.onMachineMetadataUpdate) {
      return reply.code(404).send({ error: 'this daemon does not update machine metadata' });
    }
    if (!requireAccountProof(request, { operation: 'machine-metadata', target: opts.machineId })) {
      return reply.code(403).send({ error: 'account proof required' });
    }
    const body = request.body as { metadata?: unknown; expectedVersion?: unknown } | null;
    if (
      typeof body?.metadata !== 'string'
      || typeof body?.expectedVersion !== 'number'
      || !Number.isInteger(body.expectedVersion)
      || body.expectedVersion < 0
    ) {
      return reply.code(400).send({ error: 'metadata ciphertext and expectedVersion are required' });
    }
    const answer = await opts.onMachineMetadataUpdate({
      metadata: body.metadata,
      expectedVersion: body.expectedVersion,
    });
    logger.debug(
      `[lan] machine metadata from=${clientAddress(request)} result=${answer.result}`
      + `${'version' in answer ? ` version=${answer.version}` : ''}`,
    );
    return reply.send({ v: LAN_PROTOCOL_VERSION, ...answer });
  });

  /**
   * The daemon's federation identity, for the App's link dialog and for diagnostics.
   *
   * Public keys only. The private halves are derived from the machine key and are never exported.
   */
  app.get('/lan/federation/identity', async (request, reply) => {
    if (!requireToken(request)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    if (!opts.federation) {
      return reply.code(404).send({ error: 'this daemon has no federation service' });
    }
    return reply.send({ v: LAN_PROTOCOL_VERSION, ...(opts.federation.identity() as Record<string, unknown>) });
  });

  app.get('/lan/federation/status', async (request, reply) => {
    if (!requireToken(request)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    if (!opts.federation) {
      return reply.code(404).send({ error: 'this daemon has no federation service' });
    }
    return reply.send({ v: LAN_PROTOCOL_VERSION, ...(await opts.federation.status() as Record<string, unknown>) });
  });

  /**
   * Install one direction of a link.
   *
   * The App names the peer's public keys; the daemon verifies the account's proof over this action
   * before storing them. It does not ask the server whether the peer exists — the two daemons prove
   * each other's key possession with a signed hello after this returns.
   */
  app.post('/lan/federation/link', { bodyLimit: CONTROL_BODY_LIMIT_BYTES }, async (request, reply) => {
    if (!requireToken(request)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    if (!opts.federation) {
      return reply.code(404).send({ error: 'this daemon has no federation service' });
    }
    const body = request.body as { peer?: { tag?: unknown } } | null;
    const target = typeof body?.peer?.tag === 'string' ? body.peer.tag : '';
    if (!requireAccountProof(request, { operation: 'federation-link', target })) {
      return reply.code(403).send({ error: 'account proof required' });
    }
    const answer = await opts.federation.link(body);
    return reply.code(answer.status).send(answer.body);
  });

  app.post('/lan/federation/unlink', { bodyLimit: CONTROL_BODY_LIMIT_BYTES }, async (request, reply) => {
    if (!requireToken(request)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    if (!opts.federation) {
      return reply.code(404).send({ error: 'this daemon has no federation service' });
    }
    const body = request.body as { tag?: unknown } | null;
    const target = typeof body?.tag === 'string' ? body.tag : '';
    if (!requireAccountProof(request, { operation: 'federation-unlink', target })) {
      return reply.code(403).send({ error: 'account proof required' });
    }
    const answer = await opts.federation.unlink(body);
    return reply.code(answer.status).send(answer.body);
  });

  /**
   * One request from a linked daemon, through the relay.
   *
   * There is deliberately no bearer token here: the caller is another daemon, and its proof is the
   * signed envelope. The service selects the trust record by `fromTag`, rejects replays, and only
   * then decrypts the payload.
   */
  app.post('/lan/federation/peer', { bodyLimit: CONTROL_BODY_LIMIT_BYTES }, async (request, reply) => {
    if (!opts.federation) {
      return reply.code(404).send({ error: 'this daemon has no federation service' });
    }
    const answer = await opts.federation.peer(request.body ?? null);
    return reply.code(answer.status).send(answer.body);
  });

  /**
   * The lifecycle log, from a reader's cursor.
   *
   * A route of its own rather than a field on `/lan/sessions`, because the two are different kinds
   * of thing and neither may pretend to be the other: the summary is a *snapshot* — what exists now
   * — and this is an ordered list of facts. A reader that wants to know what changed asks here; one
   * that wants to know what there is asks there.
   */
  /**
   * v0 memory reads. The desktop's memory client also expects `memory.changed` on the sync stream;
   * writes are emitted on the LAN socket next to session updates. Route names are the upstream
   * contract, not a `/lan` alias, so a client can point its existing reader at this daemon.
   */
  app.get('/v0/memory/graph', async (request, reply) => {
    if (!requireToken(request)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    if (!opts.memory) {
      return reply.code(404).send({ error: 'this daemon does not serve memory' });
    }
    return reply.send(await opts.memory.graph());
  });

  app.get('/v0/memory/entities/:id', async (request, reply) => {
    if (!requireToken(request)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    if (!opts.memory) {
      return reply.code(404).send({ error: 'this daemon does not serve memory' });
    }
    const { id } = request.params as { id: string };
    const detail = await opts.memory.entityDetail(id);
    if (detail === undefined) {
      return reply.code(404).send({ error: 'memory entity not found' });
    }
    return reply.send(detail);
  });

  // Additive local v0 writes until upstream defines a write contract. The machine token proves the
  // caller can reach this machine; the account proof proves the account authorised this write.
  app.post('/v0/memory/assertions', { bodyLimit: CONTROL_BODY_LIMIT_BYTES }, async (request, reply) => {
    if (!requireToken(request)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    if (!requireAccountProof(request, memoryV0ProofTarget('assertions', request.body))) {
      return reply.code(403).send({ error: 'account proof required' });
    }
    if (!opts.memory?.request) {
      return reply.code(404).send({ error: 'this daemon does not serve memory writes' });
    }
    const result = await handleMemoryV0Assertion(opts.memory as MemoryV0Memory, request.body);
    return reply.code(result.status).send(result.body);
  });

  app.post('/v0/memory/retract', { bodyLimit: CONTROL_BODY_LIMIT_BYTES }, async (request, reply) => {
    if (!requireToken(request)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    if (!requireAccountProof(request, memoryV0ProofTarget('retract', request.body))) {
      return reply.code(403).send({ error: 'account proof required' });
    }
    if (!opts.memory?.request) {
      return reply.code(404).send({ error: 'this daemon does not serve memory writes' });
    }
    const result = await handleMemoryV0Retract(opts.memory as MemoryV0Memory, request.body);
    return reply.code(result.status).send(result.body);
  });

  app.post('/v0/memory/entities', { bodyLimit: CONTROL_BODY_LIMIT_BYTES }, async (request, reply) => {
    if (!requireToken(request)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    if (!requireAccountProof(request, memoryV0ProofTarget('entities', request.body))) {
      return reply.code(403).send({ error: 'account proof required' });
    }
    if (!opts.memory?.request) {
      return reply.code(404).send({ error: 'this daemon does not serve memory writes' });
    }
    const result = await handleMemoryV0Entity(opts.memory as MemoryV0Memory, request.body);
    return reply.code(result.status).send(result.body);
  });

  app.get('/lan/lifecycle', async (request, reply) => {
    if (!requireToken(request)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    if (!opts.lifecycle) {
      return reply.code(404).send({ error: 'this daemon keeps no lifecycle log' });
    }
    const { since } = request.query as { since?: string };
    const cursor = Number.parseInt(since ?? '0', 10);
    const from = Number.isFinite(cursor) && cursor > 0 ? cursor : 0;
    const entries = opts.lifecycle.entriesSince(from);
    logger.debug(`[lan] lifecycle since=${from} entries=${entries.length} revision=${opts.lifecycle.revision()} from=${clientAddress(request)}`);
    return reply.send({ v: LAN_PROTOCOL_VERSION, revision: opts.lifecycle.revision(), entries });
  });

  const sessionRosterAnswer = (known?: LanSnapshotKnownVersions) => ({
    sessions: filterLanSessionSummaries(opts.getSessions(), known),
    // Additive: an older reader ignores these and keeps using `sessions`. A newer one knows it
    // can send its held versions with POST from here on, and reconciles deletions against the
    // same snapshot with a revision alongside its cursor.
    revision: opts.lifecycle?.revision() ?? 0,
    tombstones: opts.getTombstones?.() ?? [],
    knownVersions: true,
    ...(opts.getCapabilities ? { capabilities: opts.getCapabilities() } : {}),
  });

  /**
   * What this machine can do right now, independent of any session.
   *
   * Machine-service capabilities (e.g. a managed local proxy) are listed here for the App to
   * manage, but never become session requirements. The roster answer carries the same snapshot
   * for readers that already fetch sessions; this route lets a caller ask for it alone.
   */
  app.get('/lan/capabilities', async (request, reply) => {
    if (!requireToken(request)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    if (!opts.getCapabilities) {
      return reply.code(404).send({ error: 'this daemon does not describe its capabilities' });
    }
    return reply.send({
      v: LAN_PROTOCOL_VERSION,
      ...opts.getCapabilities(),
    });
  });

  /**
   * CLIProxyAPI machine-service management.
   *
   * The service is a machine capability, not a session requirement: none of these operations
   * touches a session or its channel. Reads need the machine token; mutations also need the
   * account's proof, like every other action that changes this machine.
   */
  const requireCliProxyProof = (request: { headers: Record<string, unknown>; method?: string; url?: string }): boolean =>
    requireAccountProof(request, { operation: 'cli-proxy', target: 'cli-proxy' });

  app.get('/lan/services/cli-proxy', async (request, reply) => {
    if (!requireToken(request)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    // The status carries the client keys the App shows/copies, so it gets the same account-proof
    // requirement as every other read that returns credentials.
    if (!requireCliProxyProof(request)) {
      return reply.code(403).send({ error: 'account proof required' });
    }
    if (!opts.cliProxyService) {
      return reply.code(404).send({ error: 'this daemon does not manage the CLI proxy service' });
    }
    return reply.send({ v: LAN_PROTOCOL_VERSION, service: await opts.cliProxyService.status() });
  });

  app.post('/lan/services/cli-proxy/start', { bodyLimit: CONTROL_BODY_LIMIT_BYTES }, async (request, reply) => {
    if (!requireToken(request)) return reply.code(401).send({ error: 'unauthorized' });
    if (!requireCliProxyProof(request)) return reply.code(403).send({ error: 'account proof required' });
    if (!opts.cliProxyService) return reply.code(404).send({ error: 'this daemon does not manage the CLI proxy service' });
    return reply.send({ v: LAN_PROTOCOL_VERSION, ...(await opts.cliProxyService.start()) });
  });

  app.post('/lan/services/cli-proxy/stop', { bodyLimit: CONTROL_BODY_LIMIT_BYTES }, async (request, reply) => {
    if (!requireToken(request)) return reply.code(401).send({ error: 'unauthorized' });
    if (!requireCliProxyProof(request)) return reply.code(403).send({ error: 'account proof required' });
    if (!opts.cliProxyService) return reply.code(404).send({ error: 'this daemon does not manage the CLI proxy service' });
    return reply.send({ v: LAN_PROTOCOL_VERSION, ...(await opts.cliProxyService.stop()) });
  });

  app.post('/lan/services/cli-proxy/restart', { bodyLimit: CONTROL_BODY_LIMIT_BYTES }, async (request, reply) => {
    if (!requireToken(request)) return reply.code(401).send({ error: 'unauthorized' });
    if (!requireCliProxyProof(request)) return reply.code(403).send({ error: 'account proof required' });
    if (!opts.cliProxyService) return reply.code(404).send({ error: 'this daemon does not manage the CLI proxy service' });
    return reply.send({ v: LAN_PROTOCOL_VERSION, ...(await opts.cliProxyService.restart()) });
  });

  app.post('/lan/services/cli-proxy/config', { bodyLimit: CONTROL_BODY_LIMIT_BYTES }, async (request, reply) => {
    if (!requireToken(request)) return reply.code(401).send({ error: 'unauthorized' });
    if (!requireCliProxyProof(request)) return reply.code(403).send({ error: 'account proof required' });
    if (!opts.cliProxyService) return reply.code(404).send({ error: 'this daemon does not manage the CLI proxy service' });
    const body = request.body as { port?: unknown; host?: unknown } | null;
    const result = await opts.cliProxyService.updateConfig({
      ...(body?.port !== undefined ? { port: body.port } : {}),
      ...(body?.host !== undefined ? { host: body.host } : {}),
    });
    return reply.send({ v: LAN_PROTOCOL_VERSION, ...result });
  });

  app.post('/lan/services/cli-proxy/keys', { bodyLimit: CONTROL_BODY_LIMIT_BYTES }, async (request, reply) => {
    if (!requireToken(request)) return reply.code(401).send({ error: 'unauthorized' });
    if (!requireCliProxyProof(request)) return reply.code(403).send({ error: 'account proof required' });
    if (!opts.cliProxyService) return reply.code(404).send({ error: 'this daemon does not manage the CLI proxy service' });
    const body = request.body as { label?: unknown } | null;
    const label = typeof body?.label === 'string' ? body.label : undefined;
    return reply.send({ v: LAN_PROTOCOL_VERSION, ...(await opts.cliProxyService.createKey(label)) });
  });

  app.post('/lan/services/cli-proxy/keys/:keyId/revoke', { bodyLimit: CONTROL_BODY_LIMIT_BYTES }, async (request, reply) => {
    if (!requireToken(request)) return reply.code(401).send({ error: 'unauthorized' });
    if (!requireCliProxyProof(request)) return reply.code(403).send({ error: 'account proof required' });
    if (!opts.cliProxyService) return reply.code(404).send({ error: 'this daemon does not manage the CLI proxy service' });
    const { keyId } = request.params as { keyId: string };
    return reply.send({ v: LAN_PROTOCOL_VERSION, ...(await opts.cliProxyService.revokeKey(keyId)) });
  });

  app.get('/lan/sessions', async (request, reply) => {
    if (!requireToken(request)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    return reply.send(sessionRosterAnswer());
  });

  /**
   * The same roster for a reader that already holds some session state.
   *
   * GET remains the full snapshot for older readers. A reader that knows which
   * metadata/agentState versions it has sends them in the body and gets the same complete list of
   * session rows, with only the fields whose version moved. The list itself stays complete so
   * additions, liveness, phase and deletions are reconciled exactly as before; this removes the
   * repeated encrypted payloads that made `/lan/sessions` the largest traffic source.
   */
  app.post('/lan/sessions', { bodyLimit: SESSIONS_KNOWN_BODY_LIMIT_BYTES }, async (request, reply) => {
    if (!requireToken(request)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    const body = request.body as { known?: unknown } | null | undefined;
    const known = parseLanSnapshotKnown(body?.known);
    return reply.send(sessionRosterAnswer(known));
  });

  /**
   * The bounded-repair coordinates a history request names, when it names any.
   *
   * `undefined` is "no range, read a page"; `null` is a range this route cannot serve — a half
   * specification or a number that is not a counter. Falling back to a page for the second case
   * would answer a different question than the one asked, so the route refuses instead.
   */
  const rangeQuery = (
    query: { site?: string; from_n?: string; to_n?: string },
  ): { site: string; fromN: number; toN: number } | null | undefined => {
    if (query.site === undefined && query.from_n === undefined && query.to_n === undefined) {
      return undefined;
    }
    if (typeof query.site !== 'string' || query.site.length === 0) {
      return null;
    }
    const fromN = Number.parseInt(query.from_n ?? '', 10);
    const toN = Number.parseInt(query.to_n ?? '', 10);
    if (!Number.isInteger(fromN) || !Number.isInteger(toN) || fromN < 0 || toN < fromN) {
      return null;
    }
    return { site: query.site, fromN, toN };
  };

  /**
   * The same history, addressed by the tag the CLI owns rather than the id the server issued.
   *
   * This is what keeps a session reachable while it is waiting out a server stall: it has a tag
   * from the moment it starts, but no session id until the server answers, and a reader that
   * cannot name it cannot reach it at all.
   */
  app.get('/lan/tags/:tag/history', async (request, reply) => {
    if (!requireToken(request)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    const { tag } = request.params as { tag: string };
    const { since, before, subagent, main_thread, mainThread, site, from_n, to_n } = request.query as {
      since?: string;
      before?: string;
      subagent?: string;
      main_thread?: string;
      mainThread?: string;
      site?: string;
      from_n?: string;
      to_n?: string;
    };
    const mainThreadFlag = main_thread === '1' || main_thread === 'true'
      || mainThread === '1' || mainThread === 'true'
      ? true
      : undefined;
    const { limit } = request.query as { limit?: string };
    const maxEntries = limit !== undefined
      ? Math.min(500, Math.max(1, Number.parseInt(limit, 10) || 0)) || undefined
      : undefined;
    const range = rangeQuery({ site, from_n, to_n });
    if (range === null) {
      return reply.code(400).send({ error: 'site, from_n and to_n must name one writer range' });
    }
    const history = opts.getHistory({ tag }, {
      since,
      before,
      maxEntries,
      subagent,
      ...(mainThreadFlag ? { mainThread: true } : {}),
      ...range,
    });
    if (!history) {
      logger.debug(`[lan] history 404 tag=${tag} since=${since ?? '-'} before=${before ?? '-'} subagent=${subagent ?? '-'} mainThread=${mainThreadFlag ? '1' : '-'}`);
      return reply.code(404).send({ error: 'no local history for that tag' });
    }
    logger.debug(
      `[lan] history tag=${tag} since=${since ?? '-'} before=${before ?? '-'} subagent=${subagent ?? '-'} mainThread=${mainThreadFlag ? '1' : '-'} ` +
      `entries=${history.entries.length} hasNewer=${history.hasNewer} hasOlder=${history.hasOlder} reset=${history.reset}`,
    );
    return reply.send({ v: LAN_PROTOCOL_VERSION, ...history });
  });

  /**
   * The sub-agent streams this machine's log holds for a session, addressed by the CLI's tag.
   *
   * A listing only: the stream itself is read through the history route with `subagent=`, with its
   * own anchors, so a sub-agent is paged exactly like the main conversation. A reader that opens
   * one later reads it then; nothing here is pushed.
   */
  app.get('/lan/tags/:tag/subagents', async (request, reply) => {
    if (!requireToken(request)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    if (!opts.listSubagents) {
      return reply.code(404).send({ error: 'this daemon does not list sub-agents' });
    }
    const { tag } = request.params as { tag: string };
    const subagents = opts.listSubagents({ tag });
    if (subagents === null) {
      return reply.code(404).send({ error: 'no local history for that tag' });
    }
    logger.debug(`[lan] subagents tag=${tag} count=${subagents.length} from=${clientAddress(request)}`);
    return reply.send({ v: LAN_PROTOCOL_VERSION, subagents });
  });

  /**
   * Restart the session process on this machine.
   *
   * A POST because it changes something, and session-scoped because that is as far as it reaches:
   * no daemon stop, no shutdown, nothing about any other session. What it can do is bounded by what
   * the caller already holds — the machine key, which is only ever handed to a device the user
   * paired — and by the daemon refusing anything it would refuse the server route.
   *
   * Always 200 when this daemon offers the route at all, including a refusal, so the caller can
   * tell "this machine says no" from "this machine cannot be asked": the second is what sends it
   * to the server instead, and a refusal must not read as a reason to ask someone else.
   */
  app.post('/lan/sessions/:sessionId/restart', { bodyLimit: RESTART_BODY_LIMIT_BYTES }, async (request, reply) => {
    if (!requireToken(request)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    const { sessionId } = request.params as { sessionId: string };
    // The account has to sign for it. The machine key is a transport credential every paired device
    // holds, so without this "can connect" and "may restart a process" would be the same right.
    // This was off while the App signed with the wrong key (ed25519 signatures checked against the
    // curve25519 box key); the App now carries the account's signing key and the daemon verifies
    // with it, which is what tool-content has been doing all along.
    if (!requireAccountProof(request, { operation: 'restart', target: sessionId })) {
      return reply.code(403).send({ error: 'account proof required' });
    }
    if (!opts.restartSession) {
      return reply.code(404).send({ error: 'this daemon does not restart sessions' });
    }
    const body = request.body as {
      requiresDesktop?: unknown;
      expect?: unknown;
      generation?: unknown;
      profileId?: unknown;
      smartProfileId?: unknown;
      smartProfileTier?: unknown;
      profileEnvFallback?: unknown;
      environmentVariables?: unknown;
      proxyViaRelay?: unknown;
    } | null;
    const requested = typeof body?.requiresDesktop === 'boolean' ? body.requiresDesktop : undefined;
    // Additive request fields: an older caller sends neither and keeps the blocking answer.
    // `generation` makes a repeat land on the state its first ask reached; `expect: accepted`
    // answers once the machine has taken the work rather than once it has finished.
    const expectAccepted = body?.expect === 'accepted';
    const generation = typeof body?.generation === 'number' && Number.isInteger(body.generation) && body.generation >= 0
      ? body.generation
      : undefined;
    const profileId = typeof body?.profileId === 'string' || body?.profileId === null
      ? body.profileId as string | null
      : undefined;
    const smartProfileId = typeof body?.smartProfileId === 'string' || body?.smartProfileId === null
      ? body.smartProfileId as string | null
      : undefined;
    const smartProfileTier = typeof body?.smartProfileTier === 'string' || body?.smartProfileTier === null
      ? body.smartProfileTier as string | null
      : undefined;
    const environmentVariables = body?.environmentVariables && typeof body.environmentVariables === 'object' && !Array.isArray(body.environmentVariables)
      ? Object.fromEntries(
          Object.entries(body.environmentVariables as Record<string, unknown>)
            .filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
        )
      : undefined;
    const profileEnvFallback = body?.profileEnvFallback === true;
    const proxyViaRelay = typeof body?.proxyViaRelay === 'boolean' ? body.proxyViaRelay : undefined;
    logger.debug(`[lan] restart ${sessionId} from=${clientAddress(request)} desktop=${requested ?? 'keep'} expect=${expectAccepted ? 'accepted' : 'wait'} generation=${generation ?? '-'} profile=${profileId !== undefined ? `id=${profileId ?? '(none)'}` : environmentVariables !== undefined || proxyViaRelay !== undefined ? 'carried' : 'recovered'}`);
    const result = await opts.restartSession(
      sessionId,
      undefined,
      requested,
      generation,
      expectAccepted ? 'accept' : 'wait',
      profileId !== undefined || smartProfileId !== undefined || environmentVariables !== undefined || proxyViaRelay !== undefined
        ? {
            ...(profileId !== undefined ? { profileId } : {}),
            ...(smartProfileId !== undefined ? { smartProfileId } : {}),
            ...(smartProfileTier !== undefined ? { smartProfileTier } : {}),
            ...(environmentVariables !== undefined ? { environmentVariables } : {}),
            ...(profileEnvFallback ? { profileEnvFallback: true } : {}),
            ...(proxyViaRelay !== undefined ? { proxyViaRelay } : {}),
          }
        : undefined,
    );
    logger.debug(`[lan] restart ${sessionId} success=${result.success} accepted=${result.accepted} stage=${result.stage}${result.error ? ` error=${result.error}` : ''}`);
    return reply.send({ v: LAN_PROTOCOL_VERSION, ...result });
  });

  /**
   * Declare or withdraw a session's capability requirements.
   *
   * This changes what the conversation requires, not where its current process runs: no process
   * is stopped or spawned here. A newly added requirement the running process does not satisfy is
   * reported as `needs_restart`, and the single restart route is what satisfies it through the
   * capability provider. Requires the account's proof like every other session mutation.
   */
  app.post('/lan/sessions/:sessionId/requirements', { bodyLimit: CONTROL_BODY_LIMIT_BYTES }, async (request, reply) => {
    if (!requireToken(request)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    const { sessionId } = request.params as { sessionId: string };
    if (!requireAccountProof(request, { operation: 'requirements', target: sessionId })) {
      return reply.code(403).send({ error: 'account proof required' });
    }
    if (!opts.updateSessionRequirements) {
      return reply.code(404).send({ error: 'this daemon does not update session requirements' });
    }
    const body = request.body as { requirements?: unknown } | null;
    if (!Array.isArray(body?.requirements)) {
      return reply.code(400).send({ error: 'requirements must be an array' });
    }
    const requirements: SessionRequirement[] = [];
    for (const raw of body.requirements) {
      if (!raw || typeof raw !== 'object' || typeof (raw as { capability?: unknown }).capability !== 'string') {
        return reply.code(400).send({ error: 'each requirement needs a capability id' });
      }
      const capability = (raw as { capability: string }).capability;
      const version = (raw as { version?: unknown }).version;
      if (version !== undefined && (typeof version !== 'number' || !Number.isInteger(version) || version < 1)) {
        return reply.code(400).send({ error: 'requirement version must be a positive integer' });
      }
      const options = (raw as { options?: unknown }).options;
      requirements.push({
        capability,
        ...(typeof version === 'number' ? { version } : {}),
        ...(options && typeof options === 'object' && !Array.isArray(options)
          ? { options: options as Record<string, unknown> }
          : {}),
      });
    }
    const result = await opts.updateSessionRequirements(sessionId, requirements);
    return reply.send({ v: LAN_PROTOCOL_VERSION, ...result });
  });

  /**
   * Start a session on this machine.
   *
   * The same work as the server's `spawn-happy-session` RPC, on the channel that is up when the
   * server is not. Spawn is a machine operation in the same sense restart is: the machine owns the
   * directory, the process and the lifecycle log, and the server only names the session afterwards.
   * The proof names the directory — that is the part of the request that decides what happens on
   * disk. The answer is the same tagged shape the RPC returns, so a caller parses one result
   * whichever channel carried it.
   */
  app.post('/lan/spawn', { bodyLimit: RESTART_BODY_LIMIT_BYTES }, async (request, reply) => {
    if (!requireToken(request)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    const body = request.body as {
      directory?: unknown;
      approvedNewDirectoryCreation?: unknown;
      token?: unknown;
      agent?: unknown;
      profileId?: unknown;
      smartProfileId?: unknown;
      smartProfileTier?: unknown;
      profileEnvFallback?: unknown;
      environmentVariables?: unknown;
      proxyViaRelay?: unknown;
      sandboxConfig?: unknown;
      requiresDesktop?: unknown;
      /** One per create action, so a retried or fallback ask is answered rather than duplicated. */
      spawnRequestId?: unknown;
      /** Ask for the pre-server-id answer; the caller can open the row without waiting for one. */
      expectAccepted?: unknown;
    } | null;
    const directory = typeof body?.directory === 'string' ? body.directory : '';
    if (!directory) {
      return reply.code(400).send({ error: 'directory is required' });
    }
    if (!requireAccountProof(request, { operation: 'spawn', target: directory })) {
      return reply.code(403).send({ error: 'account proof required' });
    }
    if (!opts.spawnSession) {
      return reply.code(404).send({ error: 'this daemon does not start sessions' });
    }
    const agent = body?.agent === 'codex' || body?.agent === 'claude' || body?.agent === 'cursor'
      || body?.agent === 'cursor-acp' || body?.agent === 'gemini' || body?.agent === 'agy'
      || body?.agent === 'happy-agent'
      ? body.agent
      : undefined;
    const profileId = typeof body?.profileId === 'string' || body?.profileId === null
      ? body.profileId as string | null
      : undefined;
    const smartProfileId = typeof body?.smartProfileId === 'string' || body?.smartProfileId === null
      ? body.smartProfileId as string | null
      : undefined;
    const smartProfileTier = typeof body?.smartProfileTier === 'string' || body?.smartProfileTier === null
      ? body.smartProfileTier as string | null
      : undefined;
    const environmentVariables = body?.environmentVariables && typeof body.environmentVariables === 'object' && !Array.isArray(body.environmentVariables)
      ? Object.fromEntries(
          Object.entries(body.environmentVariables as Record<string, unknown>)
            .filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
        )
      : undefined;
    const sandboxConfig = body?.sandboxConfig && typeof body.sandboxConfig === 'object' && !Array.isArray(body.sandboxConfig)
      ? body.sandboxConfig
      : undefined;
    // Keys only: the values carry provider credentials.
    logger.debug(`[lan] spawn ${directory} from=${clientAddress(request)} agent=${agent ?? 'default'} profile=${profileId ?? '(none)'} envKeys=${Object.keys(environmentVariables ?? {}).join(',') || '(none)'} envFallback=${body?.profileEnvFallback === true} proxyViaRelay=${typeof body?.proxyViaRelay === 'boolean' ? body.proxyViaRelay : '(unset)'}`);
    const result = await opts.spawnSession({
      directory,
      ...(typeof body?.approvedNewDirectoryCreation === 'boolean' ? { approvedNewDirectoryCreation: body.approvedNewDirectoryCreation } : {}),
      ...(typeof body?.token === 'string' ? { token: body.token } : {}),
      ...(agent ? { agent } : {}),
      ...(profileId !== undefined ? { profileId } : {}),
      ...(smartProfileId !== undefined ? { smartProfileId } : {}),
      ...(smartProfileTier !== undefined ? { smartProfileTier } : {}),
      ...(body?.profileEnvFallback === true ? { profileEnvFallback: true } : {}),
      ...(environmentVariables ? { environmentVariables: environmentVariables as NonNullable<import('@/modules/common/registerCommonHandlers').SpawnSessionOptions['environmentVariables']> } : {}),
      ...(typeof body?.proxyViaRelay === 'boolean' ? { proxyViaRelay: body.proxyViaRelay } : {}),
      ...(sandboxConfig ? { sandboxConfig: sandboxConfig as NonNullable<import('@/modules/common/registerCommonHandlers').SpawnSessionOptions['sandboxConfig']> } : {}),
      ...(body?.requiresDesktop === true ? { requiresDesktop: true } : {}),
      ...(typeof body?.spawnRequestId === 'string' && body.spawnRequestId.length > 0 ? { spawnRequestId: body.spawnRequestId } : {}),
      ...(body?.expectAccepted === true ? { expectAccepted: true } : {}),
    });
    switch (result.type) {
      case 'success':
        logger.debug(`[lan] spawned ${result.sessionId} in ${directory}`);
        return reply.send({
          type: 'success',
          sessionId: result.sessionId,
          ...(result.tag ? { tag: result.tag } : {}),
          ...(result.generation !== undefined ? { generation: result.generation } : {}),
        });
      case 'accepted':
        return reply.send({
          type: 'accepted',
          ref: result.ref,
          tag: result.tag,
          ...(result.sessionUid ? { sessionUid: result.sessionUid } : {}),
          generation: result.generation,
          phase: result.phase,
          ...(result.directory ? { directory: result.directory } : {}),
          ...(result.agent ? { agent: result.agent } : {}),
          ...(result.machineId ? { machineId: result.machineId } : {}),
          ...(result.createdAt !== undefined ? { createdAt: result.createdAt } : {}),
          ...(result.homeDir ? { homeDir: result.homeDir } : {}),
          ...(result.projectPath ? { projectPath: result.projectPath } : {}),
          ...(result.branchName ? { branchName: result.branchName } : {}),
          ...(result.isWorktree !== undefined ? { isWorktree: result.isWorktree } : {}),
          ...(result.profileId ? { profileId: result.profileId } : {}),
          ...(result.dataEncryptionKey ? { dataEncryptionKey: result.dataEncryptionKey } : {}),
        });
      case 'requestToApproveDirectoryCreation':
        return reply.send({ type: 'requestToApproveDirectoryCreation', directory: result.directory });
      case 'error':
        return reply.code(500).send({
          error: result.errorMessage,
          type: 'error',
          errorMessage: result.errorMessage,
          ...(result.capabilityError !== undefined ? { capabilityError: result.capabilityError } : {}),
        });
    }
  });

  /**
   * Control calls that act inside a session that already exists.
   *
   * Deliberately one route with the methods named here rather than one route per operation: what
   * this surface may do is then a list somebody can read, and the list is the point — the daemon's
   * own API starts sessions, stops them and runs things inside them, and none of that is reachable
   * from here. Aborting a turn and answering a prompt are the two that only move a session along
   * that is already running, which is the same boundary a restart sits on.
   */
  const SESSION_CONTROL_METHODS = new Set(['abort', 'permission']);
  /**
   * Whether this request carries the account's proof, and consumes its nonce when it does.
   *
   * Refused rather than allowed when the daemon has no way to check: a machine that cannot verify
   * cannot tell an account from a device holding the machine key, and guessing "allowed" would make
   * this decoration.
   */
  const requireAccountProof = (
    request: { headers: Record<string, unknown>; method?: string; url?: string },
    /** What the proof is about: the action, and what it is being asked of. */
    action: { operation: string; target: string },
  ): boolean => {
    if (!opts.accountProof) {
      // A warning, not a debug line: this daemon cannot authorise the action at all, and nothing
      // else about the request will say so — the caller sees a refusal it cannot explain.
      logger.warn(`[lan] refused ${request.url ?? '-'}: no account-proof check configured`);
      return false;
    }
    const header = (name: string): string | null => {
      const value = request.headers[name];
      return typeof value === 'string' && value.length > 0 ? value : null;
    };
    const nonce = header('x-happy-proof-nonce');
    const at = Number.parseInt(header('x-happy-proof-at') ?? '', 10);
    const signature = header('x-happy-proof-signature');
    const path = (request.url ?? '').split('?')[0];
    // What the client signed, when it arrived through the relay: the relay is the only party that
    // knows the path as the caller wrote it, since it is the one that strips the `/r/<tag>` prefix
    // before the request gets here. An older App signs that path (v1), so it is the only string its
    // proof can be checked against — and without this, every signed request through the relay failed
    // while the same request over the LAN worked.
    const forwarded = typeof request.headers['x-happy-forwarded-path'] === 'string'
      ? String(request.headers['x-happy-forwarded-path']).split('?')[0]
      : null;
    // Built as values rather than inline, so a refusal can print exactly what was checked against
    // what was received: an Ed25519 signature says nothing about the key that made it, so the
    // message bytes are the only thing a `bad-signature` can be diagnosed from.
    const messageV2 = accountProofMessage({
      operation: action.operation,
      target: action.target,
      nonce: nonce ?? '',
      at: Number.isFinite(at) ? at : 0,
      bodyDigest: '',
    });
    const messageV1 = accountProofMessageV1({
      method: request.method ?? 'POST',
      // `path`, not `forwarded`: the App signs the path it asks for — `/lan/sessions/<id>/control` —
      // which is exactly what this daemon sees, because the relay stripped its `/r/<tag>` prefix
      // before forwarding. Using the caller's prefixed path here was backwards and made every
      // relayed proof fail while the LAN ones passed.
      path,
      nonce: nonce ?? '',
      at: Number.isFinite(at) ? at : 0,
      bodyDigest: '',
    });
    const verdict = verifyAccountProof({
      proof: nonce !== null && Number.isFinite(at) && signature !== null ? { nonce, at, signature } : null,
      message: messageV2,
      legacyMessage: messageV1,
      nonceSeen: opts.accountProof.nonceSeen,
      verify: opts.accountProof.verify,
    });
    if (!verdict.ok) {
      // A warning for the same reason, and one more: the reason (missing, stale, replayed, bad
      // signature) is the whole diagnosis of a refusal a client can only see as a refusal. The two
      // paths are logged together because a v1 proof covers the path the *client* wrote, which is
      // not the one this daemon sees when the request came through the relay — and when the fallback
      // fails, those two strings are the whole answer.
      logger.warn([
        `[lan] refused ${request.url ?? '-'}: account proof ${verdict.reason}`,
        `from=${clientAddress(request)}`,
        `path=${path}`,
        `forwarded=${forwarded ?? '-'}`,
        `action=${action.operation}:${action.target}`,
        `nonce=${nonce ?? '-'}`,
        `at=${Number.isFinite(at) ? at : 0}`,
        `sig=${signature ? `${signature.slice(0, 12)}…(${signature.length})` : '-'}`,
        `v2=${JSON.stringify(messageV2)}`,
        `v1=${JSON.stringify(messageV1)}`,
      ].join(' '));
      return false;
    }
    opts.accountProof.rememberNonce(nonce!);
    return true;
  };

  /**
   * A deletion over the original LAN path.
   *
   * The name is a legacy surface: it has always meant "remove this session", and older Apps sign
   * it that way. The fact is recorded here first — the daemon appends a `deleted` lifecycle entry
   * and replays it to the server at its own pace — so a server that is down delays the server's
   * copy, not the local list. Account-signed for the same reason as restart: a machine-key holder
   * may read, but only the account may delete.
   *
   * New clients use `/lan/v2/sessions/:id/delete`; this route stays until every App in the field
   * speaks that one.
   */
  app.post('/lan/sessions/:sessionId/archive', async (request, reply) => {
    if (!requireToken(request)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    if (!legacyLifecycleEnabled()) {
      // Exactly what a build that never had the path would answer. The canonical v2 route is
      // untouched; this is only the pre-v2 surface being switched off.
      return reply.code(404).send({ error: 'this daemon does not serve the legacy archive route' });
    }
    if (!opts.deleteSession) {
      return reply.code(404).send({ error: 'this daemon does not delete sessions' });
    }
    const { sessionId } = request.params as { sessionId: string };
    if (!requireAccountProof(request, { operation: 'archive', target: sessionId })) {
      return reply.code(403).send({ error: 'account proof required' });
    }
    // A removal gate needs evidence, not a guess. The version arrives in the clear on every LAN
    // request; this line is what says whether any current client still depends on the old path.
    const legacyClient = typeof request.headers['x-happy-client-version'] === 'string'
      ? String(request.headers['x-happy-client-version'])
      : 'unknown';
    logger.warn(`[lan] legacy archive route used for ${sessionId} by client ${legacyClient} from=${clientAddress(request)}`);
    const result = opts.deleteSession(sessionId);
    logger.debug(`[lan] delete (legacy archive path) ${sessionId} from=${clientAddress(request)} applied=${result.applied} known=${result.known}`);
    if (!result.applied) {
      return reply.code(404).send({
        error: 'the machine could not record the deletion',
        success: false,
        accepted: false,
        stage: 'failed',
        // Additive: older readers stop at the status code and the `error` string.
        ref: sessionId,
        reason: 'not-recorded',
      });
    }
    return reply.send({
      v: LAN_PROTOCOL_VERSION,
      // Additive: an older reader ignores all of this and treats the 200 as the answer it
      // always was. The deletion is synchronous, so it has already reached its end state.
      success: true,
      accepted: true,
      stage: 'done',
      ref: sessionId,
      phase: 'Archived',
      ...(result.tag ? { tag: result.tag } : {}),
      // The generation of the want this attempt wrote. Absent on a retry that found the deletion
      // already recorded, because that attempt stated no new want.
      ...(result.generation !== undefined ? { generation: result.generation } : {}),
    });
  });

  /**
   * Delete a session: stop it, record the tombstone, and let the replay remove the server's row.
   *
   * The canonical path. It differs from the archive route below in what it leaves behind: nothing.
   */
  app.post('/lan/v2/sessions/:sessionId/delete', async (request, reply) => {
    if (!requireToken(request)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    if (!opts.deleteSession) {
      return reply.code(404).send({ error: 'this daemon does not delete sessions' });
    }
    const { sessionId } = request.params as { sessionId: string };
    if (!requireAccountProof(request, { operation: 'delete', target: sessionId })) {
      return reply.code(403).send({ error: 'account proof required' });
    }
    const result = opts.deleteSession(sessionId);
    logger.debug(`[lan] delete ${sessionId} from=${clientAddress(request)} applied=${result.applied} known=${result.known}`);
    if (!result.applied) {
      return reply.code(404).send({
        error: 'the machine could not record the deletion',
        success: false,
        accepted: false,
        stage: 'failed',
        ref: sessionId,
        reason: result.reason ?? 'not-recorded',
      });
    }
    return reply.send({
      v: LAN_PROTOCOL_VERSION,
      success: true,
      accepted: true,
      stage: 'done',
      ref: sessionId,
      phase: 'Archived',
      ...(result.tag ? { tag: result.tag } : {}),
      ...(result.generation !== undefined ? { generation: result.generation } : {}),
    });
  });

  /**
   * Archive a session: stop the process and keep the row, its history and the server's record.
   *
   * A deletion is what older App versions mean by the original `/archive` path above; this is a
   * different action, so it is a different path. The answer says `Stopped` rather than `Archived`:
   * the row is still there, which is the point. A later `running` want is what brings it back.
   */
  app.post('/lan/v2/sessions/:sessionId/archive', async (request, reply) => {
    if (!requireToken(request)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    if (!opts.archiveSession) {
      return reply.code(404).send({ error: 'this daemon does not archive sessions' });
    }
    const { sessionId } = request.params as { sessionId: string };
    // The legacy route signs `archive` too, and its meaning there is a deletion. The overlap ends
    // with the legacy route; a proof is one-shot and short-lived, so the window to move one
    // between the two is the same one that already lets it be replayed on the route it names.
    if (!requireAccountProof(request, { operation: 'archive', target: sessionId })) {
      return reply.code(403).send({ error: 'account proof required' });
    }
    const result = opts.archiveSession(sessionId);
    logger.debug(`[lan] archive ${sessionId} from=${clientAddress(request)} applied=${result.applied} known=${result.known}`);
    if (!result.applied) {
      // A row this machine has no lineage for cannot be archived; it can only be deleted. Saying
      // so is more useful than an answer that would let the caller believe a row was kept.
      return reply.code(409).send({
        error: 'the machine could not archive this session',
        success: false,
        accepted: false,
        stage: 'failed',
        ref: sessionId,
        reason: result.reason ?? 'not-recorded',
      });
    }
    return reply.send({
      v: LAN_PROTOCOL_VERSION,
      success: true,
      accepted: true,
      stage: 'done',
      ref: sessionId,
      phase: 'Stopped',
      archived: true,
      ...(result.tag ? { tag: result.tag } : {}),
      ...(result.generation !== undefined ? { generation: result.generation } : {}),
    });
  });

  app.post('/lan/sessions/:sessionId/control', { bodyLimit: CONTROL_BODY_LIMIT_BYTES }, async (request, reply) => {
    if (!requireToken(request)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    if (!opts.onSessionControl) {
      return reply.code(404).send({ error: 'this daemon does not forward session control' });
    }
    const { sessionId } = request.params as { sessionId: string };
    // Account-signed, for the same reason as restart: answering a permission or aborting a turn is
    // an action inside somebody's session, not a read of it.
    if (!requireAccountProof(request, { operation: 'control', target: sessionId })) {
      return reply.code(403).send({ error: 'account proof required' });
    }
    const body = request.body as { method?: unknown; params?: unknown } | null;
    const method = typeof body?.method === 'string' ? body.method : null;
    if (method === null || !SESSION_CONTROL_METHODS.has(method)) {
      logger.debug(`[lan] control refused: method=${String(body?.method)}`);
      return reply.code(400).send({ error: 'that is not a control this API forwards' });
    }
    if (typeof body?.params !== 'string') {
      return reply.code(400).send({ error: 'params must be the ciphertext the session can open' });
    }
    const delivered = opts.onSessionControl({ sessionId, method, params: body.params });
    logger.debug(`[lan] control ${method} ${sessionId} from=${clientAddress(request)} delivered=${delivered}`);
    if (!delivered) {
      return reply.code(404).send({ error: 'no live session by that id on this machine' });
    }
    return reply.send({ v: LAN_PROTOCOL_VERSION });
  });

  /**
   * Request/response session RPCs the App used to reach only through the server.
   *
   * Same trust boundary as control: machine token plus the account's proof of the action, and a
   * whitelist of methods the session itself already exposes over the server's RPC route. The
   * daemon forwards the caller's ciphertext to the session socket and returns the session's
   * encrypted result unchanged; it never holds the key that can open either.
   */
  const SESSION_RPC_METHODS = new Set([
    'communication',
    'switch',
    'bash',
    'readFile',
    'writeFile',
    'listDirectory',
    'getDirectoryTree',
    'ripgrep',
  ]);
  app.post('/lan/sessions/:sessionId/rpc', { bodyLimit: CONTROL_BODY_LIMIT_BYTES }, async (request, reply) => {
    if (!requireToken(request)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    if (!opts.onSessionRpc) {
      return reply.code(404).send({ error: 'this daemon does not forward session rpcs' });
    }
    const { sessionId } = request.params as { sessionId: string };
    if (!requireAccountProof(request, { operation: 'rpc', target: sessionId })) {
      return reply.code(403).send({ error: 'account proof required' });
    }
    const body = request.body as { method?: unknown; params?: unknown } | null;
    const method = typeof body?.method === 'string' ? body.method : null;
    if (method === null || !SESSION_RPC_METHODS.has(method)) {
      logger.debug(`[lan] rpc refused: method=${String(body?.method)}`);
      return reply.code(400).send({ error: 'that is not an rpc this API forwards' });
    }
    if (typeof body?.params !== 'string') {
      return reply.code(400).send({ error: 'params must be the ciphertext the session can open' });
    }
    const answer = await opts.onSessionRpc({ sessionId, method, params: body.params });
    if (!answer.ok) {
      const status = answer.reason === 'absent' ? 404 : answer.reason === 'timeout' ? 504 : 502;
      logger.debug(`[lan] rpc ${method} ${sessionId} failed status=${status} reason=${answer.reason ?? 'error'}`);
      return reply.code(status).send({ error: answer.error ?? 'session rpc failed', reason: answer.reason ?? 'error' });
    }
    logger.debug(`[lan] rpc ${method} ${sessionId} from=${clientAddress(request)} ok=true`);
    return reply.send({ v: LAN_PROTOCOL_VERSION, ...(answer.result !== undefined ? { result: answer.result } : {}) });
  });

  /**
   * Machine-scoped request/response RPCs the App used to reach only through the server's
   * `rpc-call` (bash, stop-daemon, …).
   *
   * Same trust boundary as the session RPC route: the machine token plus the account's proof of
   * the action. The caller encrypts the parameters with the machine key; the daemon's handler
   * manager decrypts them with the same key, runs the registered handler, and returns its
   * encrypted answer, which the App opens with the machine key — exactly the envelope the server
   * forwards on `rpc-call`, so the handlers and the caller agree without a separate protocol.
   */
  app.post('/lan/rpc', { bodyLimit: CONTROL_BODY_LIMIT_BYTES }, async (request, reply) => {
    if (!requireToken(request)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    if (!opts.onMachineRpc) {
      return reply.code(404).send({ error: 'this daemon does not forward machine rpcs' });
    }
    if (!requireAccountProof(request, { operation: 'machine-rpc', target: opts.machineId })) {
      return reply.code(403).send({ error: 'account proof required' });
    }
    const body = request.body as { method?: unknown; params?: unknown } | null;
    const method = typeof body?.method === 'string' ? body.method : null;
    // Plain method name only: the handler table's keys are `<machineId>:<method>`, and the
    // daemon prefixes this itself; a colon here could name another scope.
    if (method === null || method.trim().length === 0 || method.length > 128 || method.includes(':')) {
      logger.debug(`[lan] rpc refused: method=${String(body?.method)}`);
      return reply.code(400).send({ error: 'that is not an rpc name' });
    }
    if (typeof body?.params !== 'string') {
      return reply.code(400).send({ error: 'params must be the ciphertext the machine can open' });
    }
    const answer = await opts.onMachineRpc({ method, params: body.params });
    if (!answer.ok) {
      logger.debug(`[lan] rpc ${method} failed error=${answer.error ?? 'error'}`);
      return reply.code(502).send({ error: answer.error ?? 'machine rpc failed' });
    }
    logger.debug(`[lan] rpc ${method} from=${clientAddress(request)} ok=true`);
    return reply.send({ v: LAN_PROTOCOL_VERSION, ...(answer.result !== undefined ? { result: answer.result } : {}) });
  });

  app.get('/lan/sessions/:sessionId/history', async (request, reply) => {
    if (!requireToken(request)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    const { sessionId } = request.params as { sessionId: string };
    // No anchor at all means "the newest page": a reader that has just opened a session wants the
    // end of the log, not the beginning.
    const { since, before, limit, subagent, main_thread, mainThread, site, from_n, to_n } = request.query as {
      since?: string;
      before?: string;
      limit?: string;
      subagent?: string;
      main_thread?: string;
      mainThread?: string;
      site?: string;
      from_n?: string;
      to_n?: string;
    };
    const mainThreadFlag = main_thread === '1' || main_thread === 'true'
      || mainThread === '1' || mainThread === 'true'
      ? true
      : undefined;
    const maxEntries = limit !== undefined ? Math.min(500, Math.max(1, Number.parseInt(limit, 10) || 0)) || undefined : undefined;
    const range = rangeQuery({ site, from_n, to_n });
    if (range === null) {
      return reply.code(400).send({ error: 'site, from_n and to_n must name one writer range' });
    }
    const history = opts.getHistory({ sessionId }, {
      since,
      before,
      maxEntries,
      subagent,
      ...(mainThreadFlag ? { mainThread: true } : {}),
      ...range,
    });
    if (!history) {
      // 404 rather than an empty list: the client should retry later, not record "no history".
      logger.debug(`[lan] history 404 ${sessionId} since=${since ?? '-'} before=${before ?? '-'} subagent=${subagent ?? '-'} mainThread=${mainThreadFlag ? '1' : '-'}`);
      return reply.code(404).send({ error: 'no local history for that session' });
    }
    // One line per read, because "the reader is behind" and "the reader is stuck on one page" look
    // identical from outside and are told apart only by whether the anchors move between reads.
    logger.debug(
      `[lan] history ${sessionId} since=${since ?? '-'} before=${before ?? '-'} subagent=${subagent ?? '-'} mainThread=${mainThreadFlag ? '1' : '-'} ` +
      `entries=${history.entries.length} bytes=${history.entries.reduce((n, e) => n + e.c.length, 0)} ` +
      `hasNewer=${history.hasNewer} hasOlder=${history.hasOlder} reset=${history.reset} ` +
      `cursor=${history.cursor} older=${history.older} from=${clientAddress(request)}`,
    );
    return reply.send({ v: LAN_PROTOCOL_VERSION, ...history });
  });

  /**
   * The sub-agent streams this machine's log holds for a session, addressed by server id.
   *
   * Same answer as the tag-addressed route; the App normally knows the id, and a stream is read
   * from the history route with `subagent=` when it is opened.
   */
  app.get('/lan/sessions/:sessionId/subagents', async (request, reply) => {
    if (!requireToken(request)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    if (!opts.listSubagents) {
      return reply.code(404).send({ error: 'this daemon does not list sub-agents' });
    }
    const { sessionId } = request.params as { sessionId: string };
    const subagents = opts.listSubagents({ sessionId });
    if (subagents === null) {
      return reply.code(404).send({ error: 'no local history for that session' });
    }
    logger.debug(`[lan] subagents ${sessionId} count=${subagents.length} from=${clientAddress(request)}`);
    return reply.send({ v: LAN_PROTOCOL_VERSION, subagents });
  });

  /**
   * One tool call's full input and result.
   *
   * Unlike everything else this API carries, the answer is *plaintext* — the session wrote it that
   * way beside the working tree, and it can contain file contents and command output. So the
   * machine key every paired device holds is not enough here: the account has to sign for it, the
   * same proof the actions that change something require.
   */
  app.get('/lan/sessions/:sessionId/tool-content/:callId', async (request, reply) => {
    if (!requireToken(request)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    if (!opts.getToolContent) {
      return reply.code(404).send({ error: 'this daemon does not serve tool content' });
    }
    const { sessionId, callId } = request.params as { sessionId: string; callId: string };
    // A call id names a file on disk; anything that could walk out of that directory stops here.
    if (!/^[A-Za-z0-9_-]{1,128}$/.test(callId)) {
      logger.debug(`[lan] tool-content refused: callId=${callId.slice(0, 40)}`);
      return reply.code(400).send({ error: 'that is not a tool call id' });
    }
    const target = `${sessionId}:${callId}`;
    if (!requireAccountProof(request, { operation: 'tool-content', target })) {
      return reply.code(403).send({ error: 'account proof required' });
    }
    const content = await opts.getToolContent({ sessionId, callId });
    if (!content) {
      logger.debug(`[lan] tool-content 404 ${target}`);
      return reply.code(404).send({ error: 'no such tool content on this machine' });
    }
    logger.debug(
      `[lan] tool-content ${target} args=${content.args !== undefined} result=${content.result !== undefined} from=${clientAddress(request)}`,
    );
    return reply.send({ v: LAN_PROTOCOL_VERSION, ...content });
  });

  /**
   * One file from a session's working tree, as bytes.
   *
   * The App's file viewer used to read through the session's `readFile` RPC, which travels to the
   * server and back — the slowest route in the system, and the one that stops working when the
   * server does. The machine holding the file is the one answering here, so a preview is a request
   * to the machine it is on, with a `content-length` a download can report progress against.
   *
   * A raw body rather than JSON/base64: a PDF is not text, and base64 would inflate it by a third
   * for a client that is going to write bytes to disk anyway. Plaintext, so the account still has
   * to sign for it, exactly like the tool content beside it.
   */
  app.get('/lan/sessions/:sessionId/file', async (request, reply) => {
    if (!requireToken(request)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    if (!opts.getSessionFile) {
      return reply.code(404).send({ error: 'this daemon does not serve files' });
    }
    const { sessionId } = request.params as { sessionId: string };
    const { path } = request.query as { path?: string };
    // A path is bounded: this is a filename from a working tree, not a payload.
    if (!path || path.length > 4096) {
      logger.debug(`[lan] file refused: path=${path ? `${path.slice(0, 80)}…` : 'missing'}`);
      return reply.code(400).send({ error: 'a path is required' });
    }
    const target = `${sessionId}:${path}`;
    if (!requireAccountProof(request, { operation: 'file', target })) {
      return reply.code(403).send({ error: 'account proof required' });
    }
    const file = await opts.getSessionFile({ sessionId, path });
    if (!file) {
      logger.debug(`[lan] file 404 ${target}`);
      return reply.code(404).send({ error: 'no such file on this machine' });
    }
    if ('error' in file) {
      if (file.error === 'is-directory') {
        logger.debug(`[lan] file 400 ${target}: is a directory`);
        return reply.code(400).send({ error: 'that path is a directory, not a file' });
      }
      logger.debug(`[lan] file too-large ${target} size=${file.size}`);
      return reply.code(413).send({ error: 'file is too large for this API', size: file.size });
    }
    logger.debug(
      `[lan] file ${target} bytes=${file.bytes.length} from=${clientAddress(request)}`,
    );
    return reply
      .header('content-type', file.mime)
      .header('content-length', String(file.bytes.length))
      // Inline: the App writes this to its own cache and hands it to a viewer; a browser opening
      // the URL directly should show the file rather than offer to save it.
      .header('content-disposition', `inline; filename="${file.name.replace(/["\\\r\n]/g, '_')}"`)
      .send(file.bytes);
  });

  /**
   * One directory, packed on the machine that holds it.
   *
   * A folder is a download, not a read: the App saves the tar.gz and opens it wherever it likes,
   * so there is no size to fit into one response and the answer is a stream. Plaintext like the
   * files inside it, so it asks for the same account proof under its own action name.
   */
  app.get('/lan/sessions/:sessionId/folder', async (request, reply) => {
    if (!requireToken(request)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    if (!opts.getSessionFolder) {
      return reply.code(404).send({ error: 'this daemon does not archive folders' });
    }
    const { sessionId } = request.params as { sessionId: string };
    const { path } = request.query as { path?: string };
    // The session's own directory is the whole-tree download, so the empty path is meaningful;
    // anything longer than a path can be is not.
    if (path === undefined || path.length > 4096) {
      return reply.code(400).send({ error: 'a path is required (it may be empty for the root)' });
    }
    const target = `${sessionId}:${path}`;
    if (!requireAccountProof(request, { operation: 'folder', target })) {
      return reply.code(403).send({ error: 'account proof required' });
    }
    const folder = await opts.getSessionFolder({ sessionId, path });
    if (!folder) {
      logger.debug(`[lan] folder 404 ${target}`);
      return reply.code(404).send({ error: 'no such directory on this machine' });
    }
    logger.debug(`[lan] folder ${target} from=${clientAddress(request)}`);
    return reply
      .header('content-type', 'application/gzip')
      .header('content-disposition', `attachment; filename="${folder.name.replace(/["\\\r\n]/g, '_')}"`)
      .send(folder.stream);
  });

  /**
   * Mint a preview capability for one file's directory.
   *
   * The account signs for this, once: read this file's tree for the next while. Everything the page
   * then asks for — its stylesheet, its script, the data it fetches at runtime — arrives as its own
   * request with no headers to speak of, and the token in the URL is what makes those requests
   * answerable at all.
   */
  app.post('/lan/sessions/:sessionId/preview', async (request, reply) => {
    if (!requireToken(request)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    if (!opts.createPreview) {
      return reply.code(404).send({ error: 'this daemon does not preview files' });
    }
    const { sessionId } = request.params as { sessionId: string };
    const body = request.body as { path?: unknown } | null;
    const path = typeof body?.path === 'string' ? body.path : null;
    if (path === null || path.length > 4096) {
      return reply.code(400).send({ error: 'a path is required' });
    }
    if (!requireAccountProof(request, { operation: 'preview', target: `${sessionId}:${path}` })) {
      return reply.code(403).send({ error: 'account proof required' });
    }
    const grant = await opts.createPreview({ sessionId, path });
    if (!grant) {
      return reply.code(404).send({ error: 'no such file to preview on this machine' });
    }
    logger.debug(`[lan] preview grant ${sessionId}:${path} expires=${grant.expiresAt}`);
    return reply.send({ v: LAN_PROTOCOL_VERSION, token: grant.token, expiresAt: grant.expiresAt });
  });

  /**
   * One file under a preview, addressed by the capability rather than by a header.
   *
   * Deliberately outside every token check above: these requests come from an iframe's own loader,
   * which cannot set headers, and they arrive for every stylesheet, image and runtime fetch the
   * page makes. The path mirrors the working tree so relative references in the page resolve here
   * without rewriting anything.
   */
  app.get('/lan/preview/:token/*', async (request, reply) => {
    if (!opts.readPreviewFile) {
      return reply.code(404).send({ error: 'this daemon does not preview files' });
    }
    const { token } = request.params as { token: string };
    const path = (request.params as Record<string, string>)['*'] ?? '';
    if (!token || token.length > 128 || path.length > 4096) {
      return reply.code(400).send({ error: 'a token and a path are required' });
    }
    const file = await opts.readPreviewFile({ token, path });
    if (!file) {
      logger.debug(`[lan] preview 404 token=${token.slice(0, 8)}… path=${path.slice(0, 120)}`);
      return reply.code(404).send({ error: 'no such file under this preview' });
    }
    if ('error' in file) {
      // A browser asking for a directory has nowhere to put it; the answer is the same 404 it
      // gets for a missing asset.
      if (file.error === 'is-directory') {
        return reply.code(404).send({ error: 'no such file under this preview' });
      }
      return reply.code(413).send({ error: 'file is too large for this API', size: file.size });
    }
    return reply
      .header('content-type', file.mime)
      // A preview is of a working tree, which changes while it is being read.
      .header('cache-control', 'no-store')
      // The token is the credential; a page must not hand it to anywhere it links.
      .header('referrer-policy', 'no-referrer')
      .send(file.bytes);
  });

  /**
   * The file browser's listing: git status and every path in the working tree.
   *
   * The App's list screen asked the session process for these through the server — two `git`
   * commands and an `rg --files` crawl — and waited on the slowest link for information this
   * machine can produce in a tenth of a second. One request, answered by the machine itself.
   *
   * The payload is plaintext (file names, branch, changed paths), so it asks for the account's
   * proof exactly as the file bytes beside it do.
   */
  app.get('/lan/sessions/:sessionId/listing', async (request, reply) => {
    if (!requireToken(request)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    if (!opts.getSessionListing) {
      return reply.code(404).send({ error: 'this daemon does not list session files' });
    }
    const { sessionId } = request.params as { sessionId: string };
    if (!requireAccountProof(request, { operation: 'listing', target: sessionId })) {
      return reply.code(403).send({ error: 'account proof required' });
    }
    const listing = await opts.getSessionListing({ sessionId });
    if (!listing) {
      logger.debug(`[lan] listing 404 ${sessionId}`);
      return reply.code(404).send({ error: 'no working tree for that session on this machine' });
    }
    logger.debug(
      `[lan] listing ${sessionId} repo=${listing.gitRepo} files=${listing.files.split('\n').length} ` +
      `bytes=${listing.files.length} truncated=${listing.filesTruncated === true} from=${clientAddress(request)}`,
    );
    return reply.send({ v: LAN_PROTOCOL_VERSION, ...listing });
  });

  /**
   * One file's unstaged diff.
   *
   * A path is the only input, and it is resolved against the session's working tree before git is
   * asked — the same confinement the file bytes get. Plaintext, so the account signs for it.
   */
  app.get('/lan/sessions/:sessionId/diff', async (request, reply) => {
    if (!requireToken(request)) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
    if (!opts.getSessionDiff) {
      return reply.code(404).send({ error: 'this daemon does not serve diffs' });
    }
    const { sessionId } = request.params as { sessionId: string };
    const { path } = request.query as { path?: string };
    if (!path || path.length > 4096) {
      return reply.code(400).send({ error: 'a path is required' });
    }
    const target = `${sessionId}:${path}`;
    if (!requireAccountProof(request, { operation: 'diff', target })) {
      return reply.code(403).send({ error: 'account proof required' });
    }
    const answer = await opts.getSessionDiff({ sessionId, path });
    if (!answer) {
      logger.debug(`[lan] diff 404 ${target}`);
      return reply.code(404).send({ error: 'no such file on this machine' });
    }
    logger.debug(`[lan] diff ${target} bytes=${answer.diff.length} from=${clientAddress(request)}`);
    return reply.send({ v: LAN_PROTOCOL_VERSION, diff: answer.diff });
  });

  /**
   * The live channel. Authenticated at the upgrade with the same challenge proof the read routes
   * use, then spent: no token is minted, so there is nothing short-lived to leak or expire.
   */
  app.get('/lan/socket', { websocket: true }, (socket, request) => {
    const { nonce, proof } = request.query as { nonce?: string; proof?: string };
    const now = Date.now();
    const record = verifiedNonce(nonce ?? null, proof ?? null, now);
    // Spent either way, so a failed attempt cannot be retried against the same nonce.
    if (nonce) {
      nonces.delete(nonce);
    }
    if (!record) {
      logger.debug(`[lan] socket upgrade refused from=${clientAddress(request)}`);
      socket.close(4401, 'unauthorized');
      return;
    }

    subscribers.add(socket);
    logger.debug('[lan] socket reader connected', { readers: subscribers.size });
    // A reader that can tell us what it already holds asks after the open with a `snapshot`
    // frame, so the daemon does not push the full mirrored state twice on every reconnect.
    // Older clients do not ask and keep receiving the immediate snapshot below.
    const deferredSnapshot = (request.query as { snapshot?: string }).snapshot === 'deferred';
    if (!deferredSnapshot) {
      for (const frame of opts.getSnapshot?.() ?? []) {
        socket.send(JSON.stringify(frame));
      }
    }
    socket.on('close', (code: number, reason: Buffer) => {
      subscribers.delete(socket);
      // Logged because a reader that is never removed is invisible otherwise: the count is the
      // only evidence of whether closes propagate through the relay, and a socket that outlives
      // its client is one the daemon keeps broadcasting to forever.
      logger.debug('[lan] socket reader closed', { readers: subscribers.size, code, reason: reason?.toString() });
    });

    /**
     * Writing back over the same socket, rather than a new HTTP route.
     *
     * The socket is already authenticated, so a send needs no credential of its own — no token to
     * mint, and no second way to prove the same thing. It also collapses what would otherwise be a
     * second round trip into the channel the App already holds open.
     *
     * This does make the socket a write surface, which the read-only LAN API deliberately was not.
     * What keeps it bounded: the caller has already proved possession of the machine key, and all
     * it can do with that is hand a user message to a session — the same thing it could do through
     * the server. There is no spawn, stop, or shutdown route here, and none is implied.
     */
    socket.on('message', (raw: unknown) => {
      // `ws` hands a text frame over as a Buffer, not a string, so coercing here rather than
      // type-checking for a string: testing for one silently dropped every frame.
      const text = Buffer.isBuffer(raw)
        ? raw.toString('utf8')
        : raw instanceof ArrayBuffer
          ? Buffer.from(raw).toString('utf8')
          : typeof raw === 'string'
            ? raw
            : null;
      if (text === null) {
        logger.debug('[lan] socket frame dropped: not a text frame');
        return;
      }
      let frame: { event?: unknown; payload?: unknown };
      try {
        frame = JSON.parse(text) as { event?: unknown; payload?: unknown };
      } catch {
        logger.debug(`[lan] socket frame dropped: not JSON bytes=${text.length}`);
        return;
      }
      // A reader's heartbeat. The socket is already authenticated, so this needs nothing but a
      // reply: what it is for is the reader knowing the connection is alive *now*, because a socket
      // that died silently — the usual shape after iOS suspends an app — looks open from the client
      // side and would otherwise never be noticed or reconnected. `idleTimeout` does not drop an
      // idle reader (pings are answered by the client's own stack), so silence here means a dead
      // path, not a quiet one.
      if (frame.event === 'ping') {
        socket.send(JSON.stringify({ event: 'pong' }));
        return;
      }
      if (frame.event === 'snapshot') {
        const payload = frame.payload as { known?: unknown } | undefined;
        const known = parseLanSnapshotKnown(payload?.known);
        for (const snapshotFrame of opts.getSnapshot?.(known) ?? []) {
          socket.send(JSON.stringify(snapshotFrame));
        }
        return;
      }
      if (frame.event !== 'send' || typeof frame.payload !== 'object' || frame.payload === null) {
        logger.debug(`[lan] socket frame ignored: event=${String(frame.event)}`);
        return;
      }
      const { sessionId, localId, content } = frame.payload as Record<string, unknown>;
      if (typeof sessionId !== 'string' || typeof localId !== 'string' || typeof content !== 'string') {
        logger.debug('[lan] socket send dropped: malformed payload');
        return;
      }
      logger.debug(`[lan] socket send received session=${sessionId} localId=${localId}`);
      opts.onSend({ sessionId, localId, content });
    });
    socket.on('error', () => socket.close());
  });

  // Resolve/reject explicitly. The control server's `listen` callback throws inside an async
  // callback, which becomes an unhandled rejection and leaves its promise unsettled forever;
  // a LAN bind failure must instead surface to the caller, which degrades gracefully.
  const listen = (port: number) =>
    new Promise<void>((resolve, reject) => {
      app.listen({ port, host: opts.host ?? '0.0.0.0' }, (err) => (err ? reject(err) : resolve()));
    });

  const preferredPort = opts.port ?? 0;
  try {
    await listen(preferredPort);
  } catch (error) {
    // A preferred port keeps a published endpoint valid across daemon restarts, but losing
    // the feature to a port conflict would be worse than losing that stability.
    if (preferredPort === 0 || (error as { code?: string })?.code !== 'EADDRINUSE') {
      throw error;
    }
    logger.warn('[lan] preferred port is in use; falling back to an ephemeral one', { port: preferredPort });
    await listen(0);
  }

  const address = app.server.address();
  const port = typeof address === 'object' && address !== null ? address.port : (opts.port ?? 0);
  logger.debug(`[lan] serving read-only API on ${opts.host ?? '0.0.0.0'}:${port}`);

  return {
    port,
    broadcast,
    broadcastAgentApiEvent,
    stop: async () => {
      // Close readers first: `app.close()` waits for open connections, and a subscriber that
      // never reconnects would hold the port open past the daemon's shutdown.
      for (const socket of subscribers) {
        socket.close(1001, 'daemon shutting down');
      }
      subscribers.clear();
      for (const subscriber of [...agentWireSubscribers]) {
        try {
          subscriber.write('event: close\ndata: {"reason":"daemon_shutdown"}\n\n');
        } catch {
          // The peer is already gone.
        }
        subscriber.close();
      }
      agentWireSubscribers.clear();
      for (const subscriber of [...agentApiSseSubscribers]) {
        subscriber.close();
      }
      agentApiSseSubscribers.clear();
      await app.close();
    },
  };
}

/** Non-secret, stable fingerprint of the account, published in mDNS so clients can filter. */
export function accountFingerprintOf(accountPublicKey: Uint8Array): string {
  return createHmac('sha256', 'happy-lan-account-fingerprint').update(accountPublicKey).digest('hex').slice(0, 16);
}

/** Client-side helper: the proof a LAN client must return for a challenge nonce. */
export function lanProofFor(secret: Uint8Array, nonce: string): string {
  return hmac(secret, `${PROOF_CONTEXT}.${nonce}`).toString('base64url');
}
