import { describe, expect, it } from 'vitest';
import { compactionNoticeSubject, formatCompactionTokenCount } from './compactionNotice';

describe('compactionNotice', () => {
    it('formats token counts at the magnitudes an activity row reads', () => {
        expect(formatCompactionTokenCount(0)).toBe('0');
        expect(formatCompactionTokenCount(999)).toBe('999');
        expect(formatCompactionTokenCount(1_000)).toBe('1k');
        expect(formatCompactionTokenCount(5_330)).toBe('5.3k');
        expect(formatCompactionTokenCount(249_234)).toBe('249k');
        expect(formatCompactionTokenCount(1_000_000)).toBe('1000k');
    });

    it('keeps whichever compaction endpoints are known', () => {
        expect(compactionNoticeSubject({ tokensBefore: 249_234 })).toEqual({ kind: 'from', before: '249k' });
        expect(compactionNoticeSubject({ tokensBefore: 249_234, tokensAfter: 5_330 }))
            .toEqual({ kind: 'range', before: '249k', after: '5.3k' });
        expect(compactionNoticeSubject({ tokensAfter: 5_330 })).toEqual({ kind: 'to', after: '5.3k' });
        expect(compactionNoticeSubject({})).toBeNull();
    });
});
