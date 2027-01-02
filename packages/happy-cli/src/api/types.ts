import { z } from 'zod'
import type { Update, UpdateMachineBody } from '@slopus/happy-wire';
import { UsageSchema } from '@/claude/types'
import type { SandboxConfig } from '@/persistence'
import type { WorktreeStatus } from '@/utils/worktreeStatus';

export {
  SessionMessageContentSchema,
  SessionMessageSchema,
  UpdateBodySchema,
  UpdateMachineBodySchema,
  UpdateSchema,
  UpdateSessionBodySchema,
} from '@slopus/happy-wire';
export type {
  SessionMessage,
  SessionMessageContent,
  Update,
  UpdateBody,
  UpdateMachineBody,
  UpdateSessionBody,
} from '@slopus/happy-wire';

/**
 * Permission mode type - includes Claude, Codex, and Cursor modes
 * Must match MessageMetaSchema.permissionMode enum values
 *
 * Claude: default, acceptEdits, bypassPermissions, plan
 * Codex: read-only, safe-yolo, yolo
 * Cursor: default, plan (--mode plan), ask (--mode ask), force (-f/--force)
 */
export type PermissionMode = 'default' | 'acceptEdits' | 'bypassPermissions' | 'plan' | 'read-only' | 'safe-yolo' | 'yolo' | 'ask' | 'force'

/**
 * Usage data type from Claude
 */
export type Usage = z.infer<typeof UsageSchema>

/**
 * Socket events from server to client
 */
export interface ServerToClientEvents {
  update: (data: Update) => void
  'rpc-request': (data: { method: string, params: string }, callback: (response: string) => void) => void
  'rpc-registered': (data: { method: string }) => void
  'rpc-unregistered': (data: { method: string }) => void
  'rpc-error': (data: { type: string, error: string }) => void
  ephemeral: (data: { type: 'activity', id: string, active: boolean, activeAt: number, thinking: boolean }) => void
  auth: (data: { success: boolean, user: string }) => void
  error: (data: { message: string }) => void
}


/**
 * Socket events from client to server
 */
export interface ClientToServerEvents {
  message: (data: { sid: string, message: any, localId?: string }) => void
  'session-alive': (data: {
    sid: string;
    time: number;
    thinking: boolean;
    thinkingAt?: number;
    /** This CLI process's start time; a restarted process must supersede an older one. */
    startedAt?: number;
  }) => void
  'session-end': (data: { sid: string, time: number }) => void,
  'update-metadata': (data: { sid: string, expectedVersion: number, metadata: string }, cb: (answer: {
    result: 'error'
  } | {
    result: 'version-mismatch'
    version: number,
    metadata: string
  } | {
    result: 'success',
    version: number,
    metadata: string
  }) => void) => void,
  'update-state': (data: { sid: string, expectedVersion: number, agentState: string | null }, cb: (answer: {
    result: 'error'
  } | {
    result: 'version-mismatch'
    version: number,
    agentState: string | null
  } | {
    result: 'success',
    version: number,
    agentState: string | null
  }) => void) => void,
  'ping': (callback: () => void) => void
  'rpc-register': (data: { method: string }) => void
  'rpc-unregister': (data: { method: string }) => void
  'rpc-call': (data: { method: string, params: string }, callback: (response: {
    ok: boolean
    result?: string
    error?: string
  }) => void) => void
  'usage-report': (data: {
    key: string
    sessionId: string
    tokens: {
      total: number
      [key: string]: number
    }
    cost: {
      total: number
      [key: string]: number
    }
    /** Real provider-reported model (from the assistant message), best-effort. */
    model?: string
  }, callback?: (ack: { success?: boolean; error?: string }) => void) => void
}

/**
 * Session information
 */
