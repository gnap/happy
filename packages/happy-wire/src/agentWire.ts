import * as z from 'zod';

/**
 * Happy Harness Agent API message contract.
 *
 * This is the TypeScript/Zod counterpart of the official iOS client's
 * `MessageSchema` / `AgentWire` message model. It is intentionally used only
 * for Happy Harness (`happy-agent`) sessions and their subagents; legacy
 * session envelopes keep their existing `sessionProtocol` schema.
 *
 * Rules mirrored from upstream:
 * - unknown presentation types are valid and rendered as plain tool calls;
 * - unknown block types are invalid;
 * - `arguments` / `result` are opaque JSON (old Cloud history kept strings);
 * - `elevated` and `review` are a pair, though a legacy review without
 *   `elevated` is valid (elevation unknown);
 * - optional fields sent as `null` are treated as absent;
 * - a user's `mode` is required but may be `null` for history stored before
 *   modes were kept.
 */

export const AGENT_WIRE_ROLES = ['user', 'agent', 'system', 'service'] as const;
export const agentWireRoleSchema = z.enum(AGENT_WIRE_ROLES);
export type AgentWireRole = z.infer<typeof agentWireRoleSchema>;

export const agentWirePermissionModeSchema = z.enum([
    'read_only', 'workspace_write', 'auto', 'full_access',
]);
export type AgentWirePermissionMode = z.infer<typeof agentWirePermissionModeSchema>;

export const agentWireModeSchema = z.object({
    providerId: z.string(),
    modelId: z.string(),
    effort: z.string(),
    serviceTier: z.string().nullable(),
    permissionMode: agentWirePermissionModeSchema,
}).passthrough();
export type AgentWireMode = z.infer<typeof agentWireModeSchema>;

export const AGENT_WIRE_KNOWN_PRESENTATION_TYPES = [
    'exploration',
    'exec_command',
    'background_terminal_interaction',
    'file_diff',
    'search',
    'agent_spawn',
    'media',
    'gen_ui',
    'artifact',
    'page',
    'user_input',
] as const;
export type AgentWireKnownPresentationType = typeof AGENT_WIRE_KNOWN_PRESENTATION_TYPES[number];

// ---- Tool presentations -------------------------------------------------

const agentWireExplorationOperationSchema = z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('list'), target: z.string() }).passthrough(),
    z.object({ kind: z.literal('read'), name: z.string() }).passthrough(),
    z.object({
        kind: z.literal('search'),
        command: z.string(),
        path: z.string().nullish(),
        query: z.string().nullish(),
    }).passthrough(),
]);

const agentWireExplorationPresentationSchema = z.object({
    type: z.literal('exploration'),
    operations: z.array(agentWireExplorationOperationSchema),
}).passthrough();

const agentWireExecCommandPresentationSchema = z.object({
    type: z.literal('exec_command'),
    command: z.string(),
    output: z.string().nullish(),
    terminalId: z.string().nullish(),
}).passthrough();

const agentWireBackgroundTerminalPresentationSchema = z.object({
    type: z.literal('background_terminal_interaction'),
    command: z.string(),
    input: z.string(),
    terminalId: z.string(),
}).passthrough();

const agentWireFileDiffLineSchema = z.object({
    kind: z.enum(['context', 'add', 'delete']),
    text: z.string(),
}).passthrough();

const agentWireFileDiffHunkSchema = z.object({
    newStart: z.number().int(),
    oldStart: z.number().int(),
    lines: z.array(agentWireFileDiffLineSchema),
}).passthrough();

const agentWireFileDiffFileSchema = z.object({
    added: z.number().int(),
    deleted: z.number().int(),
    kind: z.enum(['add', 'delete', 'update']),
    path: z.string(),
    language: z.string().nullish(),
    omittedLines: z.number().int().nullish(),
    hunks: z.array(agentWireFileDiffHunkSchema),
}).passthrough();

const agentWireFileDiffPresentationSchema = z.object({
    type: z.literal('file_diff'),
    files: z.array(agentWireFileDiffFileSchema),
    omittedFiles: z.number().int().nullish(),
}).passthrough();

