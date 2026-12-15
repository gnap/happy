import { z } from "zod";

//
// Agent states
//

/** A Happy Agent provider descriptor (`happy-wire`'s `RigProvider`). */
export const RigProviderSchema = z.object({
    id: z.string(),
    kind: z.string().optional(),
    name: z.string().optional(),
}).passthrough();

/**
 * A Happy Agent model. Happy Agent publishes both its native names (`id`/`name`/`providerId`)
 * and the legacy aliases the Happy CLI catalog uses (`code`/`value`); a rig model needs the
 * pair to build the selection a message carries.
 */
export const RigModelSchema = z.object({
    code: z.string(),
    value: z.string(),
    description: z.string().nullish(),
    contextTokens: z.number().optional(),
    id: z.string().optional(),
    name: z.string().optional(),
    providerId: z.string().optional(),
    providerName: z.string().optional(),
    providerKind: z.string().optional(),
    provider: RigProviderSchema.optional(),
    contextWindow: z.number().optional(),
    serviceTiers: z.array(z.string()).optional(),
    thinkingLevels: z.array(z.string()).optional(),
    defaultThinkingLevel: z.string().nullish(),
}).passthrough();

/** The composer selection Happy Agent synchronizes in `draft` and `lastMode`. */
export const RigComposerModeSchema = z.object({
    effort: z.string().optional(),
    modelId: z.string().optional(),
    permissionMode: z.string().optional(),
    providerId: z.string().optional(),
    serviceTier: z.string().nullish(),
}).passthrough();

export const RigCapabilitiesSchema = z.object({
    abort: z.boolean().optional(),
    attachments: z.object({
        enabled: z.boolean().optional(),
        maxBytes: z.number().optional(),
        mediaTypes: z.array(z.string()).optional(),
    }).passthrough().optional(),
    files: z.object({
        browse: z.boolean().optional(),
        read: z.boolean().optional(),
        search: z.boolean().optional(),
        write: z.boolean().optional(),
    }).passthrough().optional(),
    modelSelection: z.boolean().optional(),
    permissionModeSelection: z.boolean().optional(),
    reasoningSelection: z.boolean().optional(),
    resume: z.boolean().optional(),
    rpcMethods: z.array(z.string()).optional(),
    shell: z.boolean().optional(),
    steering: z.boolean().optional(),
}).passthrough();

export const RigActivitySchema = z.object({
    subagents: z.object({
        running: z.number().optional(),
        queued: z.number().optional(),
        total: z.number().optional(),
    }).passthrough().optional(),
    workflows: z.object({
        running: z.number().optional(),
        total: z.number().optional(),
    }).passthrough().optional(),
    processes: z.object({
        running: z.number().optional(),
    }).passthrough().optional(),
    tasks: z.object({
        pending: z.number().optional(),
        inProgress: z.number().optional(),
        completed: z.number().optional(),
        total: z.number().optional(),
    }).passthrough().optional(),
}).passthrough();

export type RigActivity = z.infer<typeof RigActivitySchema>;