export type Session = {
  id: string,
  /**
   * Client-owned session identity (the create-session `tag`), distinct from the
   * server-assigned `id`. Carried into the envelope as `sid` so a relay cannot
   * transplant an envelope into a different session undetected.
   */
  tag: string,
  /**
   * Public, write-once lineage name. A local-first session is addressed by it until the server
   * issues an id; it survives a server-id adoption, so an App row can keep the same key.
   */
  sessionUid?: string,
  /** The server-assigned id, when this process has one. Absent while creation is local-first. */
  serverSessionId?: string,
  /** True while this process exists without a server id; the daemon/LAN path must not wait on one. */
  localFirst?: boolean,
  /** Writer identity, propagated to the envelope as `site`. CLI = machine id. */
  site?: string,
  seq: number,
  encryptionKey: Uint8Array;
  encryptionVariant: 'legacy' | 'dataKey';
  metadata: Metadata,
  metadataVersion: number,
  agentState: AgentState | null,
  agentStateVersion: number,
  requestedMetadata?: Metadata,
}

/**
 * Machine metadata - static information (rarely changes)
 */
export const MachineMetadataSchema = z.object({
  host: z.string(),
  platform: z.string(),
  happyCliVersion: z.string(),
  homeDir: z.string(),
  happyHomeDir: z.string(),
  happyLibDir: z.string(),
  /**
   * The named relay routes this machine serves, names only.
   *
   * Published so an App can offer them when editing a profile. What a name stands for — the hop
   * and its credentials — stays on the relay; the port stays in this machine's own routes file.
   */
  proxyRoutes: z.array(z.string()).optional()
})

export type MachineMetadata = z.infer<typeof MachineMetadataSchema>

/**
 * Daemon state - dynamic runtime information (frequently updated)
 */
export const DaemonStateSchema = z.object({
  status: z.union([
    z.enum(['running', 'shutting-down']),
    z.string() // Forward compatibility
  ]),
  pid: z.number().optional(),
  httpPort: z.number().optional(),
  startedAt: z.number().optional(),
  shutdownRequestedAt: z.number().optional(),
  shutdownSource:
    z.union([
      z.enum(['mobile-app', 'cli', 'os-signal', 'unknown']),
      z.string() // Forward compatibility
    ]).optional(),
  /**
   * The build this daemon is running, and whether the one on disk is a different one.
   *
   * Declared here because this schema is the gate: zod keeps what it is told about and drops the
   * rest, so the daemon can put its build into the state it uploads and have it arrive as nothing.
   * It is also the only place the App can read a machine's build from when it has no route to that
   * machine — the local state file knows it, but nothing outside the machine can read that file.
   */
  startedWithCliVersion: z.string().optional(),
  restartRequired: z.boolean().optional(),
  /**
   * This daemon resolves a spawn/restart/agent profile from its vault by `profileId`, without
   * needing the App to send the full environment as the only source. Additive capability bit:
   * older daemons lack it and keep receiving the App's environment fallback.
   */
  profileIdResolution: z.boolean().optional(),
  /** This daemon accepts legacy Smart Profile groups/fields (spawn/restart/message). */
  smartProfile: z.boolean().optional(),
  /**
   * Where this machine can be reached on the LAN, published so a client can cache it while
   * the server is healthy and fall back to it when the server is not. Only populated when
   * the LAN API is enabled.
   *
   * Note this blob is a *pre-fetch*: it lives on the server, so it is only readable while
   * the server is up. It is also durable and account-wide, unlike the mDNS advertisement
   * next to it, which is LAN-scoped and transient.
   */
  p2p: z.object({
    v: z.number(),
    at: z.number(),
    endpoints: z.array(z.object({ t: z.string(), addr: z.string(), port: z.number() }))
  }).optional()
})

export type DaemonState = z.infer<typeof DaemonStateSchema>

export type Machine = {
  id: string,
  encryptionKey: Uint8Array;
  encryptionVariant: 'legacy' | 'dataKey';
  metadata: MachineMetadata,
  metadataVersion: number,
  daemonState: DaemonState | null,
  daemonStateVersion: number,
}

/**
 * Message metadata schema
 */
