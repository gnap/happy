/**
 * When a prompt is a steer.
 *
 * The launcher hands every prompt it reads to the open SDK input stream. Whether Claude Code
 * injects it into the running turn or starts a new one is decided by the harness's own state at
 * that moment, and the wire marker the App draws ("Steered after …") must match it.
 */

import { describe, expect, it } from 'vitest';
import { isSteeringPrompt } from './claudeRemoteLauncher';

const state = (patch: Partial<Parameters<typeof isSteeringPrompt>[0]> = {}) => ({
    turnOpen: false,
    launchedTurnActive: false,
    thinking: false,
    ...patch,
});

describe('isSteeringPrompt', () => {
    it('is not a steer for the prompt that starts a launch', () => {
        // No launch message has been consumed yet, so there is no turn to inject into. This is
        // checked before the launcher records the hash of the prompt it is about to hand over.
        expect(isSteeringPrompt(state({ thinking: true }))).toBe(false);
        expect(isSteeringPrompt(state())).toBe(false);
    });

    it('is a steer while the launch is still inside its turn', () => {
        // A second prompt can arrive before the first assistant record opens the turn; the
        // launch is already in flight and the harness will absorb it mid-turn.
        expect(isSteeringPrompt(state({ launchedTurnActive: true, thinking: true }))).toBe(true);
    });

    it('is a steer whenever the mapper has a turn open', () => {
        // A background wake-up turn is opened by the harness, not by a launch message; the
        // launch-scoped hash is null but the prompt is still injected into that turn.
        expect(isSteeringPrompt(state({ turnOpen: true }))).toBe(true);
    });

    it('is not a steer once the turn has ended, however recently', () => {
        // modeHash stays set for the rest of the launch; the result is what closes the turn.
        expect(isSteeringPrompt(state({ launchedTurnActive: true, thinking: false }))).toBe(false);
    });
});
