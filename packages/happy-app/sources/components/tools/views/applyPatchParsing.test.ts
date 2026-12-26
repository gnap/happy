import { describe, expect, it } from 'vitest';
import { applyPatchResultFiles, applyPatchText, parseApplyPatch } from './applyPatchParsing';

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

    it('reads either patch or input payloads and result file metadata', () => {
        expect(applyPatchText({ patch: 'a' })).toBe('a');
        expect(applyPatchText({ input: 'b' })).toBe('b');
        expect(applyPatchText({})).toBeNull();
        expect(applyPatchResultFiles({ files: [{ path: 'x', action: 'add' }] })).toEqual([{ path: 'x', action: 'add' }]);
        expect(applyPatchResultFiles('raw')).toEqual([]);
    });
});