export const MessageMetaSchema = z.object({
  sentFrom: z.string().optional(), // Source identifier
  origin: z.enum(['app', 'a2a']).optional(), // Where the message came from
  a2aTrigger: z.boolean().optional(), // Transport marker: new row was written to a2aInbox (does not enqueue turn text)
  a2aInboxMessageId: z.string().optional(), // Inbox row id for the message that just arrived
  a2aInboxTurn: z.boolean().optional(), // Internal scheduler: run one cursor turn to drain unread inbox via MCP
  cursorCompactTurn: z.boolean().optional(), // Internal scheduler: run one interactive cursor-agent /compress turn
  permissionMode: z.enum(['default', 'acceptEdits', 'bypassPermissions', 'plan', 'read-only', 'safe-yolo', 'yolo', 'ask', 'force']).optional(), // Permission mode for this message
  model: z.string().nullable().optional(), // Model name for this message (null = reset)
  /** Canonical provider entry id for this message (for example happy-profile:<id>). */
  providerId: z.string().nullable().optional(),
  /** Legacy alias emitted by older App builds; read as a fallback for providerId. */
  modelProviderId: z.string().nullable().optional(),
  serviceTier: z.string().nullable().optional(), // Provider service tier for this message
  effort: z.string().nullable().optional(), // Thinking/reasoning effort for this message (null = reset)
  maxMode: z.boolean().optional(), // Cursor max mode for this message (cli-config.json snapshot at spawn)
  environmentVariables: z.record(z.string(), z.string()).optional(), // Resolved env vars (${VAR} expanded at spawn), applied only when profileId changes
  /** True when environmentVariables is an intentional fallback because the daemon vault cannot answer. */
  profileEnvFallback: z.boolean().optional(),
  proxyViaRelay: z.boolean().optional(), // Send this profile's traffic through the relay (hop or straight out); absent keeps the current choice
  fallbackModel: z.string().nullable().optional(), // Fallback model for this message (null = reset)
  customSystemPrompt: z.string().nullable().optional(), // Custom system prompt for this message (null = reset)
  appendSystemPrompt: z.string().nullable().optional(), // Append to system prompt for this message (null = reset)
  allowedTools: z.array(z.string()).nullable().optional(), // Allowed tools for this message (null = reset)
  disallowedTools: z.array(z.string()).nullable().optional(), // Disallowed tools for this message (null = reset)
  profileId: z.string().nullable().optional(), // Env profile id (null = clear). Daemon tracks this to detect changes.
  smartProfileId: z.string().nullable().optional(), // Smart Profile group selected by the App (null = none)
  appMessageId: z.string().optional(), // App→CLI: carried through for outbox pop echo
  echoedMessageId: z.string().optional(), // CLI→App: outbox entry to remove on pop echo
  displayText: z.string().optional(), // Optional display text
  failureResolution: z.object({
    messageId: z.string().min(1),
    action: z.enum(['retried', 'switched', 'handled']),
    model: z.string().optional(),
  }).optional(), // Failure-card action performed by the App, applied to shared metadata
}).passthrough()

export type MessageMeta = z.infer<typeof MessageMetaSchema>

/**
 * API response types
 */
export const CreateSessionResponseSchema = z.object({
  session: z.object({
    id: z.string(),
    tag: z.string(),
    seq: z.number(),
    createdAt: z.number(),
    updatedAt: z.number(),
    metadata: z.string(),
    metadataVersion: z.number(),
    agentState: z.string().nullable(),
    agentStateVersion: z.number()
  })
})

export type CreateSessionResponse = z.infer<typeof CreateSessionResponseSchema>

export const UserMessageSchema = z.object({
  role: z.literal('user'),
  content: z.union([
    z.object({
      type: z.literal('text'),
      text: z.string()
    }),
    z.object({
      type: z.literal('content'),
      blocks: z.array(z.discriminatedUnion('type', [
        z.object({ type: z.literal('text'), text: z.string() }),
        z.object({ type: z.literal('file'), name: z.string(), size: z.number(), mimeType: z.string(), data: z.string(), width: z.number().optional(), height: z.number().optional() }),
        z.object({
          type: z.literal('tool_call_request'),
          name: z.string().min(1).max(256),
          arguments: z.record(z.string(), z.unknown()).optional(),
        }),
      ]))
    }),
  ]),
  localKey: z.string().optional(),
  meta: MessageMetaSchema.optional()
})

export type UserMessage = z.infer<typeof UserMessageSchema>

