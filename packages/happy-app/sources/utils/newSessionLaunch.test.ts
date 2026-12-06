import { describe, expect, it } from 'vitest';
import { newSessionLaunchState, type NewSessionLaunchInput } from './newSessionLaunch';

const ready: NewSessionLaunchInput = {
    hasMachine: true,
    hasPath: true,
    machineOnline: true,
    detectionComplete: true,
    agentAvailable: true,
    creating: false,
};

describe('newSessionLaunchState', () => {
    it('allows a ready target', () => {
        expect(newSessionLaunchState(ready)).toEqual({ canCreate: true, block: null });
    });

    it('blocks in the order the reader can fix the cause', () => {
        expect(newSessionLaunchState({ ...ready, hasMachine: false, hasPath: false }).block).toBe('no-machine');
        expect(newSessionLaunchState({ ...ready, hasPath: false, machineOnline: false }).block).toBe('no-path');
        expect(newSessionLaunchState({ ...ready, machineOnline: false, agentAvailable: false }).block).toBe('machine-offline');
        expect(newSessionLaunchState({ ...ready, agentAvailable: false }).block).toBe('agent-unavailable');
    });

    it('does not treat a pending CLI probe as absence', () => {
        expect(newSessionLaunchState({ ...ready, detectionComplete: false, agentAvailable: false }))
            .toEqual({ canCreate: true, block: null });
    });

    it('disables the action while a spawn is in flight without a warning', () => {
        expect(newSessionLaunchState({ ...ready, creating: true })).toEqual({ canCreate: false, block: null });
    });
});
