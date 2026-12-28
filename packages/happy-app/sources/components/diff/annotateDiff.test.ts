import { describe, expect, it } from 'vitest';
import { annotateUnifiedDiff, diffChangeState, diffChangeStateLetter, diffStats, DIFF_COLLAPSE_MAX_SNAP, selectVisibleDiffLines, type AnnotatedDiffLine } from './annotateDiff';

const diff = [
    'diff --git a/src/app.tsx b/src/app.tsx',
    '--- a/src/app.tsx',
    '+++ b/src/app.tsx',
    '@@ -1,2 +1,3 @@',
    '+added line',
    ' context line',
    '-removed line',
].join('\n');

describe('annotateUnifiedDiff', () => {
    it('counts each side of a hunk independently', () => {
        const lines = annotateUnifiedDiff(diff);
        expect(lines.map((line) => [line.kind, line.oldLine, line.newLine])).toEqual([
            ['header', null, null],
            ['header', null, null],
            ['header', null, null],
            ['hunk', null, null],
            ['added', null, 1],
            ['context', 1, 2],
            ['removed', 2, null],
        ]);
    });

    it('continues the counts on a later hunk of the same file', () => {
        const lines = annotateUnifiedDiff([
            '@@ -10,1 +10,2 @@',
            ' ten',
            '+eleven',
            '@@ -40,1 +41,1 @@',
            '-forty',
            '+forty one',
        ].join('\n'));
        expect(lines.map((line) => [line.oldLine, line.newLine])).toEqual([
            [null, null],
            [10, 10],
            [null, 11],
            [null, null],
            [40, null],
            [null, 41],
        ]);
    });

    it('does not treat a removed line that starts with --- as a file header', () => {
        // The hunk's own counts say where it ends; the row is content, not the next file.
        const lines = annotateUnifiedDiff([
            '@@ -1,1 +1,0 @@',
            '--- the removed text',
        ].join('\n'));
        expect(lines[1]).toMatchObject({ kind: 'removed', oldLine: 1, newLine: null });
    });

    it('marks the no-newline marker as metadata', () => {
        const lines = annotateUnifiedDiff([
            '@@ -1,1 +1,1 @@',
            '-old',
            '\\ No newline at end of file',
            '+new',
        ].join('\n'));
        expect(lines.map((line) => line.kind)).toEqual(['hunk', 'removed', 'meta', 'added']);
        expect(lines[3]).toMatchObject({ oldLine: null, newLine: 1 });
    });

    it('counts additions and removals from the annotated rows', () => {
        expect(diffStats(diff)).toEqual({ added: 1, removed: 1 });
    });

    it('reads the change state from git extended headers', () => {
        expect(diffChangeState(diff)).toBe('modified');
        expect(diffChangeState('diff --git a/x b/x\nnew file mode 100644\n--- /dev/null\n+++ b/x\n@@ -0,0 +1 @@\n+x')).toBe('added');
        expect(diffChangeState('diff --git a/x b/x\ndeleted file mode 100644\n--- a/x\n+++ /dev/null\n@@ -1 +0,0 @@\n-x')).toBe('removed');
        expect(diffChangeState('diff --git a/x b/y\nrename from x\nrename to y')).toBe('renamed');
        expect(diffChangeState('')).toBeNull();
        expect(diffChangeStateLetter('modified')).toBe('M');
    });

    it('drops only the trailing newline, not an interior blank context row', () => {
        const lines = annotateUnifiedDiff([
            '@@ -1,2 +1,2 @@',
            ' first',
            '',
        ].join('\n') + '\n');
        expect(lines).toHaveLength(3);
        expect(lines[2]).toMatchObject({ kind: 'context', oldLine: 2, newLine: 2 });
    });
});

describe('selectVisibleDiffLines', () => {
    const line = (kind: AnnotatedDiffLine['kind'], content: string, oldLine: number | null, newLine: number | null): AnnotatedDiffLine => ({
        kind, content, oldLine, newLine,
    });

    it('shows every row when within the limit or expanded', () => {
        const rows = [
            line('context', ' a', 1, 1),
            line('removed', '-b', 2, null),
            line('added', '+c', null, 2),
        ];
        expect(selectVisibleDiffLines(rows, { expanded: false, collapseAfter: 3 })).toEqual({ lines: rows, hiddenCount: 0 });
        expect(selectVisibleDiffLines(rows, { expanded: true, collapseAfter: 1 })).toEqual({ lines: rows, hiddenCount: 0 });
        expect(selectVisibleDiffLines(rows, { expanded: false, collapseAfter: undefined })).toEqual({ lines: rows, hiddenCount: 0 });
    });

    it('extends the cut to finish a change block and reports the hidden count', () => {
        const rows = [
            line('context', ' a', 1, 1),
            line('removed', '-b', 2, null),
            line('added', '+c', null, 2),
            line('added', '+d', null, 3),
            line('context', ' e', 3, 4),
        ];
        const result = selectVisibleDiffLines(rows, { expanded: false, collapseAfter: 2 });
        expect(result.lines).toEqual(rows.slice(0, 4));
        expect(result.hiddenCount).toBe(1);
    });

    it('bounds the snap so a huge change block still has a show-more bar', () => {
        const rows = [
            line('context', ' a', 1, 1),
            ...Array.from({ length: DIFF_COLLAPSE_MAX_SNAP + 5 }, (_, index) => line('added', `+${index}`, null, index + 2)),
        ];
        const result = selectVisibleDiffLines(rows, { expanded: false, collapseAfter: 2 });
        expect(result.lines.length).toBe(2 + DIFF_COLLAPSE_MAX_SNAP);
        expect(result.hiddenCount).toBe(4);
    });
});