const agentWireSearchPresentationSchema = z.object({
    type: z.literal('search'),
    query: z.string(),
    target: z.enum(['web', 'x']),
    sources: z.array(z.object({
        title: z.string(),
        url: z.string(),
    }).passthrough()).nullish(),
}).passthrough();

const agentWireAgentSpawnPresentationSchema = z.object({
    type: z.literal('agent_spawn'),
    model: z.object({
        modelId: z.string(),
        providerId: z.string(),
        name: z.string(),
    }).passthrough().nullish(),
    agentId: z.string().nullish(),
    background: z.boolean().nullish(),
}).passthrough();

const agentWireMediaItemSchema = z.object({
    kind: z.string(),
    id: z.string().nullish(),
    name: z.string(),
    mimeType: z.string(),
    size: z.number().int(),
    width: z.number().int().nullish(),
    height: z.number().int().nullish(),
    thumbhash: z.string().nullish(),
    durationMs: z.number().int().nullish(),
    scale: z.number().nullish(),
    source: z.object({
        path: z.string(),
        absolutePath: z.string(),
    }).passthrough().nullish(),
}).passthrough().superRefine((item, ctx) => {
    if (item.kind !== 'image') return;
    if (typeof item.width !== 'number') {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['width'], message: 'is missing' });
    }
    if (typeof item.height !== 'number') {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['height'], message: 'is missing' });
    }
    if (typeof item.thumbhash !== 'string') {
        ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['thumbhash'], message: 'is missing' });
    }
});

const agentWireMediaLayoutSchema = z.object({
    type: z.string(),
    columns: z.number().int().optional(),
    root: z.array(z.unknown()).optional(),
}).passthrough().superRefine((layout, ctx) => {
    if (layout.type === 'columns' && layout.columns !== 1 && layout.columns !== 2) {
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['columns'],
            message: 'is not 1 or 2',
        });
    }
    if (layout.type === 'tree' && !Array.isArray(layout.root)) {
        ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: ['root'],
            message: 'is not a list',
        });
    }
});

const agentWireMediaPresentationSchema = z.object({
    type: z.literal('media'),
    items: z.array(agentWireMediaItemSchema),
    layout: agentWireMediaLayoutSchema.nullish(),
}).passthrough();

const agentWireGenUiPresentationSchema = z.object({
    type: z.literal('gen_ui'),
    document: z.record(z.string(), z.unknown()),
}).passthrough();

const agentWireArtifactPresentationSchema = z.object({
    type: z.literal('artifact'),
    artifactId: z.string(),
    version: z.number().int(),
    artifactType: z.enum([
        'markdown', 'html', 'image', 'image_series', 'video', 'document', 'gen_ui',
    ]),
    title: z.string(),
    shows: z.string().nullish(),
}).passthrough();

const agentWirePagePresentationSchema = z.object({
    type: z.literal('page'),
    url: z.string(),
    title: z.string(),
    display: z.enum(['inline_compact', 'inline_expanded', 'side']).nullable(),
}).passthrough();

const agentWireUserInputQuestionSchema = z.object({
    id: z.string(),
    header: z.string(),
    question: z.string(),
    multiSelect: z.boolean(),
    options: z.array(z.object({
        label: z.string(),
        description: z.string(),
    }).passthrough()),
}).passthrough();

const agentWireUserInputPresentationSchema = z.object({
    type: z.literal('user_input'),
    questions: z.array(agentWireUserInputQuestionSchema),
    answers: z.record(z.string(), z.array(z.string())),
}).passthrough();

const knownAgentWirePresentationSchema = z.discriminatedUnion('type', [
    agentWireExplorationPresentationSchema,
    agentWireExecCommandPresentationSchema,
    agentWireBackgroundTerminalPresentationSchema,
    agentWireFileDiffPresentationSchema,
    agentWireSearchPresentationSchema,
    agentWireAgentSpawnPresentationSchema,
    agentWireMediaPresentationSchema,
    agentWireGenUiPresentationSchema,
    agentWireArtifactPresentationSchema,
    agentWirePagePresentationSchema,
    agentWireUserInputPresentationSchema,
]);

