import { createId, isCuid } from '@paralleldrive/cuid2';
import * as z from 'zod';

export const sessionRoleSchema = z.enum(['user', 'agent']);
export type SessionRole = z.infer<typeof sessionRoleSchema>;

export const sessionTextEventSchema = z.object({
  t: z.literal('text'),
  text: z.string(),
  thinking: z.boolean().optional(),
  /**
   * One streamed block's update channel. Chunks with the same `stream` accumulate into one
   * assistant row; `reset` replaces what that stream showed so far (a provider retry can rewind
   * tentative text without erasing earlier committed blocks).
   */
  stream: z.string().min(1).optional(),
  reset: z.boolean().optional(),
});

/** Optional structured failure details beside a service `Error:` message (Happy Harness today). */
export const sessionServiceFailureSchema = z.object({
  kind: z.string().optional(),
  retryable: z.boolean().optional(),
  providerId: z.string().optional(),
  modelId: z.string().optional(),
}).partial().passthrough();

export const sessionServiceMessageEventSchema = z.object({
  t: z.literal('service'),
  text: z.string(),
  failure: sessionServiceFailureSchema.optional(),
});

export const sessionToolCallStartEventSchema = z.object({
  t: z.literal('tool-call-start'),
  call: z.string(),
  name: z.string(),
  title: z.string(),
  description: z.string(),
  args: z.record(z.string(), z.unknown()),
});

export const sessionToolCallEndEventSchema = z.object({
  t: z.literal('tool-call-end'),
  call: z.string(),
  /** Optional tool execution result; passed through as-is from the provider. */
  result: z.unknown().optional(),
  /**
   * Producers that need a string-only reader JSON-encode a structured result and
   * set this. Readers that understand the marker parse it back; string results
   * are left as-is without the marker.
   */
  resultEncoding: z.literal('json').optional(),
});

export const sessionFileEventSchema = z.object({
  t: z.literal('file'),
  ref: z.string(),
  name: z.string(),
  size: z.number(),
  mimeType: z.string().optional(),
  image: z
    .object({
      width: z.number(),
      height: z.number(),
      thumbhash: z.string(),
    })
    .optional(),
});

export const sessionTurnStartEventSchema = z.object({
  t: z.literal('turn-start'),
  /**
   * The canonical user-message id this turn started from. A prompt accepted while another turn
   * was running is queued until its own turn starts; this is what tells a reader which queued
   * prompt became the turn's opener.
   */
  prompt: z.string().min(1).optional(),
  /**
   * Why this turn began when no user typed it: `tool` for a synthetic tool round, `cron` for an
   * auto-continuation, `background-task` for a task-completion wake-up, `peer` for another
   * session's message, `meta` for an internal prompt. A reader draws the turn separately but
   * marks it with the origin's icon; absent means an ordinary user turn.
   */
  origin: z.string().min(1).optional(),
});

export const sessionStartEventSchema = z.object({
  t: z.literal('start'),
  title: z.string().optional(),
});

export const sessionTurnEndStatusSchema = z.enum(['completed', 'failed', 'cancelled']);
export type SessionTurnEndStatus = z.infer<typeof sessionTurnEndStatusSchema>;

/**
 * Why a turn ended, in the vocabulary the App draws. `status` says whether it succeeded;
 * `reason` says whether it completed, was steered, stopped, or failed, which is what the
 * turn's footer and icon need.
 */
export const sessionTurnEndReasonSchema = z.enum(['completed', 'steering', 'aborted', 'error', 'compaction']);
export type SessionTurnEndReason = z.infer<typeof sessionTurnEndReasonSchema>;

/** Per-turn usage payload attached to turn-end envelopes (Claude + Cursor). */
export const sessionTurnEndUsageSchema = z.object({
    input_tokens: z.number().int().nonnegative().optional(),
    output_tokens: z.number().int().nonnegative().optional(),
    cache_read_input_tokens: z.number().int().nonnegative().optional(),
    cache_creation_input_tokens: z.number().int().nonnegative().optional(),
    context_size: z.number().int().nonnegative().optional(),
    context_window_tokens: z.number().int().nonnegative().optional(),
    /**
     * The provider's model-usage key this turn was accounted under. This is the
     * configured/provider code (`glm-5.3-mb`), while `model` is the display name
     * the assistant stream echoed (`GLM-5.3`). Compare this with the SDK init
     * model: the two codes agree when the session did not actually switch.
     */
    model_key: z.string().optional(),
    model: z.string().optional(),
}).passthrough();
export type SessionTurnEndUsage = z.infer<typeof sessionTurnEndUsageSchema>;