export const MetadataSchema = z.object({
    models: z.array(RigModelSchema).optional(),
    currentModelCode: z.string().optional(),
    currentModelProviderId: z.string().optional(),
    /** Happy Agent's model catalog identity; `id: 'rig'` marks the whole metadata shape. */
    client: z.object({
        id: z.string(),
        name: z.string().optional(),
        version: z.string().optional(),
    }).passthrough().optional(),
    rigMetadataVersion: z.number().optional(),
    provider: RigProviderSchema.optional(),
    providers: z.array(RigProviderSchema).optional(),
    /** The selected provider/model pair, and the open draft or last accepted selection. */
    model: z.object({
        providerId: z.string(),
        id: z.string(),
    }).passthrough().optional(),
    draft: RigComposerModeSchema.nullish(),
    draftUpdatedAt: z.number().nullish(),
    lastMode: RigComposerModeSchema.nullish(),
    permissionMode: z.string().optional(),
    reasoning: z.object({
        current: z.string().nullish(),
        levels: z.array(z.string()),
    }).passthrough().optional(),
    capabilities: RigCapabilitiesSchema.optional(),
    activity: RigActivitySchema.optional(),
    session: z.object({
        status: z.string().optional(),
        permissionMode: z.string().optional(),
        modelLocked: z.boolean().optional(),
        serviceTier: z.string().optional(),
    }).passthrough().optional(),
    currentMaxMode: z.boolean().optional(),
    /** Claude Code effort level (low, medium, high, xhigh, max). Written by CLI at turn start. */
    currentEffort: z.string().optional(),
    operatingModes: z.array(z.object({
        code: z.string(),
        value: z.string(),
        description: z.string().nullish(),
        /** Happy Agent's semantic class (`default`, `read-only`, `safe-yolo`, `yolo`). */
        kind: z.string().optional(),
    }).passthrough()).optional(),
    currentOperatingModeCode: z.string().optional(),
    thoughtLevels: z.array(z.object({
        code: z.string(),
        value: z.string(),
        description: z.string().nullish(),
    })).optional(),
    currentThoughtLevelCode: z.string().optional(),
    path: z.string(),
    host: z.string(),
    version: z.string().optional(),
    name: z.string().optional(),
    os: z.string().optional(),
    summary: z.object({
        text: z.string(),
        updatedAt: z.number()
    }).optional(),
    /**
     * When the session last carried a message, stamped by whichever client wrote it.
     *
     * The home list orders by this rather than `updatedAt`; see `sessionActivityAt`.
     */
    lastMeaningfulMessageAt: z.number().optional(),
    /**
     * When the most recent turn of the main conversation finished, written by the CLI.
     *
     * This is the only timestamp the list labels a row with: a message, a heartbeat or a roster
     * write is not an ended turn, and a label that says "last active" must mean the agent stopped
     * working. Absent until a turn ends and on sessions from an older CLI — the row then shows no
     * time at all rather than a fabricated one.
     */
    lastTurnEndAt: z.number().optional(),
    machineId: z.string().optional(),
    /**
     * The session lineage's public name, minted by the CLI and stable across restarts and server
     * ids. Published in the session's encrypted metadata; `Session.sessionUid` lifts it out so it
     * is available without re-reading metadata, and so it is persisted with the list cache.
     */
    sessionUid: z.string().optional(),
    claudeSessionId: z.string().optional(), // Claude Code session ID
    sessionModel: z.string().optional(), // Model name from the latest SDK init (e.g. "deepseek-v4-pro[1m]")
    sessionProvider: z.string().optional(), // Provider version from SDK init (e.g. "Claude Code 2.1.169")
    /**
     * The last safeguard fallback the provider reported. `sessionModel` follows the fallback's
     * own init, so this pair is the only way to know which model was refused.
     */
    modelFallback: z.object({
        originalModel: z.string(),
        fallbackModel: z.string(),
        at: z.number().optional(),
        scope: z.string().optional(),
    }).passthrough().optional(),
    projectPath: z.string().optional(), // Main repo path (worktree: main repo; main repo: own cwd)
    /** Happy Agent's project catalog record, carried on every session of the project. */
    project: z.object({
        id: z.string(),
        kind: z.string().optional(),
        name: z.string().optional(),
    }).passthrough().optional(),
    /** Happy Agent's workspace inside the project; absent in the project's own checkout. */
    workspace: z.object({
        id: z.string(),
        kind: z.string().optional(),
        name: z.string().optional(),
    }).passthrough().optional(),
    /** The checked-out branch, published by Happy Agent beside project/workspace. */
    gitBranch: z.string().optional(),
    branchName: z.string().optional(), // Current git branch name
    isWorktree: z.boolean().optional(), // True for worktree sessions, false for main repo
    worktreeBranch: z.string().optional(), // @deprecated — use branchName
    tools: z.array(z.string()).optional(),
    slashCommands: z.array(z.string()).optional(),
    homeDir: z.string().optional(), // User's home directory on the machine
    happyHomeDir: z.string().optional(), // Happy configuration directory 
    hostPid: z.number().optional(), // Process ID of the session
    flavor: z.string().nullish(), // Session flavor/variant identifier
    /** The CLI's session lifecycle; `archived` moves the row behind the home archive toggle. */
    lifecycleState: z.string().optional(),
    lifecycleStateSince: z.number().optional(),
    /**
     * The owner's expected online/offline state. This is intent, not a heartbeat report: an
     * idle session stays online because its owner still expects it to be, and the owner states
     * `offline` when it pauses, archives or exits.
     */
    expectedStatus: z.string().optional(),
    expectedStatusSince: z.number().optional(),
    archivedBy: z.string().optional(),
    sandbox: z.any().nullish(), // Sandbox config metadata from CLI (or null when disabled)
    currentSandboxIsolation: z.string().optional(), // Current sandbox isolation level written by CLI ('off' | 'strict' | 'workspace' | 'custom')
    dangerouslySkipPermissions: z.boolean().nullish(), // Claude --dangerously-skip-permissions mode (or null when unknown)
    profileId: z.string().nullish(), // Active environment profile ID, synced from CLI
	    /**
	     * The session's working tree, computed by the CLI when a tool may have written to it.
	     *
	     * Present on sessions whose CLI is new enough to publish it; absent means the App still
	     * falls back to asking the machine for `git status` over the socket.
	     */
	    gitStatus: z.object({
	        branch: z.string().nullable(),
	        isDirty: z.boolean(),
	        modifiedCount: z.number(),
	        untrackedCount: z.number(),
	        stagedCount: z.number(),
	        lastUpdatedAt: z.number(),
	        stagedLinesAdded: z.number(),
	        stagedLinesRemoved: z.number(),
	        unstagedLinesAdded: z.number(),
	        unstagedLinesRemoved: z.number(),
	        linesAdded: z.number(),
	        linesRemoved: z.number(),
	        linesChanged: z.number(),
	        upstreamBranch: z.string().nullable().optional(),
	        aheadCount: z.number().optional(),
	        behindCount: z.number().optional(),
	        stashCount: z.number().optional(),
	    }).optional(),
}).passthrough();


