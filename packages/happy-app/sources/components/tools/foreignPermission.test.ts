import { describe, expect, it } from 'vitest';
import { foreignPermissionPresentation } from './foreignPermission';

describe('foreignPermissionPresentation', () => {
    it('names the requesting harness and shows the requested action', () => {
        expect(foreignPermissionPresentation('claude-code:permission', { action: 'Bash: rm -rf /tmp/x' }, 'permission required')).toEqual({
            isForeignPermission: true,
            harnessId: 'claude-code',
            title: 'Claude Code · permission required',
            detail: 'Bash: rm -rf /tmp/x',
        });
        expect(foreignPermissionPresentation('codex-cli:permission', { action: 'write file' }, 'permission required').title)
            .toBe('Codex CLI · permission required');
    });

    it('falls back to the permission label without an action', () => {
        expect(foreignPermissionPresentation('custom:permission', {}, 'permission required')).toMatchObject({
            title: 'custom · permission required',
            detail: 'permission required',
        });
    });

    it('leaves ordinary tools alone', () => {
        expect(foreignPermissionPresentation('bash', { command: 'pwd' }, 'permission required')).toEqual({ isForeignPermission: false });
    });
});
