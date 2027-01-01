import { describe, expect, it } from 'vitest';
import { stableRuntimePath } from './stableRuntimePath';

describe('stableRuntimePath', () => {
    const cellar = '/opt/homebrew/Cellar/bun/1.5.0/bin/bun';

    it('prefers the Homebrew bin link when it resolves to the running binary', () => {
        const resolve = (path: string) => (path === '/opt/homebrew/bin/bun' ? cellar : path);
        expect(stableRuntimePath(cellar, resolve)).toBe('/opt/homebrew/bin/bun');
    });

    it('keeps the Cellar path when the link points at another version or is missing', () => {
        const other = (path: string) => (path === '/opt/homebrew/bin/bun' ? '/opt/homebrew/Cellar/bun/1.6.0/bin/bun' : path);
        expect(stableRuntimePath(cellar, other)).toBe(cellar);
        const missing = (path: string) => {
            if (path === '/opt/homebrew/bin/bun') throw new Error('ENOENT');
            return path;
        };
        expect(stableRuntimePath(cellar, missing)).toBe(cellar);
    });

    it('leaves non-Cellar paths alone', () => {
        expect(stableRuntimePath('/home/gnap/.bun/bin/bun', () => { throw new Error('unused'); })).toBe('/home/gnap/.bun/bin/bun');
    });
});