export type Metadata = z.infer<typeof MetadataSchema>;

export const RigCommunicationQuestionSchema = z.object({
    allowCustom: z.boolean().optional(),
    header: z.string().optional(),
    id: z.string(),
    multiSelect: z.boolean().optional(),
    options: z.array(z.object({
        description: z.string().optional(),
        label: z.string(),
    }).passthrough()).optional(),
    question: z.string(),
    required: z.boolean().optional(),
}).passthrough();

export const RigCommunicationSchema = z.object({
    createdAt: z.number(),
    form: z.object({
        questions: z.array(RigCommunicationQuestionSchema).optional(),
        permissionRequest: z.object({
            source: z.string().optional(),
        }).passthrough().optional(),
    }).passthrough(),
    kind: z.string(),
    title: z.string(),
    toolUseId: z.string(),
}).passthrough();

export type RigCommunication = z.infer<typeof RigCommunicationSchema>;
export type RigCommunicationQuestion = z.infer<typeof RigCommunicationQuestionSchema>;

export const AgentStateSchema = z.object({
    controlledByUser: z.boolean().nullish(),
    requests: z.record(z.string(), z.object({
        tool: z.string(),
        arguments: z.any(),
        createdAt: z.number().nullish()
    })).nullish(),
    completedRequests: z.record(z.string(), z.object({
        tool: z.string(),
        /** A completed AskUserQuestion carries its questions in `updatedInput` instead. */
        arguments: z.any().optional(),
        createdAt: z.number().nullish(),
        completedAt: z.number().nullish(),
        status: z.enum(['canceled', 'denied', 'approved']),
        reason: z.string().nullish(),
        mode: z.string().nullish(),
        allowedTools: z.array(z.string()).nullish(),
        decision: z.enum(['approved', 'approved_for_session', 'denied', 'abort']).nullish(),
        updatedInput: z.any().nullish()
    })).nullish(),
    /**
     * Questions from a Happy Agent session (`rig`). Happy Agent publishes its pending user-input
     * requests here; answered and dismissed ones move to `completedCommunications`.
     */
    communications: z.record(z.string(), RigCommunicationSchema).nullish(),
    completedCommunications: z.record(z.string(), z.unknown()).nullish(),

    /** A2A inbox snapshot synced from CLI (unread count only; message bodies stay on the machine). */
    a2aInbox: z.object({
        unreadCount: z.number(),
    }).optional(),
    /** Pending cron tasks — compact metadata synced from CLI agentState. */
    crons: z.record(z.string(), z.object({
        schedule: z.string(),
        recurring: z.boolean(),
        /** When the CLI says this will next fire; the App only computes it for older CLIs. */
        nextFireAt: z.number().optional(),
        /** What the schedule is for — the CronCreate tool's own description, capped by the CLI. */
        prompt: z.string().optional(),
    })).optional(),
    /**
     * Background tasks still running, synced from CLI agentState.
     *
     * The CLI keeps the turn open while these are live — the SDK stream has to stay open to service
     * them — so a turn that reported itself finished while the session goes quiet is explained by
     * this rather than being indistinguishable from a session that stopped answering.
     */
    backgroundTasks: z.array(z.object({
        id: z.string(),
        type: z.string(),
        status: z.string(),
        /** Claude Code's own name for the task: usually a title, sometimes the command. */
        description: z.string(),
        /** The type-specific detail the CLI forwards alongside — the command for a shell task. */
        command: z.string().optional(),
        agentType: z.string().optional(),
        server: z.string().optional(),
        tool: z.string().optional(),
        name: z.string().optional(),
        /** When the task stops on its own, when its tool said so (monitor / background command). */
        deadlineAt: z.number().optional(),
        /** When the task was first seen running. */
        startedAt: z.number().optional(),
    })).optional(),
    /**
     * The session's canonical sub-agents, running or settled.
     *
     * This is the one list the activity badge and the agents page read. The same `id` keys the
     * transcript in the daemon's session log, so a row here and a stream there name one thing.
     */
    subagents: z.array(z.object({
        id: z.string(),
        taskCall: z.string().optional(),
        agentType: z.string().optional(),
        description: z.string(),
        status: z.enum(['running', 'completed', 'failed', 'interrupted']),
        startedAt: z.number(),
        updatedAt: z.number(),
        model: z.string().optional(),
    })).optional(),
    /**
     * Declared by a CLI that can serve this session over the LAN socket — it keeps the message log
     * the LAN reads from and can take a message delivered back over it.
     *
     * Absent means a session started from an older build, which cannot do either: preferring the
     * LAN for one would show an empty session and swallow sends. Declared rather than inferred from
     * a version, because a client must know before it picks a channel and cannot ask over the LAN
     * without already being on it.
     */
    lanSocket: z.boolean().optional(),
    /**
     * Latest /goal condition status, mirrored from the CLI's goal_status attachments.
     * `pending` while the goal is armed and undecided; `met` / `failed` once judged.
     * Nullish when the session has no goal.
     */
    activeGoal: z.object({
        condition: z.string(),
        status: z.enum(['pending', 'met', 'failed']),
        reason: z.string().optional(),
        iterations: z.number().optional(),
        updatedAt: z.number(),
    }).nullish(),
});

