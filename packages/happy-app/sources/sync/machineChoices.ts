import type { Machine } from './storageTypes';

/**
 * One computer as a person sees it.
 *
 * A machine is one daemon registration. The picker works in choices so a caller keeps one shape
 * whether it reads a machine list or resolves a session's machine id.
 */
export type MachineChoice = {
    /** The stable id a picker selects. */
    id: string;
    name: string;
    /** Every machine id represented by this choice. */
    machineIds: string[];
    machines: Machine[];
    /** True when the machine is reachable by the server's own flag. */
    online: boolean;
    activeAt: number;
};

function nonEmpty(value: string | null | undefined): string | undefined {
    return value && value.trim() !== '' ? value : undefined;
}

export function machineName(machine: Machine | null | undefined): string {
    return nonEmpty(machine?.metadata?.displayName)
        ?? nonEmpty(machine?.metadata?.host)
        ?? 'Unknown machine';
}

/** The machines behind a list, each id once, in list order. */
export function collectMachineChoices(machines: Machine[]): MachineChoice[] {
    const seen = new Set<string>();
    const choices: MachineChoice[] = [];
    for (const machine of machines) {
        if (seen.has(machine.id)) continue;
        seen.add(machine.id);
        choices.push({
            id: machine.id,
            name: machineName(machine),
            machineIds: [machine.id],
            machines: [machine],
            online: machine.active,
            activeAt: machine.activeAt,
        });
    }
    return choices;
}

/** Maps each machine id to the choice it belongs to. */
export function machineChoiceIndex(choices: MachineChoice[]): Map<string, MachineChoice> {
    const index = new Map<string, MachineChoice>();
    for (const choice of choices) {
        for (const id of choice.machineIds) {
            index.set(id, choice);
        }
    }
    return index;
}

/** The choice a machine id belongs to, or undefined when it is not in the list. */
export function machineChoiceFor(
    machineId: string | null | undefined,
    choices: MachineChoice[],
): MachineChoice | undefined {
    if (!machineId) {
        return undefined;
    }
    return machineChoiceIndex(choices).get(machineId);
}

/** The id a picker uses for a machine; an unknown id is left alone. */
export function canonicalMachineId(
    machineId: string | null | undefined,
    choices: MachineChoice[],
): string | null {
    if (!machineId) {
        return null;
    }
    return machineChoiceFor(machineId, choices)?.id ?? machineId;
}
