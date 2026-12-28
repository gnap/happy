import { describe, expect, it } from 'vitest';
import {
    formatSessionFileHeaderPath,
    nextSessionFileDisplayMode,
    parseSessionFileReference,
    sessionFileLineScrollOffset,
} from './sessionFileLinks';

describe('parseSessionFileReference', () => {
    it('reads a bare path without inventing a location', () => {
        expect(parseSessionFileReference('src/a.ts')).toEqual({ path: 'src/a.ts' });
        expect(parseSessionFileReference('  src/a.ts  ')).toEqual({ path: 'src/a.ts' });
    });

    it('reads line, column and range tails', () => {
        expect(parseSessionFileReference('src/a.ts:12')).toEqual({
            path: 'src/a.ts',
            line: 12,
            endLine: 12,
        });
        expect(parseSessionFileReference('src/a.ts:12:4')).toEqual({
            path: 'src/a.ts',
            line: 12,
            endLine: 12,
            column: 4,
        });
        expect(parseSessionFileReference('src/a.ts:120-118')).toEqual({
            path: 'src/a.ts',
            line: 118,
            endLine: 120,
        });
        expect(parseSessionFileReference('src/a.ts:120-130:7')).toEqual({
            path: 'src/a.ts',
            line: 120,
            endLine: 130,
            column: 7,
        });
    });

    it('reads GitHub-style #L fragments', () => {
        expect(parseSessionFileReference('packages/app/Foo.tsx#L42')).toEqual({
            path: 'packages/app/Foo.tsx',
            line: 42,
            endLine: 42,
        });
        expect(parseSessionFileReference('packages/app/Foo.tsx#L42-L50')).toEqual({
            path: 'packages/app/Foo.tsx',
            line: 42,
            endLine: 50,
        });
    });

    it('refuses invalid line numbers as locations', () => {
        expect(parseSessionFileReference('src/a.ts:0')).toEqual({ path: 'src/a.ts:0' });
        expect(parseSessionFileReference('src/a.ts:99999999999')).toEqual({ path: 'src/a.ts:99999999999' });
        expect(parseSessionFileReference('src/a.ts#L0')).toEqual({ path: 'src/a.ts#L0' });
    });
});

describe('formatSessionFileHeaderPath', () => {
    it('appends only the requested parts', () => {
        expect(formatSessionFileHeaderPath('/a.ts')).toBe('/a.ts');
        expect(formatSessionFileHeaderPath('/a.ts', 0, 3)).toBe('/a.ts');
        expect(formatSessionFileHeaderPath('/a.ts', 12)).toBe('/a.ts:12');
        expect(formatSessionFileHeaderPath('/a.ts', 12, 0)).toBe('/a.ts:12');
        expect(formatSessionFileHeaderPath('/a.ts', 12, 4)).toBe('/a.ts:12:4');
    });
});

describe('nextSessionFileDisplayMode', () => {
    it('opens the file for a requested line even when a diff exists', () => {
        expect(nextSessionFileDisplayMode(12, true, true, 'diff')).toBe('file');
        expect(nextSessionFileDisplayMode(undefined, true, true, 'diff')).toBe('diff');
        expect(nextSessionFileDisplayMode(undefined, false, true, 'diff')).toBe('file');
        expect(nextSessionFileDisplayMode(undefined, false, false, 'file')).toBe('file');
    });
});

describe('sessionFileLineScrollOffset', () => {
    it('places the line two rows below the top at the viewer line height', () => {
        expect(sessionFileLineScrollOffset(1)).toBe(0);
        expect(sessionFileLineScrollOffset(10)).toBe(140);
        expect(sessionFileLineScrollOffset(10, 16)).toBe(156);
        expect(sessionFileLineScrollOffset(0)).toBe(0);
    });
});