const knownPresentationSchemas = new Map<string, z.ZodTypeAny>([
    ['exploration', agentWireExplorationPresentationSchema],
    ['exec_command', agentWireExecCommandPresentationSchema],
    ['background_terminal_interaction', agentWireBackgroundTerminalPresentationSchema],
    ['file_diff', agentWireFileDiffPresentationSchema],
    ['search', agentWireSearchPresentationSchema],
    ['agent_spawn', agentWireAgentSpawnPresentationSchema],
    ['media', agentWireMediaPresentationSchema],
    ['gen_ui', agentWireGenUiPresentationSchema],
    ['artifact', agentWireArtifactPresentationSchema],
    ['page', agentWirePagePresentationSchema],
    ['user_input', agentWireUserInputPresentationSchema],
]);

export type AgentWireKnownPresentation = z.infer<typeof knownAgentWirePresentationSchema>;
export type AgentWirePresentation =
    | AgentWireKnownPresentation
    | { type: string; [key: string]: unknown };

// A newer server may send a presentation type this client does not know. The
// message stays valid; the reader drops the presentation and draws the plain
// tool call. A known type with a bad shape still fails, with the nested field
// path preserved so the schema reports where it broke.
export const agentWirePresentationSchema = z.object({
    type: z.string(),
}).passthrough().superRefine((value, ctx) => {
    const schema = knownPresentationSchemas.get(value.type);
    if (!schema) return;
    const parsed = schema.safeParse(value);
    if (parsed.success) return;
    for (const issue of parsed.error.issues) {
        ctx.addIssue({
            ...issue,
            path: issue.path,
        } as z.ZodIssue);
    }
}) as unknown as z.ZodType<AgentWirePresentation, z.ZodTypeDef, unknown>;

// ---- Tool call & review -------------------------------------------------

const agentWireReviewAllowedSchema = z.object({
    outcome: z.enum(['allowed', 'denied']),
    reason: z.string(),
    risk: z.enum(['low', 'medium', 'high', 'critical']),
    userAuthorization: z.enum(['unknown', 'low', 'medium', 'high']),
}).passthrough();

const agentWireReviewUnprovenSchema = z.object({
    outcome: z.literal('unproven'),
    kind: z.enum(['timed_out', 'unavailable']),
    reason: z.string(),
}).passthrough();

export const agentWireReviewSchema = z.union([
    agentWireReviewAllowedSchema,
    agentWireReviewUnprovenSchema,
]);
export type AgentWireReview = z.infer<typeof agentWireReviewSchema>;

const agentWireToolCallBlockSchema = z.object({
    type: z.literal('tool_call'),
    id: z.string(),
    name: z.string(),
    status: z.enum(['running', 'completed', 'failed']),
    arguments: z.unknown().optional(),
    result: z.unknown().optional(),
    presentation: agentWirePresentationSchema.nullish(),
    elevated: z.boolean().nullish(),
    review: agentWireReviewSchema.nullish(),
}).passthrough();
export type AgentWireToolCallBlock = z.infer<typeof agentWireToolCallBlockSchema>;

// ---- Content blocks -----------------------------------------------------

const agentWireTextBlockSchema = z.object({
    type: z.literal('text'),
    text: z.string(),
}).passthrough();

const agentWireReasoningBlockSchema = z.object({
    type: z.literal('reasoning'),
    text: z.string(),
}).passthrough();

const agentWireImageBlockSchema = z.object({
    type: z.literal('image'),
    mimeType: z.string(),
    data: z.string().nullish(),
}).passthrough();

const agentWireFileBlockSchema = z.object({
    type: z.literal('file'),
    attachment: z.string(),
    name: z.string(),
    mimeType: z.string().nullish(),
    kind: z.string().nullish(),
    thumbhash: z.string().nullish(),
    size: z.number().int().nullish(),
    width: z.number().int().nullish(),
    height: z.number().int().nullish(),
    durationMs: z.number().int().nullish(),
    scale: z.number().nullish(),
}).passthrough();

const agentWireToolCallRequestBlockSchema = z.object({
    type: z.literal('tool_call_request'),
    name: z.string(),
    arguments: z.record(z.string(), z.unknown()).nullish(),
}).passthrough();

