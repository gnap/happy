import { describe, expect, it } from 'vitest';
import { formatCompactTokenCount, usageTotalTokens } from './tokenCount';

describe('usageTotalTokens', () => {
    it('sums input, output and both cache directions', () => {
        expect(usageTotalTokens({
            input_tokens: 2_000,
            output_tokens: 400,
            cache_read_input_tokens: 1_000,
            cache_creation_input_tokens: 250,
        })).toBe(3_650);
    });

    it('returns zero when no turn usage was reported', () => {
        expect(usageTotalTokens(undefined)).toBe(0);
        expect(usageTotalTokens({ input_tokens: 0 })).toBe(0);
    });
});

describe('formatCompactTokenCount', () => {
    it('follows desktop trace stats formatting', () => {
        expect(formatCompactTokenCount(840)).toBe('840');
        expect(formatCompactTokenCount(3_400)).toBe('3.4k');
        expect(formatCompactTokenCount(10_000)).toBe('10k');
        expect(formatCompactTokenCount(12_345)).toBe('12k');
        expect(formatCompactTokenCount(1_200_000)).toBe('1.2M');
        expect(formatCompactTokenCount(12_000_000)).toBe('12M');
    });
});
