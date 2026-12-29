import type { AgentApiSessionState } from '@/sync/agentApi/store';

/**
 * Which transcript renderer a session should draw.
 *
 * `loading` keeps a Happy Harness session from briefly falling back to the legacy renderer while
 * the Agent API snapshot is still on its way. The two render models differ (for example, the
 * legacy transcript carries configuration rows the Agent API history has not projected yet), so a
 * one-frame fallback showed those rows and then hid them again. `legacy` remains the intentional
 * path for non-Happy Harness sessions, server-only sessions, and old daemons that answered
 * `unsupported`.
 */
export type HappyHarnessTranscriptMode = 'happy' | 'loading' | 'legacy';

/**
 * How long the Agent API snapshot may hold the transcript on a spinner before the legacy
 * transcript is allowed to render. The Agent API route runs over the selected LAN/relay channel;
 * a slow relay answer or a daemon that never streams must not leave the conversation blank
 * forever. Once the snapshot lands the normal Agent API transcript takes over again.
 */
export const HAPPY_HARNESS_TRANSCRIPT_LOADING_TIMEOUT_MS = 2_000;

export function happyHarnessTranscriptMode(input: {
    flavor: string | null | undefined;
    api: AgentApiSessionState | null;
    hasLegacyInteraction: boolean;
    hasTarget: boolean;
    loadingTimedOut?: boolean;
}): HappyHarnessTranscriptMode {
    if (input.flavor !== 'happy-agent' || input.hasLegacyInteraction) {
        return 'legacy';
    }
    const api = input.api;
    const hasSnapshot = api !== null && api.bootstrap !== null;
    if (hasSnapshot && (api.availability === 'available' || api.availability === 'unavailable')) {
        return 'happy';
    }
    if (api === null) {
        if (!input.hasTarget) return 'legacy';
        return input.loadingTimedOut ? 'legacy' : 'loading';
    }
    if (api.availability === 'unsupported') {
        return 'legacy';
    }
    if (api.availability === 'unavailable' && !hasSnapshot) {
        return 'legacy';
    }
    if (api.availability === 'unknown' || (api.availability === 'available' && !hasSnapshot)) {
        return input.loadingTimedOut ? 'legacy' : 'loading';
    }
    return 'legacy';
}
