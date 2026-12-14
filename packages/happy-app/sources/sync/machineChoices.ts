import type { Machine } from './storageTypes';

/**
 * One computer, as a person sees it.
 *
 * Every daemon registers a machine of its own, so a computer that runs both the Happy CLI and
 * Happy Agent arrives as two. Happy Agent publishes `siblingMachineId` pointing at the Happy CLI
 * machine; following those pointers both ways, all the way out, joins one computer's machines.
 *
 * Mirrors the official client's `machineChoices.ts` / `MachineChoice`. Grouping is display and
 * selection only: each session keeps the machine id its daemon gave it.
 */
export type MachineChoice = {
    /** The stable id a picker selects: the Happy CLI machine when one is present. */
    id: string;
    name: string;
    /** Every machine on this computer. */
    machineIds: string[];
    machines: Machine[];
    /** The daemon the Happy CLI runs, if any. */
    happyMachine: Machine | null;
    /** The daemon Happy Agent runs, if any. */
    rigMachine: Machine | null;
    /** True when any daemon on this computer is reachable by the server's own flag. */
    online: boolean;
    activeAt: number;
};

/** Any of the marks Happy Agent leaves on its machine record. */
export function isRigMachine(machine: Machine | null | undefined): boolean {
    const metadata = machine?.metadata;
    return metadata?.machineKind === 'rig'
        || metadata?.rigOnly === true
        || metadata?.client?.id === 'rig'
        || metadata?.cliAvailability?.rig === true;
}

function nonEmpty(value: string | null | undefined): string | undefined {
    return value && value.trim() !== '' ? value : undefined;
}

export function machineName(machine: Machine | null | undefined): string {
    return nonEmpty(machine?.metadata?.displayName)
        ?? nonEmpty(machine?.metadata?.host)
        ?? 'Unknown machine';
}

/** Reachable first, then most recently active; ties keep list order. */
function preferLiveliest(machines: Machine[]): Machine | null {
    let best: Machine | null = null;
    for (const machine of machines) {
        if (!best) {
            best = machine;
            continue;
        }
        if (machine.active !== best.active) {
            if (machine.active) {
                best = machine;
            }
        } else if (machine.activeAt > best.activeAt) {
            best = machine;
        }
    }
    return best;
}

function computerName(happy: Machine | null, rig: Machine | null): string {
    const named = happy ?? rig;
    if (!named) {
        return 'Unknown machine';
    }
    // Happy Agent's display name carries a suffix that only tells it apart from its sibling, so
    // a computer with only Happy Agent goes by host.
    if (!happy) {
        const host = nonEmpty(named.metadata?.host);
        if (host) {
            return host;
        }
    }
    return machineName(named);
}

/**
 * Every sibling pointer and the machines that write it, in list order: the backward half of
 * `pairedMachineIds`, read once for the whole list rather than once per machine.
 */
function siblingPointers(machines: Machine[]): Map<string, string[]> {
    const pointers = new Map<string, string[]>();
    for (const machine of machines) {
        const sibling = nonEmpty(machine.metadata?.siblingMachineId);
        if (!sibling) {
            continue;
        }
        const writers = pointers.get(sibling);
        if (writers) {
            writers.push(machine.id);
        } else {
            pointers.set(sibling, [machine.id]);
        }
    }
    return pointers;
}

function pairedMachineIds(machine: Machine, pointers: Map<string, string[]>): string[] {
    const ids = [machine.id];
    const seen = new Set(ids);
    const sibling = nonEmpty(machine.metadata?.siblingMachineId);
    if (sibling && !seen.has(sibling)) {
        seen.add(sibling);
        ids.push(sibling);
    }
    for (const candidate of pointers.get(machine.id) ?? []) {
        if (!seen.has(candidate)) {
            seen.add(candidate);
            ids.push(candidate);
        }
    }
    return ids;
}

/** Pairing is followed all the way out: two Happy Agent registrations naming the same Happy CLI machine are one computer. */
function connectedMachineIds(
    start: Machine,
    byId: Map<string, Machine>,
    pointers: Map<string, string[]>,
): string[] {
    const found = [start.id];
    const seen = new Set(found);
    const pending = [start];
    while (pending.length > 0) {
        const machine = pending.pop()!;
        for (const id of pairedMachineIds(machine, pointers)) {
            const paired = byId.get(id);
            if (!paired || seen.has(id)) {
                continue;
            }
            seen.add(id);
            found.push(id);
            pending.push(paired);
        }
    }
    return found;
}

/**
 * The computers behind `machines`, each once, in the order their first machine appears. Two
 * machines that only share a host name stay apart: they may be different accounts or containers.
 */
export function collectMachineChoices(machines: Machine[]): MachineChoice[] {
    const byId = new Map<string, Machine>();
    for (const machine of machines) {
        if (!byId.has(machine.id)) {
            byId.set(machine.id, machine);
        }
    }
    const pointers = siblingPointers(machines);
    const grouped = new Set<string>();
    const choices: MachineChoice[] = [];
    for (const machine of machines) {
        if (grouped.has(machine.id)) {
            continue;
        }
        const ids = connectedMachineIds(machine, byId, pointers);
        for (const id of ids) {
            grouped.add(id);
        }
        const group = ids
            .map((id) => byId.get(id))
            .filter((candidate): candidate is Machine => candidate !== undefined);
        // A computer can collect several Happy Agent registrations; the reachable one wins, then
        // the most recent.
        const rig = preferLiveliest(group.filter((candidate) => isRigMachine(candidate)));
        const happy = preferLiveliest(group.filter((candidate) => !isRigMachine(candidate)));
        const representative = happy ?? rig ?? machine;
        choices.push({
            id: representative.id,
            name: computerName(happy, rig),
            machineIds: ids,
            machines: group,
            happyMachine: happy,
            rigMachine: rig,
            online: group.some((candidate) => candidate.active),
            activeAt: group.reduce((latest, candidate) => Math.max(latest, candidate.activeAt), 0),
        });
    }
    return choices;
}

/** Maps each machine id on a computer to the choice it belongs to. */
export function machineChoiceIndex(choices: MachineChoice[]): Map<string, MachineChoice> {
    const index = new Map<string, MachineChoice>();
    for (const choice of choices) {
        for (const id of choice.machineIds) {
            index.set(id, choice);
        }
    }
    return index;
}

/** The computer a machine belongs to, or undefined when it is not in the list. */
export function machineChoiceFor(
    machineId: string | null | undefined,
    choices: MachineChoice[],
): MachineChoice | undefined {
    if (!machineId) {
        return undefined;
    }
    return machineChoiceIndex(choices).get(machineId);
}

/**
 * The id a picker uses for a machine, following its sibling group. An unknown id is left alone:
 * a session may name a machine this list has not seen, and it must not silently become another.
 */
export function canonicalMachineId(
    machineId: string | null | undefined,
    choices: MachineChoice[],
): string | null {
    if (!machineId) {
        return null;
    }
    return machineChoiceFor(machineId, choices)?.id ?? machineId;
}