const agentWireConfigurationBlockSchema = z.object({
    type: z.literal('configuration'),
    before: agentWireModeSchema.nullable(),
    after: agentWireModeSchema,
    beforeMessageId: z.string().nullable(),
}).passthrough();

const agentWireCompactionBlockSchema = z.object({
    type: z.literal('compaction'),
    trigger: z.enum(['manual', 'automatic']),
    tokensBefore: z.number().int().nullable(),
    tokensAfter: z.number().int().nullable(),
    failureReason: z.string().nullable(),
    startedAt: z.number().int(),
    completedAt: z.number().int().nullable(),
    status: z.enum(['running', 'completed', 'failed']),
}).passthrough();

// Retired blocks remain opaque history in the official schema.
const agentWireLegacyUiBlockSchema = z.object({ type: z.literal('ui') }).passthrough();
const agentWireLegacyActionBlockSchema = z.object({ type: z.literal('action') }).passthrough();
const agentWireLegacyQuickRepliesBlockSchema = z.object({ type: z.literal('quick_replies') }).passthrough();

const agentWireBlockUnionSchema = z.discriminatedUnion('type', [
    agentWireTextBlockSchema,
    agentWireReasoningBlockSchema,
    agentWireImageBlockSchema,
    agentWireFileBlockSchema,
    agentWireToolCallRequestBlockSchema,
    agentWireToolCallBlockSchema,
    agentWireConfigurationBlockSchema,
    agentWireCompactionBlockSchema,
    agentWireLegacyUiBlockSchema,
    agentWireLegacyActionBlockSchema,
    agentWireLegacyQuickRepliesBlockSchema,
]);

export const agentWireBlockSchema = agentWireBlockUnionSchema.superRefine((block, ctx) => {
    if (block.type === 'tool_call') {
        if (block.elevated !== null && block.elevated !== undefined && (block.review === null || block.review === undefined)) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ['elevated'],
                message: 'comes without review',
            });
        }
    }
    if (block.type === 'compaction') {
        if (block.tokensAfter !== null && block.status !== 'completed') {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ['tokensAfter'],
                message: `is not null while ${block.status}`,
            });
        }
        if (block.failureReason !== null && block.status !== 'failed') {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ['failureReason'],
                message: `is not null while ${block.status}`,
            });
        }
        if (block.completedAt !== null && block.status === 'running') {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ['completedAt'],
                message: 'is not null while running',
            });
        }
        if (block.status === 'failed' && block.failureReason === null) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ['failureReason'],
                message: 'is null on a failed compaction',
            });
        }
        if (block.status !== 'running' && block.completedAt === null) {
            ctx.addIssue({
                code: z.ZodIssueCode.custom,
                path: ['completedAt'],
                message: 'is null once settled',
            });
        }
    }
});
export type AgentWireBlock = z.infer<typeof agentWireBlockSchema>;

// ---- Messages -----------------------------------------------------------

export const agentWireMetadataSchema = z.object({
    providerId: z.string().nullish(),
    modelId: z.string().nullish(),
    senderAgentId: z.string().nullish(),
    senderAgentExplanation: z.string().nullish(),
    userId: z.string().nullish(),
}).passthrough();
export type AgentWireMetadata = z.infer<typeof agentWireMetadataSchema>;

const objectRecord = z.record(z.string(), z.unknown());

export interface AgentWireMessage {
    id: string;
    role: AgentWireRole;
    createdAt: number;
    metadata: AgentWireMetadata;
    content: AgentWireBlock[];
    status?: 'pending' | 'accepted';
    delivery?: 'queue' | 'steer';
    mode?: AgentWireMode | null;
    runId?: string | null;
    profile?: string | null;
    clientMetadata?: Record<string, unknown> | null;
    error?: Record<string, unknown> | null;
    failure?: Record<string, unknown> | null;
    notice?: Record<string, unknown> | null;
    [key: string]: unknown;
}

