import { describe, expect, it } from 'vitest';
import { __usageActivityTest } from './usageActivity';

describe('usageActivity cache', () => {
    it('separates cached answers by the account token', () => {
        const request = { startTime: 100, endTime: 200, groupBy: 'day' as const };
        const first = __usageActivityTest.cacheKey(request, {
            serverUrl: 'https://server.example',
            token: 'account-a-token',
        });
        const same = __usageActivityTest.cacheKey(request, {
            serverUrl: 'https://server.example',
            token: 'account-a-token',
        });
        const otherAccount = __usageActivityTest.cacheKey(request, {
            serverUrl: 'https://server.example',
            token: 'account-b-token',
        });
        expect(first).toBe(same);
        expect(first).not.toBe(otherAccount);
    });
});
