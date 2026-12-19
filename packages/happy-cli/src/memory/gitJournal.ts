/**
 * Git-backed persistence for the memory journal.
 *
 * One repository holds all memory history. A ref points at a commit whose tree contains
 * `journal.jsonl` (the source of truth) and optionally `snapshot.json` (a derived view). Writes use
 * Git plumbing only — no checkout — and carry the previous commit as `update-ref`'s old value so
 * a concurrent writer or stale branch cannot silently move the ref.
 *
 * This module owns one ref at a time. Per-scope refs and multi-machine merge policy build on the
 * same plumbing in a later phase; the journal format itself does not change.
 */
import { existsSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile, spawnSync } from 'node:child_process';
import {
    appendMemoryJournalEntry,
    createMemorySnapshot,
    foldMemoryJournal,
    memoryStateFromSnapshot,
    parseMemoryJournal,
    serializeMemoryJournalEntry,
    type MemoryJournalEntry,
    type MemorySnapshot,
} from './journal';
import { MemoryStore } from './store';

export const DEFAULT_MEMORY_REF = 'refs/happy/global';

export type GitMemoryAuthor = {
    readonly name: string;
    readonly email: string;
};

export type GitMemoryRemoteSsh = {
    readonly socketPath: string;
    readonly publicKeyPath: string;
    readonly sshBin?: string;
};

export type GitMemoryJournalOptions = {
    repoPath: string;
    ref?: string;
    gitBin?: string;
    author?: GitMemoryAuthor;
    remoteSsh?: GitMemoryRemoteSsh;
};

export type GitMemoryHead = {
    /** The commit the ref points at, absent when the ref does not exist. */
    readonly head?: string;
    readonly entries: MemoryJournalEntry[];
    readonly revision: number;
    /** The snapshot stored beside the journal, when the commit has one. */
    readonly snapshot?: MemorySnapshot;
};

export type GitMemoryCommitOptions = {
    ref?: string;
    message?: string;
    snapshot?: MemorySnapshot | false;
    /**
     * Optimistic concurrency guard: the commit only moves the ref if its current parent is this
     * value (`null` means the ref must not exist yet).
     */
    expectedParent?: string | null;
    /**
     * Explicit parent commits. When omitted the commit's parent is the ref's current head. The
     * first parent's tree is preserved apart from the memory files replaced by this commit.
     */
    parents?: readonly string[];
    /** Parent/tree whose non-memory files are preserved; defaults to the first parent. */
    preserveFrom?: string;
};

export type GitMemoryCommitResult = {
    readonly ref: string;
    readonly head: string;
    readonly tree: string;
    readonly entries: number;
    readonly revision: number;
};

const ZERO_OID = '0000000000000000000000000000000000000000';

class GitMemoryError extends Error {
    constructor(message: string, readonly stderr?: string) {
        super(message);
        this.name = 'GitMemoryError';
    }
}

export class GitMemoryJournal {
    private readonly repoPath: string;
    private readonly ref: string;
    private readonly gitBin: string;
    private readonly author: GitMemoryAuthor;
    private readonly remoteSsh?: GitMemoryRemoteSsh;

    constructor(options: GitMemoryJournalOptions) {
        this.repoPath = options.repoPath;
        this.ref = options.ref ?? DEFAULT_MEMORY_REF;
        this.gitBin = options.gitBin ?? 'git';
        this.author = options.author ?? { name: 'Happy Memory', email: 'memory@happy.local' };
        this.remoteSsh = options.remoteSsh;
    }

    /** Create the bare repository when it does not exist yet (idempotent). */
    ensureRepository(): void {
        if (this.isRepository()) return;
        mkdirSync(this.repoPath, { recursive: true, mode: 0o700 });
        const result = this.git(['init', '--bare']);
        if (result.status !== 0) {
            throw new GitMemoryError(
                `could not initialize memory repository at ${this.repoPath}`,
                result.stderr,
            );
        }
    }

    /** Whether the path is already a Git repository. */
    isRepository(): boolean {
        if (!existsSync(this.repoPath)) return false;
        const result = this.git(['rev-parse', '--git-dir']);
        return result.status === 0;
    }

