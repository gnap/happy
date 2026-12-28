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

export function happyHarnessTranscriptMode(input: {
    flavor: string | null | undefined;
    api: AgentApiSessionState | null;
    hasLegacyInteraction: boolean;
    hasTarget: boolean;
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
        return input.hasTarget ? 'loading' : 'legacy';
    }
    if (api.availability === 'unsupported') {
        return 'legacy';
    }
    if (api.availability === 'unavailable' && !hasSnapshot) {
        return 'legacy';
    }
    if (api.availability === 'unknown' || (api.availability === 'available' && !hasSnapshot)) {
        return 'loading';
    }
    return 'legacy';
}