export type AgentState = z.infer<typeof AgentStateSchema>;

export interface Session {
    id: string,
    /**
     * The lineage's public name, lifted from `metadata.sessionUid` and persisted with this row.
     *
     * `id` is the server's name for the session and is the key everything still uses. This is the
     * id that survives the server: it is minted by the CLI, changes neither on restart nor when the
     * server issues a new session, and is what a later key migration rekeys onto. Absent means the
     * session was created by a CLI that predates it — absence is not a statement that there is none,
     * so a refresh keeps whatever was already held.
     */
    sessionUid?: string,
    /**
     * The server's id for a row whose `id` is the client-owned sessionUid.
     *
     * A local-first session is keyed by uid from its first appearance, so adopting the server's
     * name must not move the row (and every live store keyed by it). The server id is an attribute
     * used only for the server channel; absent means `id` itself is the server id, as before.
     */
    serverSessionId?: string,
    /**
     * The machine's private tag for this lineage, when the daemon published it. It is the address
     * of `/lan/tags/:tag/*`; a daemon that resolves uid does not require it, but older/mixed paths
     * may, and it is never exposed on the server.
     */
    daemonTag?: string,
    /** Session-internal message seq (matches server Session.seq and body.message.seq; do not use envelope seq) */
    seq: number,
    createdAt: number,
    updatedAt: number,
    /**
     * When the session's own message log last gained an entry, from the machine that owns it.
     *
     * The lane the daemon supplies directly: `updatedAt` advances for state writes that are not
     * messages, so it cannot be shown as "last active". Absent for a machine that does not
     * publish it (an older CLI, or a relay row narrowed before the field existed); readers fall
     * back through `sessionActivityAt`.
     */
    lastMessageAt?: number,
    active: boolean,
    activeAt: number,
    metadata: Metadata | null,
    metadataVersion: number,
    agentState: AgentState | null,
    agentStateVersion: number,
    thinking: boolean,
    thinkingAt: number,
    presence: "online" | number, // "online" when active, timestamp when last seen
    /**
     * This row exists because a machine said so, not because the server has listed it yet. A full
     * server refresh merges over these instead of replacing them; the machine's own state is the
     * complete list, and the server is one more place its records can be read.
     */
    origin?: 'daemon' | 'server',
    /**
     * When the machine began restarting this session, or null once it is not.
     *
     * The session's own state, pushed as a session state change and kept here rather than in a
     * store of its own: it is one more thing about a session, and a reader asking "is this one
     * being restarted" should have to look in one place, not two. Absent means "nothing has said",
     * which reads the same as null.
     */
    restartingAt?: number | null,
    todos?: Array<{
        content: string;
        status: 'pending' | 'in_progress' | 'completed';
        priority: 'high' | 'medium' | 'low';
        id: string;
    }>;
    tasks?: Array<{
        id: string;
        content: string;
        status: 'pending' | 'in_progress' | 'completed';
    }>;
    draft?: string | null; // Local draft message, not synced to server
    permissionMode?: string | null; // Local permission mode key, not synced to server
    modelMode?: string | null; // Local model key, not synced to server
    maxMode?: boolean | null; // Local Cursor max mode override, not synced to server
    thinkingLevel?: string | null; // Local thinking effort level: the harness's own scale, or Happy Agent's per-model levels
    serviceTier?: string | null; // Local Happy Agent service tier choice (`null` = regular)
    profileId?: string | null; // Local env profile id (spawn + per-message override), not synced to server
    sandboxIsolation?: string | null; // Local sandbox isolation level ('off' | 'strict' | 'workspace' | 'custom'), sent with message, synced via metadata
    // IMPORTANT: latestUsage is extracted from reducerState.latestUsage after message processing.
    // We store it directly on Session to ensure it's available immediately on load.
    // Do NOT store reducerState itself on Session - it's mutable and should only exist in SessionMessages.
    latestUsage?: {
        inputTokens: number;
        outputTokens: number;
        cacheCreation: number;
        cacheRead: number;
        cacheCreationBreakdown?: {
            ephemeral5m: number;
            ephemeral1h: number;
        };
        contextSize: number;
        contextWindowTokens?: number;
        /** Real provider-reported model from the assistant message (e.g. "claude-sonnet-5"). */
        model?: string;
        /** Canonical provider model-usage key from the result (e.g. "glm-5.3-mb"). */
        modelKey?: string;
        /** /contextUsage snapshot — accurate display value (from turn-end, not estimated). */
        contextPct?: number;
        contextModel?: string;
        contextBreakdown?: {
            systemPrompt: number;
            systemTools: number;
            customAgents: number;
            skills: number;
            messages: number;
            freeSpace: number;
        };
        contextFetchedAt?: number;
        timestamp: number;
    } | null;
}

