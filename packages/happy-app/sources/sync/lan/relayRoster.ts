import type { RelayDirectoryEntry } from './relayDirectory';
import type { LanSessionSummary } from './types';
import { dropDeletedDaemonSessionRows } from '../daemonSessionList';

/**
 * Which relay routes a roster read should use.
 *
 * The machine records this device keeps outlive the relay's live directory, so a cold start also
 * holds routes for machines the relay is no longer carrying. Asking all of them costs one
 * challenge-response each — two sequential requests on the same relay host — and puts the
 * machines that actually are online behind that queue, including the one a session is about to
 * open. The directory is the relay's own answer for which daemons it holds; when it knows any,
 * only those routes are worth asking. An empty directory (older relay, first launch, or the hub
 * still connecting) leaves the stored routes as the conservative fallback.
 */
export function selectRelayRosterEndpoints<T extends { machineId: string; baseUrl: string }>(
    endpoints: readonly T[],
    liveMachineIds: ReadonlySet<string>,
): T[] {
    const candidates = liveMachineIds.size > 0
        ? endpoints.filter((endpoint) => liveMachineIds.has(endpoint.machineId))
        : endpoints;
    const seen = new Set<string>();
    const selected: T[] = [];
    for (const endpoint of candidates) {
        // Two machine records can name the same relay tag after a clone/re-pair; the tag addresses
        // one daemon, so asking it twice is a duplicate roster rather than a second answer.
        if (seen.has(endpoint.baseUrl)) continue;
        seen.add(endpoint.baseUrl);
        selected.push(endpoint);
    }
    return selected;
}

/**
 * Roster answers the relay's directory already carries.
 *
 * Each daemon publishes its `GET /lan/sessions` session summaries to the relay, and the hub's
 * directory delivers them alongside the machine tags. Asking every machine for the same list over
 * a challenge-response and a full HTTP body can take seconds of relay latency; the directory is
 * already here, so its rows can be applied as the first roster and the direct read can confirm
 * revisions and tombstones behind it.
 *
 * A machine with no published sessions is left out rather than treated as an authoritative empty
 * roster: older daemons publish nothing to the directory, and a direct read is still the only
 * place that can say whether they have rows.
 */
export function rosterAnswersFromRelayDirectory(
    directory: Readonly<Record<string, RelayDirectoryEntry>>,
    endpoints: Readonly<Record<string, { baseUrl?: string } | undefined>>,
    deletedSessions: Readonly<Record<string, number>>,
    deletedSessionUids: Readonly<Record<string, number>>,
): Array<{
    machineId: string;
    via: 'relay';
    baseUrl: string;
    sessions: LanSessionSummary[];
}> {
    const answers: Array<{
        machineId: string;
        via: 'relay';
        baseUrl: string;
        sessions: LanSessionSummary[];
    }> = [];
    for (const [machineId, entry] of Object.entries(directory)) {
        if (entry.sessions.length === 0) continue;
        const sessions = dropDeletedDaemonSessionRows(entry.sessions, deletedSessions, deletedSessionUids);
        if (sessions.length === 0) continue;
        answers.push({
            machineId,
            via: 'relay',
            baseUrl: endpoints[machineId]?.baseUrl ?? '',
            sessions,
        });
    }
    return answers;
}
