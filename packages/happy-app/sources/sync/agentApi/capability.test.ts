import { describe, expect, it } from 'vitest';
import { AGENT_API_CAPABILITY_ID, machineSupportsAgentApi, shouldUseHappyHarnessAgentApi } from './capability';
import type { MachineCapabilitySnapshot } from '../lan/types';

function snapshot(entry: Partial<MachineCapabilitySnapshot['capabilities'][number]> | null): MachineCapabilitySnapshot {
    return {
        revision: 1,
        capabilities: entry === null ? [] : [{
            id: AGENT_API_CAPABILITY_ID,
            version: 1,
            kind: 'machine-service',
            state: 'available',
            providers: [{ providerId: 'daemon', providerKind: 'daemon', state: 'available' }],
            ...entry,
        }],
    };
}

describe('machineSupportsAgentApi', () => {
    it('is true only when the daemon advertises the agent-api capability as available', () => {
        expect(machineSupportsAgentApi(snapshot({}))).toBe(true);
        expect(machineSupportsAgentApi(snapshot({ state: 'unavailable' }))).toBe(false);
        expect(machineSupportsAgentApi(snapshot({ state: 'unknown' }))).toBe(false);
    });

    it('is false for an old daemon that publishes no agent-api capability, and for no snapshot at all', () => {
        expect(machineSupportsAgentApi(snapshot(null))).toBe(false);
        expect(machineSupportsAgentApi(snapshot({ id: 'gui', kind: 'session-runtime' }))).toBe(false);
        expect(machineSupportsAgentApi(null)).toBe(false);
        expect(machineSupportsAgentApi(undefined)).toBe(false);
    });
});

describe('shouldUseHappyHarnessAgentApi', () => {
    it('keeps a Happy Harness session on the Agent API for a daemon that advertises the capability, whatever the transient state', () => {
        for (const availability of ['unknown', 'unavailable', 'available', 'unsupported'] as const) {
            for (const hasBootstrap of [true, false]) {
                expect(shouldUseHappyHarnessAgentApi({
                    isHappyHarnessSession: true,
                    daemonSupportsAgentApi: true,
                    availability,
                    hasBootstrap,
                })).toBe(true);
            }
        }
    });

    it('keeps the legacy path for an old daemon without the capability, and uses a snapshot when one exists', () => {
        expect(shouldUseHappyHarnessAgentApi({
            isHappyHarnessSession: true,
            daemonSupportsAgentApi: false,
            availability: 'unavailable',
            hasBootstrap: false,
        })).toBe(false);
        expect(shouldUseHappyHarnessAgentApi({
            isHappyHarnessSession: true,
            daemonSupportsAgentApi: false,
            availability: 'unsupported',
            hasBootstrap: true,
        })).toBe(false);
        expect(shouldUseHappyHarnessAgentApi({
            isHappyHarnessSession: true,
            daemonSupportsAgentApi: false,
            availability: 'available',
            hasBootstrap: true,
        })).toBe(true);
    });

    it('never routes a non-Happy-Harness session through the Agent API', () => {
        expect(shouldUseHappyHarnessAgentApi({
            isHappyHarnessSession: false,
            daemonSupportsAgentApi: true,
            availability: 'available',
            hasBootstrap: true,
        })).toBe(false);
    });
});
