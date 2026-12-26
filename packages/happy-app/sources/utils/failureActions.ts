import type { UserTextMessage } from '@/sync/typesMessage';

export type FailureActionKind = 'retry' | 'newChat';
export type FailureResolution = 'retried' | 'handled';

/** Session service errors arrive as `Error:` agent-event messages. */
export function isFailureMessageText(text: string): boolean {
    return /^Error:/i.test(text.trim());
}

/**
 * Legacy session-envelope failures carry only their text, not AgentWire's
 * typed failure kind. The one non-retryable upstream kind is context too long,
 * which offers "New chat" instead of "Retry"; recognize its usual wordings at
 * this external-protocol boundary and default everything else to retry.
 */
export function failureActionForMessage(text: string): FailureActionKind {
    const contextTooLong =
        /conversation[^.\n]*too long/i.test(text)
        || /context[^.\n]*(too long|length|limit|window|exceed)/i.test(text)
        || /maximum context|too many tokens|token limit|prompt[^.\n]*too long/i.test(text);
    return contextTooLong ? 'newChat' : 'retry';
}

export type FailureActionContext = {
    sessionId: string;
    messageId: string;
    prompt: UserTextMessage | null;
};

export type FailureActionHandlers = {
    onRetry?: () => void | Promise<void>;
    onNewChat?: () => void | Promise<void>;
};

/**
 * Legacy session messages cannot be rewritten by the client (no failure
 * resolution envelope exists), so remember what the reader did in this app
 * runtime. Cell recycling and reopening the screen within the session keep
 * the settled card; a cold start forgets it.
 */
const resolutions = new Map<string, FailureResolution>();

function resolutionKey(sessionId: string, messageId: string): string {
    return `${sessionId}:${messageId}`;
}

export function getFailureResolution(sessionId: string, messageId: string): FailureResolution | undefined {
    return resolutions.get(resolutionKey(sessionId, messageId));
}

export function setFailureResolution(sessionId: string, messageId: string, resolution: FailureResolution): void {
    resolutions.set(resolutionKey(sessionId, messageId), resolution);
}

/** Route params for starting a new chat from a failed turn's prompt and target. */
export function newChatParams(params: {
    prompt?: string;
    machineId?: string;
    path?: string | null;
}): { prompt?: string; machineId?: string; path?: string } {
    return {
        ...(params.prompt ? { prompt: params.prompt } : {}),
        ...(params.machineId ? { machineId: params.machineId } : {}),
        ...(params.path ? { path: params.path } : {}),
    };
}
