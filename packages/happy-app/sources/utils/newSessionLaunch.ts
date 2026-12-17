/**
 * Whether the new-session composer may start a process, and if not, why.
 *
 * The machine and CLI are as much a precondition as a path: a spawn on an offline machine or
 * for an agent whose CLI is not installed cannot succeed, and the button used to accept it and
 * surface the failure after the fact. The order is the order the reader can fix them: choose a
 * machine, choose a directory, bring the machine online, then install the agent's CLI.
 */
export type NewSessionLaunchInput = {
    hasMachine: boolean;
    hasPath: boolean;
    machineOnline: boolean;
    /** False until the CLI probe has answered; pending is not evidence of absence. */
    detectionComplete: boolean;
    agentAvailable: boolean;
    creating: boolean;
};

export type NewSessionLaunchBlock =
    | 'no-machine'
    | 'no-path'
    | 'machine-offline'
    | 'agent-unavailable';

export function newSessionLaunchState(input: NewSessionLaunchInput): {
    canCreate: boolean;
    block: NewSessionLaunchBlock | null;
} {
    let block: NewSessionLaunchBlock | null = null;
    if (!input.hasMachine) {
        block = 'no-machine';
    } else if (!input.hasPath) {
        block = 'no-path';
    } else if (!input.machineOnline) {
        block = 'machine-offline';
    } else if (input.detectionComplete && !input.agentAvailable) {
        block = 'agent-unavailable';
    }
    return { canCreate: block === null && !input.creating, block };
}
