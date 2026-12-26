import type { UserTextMessage } from '@/sync/typesMessage';
import type { AgentEventFailure } from '@/sync/typesRaw';
import { loadFailureResolutions, saveFailureResolutions } from '@/sync/persistence';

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
export function failureActionForMessage(text: string, failure?: AgentEventFailure): FailureActionKind {
    if (failure?.kind === 'context_too_long' || failure?.kind === 'context_overflow') {
        return 'newChat';
    }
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
 * resolution envelope exists), so remember what the reader did. The map is
 * persisted to device-local storage so a settled card survives an App restart;
 * it remains local to this device, not synced across devices.
 */
const MAX_STORED_FAILURE_RESOLUTIONS = 250;
let resolutions: Map<string, FailureResolution> | null = null;

function resolutionKey(sessionId: string, messageId: string): string {
    return `${sessionId}:${messageId}`;
}

function resolutionStore(): Map<string, FailureResolution> {
    if (!resolutions) {
        resolutions = new Map(
            Object.entries(loadFailureResolutions()) as Array<[string, FailureResolution]>,
        );
    }
    return resolutions;
}

export function getFailureResolution(sessionId: string, messageId: string): FailureResolution | undefined {
    return resolutionStore().get(resolutionKey(sessionId, messageId));
}

export function setFailureResolution(sessionId: string, messageId: string, resolution: FailureResolution): void {
    const store = resolutionStore();
    const key = resolutionKey(sessionId, messageId);
    // Re-insert so the most recently handled card is the last to be evicted.
    store.delete(key);
    store.set(key, resolution);
    while (store.size > MAX_STORED_FAILURE_RESOLUTIONS) {
        const oldest = store.keys().next().value;
        if (oldest === undefined) {
            break;
        }
        store.delete(oldest);
    }
    saveFailureResolutions(Object.fromEntries(store));
}

/** Test seam: re-read persisted resolutions on the next lookup. */
export function resetFailureResolutionCacheForTests(): void {
    resolutions = null;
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
