import type { Metadata } from './storageTypes';

/** What the session's owner says it expects the session to be. */
export type ExpectedSessionStatus = 'online' | 'offline';

/**
 * The owner's expected online/offline state, when it can be known.
 *
 * Explicit metadata from the CLI is authoritative. Absent on sessions from older CLIs: those
 * keep the previous channel/report-based behavior.
 */
export function getExpectedSessionStatus(
    metadata: Pick<Metadata, 'expectedStatus'> | null | undefined,
): ExpectedSessionStatus | undefined {
    const status = metadata?.expectedStatus;
    if (status === 'online' || status === 'offline') return status;
    return undefined;
}

/** When the owner stated the current expectation, if it said. */
export function getExpectedStatusSince(
    metadata: Pick<Metadata, 'expectedStatusSince'> | null | undefined,
): number | undefined {
    const at = metadata?.expectedStatusSince;
    return typeof at === 'number' && Number.isFinite(at) ? at : undefined;
}
