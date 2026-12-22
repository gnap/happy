/**
 * The reserved route name meaning "no proxy at all".
 *
 * It is not a route a machine serves: it is the profile saying the agent should reach the
 * network with nothing in its environment pointing elsewhere. Kept in the picker as a value
 * rather than as the absence of one, because a profile that still names a SOCKS5 hop would
 * otherwise keep routing when its route is cleared.
 */
export const DIRECT_ROUTE = 'direct';

/**
 * The relay route names a profile editor can offer.
 *
 * The relay offers one list of route names to every recognized account, and each daemon also
 * publishes the names it actually serves. A profile is account-level and may run anywhere, so the
 * picker offers the union of those two — plus whatever this profile already stores, so a route on
 * a machine that is offline (or no longer known) is not silently dropped from its own profile.
 *
 * Whether a name is servable on the machine a session lands on is decided there, by the session:
 * a route it does not serve fails closed rather than falling back to a direct connection.
 */
export function collectProxyRoutes(
    machines: Array<{ metadata?: { proxyRoutes?: string[] } | null } | null | undefined>,
    current?: string,
    relayRoutes: readonly string[] = [],
): string[] {
    const names = new Set<string>();
    for (const machine of machines) {
        for (const name of machine?.metadata?.proxyRoutes ?? []) {
            const trimmed = typeof name === 'string' ? name.trim() : '';
            if (trimmed) names.add(trimmed);
        }
    }
    for (const name of relayRoutes) {
        const trimmed = typeof name === 'string' ? name.trim() : '';
        if (trimmed) names.add(trimmed);
    }
    const selected = current?.trim();
    if (selected) names.add(selected);
    return [...names].sort();
}
