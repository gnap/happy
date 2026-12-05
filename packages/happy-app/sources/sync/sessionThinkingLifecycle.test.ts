import { describe, expect, it } from 'vitest';
import {
    getSessionThinkingPatchFromMessageContent,
    isSessionTurnStartMessageContent,
    thinkingBoundaryApplies,
    thinkingBoundaryFromMessage,
} from './sessionThinkingLifecycle';

describe('getSessionThinkingPatchFromMessageContent', () => {
    it('clears thinking on cursor turn_aborted legacy message', () => {
        expect(
            getSessionThinkingPatchFromMessageContent({
                role: 'agent',
                content: {
                    type: 'cursor',
                    data: { type: 'turn_aborted', id: 'abort-1' },
                },
            }),
        ).toEqual({ thinking: false });
    });

    it('clears thinking on cursor turn-end lifecycle envelope', () => {
        const patch = getSessionThinkingPatchFromMessageContent({
            role: 'session',
            content: {
                type: 'session',
                data: {
                    id: 'env-1',
                    time: 1,
                    role: 'agent',
                    ev: { t: 'turn-end', status: 'completed' },
                },
            },
        });
        expect(patch).toEqual({ thinking: false });
    });

    it('clears thinking on direct protocol turn-end (content.ev.t)', () => {
        const patch = getSessionThinkingPatchFromMessageContent({
            role: 'session',
            content: {
                id: 'env-2',
                time: 1,
                role: 'agent',
                ev: { t: 'turn-end', status: 'completed' },
            },
        });
        expect(patch).toEqual({ thinking: false });
    });

    it('sets thinking on turn-start', () => {
        const patch = getSessionThinkingPatchFromMessageContent({
            role: 'session',
            content: {
                type: 'session',
                data: { ev: { t: 'turn-start' } },
            },
        });
        expect(patch).toEqual({ thinking: true });
    });

    it('sets thinking on cursor task_started', () => {
        const patch = getSessionThinkingPatchFromMessageContent({
            role: 'agent',
            content: {
                type: 'cursor',
                data: { type: 'task_started', id: 'turn-1' },
            },
        });
        expect(patch).toEqual({ thinking: true });
    });

    it('clears thinking on codex task_complete', () => {
        const patch = getSessionThinkingPatchFromMessageContent({
            role: 'agent',
            content: { type: 'codex', data: { type: 'task_complete', id: 't1' } },
        });
        expect(patch).toEqual({ thinking: false });
    });

    it('clears thinking on the legacy ready event a restarted process emits', () => {
        const patch = getSessionThinkingPatchFromMessageContent({
            role: 'agent',
            content: { type: 'event', data: { type: 'ready' } },
        });
        expect(patch).toEqual({ thinking: false });
    });

    it('returns null for ordinary text', () => {
        expect(
            getSessionThinkingPatchFromMessageContent({
                role: 'user',
                content: { type: 'text', text: 'hi' },
            }),
        ).toBeNull();
    });

    it('sets thinking on flat session-protocol Summarizing service envelope', () => {
        const patch = getSessionThinkingPatchFromMessageContent({
            role: 'session',
            content: {
                id: 'env-2',
                role: 'agent',
                turn: 'turn-1',
                ev: { t: 'service', text: 'Summarizing...' },
            },
        });
        expect(patch).toEqual({ thinking: true });
    });

    it('sets thinking on tool-call-start when turn-start was missed', () => {
        const patch = getSessionThinkingPatchFromMessageContent({
            role: 'session',
            content: {
                type: 'session',
                data: {
                    id: 'env-tool',
                    role: 'agent',
                    ev: { t: 'tool-call-start', call: 'call-1', name: 'bash' },
                },
            },
        });
        expect(patch).toEqual({ thinking: true });
    });

    it('applies a ready that is newer than the live turn', () => {
        expect(thinkingBoundaryApplies({ thinking: false }, 2_000, 1_000)).toBe(true);
    });

    it('ignores a replayed ready that predates the live turn', () => {
        expect(thinkingBoundaryApplies({ thinking: false }, 1_000, 2_000)).toBe(false);
    });

    it('keeps applying a boundary with no timestamp', () => {
        expect(thinkingBoundaryApplies({ thinking: false }, undefined, 2_000)).toBe(true);
    });

    it('reads a turn boundary from an already-normalized daemon message', () => {
        expect(thinkingBoundaryFromMessage({
            kind: 'agent-event',
            createdAt: 1_700,
            event: { type: 'turn-start' },
        })).toEqual({ thinking: true, at: 1_700 });
        expect(thinkingBoundaryFromMessage({
            kind: 'agent-event',
            createdAt: 1_800,
            event: { type: 'ready' },
        })).toEqual({ thinking: false, at: 1_800 });
        expect(thinkingBoundaryFromMessage({
            kind: 'agent-text',
            createdAt: 1_900,
        })).toBeNull();
    });

    it('detects turn-start for ephemeral grace window', () => {
        expect(isSessionTurnStartMessageContent({
            role: 'session',
            content: { type: 'session', data: { ev: { t: 'turn-start' } } },
        })).toBe(true);
        expect(isSessionTurnStartMessageContent({
            role: 'session',
            content: { type: 'session', data: { ev: { t: 'tool-call-start', call: 'c1' } } },
        })).toBe(false);
    });
});
