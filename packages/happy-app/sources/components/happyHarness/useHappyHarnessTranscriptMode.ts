import * as React from 'react';
import type { AgentApiSessionState } from '@/sync/agentApi/store';
import {
    HAPPY_HARNESS_TRANSCRIPT_LOADING_TIMEOUT_MS,
    happyHarnessTranscriptMode,
    type HappyHarnessTranscriptMode,
} from './transcriptMode';

/**
 * Transcript mode with the slow-snapshot fallback used by SessionView.
 *
 * Kept as a hook so the timer and its reset behavior can be tested without mounting the whole
 * session screen. The timer is deliberately tied to the session id: switching to another loading
 * session must start a fresh window rather than inheriting the previous session's fallback.
 */
export function useHappyHarnessTranscriptMode(input: {
    sessionId: string;
    flavor: string | null | undefined;
    api: AgentApiSessionState | null;
    hasLegacyInteraction: boolean;
    hasTarget: boolean;
    timeoutMs?: number;
}): HappyHarnessTranscriptMode {
    const {
        sessionId,
        flavor,
        api,
        hasLegacyInteraction,
        hasTarget,
        timeoutMs = HAPPY_HARNESS_TRANSCRIPT_LOADING_TIMEOUT_MS,
    } = input;
    const baseMode = happyHarnessTranscriptMode({
        flavor,
        api,
        hasLegacyInteraction,
        hasTarget,
    });
    const [loadingTimedOut, setLoadingTimedOut] = React.useState(false);

    React.useEffect(() => {
        if (baseMode !== 'loading') {
            setLoadingTimedOut(false);
            return;
        }
        setLoadingTimedOut(false);
        const timer = setTimeout(() => setLoadingTimedOut(true), timeoutMs);
        return () => clearTimeout(timer);
    }, [baseMode, sessionId, timeoutMs]);

    return baseMode === 'loading' && loadingTimedOut ? 'legacy' : baseMode;
}