/**
 * Usage of a single API call, carried on the envelope that call produced.
 *
 * The App draws the context gauge from this while a turn is running; turn-end then replaces it
 * with the authoritative rollup. Same fields as the turn-end payload because both answer the
 * same question at different moments.
 */
export const sessionInferenceUsageSchema = sessionTurnEndUsageSchema;
export type SessionInferenceUsage = SessionTurnEndUsage;

/** /context snapshot (from backgroundContextFetcher) carried in turn-end. */
export const sessionTurnEndContextUsageSchema = z.object({
    currentTokens: z.number().int().nonnegative(),
    maxTokens: z.number().int().nonnegative(),
    pct: z.number().int().nonnegative(),
    model: z.string().optional(),
    breakdown: z.object({
        systemPrompt: z.number().int().nonnegative(),
        systemTools: z.number().int().nonnegative(),
        customAgents: z.number().int().nonnegative(),
        skills: z.number().int().nonnegative(),
        messages: z.number().int().nonnegative(),
        freeSpace: z.number().int().nonnegative(),
    }).optional(),
    fetchedAt: z.number().optional(),
}).optional();

export const sessionTurnEndEventSchema = z.object({
  t: z.literal('turn-end'),
  status: sessionTurnEndStatusSchema,
  reason: sessionTurnEndReasonSchema.optional(),
  usage: sessionTurnEndUsageSchema.optional(),
  contextUsage: sessionTurnEndContextUsageSchema,
  costUsd: z.number().optional(),
  durationMs: z.number().int().nonnegative().optional(),
});

export const sessionStopEventSchema = z.object({
  t: z.literal('stop'),
});
/** How a prompt accepted by the running agent was consumed. */
export const sessionPromptStateSchema = z.enum(['queued', 'steered', 'started']);
export type SessionPromptState = z.infer<typeof sessionPromptStateSchema>;

/**
 * A lightweight status update for a prompt already on the wire.
 *
 * It does not repeat the user's text: the App already has the canonical message (and the
 * server has its localId). Sending the text again created a second user row on other devices
 * and made the UI depend on matching copies by text. This names the prompt and says what the
 * harness did with it.
 */
export const sessionPromptStateEventSchema = z.object({
  t: z.literal('prompt-state'),
  prompt: z.string().min(1),
  state: sessionPromptStateSchema,
});

/** Permission result event — embeds permission decisions into the replayable message stream. */
export const sessionPermissionResultEventSchema = z.object({
  t: z.literal('permission-result'),
  call: z.string(),
  status: z.enum(['approved', 'denied', 'canceled']),
  decision: z.enum(['approved', 'approved_for_session', 'denied', 'abort']).optional(),
  mode: z.string().optional(),
  allowedTools: z.array(z.string()).optional(),
  reason: z.string().optional(),
  /** The tool's updated input from the permission response (e.g. AskUserQuestion answers). */
  updatedInput: z.unknown().optional(),
});

/**
 * Permission request event — the ask itself, embedded into the replayable message stream the
 * moment a tool call blocks on it. The result half was already an event; without this half the
 * request lived only in agentState, whose LAN mirror waits on a server ack — so during a server
 * outage a reader saw the question but never the pending request, and an answer to it degraded
 * into a plain message the CLI then held behind the very request it was answering.
 */
export const sessionPermissionRequestEventSchema = z.object({
  t: z.literal('permission-request'),
  call: z.string(),
  tool: z.string(),
  /** The tool's input as the agent received it — renders the request when the tool-call
   * envelope has not arrived yet. */
  input: z.unknown().optional(),
});

/** /goal condition status — emitted when a goal is armed (sentinel) and when it resolves. */
export const sessionGoalStatusEventSchema = z.object({
  t: z.literal('goal-status'),
  condition: z.string(),
  met: z.boolean(),
  sentinel: z.boolean().optional(),
  failed: z.boolean().optional(),
  reason: z.string().optional(),
  iterations: z.number().int().nonnegative().optional(),
  durationMs: z.number().int().nonnegative().optional(),
  tokens: z.number().int().nonnegative().optional(),
});

