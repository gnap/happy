import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AgentApiSessionState } from '@/sync/agentApi/store';
import { createAgentApiInitialState } from '@/sync/agentApi/store';
import type { HappyHarnessTranscriptMode } from './transcriptMode';
import { HAPPY_HARNESS_TRANSCRIPT_LOADING_TIMEOUT_MS } from './transcriptMode';
import { useHappyHarnessTranscriptMode } from './useHappyHarnessTranscriptMode';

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

function state(overrides: Partial<AgentApiSessionState>): AgentApiSessionState {
    return { ...createAgentApiInitialState('session-1'), ...overrides };
}

let mode: HappyHarnessTranscriptMode = 'loading';

function Harness(input: Parameters<typeof useHappyHarnessTranscriptMode>[0]) {
    mode = useHappyHarnessTranscriptMode(input);
    return null;
}

const loadingInput = {
    sessionId: 'session-1',
    flavor: 'happy-agent',
    api: null,
    hasLegacyInteraction: false,
    hasTarget: true,
};

describe('useHappyHarnessTranscriptMode', () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    it('falls back to legacy after the loading timeout and switches back when the snapshot lands', () => {
        vi.useFakeTimers();
        let renderer: TestRenderer.ReactTestRenderer;
        act(() => {
            renderer = TestRenderer.create(React.createElement(Harness, loadingInput));
        });
        expect(mode).toBe('loading');

        act(() => {
            vi.advanceTimersByTime(HAPPY_HARNESS_TRANSCRIPT_LOADING_TIMEOUT_MS - 1);
        });
        expect(mode).toBe('loading');

        act(() => {
            vi.advanceTimersByTime(1);
        });
        expect(mode).toBe('legacy');

        act(() => {
            renderer!.update(React.createElement(Harness, {
                ...loadingInput,
                api: state({ availability: 'available', bootstrap }),
            }));
        });
        expect(mode).toBe('happy');
        act(() => {
            renderer!.unmount();
        });
    });

    it('does not fall back when the snapshot arrives before the timeout', () => {
        vi.useFakeTimers();
        let renderer: TestRenderer.ReactTestRenderer;
        act(() => {
            renderer = TestRenderer.create(React.createElement(Harness, loadingInput));
        });
        act(() => {
            vi.advanceTimersByTime(HAPPY_HARNESS_TRANSCRIPT_LOADING_TIMEOUT_MS - 500);
        });
        act(() => {
            renderer!.update(React.createElement(Harness, {
                ...loadingInput,
                api: state({ availability: 'available', bootstrap }),
            }));
        });
        expect(mode).toBe('happy');
        act(() => {
            vi.advanceTimersByTime(5_000);
        });
        expect(mode).toBe('happy');
        act(() => {
            renderer!.unmount();
        });
    });

    it('gives a newly opened loading session a fresh timeout window', () => {
        vi.useFakeTimers();
        let renderer: TestRenderer.ReactTestRenderer;
        act(() => {
            renderer = TestRenderer.create(React.createElement(Harness, loadingInput));
        });
        act(() => {
            vi.advanceTimersByTime(1_500);
        });
        act(() => {
            renderer!.update(React.createElement(Harness, {
                ...loadingInput,
                sessionId: 'session-2',
            }));
        });
        act(() => {
            vi.advanceTimersByTime(HAPPY_HARNESS_TRANSCRIPT_LOADING_TIMEOUT_MS - 1);
        });
        expect(mode).toBe('loading');
        act(() => {
            vi.advanceTimersByTime(1);
        });
        expect(mode).toBe('legacy');
        act(() => {
            renderer!.unmount();
        });
    });
});
