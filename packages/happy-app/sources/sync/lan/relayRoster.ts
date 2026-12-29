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