/** Extract plain text from a UserMessage regardless of content format. */
export function getUserMessageText(msg: UserMessage): string {
    if (msg.content.type === 'text') return msg.content.text;
    return msg.content.blocks
        .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
        .map(b => b.text)
        .join('\n');
}
/** Extract file blocks from a UserMessage (empty array for plain text messages). */
export function getUserMessageFiles(msg: UserMessage) {
    if (msg.content.type === 'text') return undefined;
    return msg.content.blocks.filter(b => b.type === 'file');
}

export const AgentMessageSchema = z.object({
  role: z.literal('agent'),
  content: z.object({
    type: z.literal('output'),
    data: z.any()
  }),
  meta: MessageMetaSchema.optional()
})

export type AgentMessage = z.infer<typeof AgentMessageSchema>

export const MessageContentSchema = z.union([UserMessageSchema, AgentMessageSchema])

export type MessageContent = z.infer<typeof MessageContentSchema>

export type Metadata = {
  /**
   * ACP session config option value (normalized for UI metadata consumers).
   */
  // `code` = protocol value ID, `value` = human label
  models?: Array<{ code: string; value: string; description?: string | null; contextTokens?: number }>,
  currentModelCode?: string,
  currentModelProviderId?: string,
  currentSmartProfileId?: string | null,
  /** Cursor max mode (cli-config.json); synced from App message meta or CLI flags. */
  currentMaxMode?: boolean,
  operatingModes?: Array<{ code: string; value: string; description?: string | null }>,
  currentOperatingModeCode?: string,
  thoughtLevels?: Array<{ code: string; value: string; description?: string | null }>,
  currentThoughtLevelCode?: string,
  path: string,
  host: string,
  version?: string,
  name?: string,
  os?: string,
  summary?: {
    text: string,
    updatedAt: number
  },
  /**
   * When this session's most recent turn finished, as the session process saw it.
   *
   * A list labels a session by this rather than by a record write: `updatedAt` moves for
   * heartbeats and mirrors, and the last *message* can be a tool event in a turn that is still
   * running. Only an ended turn is activity the reader can call settled. Absent until the first
   * turn ends, and on sessions from a CLI that predates it — the App shows no time then.
   */
  lastTurnEndAt?: number,
  machineId?: string,
  claudeSessionId?: string, // Claude Code session ID
  sessionModel?: string, // Model name from the latest SDK init (e.g. "deepseek-v4-pro[1m]")
  sessionProvider?: string, // Provider version from SDK init (e.g. "Claude Code 2.1.169")
  /**
   * The last safeguard fallback reported by the provider.
   *
   * `sessionModel` follows every SDK init, including the one a fallback emits after the switch.
   * Keeping the pair here lets a reader compare the answering model with the model that was
   * refused, instead of with the fallback itself. Written by the Claude runner when the SDK
   * emits `model_refusal_fallback`.
   */
  modelFallback?: {
    originalModel: string,
    fallbackModel: string,
    at: number,
    scope?: string,
  },
  projectPath?: string, // Main repo path (worktree: main repo; main repo: own cwd)
  branchName?: string, // Current git branch name
  isWorktree?: boolean, // True for worktree sessions, false for main repo
  /** @deprecated use branchName instead */
  worktreeBranch?: string,
  tools?: string[],
  slashCommands?: string[],
  homeDir: string,
  happyHomeDir: string,
  happyLibDir: string,
  happyToolsDir: string,
  startedFromDaemon?: boolean,
  hostPid?: number,
  /** Happy server session tag (UUID) reported by the session on startup, used by daemon for restart */
  sessionTag?: string,
  /**
   * The lineage's public name: opaque, minted once, stable across restarts and server ids.
   *
   * The App stores it beside `sessionId` and will eventually use it as the key; the server never
   * sees it outside this encrypted metadata. Unlike `sessionTag` it is meant to be published.
   */
  sessionUid?: string,
  startedBy?: 'daemon' | 'terminal',
  // Lifecycle state management
  lifecycleState?: 'running' | 'archiveRequested' | 'archived' | string,
  lifecycleStateSince?: number,
  archivedBy?: string,
  archiveReason?: string,
  /**
   * Whether this session's owner expects it to be online.
   *
   * This is intent, not liveness: the CLI process writes `online` when it starts and `offline`
   * when it pauses, archives or exits. The App uses it instead of inferring presence from the
   * server's heartbeat timeout. Absent on older CLIs, where the App keeps its previous behavior.
   */
  expectedStatus?: 'online' | 'offline',
  expectedStatusSince?: number,
  flavor?: string
  /** Per-message failure-card resolutions shared across devices in session metadata. */
  failureResolutions?: Record<string, {
    action: 'retried' | 'switched' | 'handled';
    model?: string;
    at: number;
  }>
  /** Active environment profile ID (synced from App message meta, persisted to session metadata). */
  profileId?: string | null
  /**
   * Whether this session must run inside the user's desktop session (spawned by Happy Sidecar).
   *
   * Published so every reader of the session's metadata knows the requirement even when the
   * machine's live roster is not reachable; the machine's lifecycle log carries the desired mode
   * independently so restarts and auto-respawn preserve it.
   */
  requiresDesktop?: boolean
  sandbox?: SandboxConfig | null
  dangerouslySkipPermissions?: boolean | null
  /**
   * The session's working tree, computed by the session process when a tool may have written to
   * it. The App draws its badge from this instead of asking the machine for four git commands.
   */
  gitStatus?: WorktreeStatus,
};

