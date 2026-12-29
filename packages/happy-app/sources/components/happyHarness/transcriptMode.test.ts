import { describe, expect, it } from 'vitest';
import type { AgentApiSessionState } from '@/sync/agentApi/store';
import { createAgentApiInitialState } from '@/sync/agentApi/store';
import { happyHarnessTranscriptMode } from './transcriptMode';

function state(overrides: Partial<AgentApiSessionState>): AgentApiSessionState {
    return { ...createAgentApiInitialState('session-1'), ...overrides };
}

const bootstrap: NonNullable<AgentApiSessionState['bootstrap']> = {
    agent: { id: 'session-1', workspaceId: '/work/repo', status: 'idle' },
    mode: {
        providerId: 'happy',
        modelId: 'deepseek-flash',
        effort: 'medium',
        serviceTier: null,
        permissionMode: 'auto',
    },
    draft: null,
    pending: [],
    subagents: [],
    context: null,
    slashCommands: [],
};

describe('happyHarnessTranscriptMode', () => {
    it('keeps non-Happy-Harness and legacy-interaction sessions on the legacy renderer', () => {
        expect(happyHarnessTranscriptMode({ flavor: 'claude', api: null, hasLegacyInteraction: false, hasTarget: true }))
            .toBe('legacy');
        expect(happyHarnessTranscriptMode({
            flavor: 'happy-agent',
            api: state({ availability: 'available', bootstrap }),
            hasLegacyInteraction: true,
            hasTarget: true,
        })).toBe('legacy');
    });

    it('waits for an expected Happy Harness snapshot instead of flashing the legacy transcript', () => {
        expect(happyHarnessTranscriptMode({ flavor: 'happy-agent', api: null, hasLegacyInteraction: false, hasTarget: true }))
            .toBe('loading');
        expect(happyHarnessTranscriptMode({
            flavor: 'happy-agent',
            api: state({ availability: 'unknown' }),
            hasLegacyInteraction: false,
            hasTarget: true,
        })).toBe('loading');
        expect(happyHarnessTranscriptMode({
            flavor: 'happy-agent',
            api: state({ availability: 'available', bootstrap: null }),
            hasLegacyInteraction: false,
            hasTarget: true,
        })).toBe('loading');
    });

    it('falls back to the legacy transcript when the Agent API snapshot is too slow', () => {
        expect(happyHarnessTranscriptMode({
            flavor: 'happy-agent',
            api: null,
            hasLegacyInteraction: false,
            hasTarget: true,
            loadingTimedOut: true,
        })).toBe('legacy');
        expect(happyHarnessTranscriptMode({
            flavor: 'happy-agent',
            api: state({ availability: 'unknown' }),
            hasLegacyInteraction: false,
            hasTarget: true,
            loadingTimedOut: true,
        })).toBe('legacy');
        expect(happyHarnessTranscriptMode({
            flavor: 'happy-agent',
            api: state({ availability: 'available', bootstrap }),
            hasLegacyInteraction: false,
            hasTarget: true,
            loadingTimedOut: true,
        })).toBe('happy');
    });

    it('uses the Agent API snapshot whenever one is available, including offline replay', () => {
        expect(happyHarnessTranscriptMode({
            flavor: 'happy-agent',
            api: state({ availability: 'available', bootstrap }),
            hasLegacyInteraction: false,
            hasTarget: true,
        })).toBe('happy');
        expect(happyHarnessTranscriptMode({
            flavor: 'happy-agent',
            api: state({ availability: 'unavailable', bootstrap }),
            hasLegacyInteraction: false,
            hasTarget: true,
        })).toBe('happy');
    });

    it('falls back to legacy only when no Agent API target or an unsupported daemon says so', () => {
        expect(happyHarnessTranscriptMode({ flavor: 'happy-agent', api: null, hasLegacyInteraction: false, hasTarget: false }))
            .toBe('legacy');
        expect(happyHarnessTranscriptMode({
            flavor: 'happy-agent',
            api: state({ availability: 'unsupported' }),
            hasLegacyInteraction: false,
            hasTarget: false,
        })).toBe('legacy');
        expect(happyHarnessTranscriptMode({
            flavor: 'happy-agent',
            api: state({ availability: 'unavailable', bootstrap: null }),
            hasLegacyInteraction: false,
            hasTarget: true,
        })).toBe('legacy');
    });
});
