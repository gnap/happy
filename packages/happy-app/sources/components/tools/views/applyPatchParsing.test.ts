import { describe, expect, it } from 'vitest';
import { applyPatchResultFiles, applyPatchText, parseApplyPatch, parseCodexPatchChanges, parseCodexPatchFiles } from './applyPatchParsing';

describe('parseApplyPatch', () => {
    it('splits update, add, and delete files into diff text', () => {
        const files = parseApplyPatch([
            '*** Begin Patch',
            '*** Update File: src/a.ts',
            '@@',
            '-old',
            '+new',
            ' same',
            '*** Add File: src/b.ts',
            '+one',
            '+two',
            '*** Delete File: src/c.ts',
            '-gone',
            '*** End Patch',
        ].join('\n'));
        expect(files).toEqual([
            { path: 'src/a.ts', action: 'update', oldText: 'old\nsame', newText: 'new\nsame' },
            { path: 'src/b.ts', action: 'add', oldText: '', newText: 'one\ntwo' },
            { path: 'src/c.ts', action: 'delete', oldText: 'gone', newText: '' },
        ]);
    });

    it('reads CodexPatch/GeminiPatch changes into per-file diffs', () => {
        expect(parseCodexPatchChanges({
            changes: {
                '/demo/a.ts': { modify: { old_content: 'old\nkeep', new_content: 'new\nkeep' } },
                '/demo/b.ts': { add: { content: '# B\n' } },
                '/demo/c.ts': { delete: { content: 'gone\n' } },
            },
        })).toEqual([
            { path: '/demo/a.ts', action: 'update', oldText: 'old\nkeep', newText: 'new\nkeep' },
            { path: '/demo/b.ts', action: 'add', oldText: '', newText: '# B\n' },
            { path: '/demo/c.ts', action: 'delete', oldText: 'gone\n', newText: '' },
        ]);
    });

    it('reads CodexPatch list and kind/diff change shapes', () => {
        const map = parseCodexPatchFiles({
            changes: {
                '/repo/a.ts': { kind: { type: 'add' }, diff: 'x' },
                '/repo/b.ts': { kind: { type: 'delete' }, diff: 'old' },
            },
        });
        expect(map).toEqual([
            { path: '/repo/a.ts', action: 'add', oldText: '', newText: 'x', added: 1, deleted: 0 },
            { path: '/repo/b.ts', action: 'delete', oldText: 'old', newText: '', added: 0, deleted: 1 },
        ]);
        const list = parseCodexPatchChanges({
            changes: [
                { path: '/repo/c.ts', type: 'update', unified_diff: '@@ -1 +1 @@\n-old\n+new' },
                { path: '/repo/d.ts', kind: { type: 'add' }, content: 'one\ntwo' },
            ],
        });
        expect(list).toEqual([
            { path: '/repo/c.ts', action: 'update', oldText: 'old', newText: 'new' },
            { path: '/repo/d.ts', action: 'add', oldText: '', newText: 'one\ntwo' },
        ]);
        expect(parseCodexPatchFiles({
            changes: [{ path: '/repo/c.ts', type: 'update', unified_diff: '@@ -1 +1 @@\n-old\n+new' }],
        })[0]).toMatchObject({ added: 1, deleted: 1 });
    });

    it('reads either patch or input payloads and result file metadata', () => {
        expect(applyPatchText({ patch: 'a' })).toBe('a');
        expect(applyPatchText({ input: 'b' })).toBe('b');
        expect(applyPatchText({})).toBeNull();
        expect(applyPatchResultFiles({ files: [{ path: 'x', action: 'add' }] })).toEqual([{ path: 'x', action: 'add' }]);
        expect(applyPatchResultFiles('raw')).toEqual([]);
    });
});