export interface DecryptedMessage {
    id: string,
    seq: number | null,
    localId: string | null,
    content: any,
    createdAt: number,
}

//
// Machine states
//

export const MachineMetadataSchema = z.object({
    host: z.string(),
    platform: z.string(),
    happyCliVersion: z.string(),
    happyHomeDir: z.string(), // Directory for Happy auth, settings, logs (usually .happy/ or .happy-dev/)
    homeDir: z.string(), // User's home directory (matches CLI field name)
    // Optional fields that may be added in future versions
    username: z.string().optional(),
    arch: z.string().optional(),
    displayName: z.string().optional(), // Custom display name for the machine
    // Daemon status fields
    daemonLastKnownStatus: z.enum(['running', 'shutting-down']).optional(),
    daemonLastKnownPid: z.number().optional(),
    /**
     * What kind of runtime registered this machine. Happy Agent registers a machine of its own
     * (`machineKind: 'rig'`) beside the Happy CLI daemon that runs on the same computer, and
     * points back at that sibling with `siblingMachineId`.
     */
    machineKind: z.string().optional(),
    rigOnly: z.boolean().optional(),
    siblingMachineId: z.string().optional(),
    client: z.object({
        id: z.string(),
        name: z.string().optional(),
        version: z.string().optional(),
    }).passthrough().optional(),
    cliAvailability: z.object({
        rig: z.boolean().optional(),
    }).passthrough().optional(),
    /**
     * What a Happy Agent machine publishes for starting sessions: its model catalog, its
     * permission vocabulary, the defaults, and what it can make. Absent on a Happy CLI machine.
     */
    rigMetadataVersion: z.number().optional(),
    providers: z.array(RigProviderSchema).optional(),
    models: z.array(RigModelSchema).optional(),
    operatingModes: z.array(z.object({
        code: z.string(),
        value: z.string(),
        description: z.string().nullish(),
        kind: z.string().optional(),
    }).passthrough()).optional(),
    defaults: z.object({
        effort: z.string().optional(),
        modelId: z.string(),
        providerId: z.string(),
        permissionMode: z.string(),
    }).passthrough().optional(),
    capabilities: z.object({
        newSession: z.boolean().optional(),
        resume: z.boolean().optional(),
        bots: z.boolean().optional(),
        tasks: z.boolean().optional(),
        worktrees: z.boolean().optional(),
    }).passthrough().optional(),
    sessionCreation: z.object({
        idempotencyKey: z.string().optional(),
        pendingRetryAfterMs: z.number().optional(),
        resultKinds: z.array(z.string()).optional(),
    }).passthrough().optional(),
    shutdownRequestedAt: z.number().optional(),
    shutdownSource: z.enum(['happy-app', 'happy-cli', 'os-signal', 'unknown']).optional(),
    // Named relay routes this machine serves, names only. What a name stands for stays on the
    // relay; the fixed port stays in the machine's own routes file.
    proxyRoutes: z.array(z.string()).optional()
});

