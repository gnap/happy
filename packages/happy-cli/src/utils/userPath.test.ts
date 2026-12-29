import { describe, expect, it } from 'vitest';

import { expandUserPath, normalizeWorkspaceDirectory } from './userPath';

describe('userPath', () => {
    describe('expandUserPath', () => {
        it('expands ~ and ~/ against the supplied home', () => {
            expect(expandUserPath('~', '/Users/steve')).toBe('/Users/steve');
            expect(expandUserPath('~/project', '/Users/steve')).toBe('/Users/steve/project');
            expect(expandUserPath('~/', '/Users/steve/')).toBe('/Users/steve');
        });

        it('expands $HOME and ${HOME} like ~', () => {
            expect(expandUserPath('$HOME', '/Users/steve')).toBe('/Users/steve');
            expect(expandUserPath('$HOME/project', '/Users/steve')).toBe('/Users/steve/project');
            expect(expandUserPath('${HOME}/project', '/Users/steve')).toBe('/Users/steve/project');
            expect(expandUserPath('${HOME}', '/Users/steve/')).toBe('/Users/steve');
        });

        it('leaves absolute and relative paths to the caller', () => {
            expect(expandUserPath('/Users/steve/project', '/Users/steve')).toBe('/Users/steve/project');
            expect(expandUserPath('worktree/src', '/Users/steve')).toBe('worktree/src');
        });

        it('does not treat ~other as the current user home', () => {
            expect(expandUserPath('~other/project', '/Users/steve')).toBe('~other/project');
        });
    });

    describe('normalizeWorkspaceDirectory', () => {
        it('returns one absolute path for equivalent home spellings', () => {
            expect(normalizeWorkspaceDirectory('~/project/', '/Users/steve')).toBe('/Users/steve/project');
            expect(normalizeWorkspaceDirectory('$HOME/project', '/Users/steve')).toBe('/Users/steve/project');
            expect(normalizeWorkspaceDirectory('${HOME}/project', '/Users/steve')).toBe('/Users/steve/project');
            expect(normalizeWorkspaceDirectory('/Users/steve/project', '/Users/steve')).toBe('/Users/steve/project');
        });

        it('normalizes dot segments inside an absolute directory', () => {
            expect(normalizeWorkspaceDirectory('~/a/../project', '/Users/steve')).toBe('/Users/steve/project');
        });

        it('resolves relative paths against the process cwd', () => {
            expect(normalizeWorkspaceDirectory('./relative', '/Users/steve')).toBe(process.cwd() + '/relative');
        });

        it('returns empty for an empty directory', () => {
            expect(normalizeWorkspaceDirectory('   ', '/Users/steve')).toBe('');
        });
    });
});