export type A2AInboxMessage = {
  id: string,
  text: string,
  createdAt: number,
  readAt?: number | null,
  title?: string,
};

export type A2AInboxState = {
  messages: A2AInboxMessage[],
  /** Trigger ids already drained; prevents fetch/reconnect replay from re-opening the inbox. */
  consumedTriggerIds?: string[],
};

/** Synced to server via update-state; full message bodies stay on the CLI machine only. */
export type A2AInboxServerState = {
  unreadCount: number,
};

export type AppCompatibleSessionMetadata = Omit<
  Metadata,
  'happyLibDir' | 'happyToolsDir' | 'startedFromDaemon' | 'startedBy' | 'lifecycleState' | 'lifecycleStateSince' | 'archivedBy' | 'archiveReason' | 'sessionTag'
>;

const SESSION_STATIC_METADATA_KEYS = [
  'path',
  'host',
  'version',
  'os',
  'machineId',
  'homeDir',
  'happyHomeDir',
  'hostPid',
  'flavor',
  'sandbox',
  'dangerouslySkipPermissions',
  'requiresDesktop',
] as const;

/**
 * App-compatible session metadata subset.
 *
 * The mobile app currently uses a strict schema for session metadata and
 * rejects unknown fields. Keep server-bound session metadata limited to the
 * fields the app understands so historical and live sessions remain readable.
 */