    headCommit(ref: string = this.ref): string | undefined {
        const result = this.git(['rev-parse', '--verify', '--quiet', `${ref}^{commit}`]);
        if (result.status !== 0) return undefined;
        const commit = result.stdout.trim();
        return commit.length > 0 ? commit : undefined;
    }

    /** Read the journal and snapshot from a ref; a missing ref is an empty journal. */
    read(ref: string = this.ref): GitMemoryHead {
        const head = this.headCommit(ref);
        if (!head) return { entries: [], revision: 0 };
        const journalResult = this.git(['show', `${head}:journal.jsonl`]);
        if (journalResult.status !== 0) {
            return { head, entries: [], revision: 0 };
        }
        const entries = parseMemoryJournal(journalResult.stdout);
        const revision = entries.length > 0 ? entries[entries.length - 1]!.rev : 0;
        const snapshotResult = this.git(['show', `${head}:snapshot.json`]);
        let snapshot: MemorySnapshot | undefined;
        if (snapshotResult.status === 0) {
            try {
                const parsed = JSON.parse(snapshotResult.stdout) as MemorySnapshot;
                if (parsed && parsed.version === 1 && Array.isArray(parsed.entities) && Array.isArray(parsed.assertions)) {
                    snapshot = parsed;
                }
            } catch {
                // A malformed derived snapshot never invalidates the journal.
            }
        }
        return {
            head,
            entries,
            revision,
            ...(snapshot ? { snapshot } : {}),
        };
    }

    /** Read one file from the tree at a ref (undefined when absent). */
    readFile(ref: string, name: string): string | undefined {
        const head = this.headCommit(ref);
        if (!head) return undefined;
        const result = this.git(['show', `${head}:${name}`]);
        return result.status === 0 ? result.stdout : undefined;
    }

    /** Rebuild a MemoryStore from the ref's journal (the journal, not the snapshot, is authority). */
    readStore(ref: string = this.ref, options: { now?: () => number } = {}): MemoryStore {
        const current = this.read(ref);
        return MemoryStore.fromJournalEntries(current.entries, options);
    }

    /** Commit the complete journal (and optional derived snapshot) as a new commit on the ref. */
    commit(
        entries: readonly MemoryJournalEntry[],
        options: GitMemoryCommitOptions = {},
    ): GitMemoryCommitResult {
        // Validate before writing anything: a corrupt journal must not become a commit.
        foldMemoryJournal(entries);
        const ref = options.ref ?? this.ref;
        const current = this.headCommit(ref);
        if (options.expectedParent !== undefined) {
            const expected = options.expectedParent;
            if (expected !== (current ?? null)) {
                throw new GitMemoryError(
                    `memory ref ${ref} moved (expected ${expected ?? 'no parent'}, got ${current ?? 'no parent'})`,
                );
            }
        }
        const parents = options.parents
            ? [...options.parents]
            : current ? [current] : [];
        for (const parent of parents) {
            if (!this.headCommit(parent)) {
                throw new GitMemoryError(`memory parent commit ${parent} does not exist`);
            }
        }
        const revision = entries.length > 0 ? entries[entries.length - 1]!.rev : 0;
        const files: Array<{ name: string; content: string }> = [
            {
                name: 'journal.jsonl',
                content: entries.map((entry) => `${serializeMemoryJournalEntry(entry)}\n`).join(''),
            },
        ];
        if (options.snapshot !== false) {
            const snapshot = options.snapshot ?? createMemorySnapshot(foldMemoryJournal(entries));
            files.push({ name: 'snapshot.json', content: `${JSON.stringify(snapshot, null, 2)}\n` });
        }
        const tree = this.buildTree(files, options.preserveFrom ?? parents[0]);
        const message = options.message ?? `memory: rev ${revision}`;
        const commitArgs = ['commit-tree', tree];
        for (const parent of parents) commitArgs.push('-p', parent);
        commitArgs.push('-m', message);
        const commitResult = this.git(commitArgs);
        if (commitResult.status !== 0) {
            throw new GitMemoryError('could not create memory commit', commitResult.stderr);
        }
        const head = commitResult.stdout.trim();
        const update = this.git(['update-ref', ref, head, current ?? ZERO_OID]);
        if (update.status !== 0) {
            throw new GitMemoryError(`could not update memory ref ${ref}`, update.stderr);
        }
        return { ref, head, tree, entries: entries.length, revision };
    }

