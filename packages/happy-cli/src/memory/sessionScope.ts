/**
 * Session-side scope resolution shared by harness prompts, memory tools and the daemon's
 * session-address debug routes.
 *
 * Session metadata carries the checkout path and project root but not the Git remote (and older
 * sessions may not carry branch/worktree flags). Reading the local Git context here keeps a
 * live session's anchors identical to `happy memory ... --cwd`, which is what makes facts written
 * from the CLI visible inside the session (and vice versa).
 */
import { basename } from 'node:path';
import { detectLocalGitContext } from './localScope';
import { memoryScopeInputFromSessionMetadata } from './service';
import type { MemoryScopeInput } from './scope';

export type MemorySessionInput = {
    sessionUid?: string | null;
    sessionTag?: string | null;
    sessionName?: string | null;
    workspacePath?: string | null;
    projectPath?: string | null;
    projectId?: string | null;
    projectName?: string | null;
    branchName?: string | null;
    isWorktree?: boolean;
    machineId?: string | null;
    host?: string | null;
    userId?: string | null;
    userName?: string | null;
};

export function memoryScopeInputForSession(input: MemorySessionInput): MemoryScopeInput {
    const base = memoryScopeInputFromSessionMetadata(input);
    if (!base.workspacePath) return base;
    const git = detectLocalGitContext(base.workspacePath);
    const gitRoot = git.gitRoot;
    return {
        ...base,
        ...(gitRoot ? { gitRoot } : {}),
        ...(base.projectPath ? {} : gitRoot ? { projectPath: gitRoot } : {}),
        ...(git.gitRemote ? { gitRemote: git.gitRemote } : {}),
        ...(!base.branchName && git.branchName ? { branchName: git.branchName } : {}),
        ...(base.isWorktree === undefined && git.isWorktree !== undefined ? { isWorktree: git.isWorktree } : {}),
        ...(!base.projectName && gitRoot ? { projectName: basename(gitRoot) } : {}),
    };
}
