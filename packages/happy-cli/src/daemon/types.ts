/**
 * Daemon-specific types (not related to API/server communication)
 */

import { Metadata } from '@/api/types';
import { ChildProcess } from 'child_process';
import type { SandboxConfig } from '@/persistence';
import type { SessionPhase } from './sessionStatus';
import type { CapabilityActivation, CapabilityError, SessionCapabilityView, SessionRequirement } from './machineCapabilities';

/**
 * What an archive or a delete did, rather than whether it "succeeded".
 *
 * Both actions are facts written to this machine's log, so each has an outcome even when the
 * machine never held the row: a deletion writes a tombstone the server replay consumes by id, and
 * an archive writes a want for a row the machine still knows. `known` separates "the fact landed"
 * from "this machine had a row for it".
 */
export type SessionLifecycleResult = {
    /**
     * The fact is in the log: a tombstone for a delete, an archived want for an archive.
     * Anything else means the caller has to retry or ask another road.
     */
    applied: boolean;
    /** This machine had a row for the session before the action. */
    known: boolean;
    /** A live process was asked to stop as part of the action. */
    stopped?: boolean;
    /** The CLI's tag, when this machine knew it. */
    tag?: string;
    /**
     * The generation of the want this attempt wrote, when it wrote one.
     *
     * Absent when the same want was already recorded — a retried request is still applied, and
     * the same want is not numbered twice. Read-only for callers: the number is this machine's,
     * and the App uses it to line up what it observed with what was asked for.
     */
    generation?: number;
    /** Why nothing was written, when `applied` is false. */
    reason?: string;
};

/**
 * How far a control request has got, as the machine can honestly say.
 *
 * `success` answers "do I need to retry this on another road"; the stage answers "what actually
 * happened". They are different questions, and collapsing them is what made an accepted restart
 * indistinguishable from a finished one — the caller had a boolean, so it had to be one or the
 * other, and whichever it was, some caller read it wrong.
 */
export type SessionControlStage =
    /** Recorded as the machine's desired state; the work has not finished. */
    | 'scheduled'
    /** A process exists but has not registered yet. */
    | 'starting'
    /** The work finished and the session is up. */
    | 'running'
    /** The work finished, without a session process being the outcome (e.g. a deletion). */
    | 'done'
    /** The machine declined before doing anything. */
    | 'refused'
    /** The machine tried and the attempt failed. */
    | 'failed';

export type SessionControlResult = {
    /** Legacy field: the machine took responsibility for the request. */
    success: boolean;
    /** The explicit form of the same fact, alongside the stage rather than replacing it. */
    accepted: boolean;
    stage: SessionControlStage;
    /**
     * The session or tag the result is about: the new id when one exists, the existing id or tag
     * otherwise. Neutral because a create that only reached `scheduled` may have no server id yet
     * — that is the whole point of answering early.
     */
    ref?: string;
    generation?: number;
    phase?: SessionPhase;
    reason?: string;
    message?: string;
};

/** What a restart attempt reports. `newSessionId` remains for callers that key on the new id. */
export type RestartSessionResult = SessionControlResult & {
    newSessionId?: string;
    error?: string;
    /** Set when a session requirement cannot be satisfied by this machine. */
    capabilityError?: CapabilityError;
};

/** What updating a session's declared capability requirements did. */
export type UpdateSessionRequirementsResult = {
    success: boolean;
    sessionId?: string;
    requirements?: SessionRequirement[];
    capability?: SessionCapabilityView;
    error?: string;
    reason?: string;
    capabilityError?: CapabilityError;
};

/**
 * The profile the caller wants the restarted process to boot with.
 *
 * A restart happens after a profile edit and before any message carries the new environment; the
 * daemon's own recovery reads the last message's profile, which is the older one. The caller that
 * holds the current profile therefore says what it is. Absent fields fall back to that recovery.
 */