/**
 * A provider safeguard refused a request and the harness kept going.
 *
 * Claude Code writes these into the transcript as `system` records: `model_refusal_fallback`
 * names the refused model, the fallback model and the refusal category; an `informational`
 * record immediately before it says the response was stopped and retried once. The mapper used
 * to drop both, so the user only noticed the header's model changing, with no explanation.
 */
export const sessionSafeguardEventSchema = z.object({
  t: z.literal('safeguard'),
  /** `stopped`: the response above was halted and retried once. `fallback`: another model answers. */
  kind: z.enum(['stopped', 'fallback']),
  /** Provider model code that was refused, e.g. "claude-opus-5-5". */
  originalModel: z.string().optional(),
  /** Provider model code that answers instead (fallback only), e.g. "claude-opus-5". */
  fallbackModel: z.string().optional(),
  /** Provider refusal category, e.g. "frontier_llm". */
  category: z.string().optional(),
  /** Provider explanation of why the request was refused. */
  explanation: z.string().optional(),
  /** Whether the refusal covered the whole session or only the one message. */
  scope: z.enum(['session', 'message']).optional(),
  /** The provider's own notice text, kept verbatim. */
  detail: z.string().optional(),
});

/**
 * One durable execution-mode change a turn ran under, so the App can draw the
 * same configuration notices desktop projects from AgentWire configuration blocks.
 */
export const sessionConfigurationChangeSchema = z.object({
  field: z.enum(['model', 'effort', 'permissions', 'profile', 'provider', 'account', 'speed']),
  before: z.string().optional(),
  after: z.string().optional(),
});
export type SessionConfigurationChange = z.infer<typeof sessionConfigurationChangeSchema>;

export const sessionConfigurationEventSchema = z.object({
  t: z.literal('configuration'),
  changes: z.array(sessionConfigurationChangeSchema).min(1),
});
export type SessionConfigurationEvent = z.infer<typeof sessionConfigurationEventSchema>;

/**
 * One context-compaction attempt. A running row is updated in place by later statuses with the
 * same `compactionId`, so clients keep one activity line from start to outcome.
 */
export const sessionCompactionStatusSchema = z.enum(['running', 'completed', 'cancelled', 'failed']);
export type SessionCompactionStatus = z.infer<typeof sessionCompactionStatusSchema>;

export const sessionCompactionTriggerSchema = z.enum(['manual', 'automatic']);
export type SessionCompactionTrigger = z.infer<typeof sessionCompactionTriggerSchema>;

export const sessionCompactionEventSchema = z.object({
  t: z.literal('compaction'),
  compactionId: z.string().min(1),
  status: sessionCompactionStatusSchema,
  trigger: sessionCompactionTriggerSchema,
  tokensBefore: z.number().int().nonnegative().optional(),
  tokensAfter: z.number().int().nonnegative().optional(),
  failureReason: z.string().optional(),
  startedAt: z.number().int().nonnegative().optional(),
  completedAt: z.number().int().nonnegative().optional(),
});
export type SessionCompactionEvent = z.infer<typeof sessionCompactionEventSchema>;

export const sessionEventSchema = z.discriminatedUnion('t', [
  sessionTextEventSchema,
  sessionServiceMessageEventSchema,
  sessionToolCallStartEventSchema,
  sessionToolCallEndEventSchema,
  sessionFileEventSchema,
  sessionTurnStartEventSchema,
  sessionStartEventSchema,
  sessionTurnEndEventSchema,
  sessionStopEventSchema,
  sessionPromptStateEventSchema,
  sessionPermissionResultEventSchema,
  sessionPermissionRequestEventSchema,
  sessionGoalStatusEventSchema,
  sessionSafeguardEventSchema,
  sessionConfigurationEventSchema,
  sessionCompactionEventSchema,
]);

export type SessionEvent = z.infer<typeof sessionEventSchema>;

