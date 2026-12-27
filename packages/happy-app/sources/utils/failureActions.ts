import type { UserTextMessage } from '@/sync/typesMessage';
import type { AgentEventFailure } from '@/sync/typesRaw';
import type { Metadata } from '@/sync/storageTypes';
import {
    loadFailureResolutions,
    saveFailureResolutions,
    type PersistedFailureResolution,
} from '@/sync/persistence';

export type FailureActionKind = 'retry' | 'newChat' | 'switch';
export type FailureResolution = PersistedFailureResolution;

export type SharedFailureResolution = {
    action: 'retried' | 'switched' | 'handled';
    model?: string;
    at?: number;
};

/**
 * Ask the session to continue a settled failed turn without sending another visible user prompt.
 * Older sessions have no such RPC; the caller falls back to resending the failed prompt.
 */
export async function retryFailedTurn(
    rpc: (sessionId: string, method: string, params: unknown) => Promise<unknown>,
    sessionId: string,
    messageId: string,
): Promise<boolean> {
    try {
        await rpc(sessionId, 'retryFailedTurn', { messageId, action: 'retried' });
        return true;
    } catch {
        return false;
    }
}

/**
 * Ask the session to switch to the failure card's target model and continue the failed turn
 * without sending another visible user prompt. The CLI records the shared resolution, updates
 * its current model, and nudges the original turn. Older sessions fall back to resending the
 * failed prompt with the current composer model.
 */
export async function switchAndContinue(
    rpc: (sessionId: string, method: string, params: unknown) => Promise<unknown>,
    sessionId: string,
    messageId: string,
    target: FailureSwitchTarget,
): Promise<boolean> {
    try {
        await rpc(sessionId, 'switchAndContinue', {
            messageId,
            action: 'switched',
            model: target.label,
            ...(target.code ? { modelCode: target.code } : {}),
        });
        return true;
    } catch {
        return false;
    }
}

export type SharedFailureResolutionRequest = {
    messageId: string;
    action: 'retried' | 'switched' | 'handled';
    model?: string;
};

/**
 * Tell the session process which action settled a failure card, so its shared metadata makes the
 * same state visible on other devices. Best-effort: an offline or older session must still let
 * the reader navigate or continue, and the local device keeps its own resolution either way.
 */
export async function shareFailureResolution(
    rpc: (sessionId: string, method: string, params: unknown) => Promise<unknown>,
    sessionId: string,
    resolution: SharedFailureResolutionRequest,
): Promise<boolean> {
    try {
        await rpc(sessionId, 'failureResolution', {
            messageId: resolution.messageId,
            action: resolution.action,
            ...(resolution.model ? { model: resolution.model } : {}),
        });
        return true;
    } catch {
        return false;
    }
}

/** Read a failure resolution shared through session metadata into the card's view model. */
export function failureResolutionFromMetadata(
    entry: SharedFailureResolution | null | undefined,
): FailureResolution | undefined {
    if (!entry) return undefined;
    if (entry.action === 'retried') return 'retried';
    if (entry.action === 'switched') return entry.model ? { switchedTo: entry.model } : 'handled';
    return 'handled';
}

/**
 * The model the composer will send with, when a failure card may offer to continue there.
 *
 * `modelId` is the concrete model the selected tier last resolved to; `changed` means the
 * composer was moved off the tier that produced `currentModelCode`, so the concrete target is
 * not known until the CLI resolves it on the next message.
 */
export type FailureSwitchTarget = {
    label: string;
    /** Abstract tier code the composer will send, used by switchAndContinue. */
    code?: string;
    providerId?: string;
    modelId?: string;
    changed?: boolean;
};

function comparableModelId(value: string): string {
    const normalized = value.trim().toLowerCase();
    const slash = normalized.lastIndexOf('/');
    return slash >= 0 && slash < normalized.length - 1 ? normalized.slice(slash + 1) : normalized;
}

/**
 * Whether continuing on the composer's selected model is a switch from the model that failed.
 * Unknown identities default to Retry rather than promising a switch that may change nothing.
 */
export function failureSwitchesTo(
    failure: AgentEventFailure | undefined,
    target: FailureSwitchTarget | null | undefined,
): boolean {
    if (!failure || !target || failure.retryable === false) {
        return false;
    }
    if (!failure.providerId && !failure.modelId) {
        return false;
    }
    const failedProvider = failure.providerId?.trim();
    const targetProvider = target.providerId?.trim();
    if (failedProvider && targetProvider && failedProvider !== targetProvider) {
        return true;
    }
    const failedModel = failure.modelId?.trim();
    const targetModel = target.modelId?.trim();
    if (failedModel && targetModel) {
        return comparableModelId(failedModel) !== comparableModelId(targetModel);
    }
    return target.changed === true;
}

/** The failure card's switch target for the model the session's composer currently holds. */
export function failureSwitchTargetForSession(
    session: { metadata?: Metadata | null },
    modelMode: { key: string; name: string } | null | undefined,
): FailureSwitchTarget | null {
    if (!modelMode) {
        return null;
    }
    const reportedTier = session.metadata?.currentModelCode?.trim();
    const tierChanged = !!reportedTier && reportedTier !== modelMode.key;
    const providerId = session.metadata?.currentModelProviderId?.trim();
    const modelId = tierChanged ? undefined : session.metadata?.sessionModel?.trim();
    return {
        label: modelMode.name,
        ...(modelMode.key ? { code: modelMode.key } : {}),
        ...(providerId ? { providerId } : {}),
        ...(modelId ? { modelId } : {}),
        ...(tierChanged ? { changed: true } : {}),
    };
}

/** Session service errors arrive as `Error:` agent-event messages. */
export function isFailureMessageText(text: string): boolean {
    return /^Error:/i.test(text.trim());
}

/**
 * Happy Harness fills typed failure metadata on its `Error:` service message; older and
 * external envelopes carry only text. Context too long is the one non-retryable kind and offers
 * "New chat"; otherwise a different composer model offers Switch, and everything else Retry.
 * Legacy text-only failures still classify their usual context-overflow wordings at this
 * external-protocol boundary.
 */
export function failureActionForMessage(
    text: string,
    failure?: AgentEventFailure,
    switchTarget?: FailureSwitchTarget | null,
): FailureActionKind {
    if (failure?.kind === 'context_too_long' || failure?.kind === 'context_overflow') {
        return 'newChat';
    }
    const contextTooLong =
        /conversation[^.\n]*too long/i.test(text)
        || /context[^.\n]*(too long|length|limit|window|exceed)/i.test(text)
        || /maximum context|too many tokens|token limit|prompt[^.\n]*too long/i.test(text);
    if (contextTooLong) {
        return 'newChat';
    }
    return failureSwitchesTo(failure, switchTarget) ? 'switch' : 'retry';
}

export type FailureActionContext = {
    sessionId: string;
    messageId: string;
    /** Stable envelope id used for cross-device resolution metadata. */
    resolutionId?: string;
    prompt: UserTextMessage | null;
    switchTarget?: FailureSwitchTarget | null;
};

export type FailureActionHandlers = {
    onRetry?: () => void | Promise<void>;
    onSwitch?: () => void | Promise<void>;
    onNewChat?: () => void | Promise<void>;
};

/**
 * Legacy session messages cannot be rewritten by the client, so remember what the reader did
 * locally as well. The map is persisted to device-local storage so a settled card survives an
 * App restart even before shared metadata arrives; Happy Harness also records Retry, Switch, and
 * New chat actions in session metadata so other devices see the same resolution.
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
