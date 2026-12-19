/**
 * Local workspace scope detection for CLI debugging and daemon control requests.
 *
 * Uses Git only to read repository context (root, origin remote, branch, linked-worktree flag);
 * scope resolution itself stays in scope.ts so CLI and sessions derive the same anchors.
 */
import { spawnSync } from 'node:child_process';
import { basename } from 'node:path';
import {
    normalizeMemoryPath,
    type MemoryScopeInput,
} from './scope';

export type LocalGitContext = {
    readonly gitRoot?: string;
    readonly gitRemote?: string;
    readonly branchName?: string;
    readonly isWorktree?: boolean;
};

export type LocalScopeOverrides = Partial<Omit<MemoryScopeInput, 'workspacePath'>> & {
    machineId?: string | null;
    host?: string | null;
};

function gitOutput(directory: string, args: string[], gitBin: string): string | undefined {
    const result = spawnSync(gitBin, ['-C', directory, ...args], { encoding: 'utf8' });
    if (result.status !== 0) return undefined;
    const value = result.stdout.trim();
    return value.length > 0 ? value : undefined;
}

/** Read Git context for a directory. Failures are normal (non-repo, detached HEAD, no remote). */
export function detectLocalGitContext(directory: string, options: { gitBin?: string } = {}): LocalGitContext {
    const gitBin = options.gitBin ?? 'git';
    const worktreeRoot = gitOutput(directory, ['rev-parse', '--show-toplevel'], gitBin);
    if (!worktreeRoot) return {};
    const gitRemote = gitOutput(directory, ['config', '--get', 'remote.origin.url'], gitBin);
    // Match session metadata (`git branch --show-current`): detached HEAD has no branch name,
    // not a commit hash that would create a different worktree scope key.
    const branchName = gitOutput(directory, ['symbolic-ref', '--quiet', '--short', 'HEAD'], gitBin);
    const gitDir = gitOutput(directory, ['rev-parse', '--git-dir'], gitBin);
    const commonDir = gitOutput(directory, ['rev-parse', '--git-common-dir'], gitBin);
    let isWorktree: boolean | undefined;
    let gitRoot = normalizeMemoryPath(worktreeRoot);
    if (gitDir && commonDir) {
        // `rev-parse --git-dir` may be relative to the directory; resolve it against it.
        const absoluteGitDir = normalizeMemoryPath(gitDir.startsWith('/') ? gitDir : `${directory}/${gitDir}`);
        const absoluteCommon = normalizeMemoryPath(commonDir.startsWith('/') ? commonDir : `${directory}/${commonDir}`);
        if (absoluteGitDir && absoluteCommon) {
            isWorktree = absoluteGitDir !== absoluteCommon;
            // Session metadata's projectPath is the main repository root even when the session runs
            // inside a linked worktree. Derive the same root from the common git dir so repository
            // ids match between sessions and local CLI detection.
            if (absoluteCommon.endsWith('/.git')) {
                gitRoot = normalizeMemoryPath(absoluteCommon.slice(0, -'/.git'.length));
            }
        }
    }
    return {
        gitRoot,
        ...(gitRemote ? { gitRemote } : {}),
        ...(branchName ? { branchName } : {}),
        ...(isWorktree !== undefined ? { isWorktree } : {}),
    };
}

/** Build a MemoryScopeInput for a local directory, detecting Git context and applying flags. */
export function memoryScopeInputForDirectory(
    directory: string,
    overrides: LocalScopeOverrides = {},
    options: { gitBin?: string; hostname?: string } = {},
): MemoryScopeInput {
    const {
        machineId,
        host,
        gitRoot: overrideGitRoot,
        gitRemote: overrideRemote,
        branchName: overrideBranch,
        isWorktree: overrideWorktree,
        ...rest
    } = overrides;
    const git = detectLocalGitContext(directory, options.gitBin ? { gitBin: options.gitBin } : {});
    const gitRoot = overrideGitRoot !== undefined ? overrideGitRoot : git.gitRoot;
    const gitRemote = overrideRemote !== undefined ? overrideRemote : git.gitRemote;
    const branchName = overrideBranch !== undefined ? overrideBranch : git.branchName;
    const isWorktree = overrideWorktree !== undefined ? overrideWorktree : git.isWorktree;
    const repositoryName = gitRoot ? basename(gitRoot) : undefined;
    const input: MemoryScopeInput = {
        ...rest,
        workspacePath: directory,
    };
    if (gitRoot) input.gitRoot = gitRoot;
    if (gitRoot && input.projectPath === undefined) input.projectPath = gitRoot;
    if (gitRemote) input.gitRemote = gitRemote;
    if (branchName) input.branchName = branchName;
    if (isWorktree !== undefined) input.isWorktree = isWorktree;
    if (!input.projectName && repositoryName) input.projectName = repositoryName;
    if (!input.computerId && machineId) input.computerId = machineId;
    const computerName = input.computerName ?? host ?? options.hostname;
    if (!input.computerName && computerName) input.computerName = computerName;
    return input;
}