export const agentWireMessageSchema = z.object({
    id: z.string(),
    role: agentWireRoleSchema,
    createdAt: z.number().int(),
    metadata: agentWireMetadataSchema,
    content: z.array(agentWireBlockSchema),
    // Field presence/requiredness depends on role and is checked below, so
    // each role's issues land on the field path the official schema reports.
    status: z.enum(['pending', 'accepted']).optional(),
    delivery: z.enum(['queue', 'steer']).optional(),
    mode: agentWireModeSchema.nullable().optional(),
    runId: z.string().nullable().optional(),
    profile: z.string().nullable().optional(),
    clientMetadata: objectRecord.nullish(),
    error: objectRecord.nullish(),
    failure: objectRecord.nullish(),
    notice: objectRecord.nullish(),
}).passthrough().superRefine((message, ctx) => {
    if (message.role === 'user') {
        if (message.status === undefined) {
            ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['status'], message: 'is missing' });
        }
        if (message.delivery === undefined) {
            ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['delivery'], message: 'is missing' });
        }
        if (message.mode === undefined) {
            ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['mode'], message: 'is missing' });
        }
        if (message.runId === undefined) {
            ctx.addIssue({ code: z.ZodIssueCode.custom, path: ['runId'], message: 'is missing' });
        }
    }
}) as unknown as z.ZodType<AgentWireMessage, z.ZodTypeDef, unknown>;

// ---- Agent API entities ------------------------------------------------

export const agentWireAgentUnreadSchema = z.object({
    reason: z.string().nullish(),
    since: z.number().nullish(),
}).passthrough();
export type AgentWireAgentUnread = z.infer<typeof agentWireAgentUnreadSchema>;

export const agentWireAgentWaitSchema = z.object({
    startedAt: z.number(),
    dueAt: z.number(),
}).passthrough();
export type AgentWireAgentWait = z.infer<typeof agentWireAgentWaitSchema>;

export const agentWireAgentRetryingSchema = z.object({
    attempt: z.number().int(),
    maxAttempts: z.number().int(),
    kind: z.string(),
    vendorName: z.string(),
}).passthrough();
export type AgentWireAgentRetrying = z.infer<typeof agentWireAgentRetryingSchema>;

export const agentWireAgentStatusLineSchema = z.object({
    text: z.string(),
    updatedAt: z.number(),
}).passthrough();
export type AgentWireAgentStatusLine = z.infer<typeof agentWireAgentStatusLineSchema>;

export const agentWireAgentSubagentsSchema = z.object({
    total: z.number().int().nullish(),
    running: z.number().int().nullish(),
}).passthrough();
export type AgentWireAgentSubagents = z.infer<typeof agentWireAgentSubagentsSchema>;

export interface AgentWireAgent {
    id: string;
    workspaceId: string;
    parentAgentId?: string | null;
    title?: string | null;
    status: string;
    wait?: AgentWireAgentWait | null;
    subtasks?: AgentWireAgent[] | null;
    pendingQuestionId?: string | null;
    unread?: AgentWireAgentUnread | null;
    canSendMessages?: boolean | null;
    archivedAt?: number | null;
    version?: string | null;
    retrying?: AgentWireAgentRetrying | null;
    subagents?: AgentWireAgentSubagents | null;
    statusLine?: AgentWireAgentStatusLine | null;
    lastActivityAt?: number | null;
    updatedAt?: number | null;
    [key: string]: unknown;
}

export const agentWireAgentSchema = z.lazy(() => z.object({
    id: z.string(),
    workspaceId: z.string(),
    parentAgentId: z.string().nullish(),
    title: z.string().nullish(),
    status: z.string(),
    wait: agentWireAgentWaitSchema.nullish(),
    subtasks: z.array(agentWireAgentSchema).nullish(),
    pendingQuestionId: z.string().nullish(),
    unread: agentWireAgentUnreadSchema.nullish(),
    canSendMessages: z.boolean().nullish(),
    archivedAt: z.number().nullish(),
    version: z.string().nullish(),
    retrying: agentWireAgentRetryingSchema.nullish(),
    subagents: agentWireAgentSubagentsSchema.nullish(),
    statusLine: agentWireAgentStatusLineSchema.nullish(),
    lastActivityAt: z.number().nullish(),
    updatedAt: z.number().nullish(),
}).passthrough()) as unknown as z.ZodType<AgentWireAgent, z.ZodTypeDef, unknown>;

