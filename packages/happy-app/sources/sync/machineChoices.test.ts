import { describe, expect, it } from 'vitest';
import type { Machine } from './storageTypes';
import {
    canonicalMachineId,
    collectMachineChoices,
    machineChoiceFor,
    machineName,
} from './machineChoices';

function machine(id: string, metadata: Partial<Machine['metadata']>, active = true): Machine {
    return {
        id,
        seq: 1,
        createdAt: 0,
        updatedAt: 0,
        active,
        activeAt: active ? 10 : 0,
        metadata: {
            host: id,
            platform: 'darwin',
            happyCliVersion: '1.0.0',
            happyHomeDir: '/tmp/.happy',
            homeDir: '/tmp',
            ...metadata,
        } as Machine['metadata'],
        metadataVersion: 1,
        daemonState: null,
        daemonStateVersion: 0,
    };
}

describe('machine choices', () => {
    it('keeps one choice per machine, in list order', () => {
        const choices = collectMachineChoices([
            machine('first', { displayName: 'MacBook' }),
            machine('second', { host: 'studio' }, false),
        ]);
        expect(choices.map((choice) => [choice.id, choice.name, choice.online])).toEqual([
            ['first', 'MacBook', true],
            ['second', 'studio', false],
        ]);
    });

    it('resolves a machine id to its choice and leaves unknown ids alone', () => {
        const choices = collectMachineChoices([machine('first', { displayName: 'MacBook' })]);
        expect(machineChoiceFor('first', choices)?.name).toBe('MacBook');
        expect(canonicalMachineId('first', choices)).toBe('first');
        expect(canonicalMachineId('unknown', choices)).toBe('unknown');
        expect(canonicalMachineId(null, choices)).toBeNull();
    });

    it('falls back to host when a machine has no display name', () => {
        expect(machineName(machine('host-only', { host: 'studio' }))).toBe('studio');
        expect(machineName(null)).toBe('Unknown machine');
    });
});
