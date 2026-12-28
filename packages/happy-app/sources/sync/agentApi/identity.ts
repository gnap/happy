/**
 * The daemon-resolvable name for a session's `/v0/agents/:id` routes.
 *
 * The App's row key can outlive a server delete/recreate: the row keeps its old id while the
 * daemon roster has moved to a new server id, session tag and lineage uid. The daemon resolves
 * those aliases but not the stale row key, so Agent API wire calls address one of them while the
 * App's store and UI keep the stable row key.
 */
export function agentApiAgentIdForSession(session: {
    id: string;
    daemonTag?: string;
    sessionUid?: string;
    serverSessionId?: string;
    metadata?: { sessionUid?: string } | null;
}): string {
    return session.daemonTag
        ?? session.sessionUid
        ?? session.metadata?.sessionUid
        ?? session.serverSessionId
        ?? session.id;
}
