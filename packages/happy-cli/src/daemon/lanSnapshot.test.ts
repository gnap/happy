import { describe, expect, it } from 'vitest';
import { filterLanSnapshotState, filterLanSessionSummaries, parseLanSnapshotKnown } from './lanSnapshot';
import type { LanSessionSummary } from './lanServer';

describe('filterLanSnapshotState', () => {
    const state = {
        metadata: { version: 5, value: 'new-metadata' },
        agentState: { version: 3, value: 'new-agent-state' },
    };

    it('sends the whole state when the reader claims nothing', () => {
        expect(filterLanSnapshotState(state, undefined)).toEqual(state);
    });

    it('drops each field the reader already holds at the same or a newer version', () => {
        expect(filterLanSnapshotState(state, { metadataVersion: 5, agentStateVersion: 3 })).toEqual({});
        expect(filterLanSnapshotState(state, { metadataVersion: 6, agentStateVersion: 4 })).toEqual({});
    });

    it('sends only the field that moved', () => {
        expect(filterLanSnapshotState(state, { metadataVersion: 4, agentStateVersion: 3 })).toEqual({
            metadata: state.metadata,
        });
        expect(filterLanSnapshotState(state, { metadataVersion: 5, agentStateVersion: 2 })).toEqual({
            agentState: state.agentState,
        });
    });

    it('sends a field the reader did not claim', () => {
        expect(filterLanSnapshotState(state, { metadataVersion: 5 })).toEqual({
            agentState: state.agentState,
        });
    });
});

describe('parseLanSnapshotKnown', () => {
    it('keeps finite non-negative versions and drops malformed entries', () => {
        expect(parseLanSnapshotKnown({
            s1: { metadataVersion: 4, agentStateVersion: 2 },
            s2: { metadataVersion: -1, agentStateVersion: '3' },
            s3: null,
        })).toEqual({
            s1: { metadataVersion: 4, agentStateVersion: 2 },
        });
    });

    it('returns undefined for a non-map payload', () => {
        expect(parseLanSnapshotKnown(null)).toBeUndefined();
        expect(parseLanSnapshotKnown([])).toBeUndefined();
        expect(parseLanSnapshotKnown('s1')).toBeUndefined();
    });
});

describe('filterLanSessionSummaries', () => {
    const base = (over: Partial<LanSessionSummary> = {}): LanSessionSummary => ({
        happySessionId: 's1',
        tag: 'tag-1',
        sessionUid: 'uid-1',
        directory: '/work',
        agent: 'claude',
        startedBy: 'daemon',
        isAlive: true,
        metadataVersion: 3,
        metadata: 'META',
        agentStateVersion: 4,
        agentState: 'AGENT',
        dataEncryptionKey: 'KEY',
        ...over,
    });

    it('returns the full rows when the reader claims nothing', () => {
        const sessions = [base()];
        expect(filterLanSessionSummaries(sessions, undefined)).toEqual(sessions);
    });

    it('omits metadata and agentState when the reported versions match by any alias', () => {
        for (const alias of ['s1', 'tag-1', 'uid-1']) {
            const [filtered] = filterLanSessionSummaries([base()], {
                [alias]: { metadataVersion: 3, agentStateVersion: 4 },
            });
            expect(filtered).toBeDefined();
            expect(filtered).not.toHaveProperty('metadata');
            expect(filtered).not.toHaveProperty('agentState');
            expect(filtered?.metadataVersion).toBe(3);
            expect(filtered?.agentStateVersion).toBe(4);
            expect(filtered?.dataEncryptionKey).toBe('KEY');
        }
    });

    it('omits only the field whose version moved', () => {
        const [metadataOlder] = filterLanSessionSummaries([base()], {
            s1: { metadataVersion: 2, agentStateVersion: 4 },
        });
        expect(metadataOlder?.metadata).toBe('META');
        expect(metadataOlder).not.toHaveProperty('agentState');

        const [agentStateOlder] = filterLanSessionSummaries([base()], {
            s1: { metadataVersion: 3, agentStateVersion: 3 },
        });
        expect(agentStateOlder).not.toHaveProperty('metadata');
        expect(agentStateOlder?.agentState).toBe('AGENT');
    });

    it('keeps a row untouched when the reader did not claim it', () => {
        const session = base({ happySessionId: 's2', tag: 'tag-2', sessionUid: 'uid-2' });
        const [filtered] = filterLanSessionSummaries([session], {
            s1: { metadataVersion: 3, agentStateVersion: 4 },
        });
        expect(filtered).toEqual(session);
    });

    it('treats an explicit null agentState as a value that can be omitted', () => {
        const [filtered] = filterLanSessionSummaries([base({ agentState: null })], {
            s1: { metadataVersion: 3, agentStateVersion: 4 },
        });
        expect(filtered).not.toHaveProperty('agentState');
        expect(filtered?.agentStateVersion).toBe(4);
    });
});
