import { describe, expect, it } from 'vitest';
import { splitShimmerTextStyle } from './shimmerTextStyle';

describe('splitShimmerTextStyle', () => {
    it('removes Unistyles metadata while splitting layout and text properties', () => {
        const result = splitShimmerTextStyle({
            color: '#fff',
            fontSize: 15,
            lineHeight: 20,
            marginTop: 4,
            width: 120,
            unistyles_abc: { uni__getStyles: () => ({ color: '#fff' }) },
            unistyles_def: { uni__getStyles: () => ({ marginTop: 4 }) },
            uni__dependencies: [0],
        } as never);

        expect(result).toEqual({
            layout: { marginTop: 4, width: 120 },
            text: { color: '#fff', fontSize: 15, lineHeight: 20 },
        });
        expect(Object.keys(result.text).some((key) => key.startsWith('unistyles_'))).toBe(false);
        expect((result.text as Record<string, unknown>).uni__dependencies).toBeUndefined();
    });

    it('handles an empty style', () => {
        expect(splitShimmerTextStyle(null)).toEqual({ layout: {}, text: {} });
    });
});