    /** Append new operations onto whatever the ref currently holds. */
    append(
        newEntries: readonly MemoryJournalEntry[],
        options: GitMemoryCommitOptions = {},
    ): GitMemoryCommitResult {
        const ref = options.ref ?? this.ref;
        const current = this.read(ref);
        if (options.expectedParent !== undefined && options.expectedParent !== (current.head ?? null)) {
            throw new GitMemoryError(
                `memory ref ${ref} moved (expected ${options.expectedParent ?? 'no parent'}, got ${current.head ?? 'no parent'})`,
            );
        }
        const combined = [...current.entries, ...newEntries];
        for (let index = 1; index < combined.length; index += 1) {
            if (combined[index]!.rev <= combined[index - 1]!.rev) {
                throw new GitMemoryError('memory journal revisions must increase monotonically');
            }
        }
        return this.commit(combined, {
            ...options,
            ref,
            expectedParent: current.head ?? null,
        });
    }

    /** Commit a live MemoryStore's journal and current snapshot. */
    commitStore(
        store: MemoryStore,
        options: GitMemoryCommitOptions = {},
    ): GitMemoryCommitResult {
        return this.commit(store.journalEntries(), {
            ...options,
            ...(options.snapshot !== false
                ? { snapshot: options.snapshot ?? createMemorySnapshot(store.getState()) }
                : {}),
        });
    }

    /** Restore a snapshot into a store from the ref (other fields come from snapshot, not journal). */
    readSnapshotStore(ref: string = this.ref, options: { now?: () => number } = {}): MemoryStore | undefined {
        const snapshot = this.read(ref).snapshot;
        return snapshot ? MemoryStore.fromSnapshot(snapshot, options) : undefined;
    }

    /** Configure (or replace) a Git remote on the memory repository. */
    setRemoteUrl(remote: string, url: string): void {
        const existing = this.remoteUrl(remote);
        const result = this.git(existing ? ['remote', 'set-url', remote, url] : ['remote', 'add', remote, url]);
        if (result.status !== 0) {
            throw new GitMemoryError(`could not configure memory remote ${remote}`, result.stderr);
        }
    }

    /** Remove a Git remote from the memory repository (no-op when absent). */
    removeRemote(remote: string): void {
        if (!this.remoteUrl(remote)) return;
        const result = this.git(['remote', 'remove', remote]);
        if (result.status !== 0) {
            throw new GitMemoryError(`could not remove memory remote ${remote}`, result.stderr);
        }
    }

    /** Set a Git config value on the memory repository. */
    setConfig(key: string, value: string): void {
        const result = this.git(['config', key, value]);
        if (result.status !== 0) {
            throw new GitMemoryError(`could not set memory config ${key}`, result.stderr);
        }
    }

    /** Remove a Git config value from the memory repository (no-op when absent). */
    unsetConfig(key: string): void {
        const result = this.git(['config', '--unset-all', key]);
        if (result.status !== 0 && result.status !== 5) {
            // git config --unset exits 5 when the key is not present.
            throw new GitMemoryError(`could not unset memory config ${key}`, result.stderr);
        }
    }

    /** Read a Git config value (for example `happy.remoteBranch`) from the memory repo. */
    configValue(key: string): string | undefined {
        const result = this.git(['config', '--get', key]);
        if (result.status !== 0) return undefined;
        const value = result.stdout.trim();
        return value.length > 0 ? value : undefined;
    }

    /** Resolve the configured URL for a Git remote, if the repo has one. */
    remoteUrl(remote = 'origin'): string | undefined {
        const result = this.git(['remote', 'get-url', remote]);
        if (result.status !== 0) return undefined;
        const url = result.stdout.trim();
        return url.length > 0 ? url : undefined;
    }

