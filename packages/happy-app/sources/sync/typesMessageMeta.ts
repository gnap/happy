import { z } from 'zod';

// Shared message metadata schema
export const MessageMetaSchema = z.object({
    sentFrom: z.string().optional(), // Source identifier
    origin: z.enum(['app', 'a2a', 'peer']).optional(), // Where the message came from; 'peer' = another Claude session
    peerFrom: z.string().optional(), // Sender identity for an origin='peer' message
    permissionMode: z.string().optional(), // Permission mode key for this message
    sandboxIsolation: z.string().optional(), // Sandbox isolation level ('off' | 'strict' | 'workspace' | 'custom')
    model: z.string().nullable().optional(), // Model name for this message (null = reset)
    maxMode: z.boolean().optional(), // Cursor max mode for this message
    profileId: z.string().nullable().optional(), // Env profile id (null = clear). CLI tracks this to detect changes.
    environmentVariables: z.record(z.string(), z.string()).optional(), // Resolved env vars, applied by CLI when profileId changes
    fallbackModel: z.string().nullable().optional(), // Fallback model for this message (null = reset)
    customSystemPrompt: z.string().nullable().optional(), // Custom system prompt for this message (null = reset)
    appendSystemPrompt: z.string().nullable().optional(), // Append to system prompt for this message (null = reset)
    allowedTools: z.array(z.string()).nullable().optional(), // Allowed tools for this message (null = reset)
    disallowedTools: z.array(z.string()).nullable().optional(), // Disallowed tools for this message (null = reset)
    displayText: z.string().optional(), // Optional text to display in UI instead of actual message text
    echoedMessageId: z.string().optional(), // CLI pop echo: localId of the app message to clear from outbox
    appMessageId: z.string().optional(), // App→CLI: carried through for O(1) dedup and pop echo
    /** Sent while the session was already mid-turn, so it steers that turn rather than opening one. */
    steering: z.boolean().optional(),
}).passthrough();

export type MessageMeta = z.infer<typeof MessageMetaSchema>;
