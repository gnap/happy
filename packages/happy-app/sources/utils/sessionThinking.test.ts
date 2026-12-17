import { describe, expect, it } from 'vitest';
import { isThinkingFresh, THINKING_STALE_MS } from './sessionThinking';

describe('isThinkingFresh', () => {
    it('follows the turn clock while the agent is working', () => {
        expect(isThinkingFresh(true, Date.now() - 60_000)).toBe(true);
    });

    it('does not let a background write keep a finished turn fresh', () => {
        // The old check also looked at updatedAt, which moves on every heartbeat/metadata write,
        // so a stale flag stayed "fresh" for the whole window after the turn ended.
        const now = Date.now();
        expect(isThinkingFresh(true, now - THINKING_STALE_MS - 1, now)).toBe(false);
    });

    it('treats a thinking flag with no turn start as not fresh', () => {
        expect(isThinkingFresh(true, 0)).toBe(false);
        expect(isThinkingFresh(false, Date.now())).toBe(false);
    });
});
