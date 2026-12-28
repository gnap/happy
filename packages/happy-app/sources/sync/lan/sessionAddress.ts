/**
 * The name a daemon's own routes resolve for one App row.
 *
 * A normal row's id is already a daemon name. A local-first row is named by its uid, with the
 * server id only an attribute. A row that survived a server delete/recreate can keep an older id
 * while the daemon roster has moved on to the new server id — the daemon resolves the new id, the
 * uid and the tag, never the retired id. App stores, route params and message keys stay on the row
 * id; only requests to a daemon use this name.
 */
export function daemonSessionIdForRow(rowId: string, session: {
    id: string;
    daemonTag?: string;
    sessionUid?: string;
    serverSessionId?: string;
    metadata?: { sessionUid?: string } | null;
} | null | undefined): string {
    if (!session) return rowId;
    const serverId = session.serverSessionId;
    if (!serverId || serverId === rowId) return rowId;
    const lineage = session.sessionUid ?? session.metadata?.sessionUid;
    if (rowId === lineage || rowId === session.daemonTag) return rowId;
    return serverId;
}
