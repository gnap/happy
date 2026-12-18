/**
 * Which tag a server-issued session id names on this machine.
 *
 * The two names are not interchangeable and only this machine can relate them: the tag is the
 * CLI's own, made at spawn, and the id is the server's, made whenever the server answers. The log
 * on disk is keyed by `(tag, site)`, so every read addressed by id has to come through here first.
 *
 * It is a function of both stores because the live one is not the durable one. The process index
 * holds a session only while its process is up, and the log outlives it — so resolving through the
 * index alone made a read fail for exactly the sessions the LAN channel exists to serve: the ones
 * on a machine whose daemon has restarted and whose server is unreachable. The persisted store is
 * the same record the lifecycle log publishes, so a reader is never told an id that the history
 * route would then refuse.
 */

/** The fields of a live `TrackedSession` this resolution reads. */
export type LiveSessionName = {
    happySessionId?: string;
    sessionTag?: string;
    /** The stable local address: the uid for a local-first session, the server id otherwise. */
    wireId?: string;
    /** The public lineage name; a reader may address the session by it before a server id exists. */
    sessionUid?: string;
};

/** The fields of a `PersistedSession` this resolution reads. */
export type PersistedSessionName = {
    sessionTag?: string;
    sessionUid?: string;
    serverSessionId?: string;
};

/**
 * The tag for `sessionId`, or null when this machine cannot name it.
 *
 * An empty tag counts as absent throughout: the persisted store writes `''` for a session whose
 * tag was never reported, and an empty tag addresses no log at all. A live entry that matches the
 * id without carrying a tag therefore falls through to the persisted store rather than ending the
 * search — it is the same session, and the earlier run may well have written the name down.
 */
export function sessionTagOf(
    sessionId: string,
    live: Iterable<LiveSessionName>,
    persisted: Readonly<Record<string, PersistedSessionName>>,
): string | null {
    if (!sessionId) {
        return null;
    }
    for (const session of live) {
        // A local-first session is addressed by its uid (its wireId) before the server names it;
        // the server id remains one more way to reach the same process.
        if ((session.happySessionId === sessionId
            || session.wireId === sessionId
            || session.sessionUid === sessionId)
            && session.sessionTag) {
            return session.sessionTag;
        }
    }
    const direct = persisted[sessionId]?.sessionTag;
    if (direct) {
        return direct;
    }
    // The persisted store is keyed by the wire address, so a lookup by uid or server id has to
    // scan for the attribute when the keyed form differs.
    for (const session of Object.values(persisted)) {
        if ((session.sessionUid === sessionId || session.serverSessionId === sessionId) && session.sessionTag) {
            return session.sessionTag;
        }
    }
    return null;
}

/**
 * The server id a restarted local-first process should inherit before it has adopted one.
 *
 * The process opens its lineage by uid/tag while the server may be unreachable; the persisted
 * row still names the server id the App is addressing. Returning it here lets the daemon track
 * the live process under both names immediately instead of leaving sends and restarts unmatched.
 */
export function serverSessionIdForWebhook(args: {
    explicit?: string;
    wireId: string;
    sessionUid?: string;
    sessionTag?: string;
    persisted: Readonly<Record<string, PersistedSessionName>>;
}): string | undefined {
    if (args.explicit) return args.explicit;
    const direct = args.persisted[args.wireId]?.serverSessionId;
    if (direct) return direct;
    for (const record of Object.values(args.persisted)) {
        if ((args.sessionUid && record.sessionUid === args.sessionUid)
            || (args.sessionTag && record.sessionTag === args.sessionTag)) {
            if (record.serverSessionId) return record.serverSessionId;
        }
    }
    return undefined;
}

/** Resolve the persisted row behind a lifecycle spec by direct key, tag, uid or server id. */
export function persistedSessionForAddress<T extends PersistedSessionName & { serverSessionId?: string }>(
    persisted: Readonly<Record<string, T>>,
    spec: { sessionId?: string; tag?: string },
): T | undefined {
    if (spec.sessionId !== undefined) {
        const direct = persisted[spec.sessionId];
        if (direct !== undefined) return direct;
    }
    if (spec.tag !== undefined && spec.tag.length > 0) {
        const byTag = Object.values(persisted).find((row) => row.sessionTag === spec.tag);
        if (byTag !== undefined) return byTag;
    }
    if (spec.sessionId !== undefined) {
        return Object.values(persisted).find((row) =>
            row.sessionUid === spec.sessionId || row.serverSessionId === spec.sessionId);
    }
    return undefined;
}
