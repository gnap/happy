import type { Metadata } from './storageTypes';
import { isRigMetadata } from './rigMetadata';

/** What the session's owner says it expects the session to be. */
export type ExpectedSessionStatus = 'online' | 'offline';

/**
 * The owner's expected online/offline state, when it can be known.
 *
 * Explicit metadata from the CLI is authoritative. Happy Agent does not publish that field, but
 * its sessions are durable agents owned by its daemon rather than child processes: a rig session
 * stays expected online until it is archived or paused. Keeping this fallback on our side means
 * the App does not depend on an upstream Happy Agent metadata change to avoid reading its idle
 * sessions as offline from the server's presence timeout.
 *
 * Absent on other sessions from older CLIs: those keep the previous channel/report-based behavior.
 */
export function getExpectedSessionStatus(
    metadata: Pick<Metadata, 'expectedStatus' | 'client' | 'lifecycleState'> | null | undefined,
): ExpectedSessionStatus | undefined {
    const status = metadata?.expectedStatus;
    if (status === 'online' || status === 'offline') return status;
    if (isRigMetadata(metadata)) {
        const lifecycle = metadata?.lifecycleState;
        if (lifecycle === 'archived' || lifecycle === 'paused' || lifecycle === 'archiveRequested') {
            return 'offline';
        }
        return 'online';
    }
    return undefined;
}

/** When the owner stated the current expectation, if it said. */
export function getExpectedStatusSince(
    metadata: Pick<Metadata, 'expectedStatusSince'> | null | undefined,
): number | undefined {
    const at = metadata?.expectedStatusSince;
    return typeof at === 'number' && Number.isFinite(at) ? at : undefined;
}