export const agentWireContextUsageSchema = z.object({
    approximate: z.boolean(),
    contextTokens: z.number(),
    contextWindow: z.number().nullable(),
    modelId: z.string().nullable(),
    providerId: z.string(),
}).passthrough();
export type AgentWireContextUsage = z.infer<typeof agentWireContextUsageSchema>;

export const agentWireSlashCommandSchema = z.object({
    name: z.string(),
    hasArguments: z.boolean(),
    description: z.string(),
    kind: z.string().nullish(),
    image: z.object({ thumbhash: z.string() }).passthrough().nullish(),
}).passthrough();
export type AgentWireSlashCommand = z.infer<typeof agentWireSlashCommandSchema>;

export const agentWireToolCallRequestSchema = z.object({
    name: z.string(),
    arguments: z.record(z.string(), z.string()),
}).passthrough();
export type AgentWireToolCallRequest = z.infer<typeof agentWireToolCallRequestSchema>;

export interface AgentWireRun {
    id: string;
    status: string;
    startedAt?: number | null;
    endedAt?: number | null;
    reason?: string | null;
    kind?: string | null;
    messages?: AgentWireMessage[] | null;
    [key: string]: unknown;
}

export const agentWireRunSchema = z.object({
    id: z.string(),
    status: z.string(),
    startedAt: z.number().nullish(),
    endedAt: z.number().nullish(),
    reason: z.string().nullish(),
    kind: z.string().nullish(),
    messages: z.array(agentWireMessageSchema).nullish(),
}).passthrough() as unknown as z.ZodType<AgentWireRun, z.ZodTypeDef, unknown>;

export const agentWireQuestionOptionSchema = z.object({
    label: z.string(),
    description: z.string().nullish(),
}).passthrough();

export const agentWireQuestionPromptSchema = z.object({
    id: z.string(),
    header: z.string().nullish(),
    question: z.string(),
    multiSelect: z.boolean().nullish(),
    options: z.array(agentWireQuestionOptionSchema).nullish(),
}).passthrough();

export const agentWireQuestionPermissionSchema = z.object({
    toolName: z.string(),
    input: z.unknown().optional(),
}).passthrough();

export const agentWireQuestionSchema = z.object({
    id: z.string(),
    agentId: z.string().nullish(),
    runId: z.string().nullish(),
    status: z.string(),
    questions: z.array(agentWireQuestionPromptSchema),
    answers: z.record(z.string(), z.array(z.string())).nullish(),
    /** Shared Markdown background the agent gave for the questions, when it gave one. */
    context: z.string().nullish(),
    /** When the agent proceeds on its own; null waits indefinitely. */
    autoResolveAt: z.number().nullish(),
    createdAt: z.number().nullish(),
    answeredAt: z.number().nullish(),
    version: z.string().nullish(),
    /** Tool-approval questions carry the tool identity alongside the choice prompts. */
    permission: agentWireQuestionPermissionSchema.nullish(),
}).passthrough();
export type AgentWireQuestion = z.infer<typeof agentWireQuestionSchema>;

export const agentWireMessagesResponseSchema = z.object({
    runs: z.array(agentWireRunSchema),
    hasMore: z.boolean(),
    cursor: z.string().nullish(),
}).passthrough();
export type AgentWireMessagesResponse = z.infer<typeof agentWireMessagesResponseSchema>;

/** Payload for POST /v0/agents/:id/question. Answers are keyed by prompt id. */
export const agentWireQuestionAnswerSchema = z.object({
    questionId: z.string(),
    answers: z.record(z.string(), z.array(z.string())),
}).passthrough();

/** GET /v0/agents/:id/question — the open question, or null. */
export const agentWirePendingQuestionResponseSchema = z.object({
    question: agentWireQuestionSchema.nullable(),
}).passthrough();

/** POST /v0/agents/:id/question/:questionId/answer */
export const agentWireAnswerQuestionRequestSchema = z.object({
    answers: z.record(z.string(), z.array(z.string())),
}).passthrough();
export type AgentWireQuestionAnswer = z.infer<typeof agentWireQuestionAnswerSchema>;

const draftModeFields = {
    providerId: z.string(),
    modelId: z.string(),
    effort: z.string(),
    serviceTier: z.string().nullable(),
    permissionMode: agentWirePermissionModeSchema,
};

