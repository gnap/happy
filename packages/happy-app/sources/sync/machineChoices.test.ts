import { describe, expect, it } from 'vitest';
import type { Machine } from './storageTypes';
import {
    canonicalMachineId,
    collectMachineChoices,
    isRigMachine,
    machineChoiceFor,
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

const happy = machine('happy-machine', { displayName: 'MacBook' });
const rig = machine('rig-machine', {
    host: 'macbook',
    displayName: 'MacBook (Happy Agent)',
    machineKind: 'rig',
    client: { id: 'rig' },
    siblingMachineId: 'happy-machine',
});

describe('machine choices', () => {
    it('recognizes the marks Happy Agent leaves on a machine record', () => {
        expect(isRigMachine(rig)).toBe(true);
        expect(isRigMachine(machine('kind', { machineKind: 'rig' }))).toBe(true);
        expect(isRigMachine(machine('only', { rigOnly: true }))).toBe(true);
        expect(isRigMachine(machine('client', { client: { id: 'rig' } }))).toBe(true);
        expect(isRigMachine(machine('availability', { cliAvailability: { rig: true } }))).toBe(true);
        expect(isRigMachine(happy)).toBe(false);
        expect(isRigMachine(null)).toBe(false);
    });

    it('joins a sibling pair into one computer, named and id-ed by the Happy CLI machine', () => {
        const choices = collectMachineChoices([rig, happy]);
        expect(choices).toHaveLength(1);
        expect(choices[0]).toMatchObject({
            id: 'happy-machine',
            name: 'MacBook',
            machineIds: expect.arrayContaining(['happy-machine', 'rig-machine']),
            online: true,
        });
        expect(choices[0].happyMachine?.id).toBe('happy-machine');
        expect(choices[0].rigMachine?.id).toBe('rig-machine');
    });

    it('follows the pointer from either direction and all the way out', () => {
        const secondRig = machine('rig-two', {
            machineKind: 'rig',
            siblingMachineId: 'happy-machine',
        }, false);
        const choices = collectMachineChoices([secondRig, happy, rig]);
        expect(choices).toHaveLength(1);
        expect(choices[0].machineIds).toEqual(expect.arrayContaining([
            'happy-machine',
            'rig-machine',
            'rig-two',
        ]));
        // The reachable rig wins over the inactive one; both stay on the computer.
        expect(choices[0].rigMachine?.id).toBe('rig-machine');
    });

    it('keeps machines that share only a host name apart', () => {
        const other = machine('other-account', { host: 'macbook' });
        const choices = collectMachineChoices([happy, rig, other]);
        expect(choices).toHaveLength(2);
    });

    it('canonicalizes any id in a pair to the computer id', () => {
        const choices = collectMachineChoices([happy, rig]);
        expect(canonicalMachineId('rig-machine', choices)).toBe('happy-machine');
        expect(canonicalMachineId('happy-machine', choices)).toBe('happy-machine');
        expect(canonicalMachineId('unknown-machine', choices)).toBe('unknown-machine');
        expect(canonicalMachineId(null, choices)).toBeNull();
        expect(machineChoiceFor('rig-machine', choices)?.name).toBe('MacBook');
    });

    it('uses the host, not Happy Agent\'s sibling suffix, when the computer has only a rig', () => {
        const choices = collectMachineChoices([machine('rig-only', {
            host: 'studio',
            displayName: 'Studio (Happy Agent)',
            machineKind: 'rig',
            siblingMachineId: 'missing-happy',
        })]);
        expect(choices).toHaveLength(1);
        expect(choices[0].id).toBe('rig-only');
        expect(choices[0].name).toBe('studio');
    });
});