export function sanitizeSessionMetadataForApp(metadata: Metadata): AppCompatibleSessionMetadata {
  const {
    models,
    currentModelCode,
    currentModelProviderId,
    currentSmartProfileId,
    currentMaxMode,
    operatingModes,
    currentOperatingModeCode,
    thoughtLevels,
    currentThoughtLevelCode,
    path,
    host,
    version,
    name,
    os,
    summary,
    lastTurnEndAt,
    machineId,
    sessionUid,
    claudeSessionId,
    sessionModel,
    sessionProvider,
    modelFallback,
    projectPath,
    branchName,
    isWorktree,
    worktreeBranch,
    tools,
    slashCommands,
    homeDir,
    happyHomeDir,
    hostPid,
    flavor,
    sandbox,
    profileId,
    dangerouslySkipPermissions,
    requiresDesktop,
    gitStatus,
    expectedStatus,
    expectedStatusSince,
  } = metadata;

  return {
    ...(models !== undefined ? { models } : {}),
    ...(currentModelCode !== undefined ? { currentModelCode } : {}),
    ...(currentModelProviderId !== undefined ? { currentModelProviderId } : {}),
    ...(currentSmartProfileId !== undefined ? { currentSmartProfileId } : {}),
    ...(currentMaxMode !== undefined ? { currentMaxMode } : {}),
    ...(operatingModes !== undefined ? { operatingModes } : {}),
    ...(currentOperatingModeCode !== undefined ? { currentOperatingModeCode } : {}),
    ...(thoughtLevels !== undefined ? { thoughtLevels } : {}),
    ...(currentThoughtLevelCode !== undefined ? { currentThoughtLevelCode } : {}),
    ...(profileId !== undefined ? { profileId } : {}),
    path,
    host,
    ...(version !== undefined ? { version } : {}),
    ...(name !== undefined ? { name } : {}),
    ...(os !== undefined ? { os } : {}),
    ...(summary !== undefined ? { summary } : {}),
    ...(lastTurnEndAt !== undefined ? { lastTurnEndAt } : {}),
    ...(machineId !== undefined ? { machineId } : {}),
    ...(sessionUid !== undefined ? { sessionUid } : {}),
    ...(claudeSessionId !== undefined ? { claudeSessionId } : {}),
    ...(sessionModel !== undefined ? { sessionModel } : {}),
    ...(sessionProvider !== undefined ? { sessionProvider } : {}),
    ...(modelFallback !== undefined ? { modelFallback } : {}),
    ...(projectPath !== undefined ? { projectPath } : {}),
    ...(branchName !== undefined ? { branchName } : {}),
    ...(isWorktree !== undefined ? { isWorktree } : {}),
    // Keep worktreeBranch for backward compat with older App versions
    ...(worktreeBranch !== undefined ? { worktreeBranch } : {}),
    ...(tools !== undefined ? { tools } : {}),
    ...(slashCommands !== undefined ? { slashCommands } : {}),
    ...(homeDir !== undefined ? { homeDir } : {}),
    ...(happyHomeDir !== undefined ? { happyHomeDir } : {}),
    ...(hostPid !== undefined ? { hostPid } : {}),
    ...(flavor !== undefined ? { flavor } : {}),
    ...(sandbox !== undefined ? { sandbox } : {}),
    ...(dangerouslySkipPermissions !== undefined ? { dangerouslySkipPermissions } : {}),
    ...(requiresDesktop !== undefined ? { requiresDesktop } : {}),
    ...(gitStatus !== undefined ? { gitStatus } : {}),
    ...(expectedStatus !== undefined ? { expectedStatus } : {}),
    ...(expectedStatusSince !== undefined ? { expectedStatusSince } : {}),
  } as AppCompatibleSessionMetadata;
}

export function shouldSyncSessionMetadata(current: Metadata | null, next: Metadata): boolean {
  if (!current) {
    return true;
  }

  // The uid is write-once. A session created before uids existed gets the one its process knows,
  // but once the record has one, a process that disagrees (its local file was lost and the uid
  // re-minted) does not get to rename the lineage: the server's copy is the first one written.
  if (next.sessionUid !== undefined && current.sessionUid === undefined) {
    return true;
  }

  // A restarted process's expected status is newer than the server's record even when its
  // static fields (host, version, paths) are unchanged: a paused session resumes as online.
  if (next.expectedStatus !== undefined && current.expectedStatus !== next.expectedStatus) {
    return true;
  }

  return SESSION_STATIC_METADATA_KEYS.some((key) => {
    if (key === 'requiresDesktop') {
      // Silence from a process that predates the field must not churn metadata updates; an
      // explicit boolean (including false) is a statement and syncs when it differs.
      return next.requiresDesktop !== undefined && current.requiresDesktop !== next.requiresDesktop;
    }
    return current[key] !== next[key];
  });
}

export function buildSyncedSessionMetadata(current: Metadata | null, next: Metadata): Metadata {
  return {
    ...(current ?? {}),
    path: next.path,
    host: next.host,
    version: next.version,
    os: next.os,
    machineId: next.machineId,
    // Write-once: whatever the record already says is the lineage's uid. A process that has none
    // to offer must not erase it, and one that offers a different value (its local file was lost)
    // must not rename it either. Only a record with no uid adopts the one the process carries.
    ...(current?.sessionUid !== undefined
      ? { sessionUid: current.sessionUid }
      : next.sessionUid !== undefined ? { sessionUid: next.sessionUid } : {}),
    homeDir: next.homeDir,
    happyHomeDir: next.happyHomeDir,
    happyLibDir: next.happyLibDir ?? current?.happyLibDir ?? '',
    happyToolsDir: next.happyToolsDir ?? current?.happyToolsDir ?? '',
    hostPid: next.hostPid,
    flavor: next.flavor,
    sandbox: next.sandbox,
    dangerouslySkipPermissions: next.dangerouslySkipPermissions,
    ...(next.requiresDesktop !== undefined
      ? { requiresDesktop: next.requiresDesktop }
      : current?.requiresDesktop !== undefined
        ? { requiresDesktop: current.requiresDesktop }
        : {}),
    ...(next.expectedStatus !== undefined
      ? {
          expectedStatus: next.expectedStatus,
          ...(next.expectedStatusSince !== undefined
            ? { expectedStatusSince: next.expectedStatusSince }
            : {}),
        }
      : {}),
  };
}