export const agentWireDraftValueSchema = z.object({
    text: z.string(),
    ...draftModeFields,
}).passthrough();
export type AgentWireDraftValue = z.infer<typeof agentWireDraftValueSchema>;

export const agentWireDraftSchema = z.object({
    value: agentWireDraftValueSchema.nullish(),
    updatedAt: z.number().nullish(),
}).passthrough();
export type AgentWireDraft = z.infer<typeof agentWireDraftSchema>;

export const agentWireDraftResponseSchema = z.object({
    draft: agentWireDraftSchema,
}).passthrough();
export type AgentWireDraftResponse = z.infer<typeof agentWireDraftResponseSchema>;

export const agentWireModeResponseSchema = z.object({
    mode: agentWireModeSchema.nullable(),
}).passthrough();
export type AgentWireModeResponse = z.infer<typeof agentWireModeResponseSchema>;

export const agentWireSendResponseSchema = z.object({
    message: agentWireMessageSchema.optional(),
    cursor: z.string().nullish(),
}).passthrough();
export type AgentWireSendResponse = z.infer<typeof agentWireSendResponseSchema>;

export const agentWireBootstrapSchema = z.object({
    agent: agentWireAgentSchema,
    mode: agentWireModeSchema.nullish(),
    draft: agentWireDraftSchema.nullish(),
    pending: z.array(agentWireMessageSchema).nullish(),
    cursor: z.string().nullish(),
    subagents: z.array(agentWireAgentSchema).nullish(),
    context: agentWireContextUsageSchema.nullish(),
    slashCommands: z.array(agentWireSlashCommandSchema).nullish(),
    /** Pending questions attached to this agent at snapshot time (additive extension). */
    questions: z.array(agentWireQuestionSchema).nullish(),
}).passthrough();
export type AgentWireBootstrap = z.infer<typeof agentWireBootstrapSchema>;

export const agentWireHealthCapabilitiesSchema = z.object({
    sidebarProposals: z.boolean().optional(),
    sidebarAttachments: z.boolean().optional(),
    userEnvironment: z.boolean().optional(),
    plugins: z.boolean().optional(),
    pipelines: z.boolean().optional(),
    features: z.boolean().optional(),
    artifactSecretActions: z.boolean().optional(),
    artifactActionResults: z.boolean().optional(),
    collaborativeArtifacts: z.boolean().optional(),
    artifactImages: z.boolean().optional(),
    hostSystemMonitor: z.boolean().optional(),
    messagePartials: z.boolean().optional(),
}).passthrough();

export const agentWireHealthSchema = z.object({
    ready: z.boolean(),
    capabilities: agentWireHealthCapabilitiesSchema.nullish(),
}).passthrough();
export type AgentWireHealth = z.infer<typeof agentWireHealthSchema>;

// ---- Agent API event stream -------------------------------------------

const agentWireMessageChangePayloadSchema = z.object({
    agentId: z.string().optional(),
    runId: z.string().nullish(),
    seq: z.number().int().optional(),
    message: agentWireMessageSchema,
}).passthrough();

export const agentWireMessageDeltaSchema = z.object({
    agentId: z.string().optional(),
    runId: z.string().nullish(),
    messageId: z.string(),
    blockIndex: z.number().int(),
    offset: z.number().int(),
    append: z.string(),
    seq: z.number().int().optional(),
    firstSeq: z.number().int().optional(),
}).passthrough();
export type AgentWireMessageDelta = z.infer<typeof agentWireMessageDeltaSchema>;

