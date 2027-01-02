import type { MachineCapabilitySnapshot } from '../lan/types';
import type { AgentApiAvailability } from './store';

/**
 * The machine capability a daemon advertises when it serves the Happy Harness Agent API.
 *
 * This is a property of the daemon, not of any one session and not of the connection: a daemon
 * that serves `/v0` advertises it on every roster answer, and the App keeps the snapshot so a cold
 * start (or a degraded server) does not have to ask again before it knows.
 */
export const AGENT_API_CAPABILITY_ID = 'agent-api';

/**
 * Whether a daemon's published machine capability snapshot says it serves the Agent API
 * (`/v0`, AgentWire and Agent API SSE).
 *
 * Only a snapshot that actually lists the capability as `available` counts. A daemon from before
 * the capability existed, a daemon that publishes no snapshot at all, and one whose snapshot never
 * reached this device all read as unsupported — which is what keeps the legacy server send path
 * available to exactly the daemons that have no other one.
 */
export function machineSupportsAgentApi(snapshot: MachineCapabilitySnapshot | null | undefined): boolean {
    if (!snapshot) return false;
    const entry = snapshot.capabilities?.find((candidate) => candidate.id === AGENT_API_CAPABILITY_ID);
    return entry?.state === 'available';
}

/**
 * Whether a send for this session goes by the Happy Harness Agent API rather than the legacy
 * outbox.
 *
 * The daemon's declared capability decides it. A daemon that serves the Agent API is never sent
 * the legacy server copy — even when its first snapshot has not landed, no send target resolves
 * right now, or the server is degraded — because that copy is exactly what the session cannot
 * read while the server is down. A daemon that does not advertise the capability is an older
 * build with no `/v0`, so the legacy path stays available to it; the bootstrap-snapshot check is
 * kept only as a compatibility fallback for such a daemon whose snapshot happens to exist.
 */
export function shouldUseHappyHarnessAgentApi(args: {
    isHappyHarnessSession: boolean;
    daemonSupportsAgentApi: boolean;
    availability: AgentApiAvailability | undefined;
    hasBootstrap: boolean;
}): boolean {
    if (!args.isHappyHarnessSession) return false;
    if (args.daemonSupportsAgentApi) return true;
    return args.availability !== 'unsupported' && args.hasBootstrap;
}
