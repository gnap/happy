import { describe, expect, it } from 'vitest';
import { getExpectedSessionStatus, getExpectedStatusSince } from './sessionExpectedStatus';

describe('getExpectedSessionStatus', () => {
    it('reads the known states and ignores anything else', () => {
        expect(getExpectedSessionStatus({ expectedStatus: 'online' })).toBe('online');
        expect(getExpectedSessionStatus({ expectedStatus: 'offline' })).toBe('offline');
        expect(getExpectedSessionStatus({ expectedStatus: 'starting' })).toBeUndefined();
        expect(getExpectedSessionStatus({})).toBeUndefined();
        expect(getExpectedSessionStatus(null)).toBeUndefined();
    });

    it('treats Happy Agent sessions as expected online without an upstream field', () => {
        expect(getExpectedSessionStatus({ client: { id: 'rig' } })).toBe('online');
        expect(getExpectedSessionStatus({ client: { id: 'rig' }, lifecycleState: 'active' })).toBe('online');
        expect(getExpectedSessionStatus({ client: { id: 'rig' }, lifecycleState: 'archived' })).toBe('offline');
        expect(getExpectedSessionStatus({ client: { id: 'rig' }, lifecycleState: 'paused' })).toBe('offline');
        // An explicit owner value still wins over the rig fallback.
        expect(getExpectedSessionStatus({ client: { id: 'rig' }, expectedStatus: 'offline' })).toBe('offline');
        expect(getExpectedSessionStatus({ client: { id: 'claude' } })).toBeUndefined();
    });

    it('reads the timestamp only when it is a finite number', () => {
        expect(getExpectedStatusSince({ expectedStatusSince: 123 })).toBe(123);
        expect(getExpectedStatusSince({ expectedStatusSince: undefined })).toBeUndefined();
        expect(getExpectedStatusSince(null)).toBeUndefined();
    });
});