export type MachineMetadata = z.infer<typeof MachineMetadataSchema>;

export interface Machine {
    id: string;
    seq: number;
    createdAt: number;
    updatedAt: number;
    active: boolean;
    activeAt: number;  // Changed from lastActiveAt to activeAt for consistency
    metadata: MachineMetadata | null;
    metadataVersion: number;
    daemonState: any | null;  // Dynamic daemon state (runtime info)
    daemonStateVersion: number;
}

//
// Git Status
//

export interface GitStatus {
    branch: string | null;
    isDirty: boolean;
    modifiedCount: number;
    untrackedCount: number;
    stagedCount: number;
    lastUpdatedAt: number;
    // Line change statistics - separated by staged vs unstaged
    stagedLinesAdded: number;
    stagedLinesRemoved: number;
    unstagedLinesAdded: number;
    unstagedLinesRemoved: number;
    // Computed totals
    linesAdded: number;      // stagedLinesAdded + unstagedLinesAdded
    linesRemoved: number;    // stagedLinesRemoved + unstagedLinesRemoved
    linesChanged: number;    // Total lines that were modified (added + removed)
    // Branch tracking information (from porcelain v2)
    upstreamBranch?: string | null; // Name of upstream branch
    aheadCount?: number; // Commits ahead of upstream
    behindCount?: number; // Commits behind upstream
    stashCount?: number; // Number of stash entries
}