export const agentWireKnownEventSchema = z.discriminatedUnion('type', [
    z.object({ type: z.literal('config.updated'), cursor: z.string().nullish(), payload: z.object({}).passthrough() }).passthrough(),
    z.object({ type: z.literal('process.started'), cursor: z.string().nullish(), payload: z.object({ process: z.record(z.string(), z.unknown()), mutationId: z.string().optional() }).passthrough() }).passthrough(),
    z.object({ type: z.literal('process.updated'), cursor: z.string().nullish(), payload: z.object({ processId: z.string(), previousVersion: z.string(), version: z.string(), changes: z.record(z.string(), z.unknown()), mutationId: z.string().optional() }).passthrough() }).passthrough(),
    z.object({ type: z.literal('process.exited'), cursor: z.string().nullish(), payload: z.object({ processId: z.string(), previousVersion: z.string(), version: z.string(), changes: z.record(z.string(), z.unknown()), mutationId: z.string().optional() }).passthrough() }).passthrough(),
    z.object({ type: z.literal('message.created'), cursor: z.string().nullish(), payload: agentWireMessageChangePayloadSchema }).passthrough(),
    z.object({ type: z.literal('message.updated'), cursor: z.string().nullish(), payload: agentWireMessageChangePayloadSchema }).passthrough(),
    z.object({ type: z.literal('message.partial'), cursor: z.string().nullish(), payload: agentWireMessageChangePayloadSchema }).passthrough(),
    z.object({ type: z.literal('message.delta'), cursor: z.string().nullish(), payload: agentWireMessageDeltaSchema }).passthrough(),
    z.object({ type: z.literal('message.deleted'), cursor: z.string().nullish(), payload: z.object({ messageId: z.string() }).passthrough() }).passthrough(),
    z.object({ type: z.literal('run.started'), cursor: z.string().nullish(), payload: z.object({
        agentId: z.string().optional(),
        run: agentWireRunSchema,
        acceptedMessageIds: z.array(z.string()).nullish(),
    }).passthrough() }).passthrough(),
    z.object({ type: z.literal('run.boundary'), cursor: z.string().nullish(), payload: z.object({
        agentId: z.string().optional(),
        startedRun: agentWireRunSchema,
        finishedRun: agentWireRunSchema.nullish(),
        acceptedMessageIds: z.array(z.string()).nullish(),
    }).passthrough() }).passthrough(),
    z.object({ type: z.literal('run.finished'), cursor: z.string().nullish(), payload: z.object({
        agentId: z.string().optional(),
        run: agentWireRunSchema,
    }).passthrough() }).passthrough(),
    z.object({ type: z.literal('agent.created'), cursor: z.string().nullish(), payload: z.object({
        agent: agentWireAgentSchema,
    }).passthrough() }).passthrough(),
    z.object({ type: z.literal('agent.updated'), cursor: z.string().nullish(), payload: z.object({
        agentId: z.string().optional(),
        changes: z.record(z.string(), z.unknown()),
    }).passthrough() }).passthrough(),
    z.object({ type: z.literal('agent.context.updated'), cursor: z.string().nullish(), payload: z.object({
        agentId: z.string().optional(),
        context: agentWireContextUsageSchema.nullable(),
    }).passthrough() }).passthrough(),
    z.object({ type: z.literal('agent.draft.updated'), cursor: z.string().nullish(), payload: z.object({
        agentId: z.string().optional(),
        draft: agentWireDraftSchema.nullable(),
    }).passthrough() }).passthrough(),
    z.object({ type: z.literal('agent.slash_commands.updated'), cursor: z.string().nullish(), payload: z.object({
        slashCommands: z.array(agentWireSlashCommandSchema),
    }).passthrough() }).passthrough(),
    z.object({ type: z.literal('question.created'), cursor: z.string().nullish(), payload: z.object({
        question: agentWireQuestionSchema,
    }).passthrough() }).passthrough(),
    z.object({ type: z.literal('question.updated'), cursor: z.string().nullish(), payload: z.object({
        questionId: z.string(),
        changes: z.object({
            status: z.string().optional(),
            answers: z.record(z.string(), z.array(z.string())).nullable().optional(),
        }).passthrough(),
    }).passthrough() }).passthrough(),
]);
export type AgentWireKnownEvent = z.infer<typeof agentWireKnownEventSchema>;

export const agentWireEventEnvelopeSchema = z.object({
    type: z.string(),
    cursor: z.string().nullish(),
    payload: z.unknown(),
}).passthrough();
export type AgentWireEventEnvelope = z.infer<typeof agentWireEventEnvelopeSchema>;

/** Parse a known event; unknown future types return null so clients can ignore them. */
export function parseAgentWireKnownEvent(value: unknown): AgentWireKnownEvent | null {
    const parsed = agentWireKnownEventSchema.safeParse(value);
    return parsed.success ? parsed.data : null;
}
