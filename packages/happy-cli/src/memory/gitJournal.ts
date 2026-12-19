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
import { existsSync, mkdirSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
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

export type GitMemoryJournalOptions = {
    repoPath: string;
    ref?: string;
    gitBin?: string;
    author?: GitMemoryAuthor;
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

    constructor(options: GitMemoryJournalOptions) {
        this.repoPath = options.repoPath;
        this.ref = options.ref ?? DEFAULT_MEMORY_REF;
        this.gitBin = options.gitBin ?? 'git';
        this.author = options.author ?? { name: 'Happy Memory', email: 'memory@happy.local' };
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
        const parent = this.headCommit(ref);
        if (options.expectedParent !== undefined) {
            const expected = options.expectedParent;
            if (expected !== (parent ?? null)) {
                throw new GitMemoryError(
                    `memory ref ${ref} moved (expected ${expected ?? 'no parent'}, got ${parent ?? 'no parent'})`,
                );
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
        const tree = this.buildTree(files);
        const message = options.message ?? `memory: rev ${revision}`;
        const commitArgs = ['commit-tree', tree];
        if (parent) commitArgs.push('-p', parent);
        commitArgs.push('-m', message);
        const commitResult = this.git(commitArgs);
        if (commitResult.status !== 0) {
            throw new GitMemoryError('could not create memory commit', commitResult.stderr);
        }
        const head = commitResult.stdout.trim();
        const update = this.git(['update-ref', ref, head, parent ?? ZERO_OID]);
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

    private buildTree(files: ReadonlyArray<{ name: string; content: string }>): string {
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

    private git(
        args: string[],
        options: { input?: string } = {},
    ): { status: number | null; stdout: string; stderr: string } {
        const result = spawnSync(
            this.gitBin,
            ['-C', this.repoPath, '-c', 'commit.gpgsign=false', ...args],
            {
                input: options.input,
                encoding: 'utf8',
                env: {
                    ...process.env,
                    GIT_AUTHOR_NAME: this.author.name,
                    GIT_AUTHOR_EMAIL: this.author.email,
                    GIT_COMMITTER_NAME: this.author.name,
                    GIT_COMMITTER_EMAIL: this.author.email,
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
