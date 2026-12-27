import { describe, expect, it } from 'vitest';
import {
    formatToolSectionDuration,
    toolSectionDurationMs,
    toolSectionKindName,
    toolSectionKinds,
} from './toolSectionSummary';

describe('toolSectionKindName', () => {
    it('names calls by what they did', () => {
        expect(toolSectionKindName('Bash')).toBe('Bash');
        expect(toolSectionKindName('exec_command')).toBe('Bash');
        expect(toolSectionKindName('Read')).toBe('Read');
        expect(toolSectionKindName('Edit')).toBe('Edit');
        expect(toolSectionKindName('Write')).toBe('Edit');
        expect(toolSectionKindName('Glob')).toBe('Explore');
        expect(toolSectionKindName('Grep')).toBe('Explore');
        expect(toolSectionKindName('create_agent')).toBe('Spawned');
        expect(toolSectionKindName('WebSearch')).toBe('Searched');
        expect(toolSectionKindName('WebFetch')).toBe('Fetched');
        expect(toolSectionKindName('write_stdin')).toBe('Typed');
        expect(toolSectionKindName('wait_until')).toBe('Waited');
    });
});

describe('toolSectionKinds', () => {
    it('counts most frequent first, ties in first-run order', () => {
        expect(toolSectionKinds(['Edit', 'Read', 'Explore', 'Read', 'Explore', 'Read'])).toEqual({
            kinds: [
                { name: 'Read', count: 3 },
                { name: 'Explore', count: 2 },
                { name: 'Edit', count: 1 },
            ],
            rest: 0,
        });
    });

    it('caps at four kinds and counts the rest', () => {
        const summary = toolSectionKinds(['Bash', 'Read', 'Edit', 'Grep', 'Write', 'WebFetch']);
        expect(summary.kinds).toHaveLength(3);
        expect(summary.rest).toBe(2);
    });
});

describe('tool section duration', () => {
    it('measures first start to last completion and omits sub-second runs', () => {
        expect(toolSectionDurationMs([
            { createdAt: 1_000, startedAt: 1_000, completedAt: 1_800 },
            { createdAt: 2_000, startedAt: 2_000, completedAt: 3_500 },
        ])).toBe(2_500);
        expect(formatToolSectionDuration(800)).toBeUndefined();
        expect(formatToolSectionDuration(1_800)).toBe('1s');
        expect(formatToolSectionDuration(187_000)).toBe('3m 7s');
    });
});
