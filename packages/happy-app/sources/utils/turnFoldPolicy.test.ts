import { describe, expect, it } from 'vitest';
import { keepsClosedToolResult } from './turnFoldPolicy';

describe('keepsClosedToolResult', () => {
    it('keeps file-edit result tools in an ungrouped closed turn', () => {
        for (const name of ['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'apply_patch', 'write_file', 'edit_file']) {
            expect(keepsClosedToolResult(name)).toBe(true);
        }
    });

    it('does not keep ordinary calls or empty names', () => {
        expect(keepsClosedToolResult('Bash')).toBe(false);
        expect(keepsClosedToolResult('Read')).toBe(false);
        expect(keepsClosedToolResult('Grep')).toBe(false);
        expect(keepsClosedToolResult(null)).toBe(false);
        expect(keepsClosedToolResult(undefined)).toBe(false);
    });
});
