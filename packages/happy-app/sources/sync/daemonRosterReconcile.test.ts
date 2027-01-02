import { describe, expect, it } from 'vitest';
import {
    daemonAgentStateCanReplace,
    daemonRosterNamesByMachine,
    retainDaemonSessionOnFullRefresh,
    staleDaemonSessionIds,
} from './daemonRosterReconcile';
import type { DaemonSessionEntry } from './daemonSessionList';

function row(overrides: Partial<Parameters<typeof staleDaemonSessionIds>[0][number]> = {}) {
    return {
        id: 'row-1',
        origin: 'daemon' as const,
        updatedAt: 1,
        metadata: { machineId: 'machine-1' },
        ...overrides,
    };
}

describe('daemonRosterReconcile', () => {
    it('collects every alias a machine answered with', () => {
        const names = daemonRosterNamesByMachine([{
            machineId: 'machine-1',
            sessions: [{ happySessionId: 'srv', sessionUid: 'uid', tag: 'tag', serverSessionId: 'srv-2' }],
        }]);
        expect(names.get('machine-1')).toEqual(new Set(['srv', 'uid', 'tag', 'srv-2']));
    });

    it('prunes old daemon rows an answering machine no longer names', () => {
        const names = daemonRosterNamesByMachine([{
            machineId: 'machine-1',
            sessions: [{ sessionUid: 'kept' }],
        }]);
        expect(staleDaemonSessionIds([
            row({ id: 'stale', sessionUid: 'gone' }),
            row({ id: 'kept', sessionUid: 'kept' }),
            row({ id: 'other-machine', metadata: { machineId: 'machine-2' } }),
            row({ id: 'server-row', origin: 'server' }),
        ], names, 200_000)).toEqual(['stale']);
    });

    it('protects a row created inside the grace window', () => {
        const names = daemonRosterNamesByMachine([{ machineId: 'machine-1', sessions: [] }]);
        expect(staleDaemonSessionIds([row({ updatedAt: 100_000 })], names, 200_000)).toEqual([]);
        expect(staleDaemonSessionIds([row({ updatedAt: 50_000 })], names, 200_000)).toEqual(['row-1']);
    });


    it('does not replace agentState when the roster omitted its ciphertext', () => {
        const existing = { agentState: { lanSocket: true }, agentStateVersion: 3 };
        expect(daemonAgentStateCanReplace({ agentStateVersion: 3 }, existing)).toBe(false);
        expect(daemonAgentStateCanReplace({ agentStateVersion: 4 }, existing)).toBe(false);
        expect(daemonAgentStateCanReplace({ agentState: 'cipher', agentStateVersion: 3 }, existing)).toBe(false);
        expect(daemonAgentStateCanReplace({ agentState: 'cipher', agentStateVersion: 4 }, existing)).toBe(true);
    });

    it('accepts an agentState for a new row or one that has no state yet', () => {
        expect(daemonAgentStateCanReplace({ agentState: 'cipher', agentStateVersion: 1 }, undefined)).toBe(true);
        expect(daemonAgentStateCanReplace(
            { agentState: 'cipher', agentStateVersion: 1 },
            { agentState: null, agentStateVersion: 1 },
        )).toBe(true);
        expect(daemonAgentStateCanReplace(
            { agentState: null, agentStateVersion: 2 },
            { agentState: { lanSocket: true }, agentStateVersion: 1 },
        )).toBe(true);
    });

    it('keeps a daemon row across full refresh when it is local-first', () => {
        const roster: Record<string, DaemonSessionEntry> = {
            pending: { localFirst: true } as DaemonSessionEntry,
        };
        expect(retainDaemonSessionOnFullRefresh(row({ sessionUid: 'uid' }), {})).toBe(true);
        expect(retainDaemonSessionOnFullRefresh(row({ metadata: { machineId: 'm', sessionUid: 'uid' } }), {})).toBe(true);
        expect(retainDaemonSessionOnFullRefresh(row({ id: 'pending' }), roster)).toBe(true);
        expect(retainDaemonSessionOnFullRefresh(row({ id: 'server-keyed' }), roster)).toBe(false);
        expect(retainDaemonSessionOnFullRefresh(row({ origin: 'server', sessionUid: 'uid' }), {})).toBe(false);
    });
});
