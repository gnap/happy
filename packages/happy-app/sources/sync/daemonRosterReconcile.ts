import type { DaemonSessionEntry } from './daemonSessionList';

/** The identity fields a daemon publishes for one row. */
export type DaemonRosterIdentity = {
    happySessionId?: string;
    sessionUid?: string;
    tag?: string;
    serverSessionId?: string;
};

export type DaemonRosterAnswerNames = {
    machineId: string;
    sessions: readonly DaemonRosterIdentity[];
};

/** Every alias each answering machine named, for pruning rows it no longer owns. */
export function daemonRosterNamesByMachine(
    answers: readonly DaemonRosterAnswerNames[],
): Map<string, Set<string>> {
    const byMachine = new Map<string, Set<string>>();
    for (const answer of answers) {
        let names = byMachine.get(answer.machineId);
        if (!names) {
            names = new Set<string>();
            byMachine.set(answer.machineId, names);
        }
        for (const summary of answer.sessions) {
            if (summary.happySessionId) names.add(summary.happySessionId);
            if (summary.sessionUid) names.add(summary.sessionUid);
            if (summary.tag) names.add(summary.tag);
            if (summary.serverSessionId) names.add(summary.serverSessionId);
        }
    }
    return byMachine;
}

type ReconcilableSession = {
    id: string;
    origin?: 'daemon' | 'server';
    updatedAt: number;
    sessionUid?: string;
    serverSessionId?: string;
    daemonTag?: string;
    metadata?: { machineId?: string; sessionUid?: string } | null;
};

/**
 * Daemon-origin rows that a fresh roster from their own machine no longer names.
 *
 * Only machines that answered this round are considered, and a row updated within the grace
 * window is kept so a listing captured just before a spawn cannot delete the new row. Rows of
 * machines that did not answer may simply be offline and stay.
 */
export function staleDaemonSessionIds(
    sessions: readonly ReconcilableSession[],
    namesByMachine: ReadonlyMap<string, ReadonlySet<string>>,
    now: number,
    graceMs: number = 120_000,
): string[] {
    const stale: string[] = [];
    for (const session of sessions) {
        if (session.origin !== 'daemon') continue;
        const machineId = session.metadata?.machineId;
        if (!machineId) continue;
        const names = namesByMachine.get(machineId);
        if (!names) continue;
        if (session.updatedAt > now - graceMs) continue;
        const aliases = [
            session.id,
            session.sessionUid,
            session.serverSessionId,
            session.daemonTag,
            session.metadata?.sessionUid,
        ];
        if (!aliases.some((alias) => alias !== undefined && names.has(alias))) {
            stale.push(session.id);
        }
    }
    return stale;
}

/**
 * A machine-owned row survives a full server refresh only when it is a local-first lineage
 * (addressed by its public uid) or still listed as local-first by a live daemon. A daemon-origin
 * row keyed by a server id is the server's record and must be replaced or dropped by the server.
 */
export function retainDaemonSessionOnFullRefresh(
    session: ReconcilableSession,
    daemonList: Readonly<Record<string, DaemonSessionEntry>>,
): boolean {
    return session.origin === 'daemon' && (
        session.sessionUid !== undefined
        || session.metadata?.sessionUid !== undefined
        || daemonList[session.id]?.localFirst === true
    );
}


/**
 * Whether a roster summary's agentState ciphertext may replace the state already held.
 *
 * The daemon strips agentState ciphertext for versions the client reported as known while it may
 * still include newer metadata in the same summary. `undefined` therefore means "unchanged, no
 * bytes sent", not "empty state": decrypting it yields `{}` and would drop fields such as
 * `lanSocket`, flipping the session to the server channel until a later real agentState arrives.
 */
export function daemonAgentStateCanReplace(
    summary: { agentState?: string | null; agentStateVersion?: number },
    existing: { agentState: unknown; agentStateVersion?: number } | undefined,
): boolean {
    if (summary.agentState === undefined || summary.agentStateVersion === undefined) {
        return false;
    }
    if (existing === undefined) {
        return true;
    }
    return (existing.agentStateVersion ?? 0) < summary.agentStateVersion
        || existing.agentState === null;
}
