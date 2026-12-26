import { describe, expect, it } from 'vitest';
import { parseReadToolDetail, parseSearchToolDetail } from './toolResultParsing';

describe('parseReadToolDetail', () => {
    it('reads the Happy Harness structured result', () => {
        expect(parseReadToolDetail(
            { file_path: '/demo/Cache.swift' },
            {
                path: 'Cache.swift',
                content: 'let cache = Cache()',
                start_line: 100,
                returned_lines: 3,
                total_lines: 240,
                truncated: true,
            },
        )).toEqual({
            path: '/demo/Cache.swift',
            content: 'let cache = Cache()',
            lines: { start: 100, end: 102, total: 240 },
            truncated: true,
        });
    });

    it('reads Gemini file wrappers and wrapper results', () => {
        expect(parseReadToolDetail(
            { file_path: '/demo/a.ts' },
            { success: true, result: { file: { filePath: '/demo/a.ts', content: 'one\ntwo', startLine: 4, numLines: 2, totalLines: 10 } } },
        )).toEqual({
            path: '/demo/a.ts',
            content: 'one\ntwo',
            lines: { start: 4, end: 5, total: 10 },
            truncated: false,
        });
    });

    it('reads numbered text and the upstream footer, falling back to input offset/limit', () => {
        expect(parseReadToolDetail(
            { file_path: '/demo/a.ts' },
            '1\tone\n2\ttwo\n[Showing lines 1 to 2 of 20. Read on with offset.]',
        )).toEqual({
            path: '/demo/a.ts',
            content: '1\tone\n2\ttwo\n[Showing lines 1 to 2 of 20. Read on with offset.]',
            lines: { start: 1, end: 2, total: 20 },
            truncated: true,
        });
        expect(parseReadToolDetail(
            { file_path: '/demo/a.ts', offset: 5, limit: 10 },
            'plain content',
        )).toEqual({
            path: '/demo/a.ts',
            content: 'plain content',
            lines: { start: 5, end: 14 },
            truncated: false,
        });
    });
});

describe('parseSearchToolDetail', () => {
    it('reads Glob facts and files', () => {
        expect(parseSearchToolDetail(
            { pattern: 'src/**/*.ts', path: '/demo' },
            { text: '/demo/src/a.ts\n/demo/src/b.ts', numFiles: 2, files: ['/demo/src/a.ts', '/demo/src/b.ts'], truncated: false },
        )).toEqual({
            pattern: 'src/**/*.ts',
            path: '/demo',
            filesFilter: null,
            fileType: null,
            outputMode: null,
            found: '/demo/src/a.ts\n/demo/src/b.ts',
            filesCount: 2,
            truncated: false,
        });
    });

    it('reads Grep arguments, counts and matches', () => {
        expect(parseSearchToolDetail(
            { pattern: 'TODO', path: '/demo', glob: '*.ts', output_mode: 'content' },
            { text: 'src/a.ts:10:TODO first', matched_files: 2, match_count: 3, truncated: true },
        )).toEqual({
            pattern: 'TODO',
            path: '/demo',
            filesFilter: '*.ts',
            fileType: null,
            outputMode: 'content',
            found: 'src/a.ts:10:TODO first',
            filesCount: 2,
            matchesCount: 3,
            truncated: true,
        });
    });

    it('reads legacy list_files entries and search_files matches', () => {
        expect(parseSearchToolDetail(
            { path: '/demo' },
            { path: '/demo', entries: ['src/a.ts', 'src/b.ts'], truncated: true },
        )).toMatchObject({
            path: '/demo',
            found: 'src/a.ts\nsrc/b.ts',
            filesCount: 2,
            truncated: true,
        });
        expect(parseSearchToolDetail(
            { pattern: 'TODO', path: '/demo' },
            { pattern: 'TODO', matches: ['src/a.ts:10:TODO first'], truncated: false },
        )).toMatchObject({
            pattern: 'TODO',
            path: '/demo',
            found: 'src/a.ts:10:TODO first',
            matchesCount: 1,
            truncated: false,
        });
    });

    it('reads a legacy read_file structured result', () => {
        expect(parseReadToolDetail(
            { path: '/demo/Cache.swift', offset: 12, limit: 2 },
            { path: 'Cache.swift', content: 'one\ntwo', total_lines: 50, truncated: false },
        )).toEqual({
            path: '/demo/Cache.swift',
            content: 'one\ntwo',
            lines: { start: 12, end: 13, total: 50 },
            truncated: false,
        });
    });

    it('keeps plain-text search results', () => {
        expect(parseSearchToolDetail({ pattern: 'x' }, 'No matches found')).toMatchObject({
            pattern: 'x',
            found: 'No matches found',
            truncated: false,
        });
    });
});
