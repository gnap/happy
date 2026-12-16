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

    it('reads the timestamp only when it is a finite number', () => {
        expect(getExpectedStatusSince({ expectedStatusSince: 123 })).toBe(123);
        expect(getExpectedStatusSince({ expectedStatusSince: undefined })).toBeUndefined();
        expect(getExpectedStatusSince(null)).toBeUndefined();
    });
});