/**
 * The canonical view of one sub-agent, shared by the activity badge and the agents page.
 *
 * `id` is the same id the session log stamps on the sub-agent's entries and the daemon filters
 * history by, so the list, the badge and the transcript all name the same thing.
 */
export type SubagentStatus = 'pending' | 'running' | 'paused' | 'completed' | 'failed' | 'interrupted'

export type SubagentState = {
  id: string
  /** The tool call that spawned it, when the agent tells us. */
  taskCall?: string
  agentType?: string
  description: string
  status: SubagentStatus
  startedAt: number
  updatedAt: number
  /** The task prompt that started it. Lives only in encrypted agentState. */
  prompt?: string
  /** The model it started on: requested by the caller or inherited from the parent. */
  startModel?: string
  /** The latest model the provider reported running it; differs from startModel after a fallback. */
  model?: string
}

export type AgentState = {
  controlledByUser?: boolean | null | undefined
  /** Cursor chat ID for resuming cursor-agent conversation across restarts */
  cursorChatId?: string | null
  a2aInbox?: A2AInboxServerState
  requests?: {
    [id: string]: {
      tool: string,
      arguments: any,
      createdAt: number
    }
  }
  completedRequests?: {
    [id: string]: {
      tool: string,
      /**
       * Absent for an answered AskUserQuestion: the permission response carries the questions in
       * `updatedInput`, and repeating the form here put every answered question in agentState
       * twice — agentState is pushed whole.
       */
      arguments?: any,
      createdAt: number,
      completedAt: number,
      status: 'canceled' | 'denied' | 'approved',
      reason?: string,
      mode?: PermissionMode,
      decision?: 'approved' | 'approved_for_session' | 'denied' | 'abort',
      allowTools?: string[],
      updatedInput?: Record<string, unknown>
    }
  }
  /** Pending cron tasks — compact metadata for App display (no prompt payload). */
  crons?: {
    [id: string]: {
      schedule: string
      recurring: boolean
    }
  }
  /**
   * Set by a CLI that can serve its session over the LAN socket — it keeps the message log the
   * LAN reads from and can take a message delivered back over it.
   *
   * Declared rather than inferred from a version because a client has to know *before* it picks a
   * channel, and it cannot ask over the LAN without already being on it. agentState travels by the
   * server, so it arrives in time. Absent means an older session, which must stay on the server.
   */
  lanSocket?: boolean
  /**
   * The sub-agents this session knows about, running or settled.
   *
   * This is the single list both the activity badge and the agents page read. The same `id` is
   * written into the session log beside the sub-agent's entries, so the transcript is found by
   * the id that is displayed rather than by a second, provider-specific key.
   */
  subagents?: SubagentState[]
  /**
   * Background work that is not an addressable sub-agent (shell commands, monitors, wakeups).
   * Matches the App's `AgentStateSchema.backgroundTasks`.
   */
  backgroundTasks?: Array<{
    id: string
    type: string
    status: string
    description: string
    command?: string
    agentType?: string
    server?: string
    tool?: string
    name?: string
    deadlineAt?: number
    startedAt?: number
  }>
  /** Latest known status of the session's /goal condition (mirrored from goal_status attachments), so a client can query it without replaying the event stream. */
  activeGoal?: {
    condition: string
    status: 'pending' | 'met' | 'failed'
    reason?: string
    iterations?: number
    updatedAt: number
  } | null
}