export const sessionEnvelopeSchema = z
  .object({
    id: z.string(),
    time: z.number(),
    role: sessionRoleSchema,
    turn: z.string().optional(),
    /**
     * How a user message was consumed. `steer` was injected into the turn already running;
     * `queue` was accepted but waits for its own turn. Absent on a prompt that opened a turn
     * immediately (the normal send-while-idle case).
     */
    delivery: z.enum(['steer', 'queue']).optional(),
    subagent: z
      .string()
      .refine((value) => isCuid(value), {
        message: 'subagent must be a cuid2 value',
      })
      .optional(),
    taskCall: z.string().optional(),
    /**
     * Underlying agent-protocol message id (Claude's `uuid`). Carried so a
     * reader can offer a precise rewind/fork point for a text message.
     */
    claudeUuid: z.string().min(1).optional(),
    /** Codex app-server item id, for the same fork/duplicate use. */
    codexItemId: z.string().min(1).optional(),
    /**
     * Session identity, owned by the client (not the server-assigned session id).
     * Lives inside the envelope so the AEAD protects it: a relay cannot transplant
     * an envelope into a different session without the mismatch being detectable.
     * Optional — absent on envelopes produced before this field existed.
     */
    sid: z.string().optional(),
    /** Identity of the writer (CLI = machine id, App = device id). Optional, see `sid`. */
    site: z.string().optional(),
    /**
     * Monotonic per-(session, writer) counter, assigned in the order the writer produced
     * envelopes. `(n, site)` is the ordering key independent of the server's `seq`, and a
     * gap in one writer's `n` proves a message went missing. Optional, see `sid`.
     */
    n: z.number().int().nonnegative().optional(),
    /**
     * Usage of the API call that produced this envelope. Present only on the first envelope of
     * a main-thread inference — Claude emits one record per content block, and every record of
     * the same call repeats the same input/cache numbers.
     */
    usage: sessionInferenceUsageSchema.optional(),
    /**
     * Why a user-role envelope exists, when it was not typed by the person using the App.
     * `'peer'` marks a message another Claude session delivered into this one; `'auto-continuation'`
     * marks a cron/loop wakeup. Absent means an ordinary user turn.
     */
    origin: z.string().optional(),
    /** Sender identity for `origin: 'peer'`, as Claude Code recorded it. */
    peerFrom: z.string().optional(),
    /** Cron id for `origin: 'auto-continuation'`. */
    cronId: z.string().optional(),
    ev: sessionEventSchema,
  })
  .superRefine((envelope, ctx) => {
    if (envelope.ev.t === 'service' && envelope.role !== 'agent') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'service events must use role "agent"',
        path: ['role'],
      });
    }
    if (envelope.ev.t === 'permission-result' && envelope.role !== 'agent') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'permission-result events must use role "agent"',
        path: ['role'],
      });
    }
    if (envelope.ev.t === 'permission-request' && envelope.role !== 'agent') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'permission-request events must use role "agent"',
        path: ['role'],
      });
    }
    if ((envelope.ev.t === 'start' || envelope.ev.t === 'stop') && envelope.role !== 'agent') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `${envelope.ev.t} events must use role "agent"`,
        path: ['role'],
      });
    }
    if (envelope.ev.t === 'goal-status' && envelope.role !== 'agent') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'goal-status events must use role "agent"',
        path: ['role'],
      });
    }
    if (envelope.ev.t === 'safeguard' && envelope.role !== 'agent') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'safeguard events must use role "agent"',
        path: ['role'],
      });
    }
  });

export type SessionEnvelope = z.infer<typeof sessionEnvelopeSchema>;

export type CreateEnvelopeOptions = {
  id?: string;
  time?: number;
  turn?: string;
  subagent?: string;
  taskCall?: string;
  delivery?: 'steer' | 'queue';
  claudeUuid?: string;
  codexItemId?: string;
  /** Usage of the API call that produced this envelope. See `sessionEnvelopeSchema.usage`. */
  usage?: SessionInferenceUsage;
  /** Passthrough metadata for the envelope (origin, cronId, etc.). */
  meta?: Record<string, unknown>;
};

export function createEnvelope(role: SessionRole, ev: SessionEvent, opts: CreateEnvelopeOptions = {}): SessionEnvelope {
  return sessionEnvelopeSchema.parse({
    id: opts.id ?? createId(),
    time: opts.time ?? Date.now(),
    role,
    ...(opts.turn ? { turn: opts.turn } : {}),
    ...(opts.delivery ? { delivery: opts.delivery } : {}),
    ...(opts.subagent ? { subagent: opts.subagent } : {}),
    ...(opts.taskCall ? { taskCall: opts.taskCall } : {}),
    ...(opts.claudeUuid ? { claudeUuid: opts.claudeUuid } : {}),
    ...(opts.codexItemId ? { codexItemId: opts.codexItemId } : {}),
    ...(opts.usage ? { usage: opts.usage } : {}),
    ev,
    ...(opts.meta ?? {}),
  });
}
