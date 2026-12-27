import { describe, it, expect } from 'vitest';
import { countNewFileLines } from './newFile';

describe('countNewFileLines', () => {
    it('counts the lines of what a Write wrote', () => {
        expect(countNewFileLines({ file_path: '/r/a.swift', content: 'a\nb\nc\n' })).toBe(3);
        expect(countNewFileLines({ file_path: '/r/a.swift', content: 'a\nb\nc' })).toBe(3);
        expect(countNewFileLines({ file_path: '/r/a.swift', content: 'a' })).toBe(1);
        expect(countNewFileLines({ file_path: '/r/a.swift', content: '' })).toBe(0);
    });

    it('is nil without the file path or the content', () => {
        expect(countNewFileLines({ content: 'a' })).toBeNull();
        expect(countNewFileLines({ file_path: '', content: 'a' })).toBeNull();
        expect(countNewFileLines({ file_path: '/r/a.swift' })).toBeNull();
        expect(countNewFileLines(null)).toBeNull();
    });
});
