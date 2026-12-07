import { describe, expect, it } from 'vitest';
import { RESTART_REPEAT_WINDOW_MS } from './restartTracker';
import { restartDecision } from './restartDecision';

const NOW = 1_000_000;

function decide(overrides: Partial<Parameters<typeof restartDecision>[0]> = {}) {
    return restartDecision({
        currentGeneration: 3,
        inFlight: false,
        now: NOW,
        ...overrides,
    });
}

describe('restartDecision', () => {
    it('performs a first restart and returns the next generation', () => {
        expect(decide()).toEqual({ kind: 'proceed', generation: 4 });
    });

    it('performs a restart asked for at the current generation', () => {
        expect(decide({ expectGeneration: 3 })).toEqual({ kind: 'proceed', generation: 4 });
    });

    it('answers a repeat made against the previous generation as already applied', () => {
        expect(decide({ expectGeneration: 2 })).toEqual({ kind: 'already-applied', generation: 3 });
    });

    it('realizes an existing want instead of bumping it', () => {
        // The process is at 1, the log already says the session should be at 2. A restart is the
        // work that reaches 2; making a new generation 3 would ask for a restart that is already
        // pending.
        expect(decide({ currentGeneration: 1, desiredGeneration: 2 })).toEqual({ kind: 'proceed', generation: 2 });
        expect(decide({ currentGeneration: 1, desiredGeneration: 2, expectGeneration: 1 }))
            .toEqual({ kind: 'proceed', generation: 2 });
        expect(decide({ currentGeneration: 1, desiredGeneration: 2, expectGeneration: 2 }))
            .toEqual({ kind: 'proceed', generation: 2 });
    });

    it('still refuses a caller beyond the desired generation', () => {
        expect(decide({ currentGeneration: 1, desiredGeneration: 2, expectGeneration: 3 }))
            .toEqual({ kind: 'refuse-ahead', currentGeneration: 1 });
    });

    it('starts a new generation only once the want has been observed', () => {
        expect(decide({ currentGeneration: 2, desiredGeneration: 2, expectGeneration: 2 }))
            .toEqual({ kind: 'proceed', generation: 3 });
    });

    it('adopts the caller generation when this machine has no record', () => {
        // A PID-recovered session after a daemon restart has generation 0, which means unknown.
        // Treating it as a real generation deadlocked the App's restart at "machine 0, request 1".
        expect(decide({ currentGeneration: 0, expectGeneration: 1 })).toEqual({ kind: 'proceed', generation: 1 });
        expect(decide({ currentGeneration: 0, expectGeneration: 4 })).toEqual({ kind: 'proceed', generation: 4 });
    });

    it('treats a caller generation of zero as unknown once the machine has a generation', () => {
        // A server-imported or local-first row reports 0 because it has no generation, not because
        // the process is at zero. Refusing it as "already applied" left the session un-restartable.
        expect(decide({ currentGeneration: 3, expectGeneration: 0 })).toEqual({ kind: 'proceed', generation: 4 });
    });

    it('refuses a request ahead of this machine', () => {
        expect(decide({ expectGeneration: 4 })).toEqual({ kind: 'refuse-ahead', currentGeneration: 3 });
    });

    it('reports an in-flight restart rather than performing it again', () => {
        expect(decide({ inFlight: true })).toEqual({ kind: 'in-flight', generation: 3 });
    });

    it('prefers in-flight over already-applied for a caller holding the pre-bump generation', () => {
        // The generation is bumped when the work starts. A caller that read it before the bump
        // must not be told the restart finished while it is still replacing the process.
        expect(decide({ expectGeneration: 2, inFlight: true })).toEqual({ kind: 'in-flight', generation: 3 });
    });

    it('refuses ahead even while another restart is in flight', () => {
        expect(decide({ expectGeneration: 5, inFlight: true })).toEqual({ kind: 'refuse-ahead', currentGeneration: 3 });
    });

    it('treats a generation-less repeat inside the window as done', () => {
        expect(decide({ finishedAt: NOW - 1_000 })).toEqual({ kind: 'already-restarted', generation: 3 });
    });

    it('treats a repeat at the current generation inside the window as done', () => {
        expect(decide({ expectGeneration: 3, finishedAt: NOW - 1_000 })).toEqual({ kind: 'already-restarted', generation: 3 });
    });

    it('performs the restart once the window has run out', () => {
        expect(decide({ finishedAt: NOW - RESTART_REPEAT_WINDOW_MS })).toEqual({ kind: 'proceed', generation: 4 });
    });

    it('does not apply the window when the caller is explicitly behind', () => {
        expect(decide({ expectGeneration: 1, finishedAt: NOW - 1_000 })).toEqual({ kind: 'already-applied', generation: 3 });
    });

    it('honours a caller-supplied window', () => {
        expect(decide({ finishedAt: NOW - 100, repeatWindowMs: 50 })).toEqual({ kind: 'proceed', generation: 4 });
    });
});
