import { z } from 'zod';

// Shared message metadata schema
export const MessageMetaSchema = z.object({
    sentFrom: z.string().optional(), // Source identifier
    // Where the message came from; 'peer' = another Claude session, 'auto-continuation' = a cron
    // wake-up that the CLI injected as a visible user turn.
    origin: z.enum(['app', 'a2a', 'peer', 'auto-continuation']).optional(),
    peerFrom: z.string().optional(), // Sender identity for an origin='peer' message
    permissionMode: z.string().optional(), // Permission mode key for this message
    sandboxIsolation: z.string().optional(), // Sandbox isolation level ('off' | 'strict' | 'workspace' | 'custom')
    model: z.string().nullable().optional(), // Model name for this message (null = reset)
    /**
     * Happy Agent's model catalog keys a selection by `(providerId, modelId)`; `model` carries the
     * id, this carries the provider. A Happy CLI harness has one provider per session and omits it.
     */
    modelProviderId: z.string().optional(),
    /** Happy Agent's service tier for this message. */
    serviceTier: z.string().nullable().optional(),
    maxMode: z.boolean().optional(), // Cursor max mode for this message
    profileId: z.string().nullable().optional(), // Env profile id (null = clear). CLI tracks this to detect changes.
    smartProfileId: z.string().nullable().optional(), // Smart Profile group id (null = clear)
    environmentVariables: z.record(z.string(), z.string()).optional(), // Resolved env vars, applied by CLI when profileId changes
    profileEnvFallback: z.boolean().optional(), // environmentVariables is the fallback when the daemon vault cannot resolve profileId
    fallbackModel: z.string().nullable().optional(), // Fallback model for this message (null = reset)
    customSystemPrompt: z.string().nullable().optional(), // Custom system prompt for this message (null = reset)
    appendSystemPrompt: z.string().nullable().optional(), // Append to system prompt for this message (null = reset)
    allowedTools: z.array(z.string()).nullable().optional(), // Allowed tools for this message (null = reset)
    disallowedTools: z.array(z.string()).nullable().optional(), // Disallowed tools for this message (null = reset)
    displayText: z.string().optional(), // Optional text to display in UI instead of actual message text
    echoedMessageId: z.string().optional(), // CLI pop echo: localId of the app message to clear from outbox
    appMessageId: z.string().optional(), // App→CLI: carried through for O(1) dedup and pop echo
    /** Legacy steer mark; new producers use `delivery`. */
    steering: z.boolean().optional(),
    /**
     * How this prompt was consumed. `pending` is the App's optimistic send-while-working state;
     * `queue` means accepted for a later turn; `steer` means injected into the running turn.
     */
    delivery: z.enum(['pending', 'queue', 'steer']).optional(),
    /** The protocol turn this message belongs to, when the producer named one. */
    turn: z.string().optional(),
    /** Why the turn ended, on the ready boundary a turn-end produces. */
    turnReason: z.enum(['completed', 'steering', 'aborted', 'error', 'compaction']).optional(),
    /** Failure-card action the App performed, carried to the CLI for shared metadata. */
    failureResolution: z.object({
        messageId: z.string().min(1),
        action: z.enum(['retried', 'switched', 'handled']),
        model: z.string().optional(),
    }).optional(),
}).passthrough();

export type MessageMeta = z.infer<typeof MessageMetaSchema>;
