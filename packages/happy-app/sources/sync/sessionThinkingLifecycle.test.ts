import { describe, expect, it } from 'vitest';
import {
    getSessionThinkingPatchFromMessageContent,
    isLaggingIdlePresence,
    isSessionTurnStartMessageContent,
    isStalePresenceIdle,
    isStalePresenceThinking,
    nextThinkingBoundaryState,
    thinkingBoundaryApplies,
    thinkingBoundaryFromMessage,
    thinkingBoundaryIsNewer,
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

    it('keeps the foreground turn open when a tool call starts', () => {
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
        expect(patch).toBeNull();
    });

    it('starts thinking again when the tool result comes back', () => {
        const patch = getSessionThinkingPatchFromMessageContent({
            role: 'session',
            content: {
                type: 'session',
                data: {
                    id: 'env-tool-end',
                    role: 'agent',
                    ev: { t: 'tool-call-end', call: 'call-1' },
                },
            },
        });
        expect(patch).toEqual({ thinking: true });
    });

    it('keeps the turn open on streamed agent text and ignores reader text', () => {
        const agent = getSessionThinkingPatchFromMessageContent({
            role: 'session',
            content: {
                id: 'env-text',
                role: 'agent',
                turn: 'turn-1',
                ev: { t: 'text', text: 'Working.' },
            },
        });
        expect(agent).toBeNull();
        expect(getSessionThinkingPatchFromMessageContent({
            role: 'user',
            content: { type: 'text', text: 'hi' },
        })).toBeNull();
    });

    it('applies a ready that is newer than the live turn', () => {
        expect(thinkingBoundaryApplies({ thinking: false }, 2_000, 1_000)).toBe(true);
    });

    it('ignores a replayed ready that predates the live turn', () => {
        expect(thinkingBoundaryApplies({ thinking: false }, 1_000, 2_000)).toBe(false);
    });

    it('ignores a late turn-start older than the boundary that closed it', () => {
        expect(thinkingBoundaryIsNewer(1_000, 2_000)).toBe(false);
        expect(thinkingBoundaryIsNewer(2_000, 2_000)).toBe(true);
        expect(thinkingBoundaryIsNewer(3_000, 2_000)).toBe(true);
        expect(thinkingBoundaryIsNewer(undefined, 2_000)).toBe(true);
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

    it('reads a turn boundary from a normalized daemon message', () => {
        expect(thinkingBoundaryFromMessage({
            role: 'event',
            content: { type: 'turn-start' },
            createdAt: 1_700,
        })).toEqual({ thinking: true, at: 1_700 });
        expect(thinkingBoundaryFromMessage({
            role: 'event',
            content: { type: 'ready' },
            createdAt: 1_800,
        })).toEqual({ thinking: false, at: 1_800 });
        expect(thinkingBoundaryFromMessage({
            role: 'agent',
            content: { type: 'turn-end' },
            createdAt: 1_900,
        } satisfies Parameters<typeof thinkingBoundaryFromMessage>[0])).toBeNull();
    });

    it('does not let a late turn-start reopen a turn that already ended', () => {
        const idle = { thinking: false, thinkingAt: 0 };
        const running = nextThinkingBoundaryState(idle, { thinking: true }, 1_000);
        expect(running).toMatchObject({ thinking: true, thinkingAt: 1_000, lastBoundaryAt: 1_000 });

        const ended = nextThinkingBoundaryState(running!, { thinking: false }, 2_000);
        expect(ended).toMatchObject({ thinking: false, thinkingAt: 0, lastBoundaryAt: 2_000, lastEndAt: 2_000 });

        // The backlog delivers the turn's own start after its end.
        expect(nextThinkingBoundaryState(ended!, { thinking: true }, 1_500)).toBeNull();
        expect(ended!.thinking).toBe(false);

        // A genuinely newer turn still opens.
        expect(nextThinkingBoundaryState(ended!, { thinking: true }, 3_000)).toMatchObject({
            thinking: true,
            thinkingAt: 3_000,
        });
    });

    it('ignores a stale presence frame that describes the turn already ended', () => {
        expect(isStalePresenceThinking(true, 1_500, 2_000)).toBe(true);
        expect(isStalePresenceThinking(true, 2_500, 2_000)).toBe(false);
        expect(isStalePresenceThinking(false, 1_500, 2_000)).toBe(false);
    });

    it('ignores an idle presence frame older than the live turn', () => {
        expect(isStalePresenceIdle(500, 2_000)).toBe(true);
        expect(isStalePresenceIdle(2_500, 2_000)).toBe(false);
        expect(isStalePresenceIdle(2_000, 2_000)).toBe(false);
        expect(isStalePresenceIdle(undefined, 2_000)).toBe(false);
    });

    it('ignores idle presence only when its own time predates the live turn', () => {
        // A delayed pre-turn frame within the grace window is lagging.
        expect(isLaggingIdlePresence(900, 1_000, 1_500, 8_000)).toBe(true);
        // An abort emitted after turn start is a current transition, not stale.
        expect(isLaggingIdlePresence(1_500, 1_000, 1_500, 8_000)).toBe(false);
        // Past the grace window nothing is held back.
        expect(isLaggingIdlePresence(900, 1_000, 10_000, 8_000)).toBe(false);
        expect(isLaggingIdlePresence(900, undefined, 1_500, 8_000)).toBe(false);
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
