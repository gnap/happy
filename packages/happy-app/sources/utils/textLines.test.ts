import { describe, expect, it } from 'vitest';
import { countTextLines, splitCodeChunks } from './textLines';

describe('countTextLines', () => {
    it('counts a trailing newline as the end of the last line, not a new one', () => {
        expect(countTextLines('line one\nline two\nline three\n')).toBe(3);
        expect(countTextLines('line one\nline two\nline three')).toBe(3);
    });

    it('counts an empty file as zero lines', () => {
        expect(countTextLines('')).toBe(0);
    });

    it('keeps a real blank line inside the file', () => {
        expect(countTextLines('one\n\ntwo\n')).toBe(3);
    });
});

describe('splitCodeChunks', () => {
    it('splits at line boundaries and keeps the text identical', () => {
        const code = Array.from({ length: 100 }, (_, index) => `line ${index}`).join('\n');
        const chunks = splitCodeChunks(code, 100);
        expect(chunks.length).toBeGreaterThan(1);
        expect(chunks.join('')).toBe(code);
        for (const chunk of chunks.slice(0, -1)) {
            expect(chunk.length).toBeLessThanOrEqual(100);
            expect(chunk.endsWith('\n')).toBe(true);
        }
    });

    it('splits an overlarge single line rather than leaving one huge Text', () => {
        const code = 'x'.repeat(500);
        const chunks = splitCodeChunks(code, 100);
        expect(chunks.join('')).toBe(code);
        expect(chunks.every((chunk) => chunk.length <= 100)).toBe(true);
    });

    it('returns no blocks for empty text', () => {
        expect(splitCodeChunks('')).toEqual([]);
    });
});