export type RestartProfileAsk = {
    /** The profile to boot with; the daemon resolves its environment from the vault. */
    profileId?: string | null;
    /** Smart Profile group to keep routing inside on restart. */
    smartProfileId?: string | null;
    smartProfileTier?: string | null;
    /** Caller-provided environment to use when the vault cannot resolve the profile (fallback). */
    environmentVariables?: Record<string, string>;
    /** True when `environmentVariables` is an intentional fallback rather than a legacy duplicate. */
    profileEnvFallback?: boolean;
    proxyViaRelay?: boolean;
};

/**
 * Session tracking for daemon
 */
/**
 * What a session process tells the daemon about the names it currently holds.
 *
 * `sessionUid`/`localFirst` are present for a session created without the server; `serverSessionId`
 * appears once the server has named it. The daemon keeps the uid as the stable wire address and
 * treats the server id as an attribute, so adoption does not move a reader's row.
 */
export type SessionWebhookIdentity = {
  sessionUid?: string;
  sessionTag?: string;
  serverSessionId?: string;
  localFirst?: boolean;
  /** The process has built its real server client and no longer needs the daemon as its sink. */
  adopted?: boolean;
};

export interface TrackedSession {
  startedBy: 'daemon' | string;
  /** The server-assigned id, when it exists. */
  happySessionId?: string;
  /**
   * The stable address this machine uses for the session on every local channel. For a
   * server-registered session it is the server id; for a local-first session it is the public
   * `sessionUid`, so adoption does not change the address readers already hold.
   */
  wireId?: string;
  /** The public lineage name, minted by the CLI before the server answers. */
  sessionUid?: string;
  /** True while the session exists without a server id. */
  localFirst?: boolean;
  /** Set once the process reports that it adopted the real server client. */
  adopted?: boolean;
  happySessionMetadataFromLocalWebhook?: Metadata;
  pid: number;
  childProcess?: ChildProcess;
  error?: string;
  directoryCreated?: boolean;
  message?: string;
  /** tmux session identifier (format: session:window) */
  tmuxSessionId?: string;
  /** Workspace directory the session was spawned in */
  directory?: string;
  /** Happy server session tag (UUID) for reconnecting to the same server session */
  sessionTag?: string;
  /** Agent type used when spawning */
  agent?: 'claude' | 'codex' | 'cursor' | 'cursor-acp' | 'acp-cursor' | 'gemini' | 'agy' | 'grok' | 'happy-agent';
  /**
   * Spawned by Happy Sidecar inside the user's desktop session, because the session needs the
   * login keychain or another desktop-only facility. Such a session cannot start before a user
   * logs in, and the roster says so.
   */
  requiresDesktop?: boolean;
  /**
   * What the spawn actually activated for this process generation. Requirements say what the
   * session needs; this says which provider satisfied them (or was recorded as missing).
   */
  capabilityActivations?: CapabilityActivation[];
  /** Timestamp of last heartbeat received from this session (Date.now()) */
  lastHeartbeat?: number;
  /** Timestamp when the session process was spawned (Date.now()) */
  spawnTime?: number;
  /**
   * The spec revision this tracked process is realizing.
   *
   * Carried on the process rather than only in the store so that a session still waiting for the
   * server — which has no store key yet — can still say which generation it belongs to.
   */
  generation?: number;
  /** Per-session sandbox config, preserved for stopped sessions so respawns reuse it */
  sandbox?: SandboxConfig | null;
  /** Transient systemd scope the session runs in (Linux scope mode only). */
  scopeUnit?: string;

  // --- Exit tracking ---
  /** Process exit code (0 = normal, non-zero = error, null = killed by signal) */
  exitCode?: number | null;
  /** Signal that terminated the process (e.g. 'SIGTERM', 'SIGKILL') */
  exitSignal?: string | null;
  /** Timestamp when exit was detected (Date.now()) */
  exitTime?: number;
  /**
   * Human-readable exit reason. Sources (in priority order):
   *   1. Session process called /session-ending webhook before dying
   *   2. Daemon captured exit code/signal from child process exit event
   *   3. Daemon PID check found process gone ('evicted (pid missing)')
   */
  exitReason?: string;
  /**
   * Set to true when session-ending is called with archive=true (app-initiated kill).
   * When true, the session is NOT moved to stoppedSessions on exit — it disappears from the list.
   */
  pendingArchive?: boolean;
}