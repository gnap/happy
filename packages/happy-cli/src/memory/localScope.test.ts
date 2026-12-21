import { describe, expect, it } from 'vitest';
import { mkdtempSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { detectLocalGitContext, memoryScopeInputForDirectory } from './localScope';
import { memoryScopeInputForSession } from './sessionScope';
import { resolveMemoryScope } from './scope';

function git(cwd: string, args: string[]): void {
    const result = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8' });
    if (result.status !== 0) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}`);
}

function makeRepo(): string {
    const repo = mkdtempSync(join(tmpdir(), 'happy-memory-local-scope-'));
    git(repo, ['init', '-b', 'main']);
    git(repo, ['config', 'user.email', 'test@example.com']);
    git(repo, ['config', 'user.name', 'Test']);
    git(repo, ['remote', 'add', 'origin', 'git@github.com:gnap/happy.git']);
    writeFileSync(join(repo, 'README.md'), 'hello\n');
    git(repo, ['add', 'README.md']);
    git(repo, ['commit', '-m', 'init']);
    return repo;
}

describe('local memory scope detection', () => {
    it('detects repository root, origin remote, branch and linked worktree', () => {
        const repo = realpathSync(makeRepo());
        expect(detectLocalGitContext(repo)).toMatchObject({
            gitRoot: repo,
            gitRemote: 'git@github.com:gnap/happy.git',
            branchName: 'main',
            isWorktree: false,
        });

        const worktree = join(mkdtempSync(join(tmpdir(), 'happy-memory-wt-')), 'checkout');
        git(repo, ['worktree', 'add', '-b', 'feature/x', worktree]);
        expect(detectLocalGitContext(worktree)).toMatchObject({
            gitRoot: repo,
            gitRemote: 'git@github.com:gnap/happy.git',
            branchName: 'feature/x',
            isWorktree: true,
        });

        const scope = resolveMemoryScope(memoryScopeInputForDirectory(worktree, {
            sessionKey: 'session-1',
            machineId: 'machine-1',
        }, { hostname: 'dev-host' }));
        expect(scope.repositoryIdentity).toEqual({
            key: 'remote:github.com/gnap/happy',
            source: 'git-remote',
        });
        expect(scope.worktreeId).toBeDefined();
        expect(scope.repositoryId).toBeDefined();
        expect(scope.computerId).toBeDefined();
        expect(scope.scopes.map((entry) => entry.level)).toEqual([
            'session', 'worktree', 'repository', 'computer', 'global',
        ]);
    });

    it('handles non-git directories and explicit overrides', () => {
        const dir = mkdtempSync(join(tmpdir(), 'happy-memory-no-git-'));
        expect(detectLocalGitContext(dir)).toEqual({});
        const input = memoryScopeInputForDirectory(dir, {
            branchName: 'manual',
            gitRemote: 'https://github.com/org/other.git',
            projectId: 'project-1',
        });
        expect(input).toMatchObject({
            workspacePath: dir,
            branchName: 'manual',
            gitRemote: 'https://github.com/org/other.git',
            projectId: 'project-1',
        });
        const scope = resolveMemoryScope(input);
        expect(scope.repositoryIdentity).toEqual({ key: 'project:project-1', source: 'project-id' });
        expect(scope.scopes.map((entry) => entry.level)).toEqual(['worktree', 'repository', 'global']);
    });

    it('resolves session metadata to the same remote-scoped anchors as CLI detection', () => {
        const repo = realpathSync(makeRepo());
        const worktree = join(mkdtempSync(join(tmpdir(), 'happy-memory-wt-session-')), 'checkout');
        git(repo, ['worktree', 'add', '-b', 'feature/x', worktree]);

        const cli = resolveMemoryScope(memoryScopeInputForDirectory(worktree, {
            sessionKey: 'session-1',
            machineId: 'machine-1',
        }, { hostname: 'dev-host' }));
        const session = resolveMemoryScope(memoryScopeInputForSession({
            sessionUid: 'session-1',
            workspacePath: worktree,
            projectPath: repo,
            branchName: 'feature/x',
            isWorktree: true,
            machineId: 'machine-1',
            host: 'dev-host',
        }));

        expect(session.repositoryIdentity).toEqual({
            key: 'remote:github.com/gnap/happy',
            source: 'git-remote',
        });
        expect(session.repositoryId).toBe(cli.repositoryId);
        expect(session.worktreeId).toBe(cli.worktreeId);
        expect(session.scopes.map((entry) => entry.key)).toEqual(cli.scopes.map((entry) => entry.key));
    });
});