    /**
     * Fetch a remote branch into a local tracking ref. Returns undefined when the remote has no
     * such branch yet (a freshly created empty repository).
     */
    async fetchRemoteBranch(remote: string, branch: string, trackingRef: string): Promise<string | undefined> {
        const remoteRef = branch.startsWith('refs/') ? branch : `refs/heads/${branch}`;
        // A single fetch (rather than ls-remote + fetch) keeps one SSH round trip per sync.
        const fetch = await this.gitAsync(
            ['fetch', '--no-tags', '--quiet', '--force', remote, `+${remoteRef}:${trackingRef}`],
            { remote: true, timeoutMs: 20_000 },
        );
        if (fetch.status !== 0) {
            if (/couldn't find remote ref/i.test(fetch.stderr)) return undefined;
            throw new GitMemoryError(`could not fetch memory remote ${remote}:${branch}`, fetch.stderr);
        }
        return this.headCommit(trackingRef);
    }

    /** Push the current local ref to a remote branch (fast-forward only). */
    async pushRef(ref: string, remote: string, branch: string): Promise<void> {
        if (!this.headCommit(ref)) {
            throw new GitMemoryError(`memory ref ${ref} has no commit to push`);
        }
        const remoteRef = branch.startsWith('refs/') ? branch : `refs/heads/${branch}`;
        const push = await this.gitAsync(['push', '--porcelain', remote, `${ref}:${remoteRef}`], {
            remote: true,
            timeoutMs: 20_000,
        });
        if (push.status !== 0) {
            throw new GitMemoryError(
                `could not push memory ref ${ref} to ${remote}:${branch}`,
                push.stderr || push.stdout,
            );
        }
    }

    isAncestor(ancestor: string, descendant: string): boolean {
        const result = this.git(['merge-base', '--is-ancestor', ancestor, descendant]);
        if (result.status === 0) return true;
        if (result.status === 1) return false;
        throw new GitMemoryError('could not compare memory commits', result.stderr);
    }

    /** Force-move a local ref to an existing commit (used when adopting the remote head). */
    setRef(ref: string, head: string): void {
        const update = this.git(['update-ref', ref, head]);
        if (update.status !== 0) {
            throw new GitMemoryError(`could not update memory ref ${ref}`, update.stderr);
        }
    }

    private buildTree(
        files: ReadonlyArray<{ name: string; content: string }>,
        preserveFrom?: string,
    ): string {
        if (!preserveFrom) {
            const lines: string[] = [];
            for (const file of files) {
                const blob = this.git(['hash-object', '-w', '--stdin'], { input: file.content });
                if (blob.status !== 0) throw new GitMemoryError('could not write memory blob', blob.stderr);
                lines.push(`100644 blob ${blob.stdout.trim()}\t${file.name}`);
            }
            const tree = this.git(['mktree'], { input: `${lines.join('\n')}\n` });
            if (tree.status !== 0) throw new GitMemoryError('could not build memory tree', tree.stderr);
            return tree.stdout.trim();
        }
        // Preserve the parent tree's non-memory files (for example .gitignore/README) by replacing
        // only the journal/snapshot entries in a temporary index.
        const dir = mkdtempSync(join(tmpdir(), 'happy-memory-index-'));
        const extraEnv = { GIT_INDEX_FILE: join(dir, 'index') };
        try {
            const read = this.git(['read-tree', preserveFrom], { extraEnv });
            if (read.status !== 0) throw new GitMemoryError('could not read memory parent tree', read.stderr);
            for (const file of files) {
                const blob = this.git(['hash-object', '-w', '--stdin'], { input: file.content });
                if (blob.status !== 0) throw new GitMemoryError('could not write memory blob', blob.stderr);
                const update = this.git(
                    ['update-index', '--add', '--cacheinfo', '100644', blob.stdout.trim(), file.name],
                    { extraEnv },
                );
                if (update.status !== 0) {
                    throw new GitMemoryError('could not update memory tree index', update.stderr);
                }
            }
            const tree = this.git(['write-tree'], { extraEnv });
            if (tree.status !== 0) throw new GitMemoryError('could not build memory tree', tree.stderr);
            return tree.stdout.trim();
        } finally {
            rmSync(dir, { recursive: true, force: true });
        }
    }

    private remoteGitEnv(): NodeJS.ProcessEnv {
        const base: NodeJS.ProcessEnv = { GIT_TERMINAL_PROMPT: '0' };
        const ssh = this.remoteSsh;
        if (!ssh) return base;
        const quote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;
        const sshBin = ssh.sshBin ?? 'ssh';
        return {
            ...base,
            SSH_AUTH_SOCK: ssh.socketPath,
            GIT_SSH_COMMAND: [
                quote(sshBin),
                '-o', 'BatchMode=yes',
                '-o', 'StrictHostKeyChecking=accept-new',
                '-o', 'IdentitiesOnly=yes',
                '-o', 'ControlMaster=no',
                '-o', 'ControlPath=none',
                '-o', `IdentityAgent=${quote(ssh.socketPath)}`,
                '-i', quote(ssh.publicKeyPath),
            ].join(' '),
        };
    }

    private gitAsync(
        args: string[],
        options: { remote?: boolean; timeoutMs?: number } = {},
    ): Promise<{ status: number | null; stdout: string; stderr: string }> {
        const env = {
            ...process.env,
            GIT_AUTHOR_NAME: this.author.name,
            GIT_AUTHOR_EMAIL: this.author.email,
            GIT_COMMITTER_NAME: this.author.name,
            GIT_COMMITTER_EMAIL: this.author.email,
            ...(options.remote ? this.remoteGitEnv() : {}),
        };
        return new Promise((resolve, reject) => {
            execFile(
                this.gitBin,
                ['-C', this.repoPath, '-c', 'commit.gpgsign=false', ...args],
                {
                    encoding: 'utf8',
                    maxBuffer: 16 * 1024 * 1024,
                    ...(options.timeoutMs !== undefined ? { timeout: options.timeoutMs } : {}),
                    env,
                },
                (error, stdout, stderr) => {
                    if (error) {
                        const code = typeof error.code === 'number' ? error.code : null;
                        if (code !== null && !error.killed) {
                            resolve({ status: code, stdout: stdout ?? '', stderr: stderr ?? '' });
                            return;
                        }
                        reject(new GitMemoryError(`git ${args[0] ?? ''} failed: ${error.message}`, stderr ?? undefined));
                        return;
                    }
                    resolve({ status: 0, stdout: stdout ?? '', stderr: stderr ?? '' });
                },
            );
        });
    }

    private git(
        args: string[],
        options: { input?: string; remote?: boolean; extraEnv?: NodeJS.ProcessEnv; timeoutMs?: number } = {},
    ): { status: number | null; stdout: string; stderr: string } {
        const result = spawnSync(
            this.gitBin,
            ['-C', this.repoPath, '-c', 'commit.gpgsign=false', ...args],
            {
                input: options.input,
                encoding: 'utf8',
                ...(options.timeoutMs !== undefined ? { timeout: options.timeoutMs } : {}),
                env: {
                    ...process.env,
                    GIT_AUTHOR_NAME: this.author.name,
                    GIT_AUTHOR_EMAIL: this.author.email,
                    GIT_COMMITTER_NAME: this.author.name,
                    GIT_COMMITTER_EMAIL: this.author.email,
                    ...(options.remote ? this.remoteGitEnv() : {}),
                    ...(options.extraEnv ?? {}),
                },
            },
        );
        if (result.error) {
            throw new GitMemoryError(`git ${args[0] ?? ''} failed: ${result.error.message}`);
        }
        return {
            status: result.status,
            stdout: result.stdout ?? '',
            stderr: result.stderr ?? '',
        };
    }
}

export { GitMemoryError };

// Re-exported for callers that only need to append one journal line through a file store.
export { appendMemoryJournalEntry, memoryStateFromSnapshot };
