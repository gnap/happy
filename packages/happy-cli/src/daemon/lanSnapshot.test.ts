import { describe, expect, it } from 'vitest';
import { filterLanSnapshotState, parseLanSnapshotKnown } from './lanSnapshot';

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
