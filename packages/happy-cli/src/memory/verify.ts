/**
 * Read-only integrity check for the Git-backed memory journal and derived snapshot.
 *
 * Used by `happy memory verify` and local debugging: it never mutates the repository.
 */
import { createMemorySnapshot, foldMemoryJournal, parseMemoryJournal } from './journal';
import { GitMemoryJournal, DEFAULT_MEMORY_REF } from './gitJournal';

export type MemoryVerificationReport = {
    readonly ok: boolean;
    readonly repoPath: string;
    readonly ref: string;
    readonly head: string | null;
    readonly entries: number;
    readonly revision: number;
    readonly snapshotRevision: number | null;
    readonly snapshotMatches: boolean;
    readonly problems: readonly string[];
};

export function verifyMemoryRepository(options: {
    repoPath: string;
    ref?: string;
    gitBin?: string;
}): MemoryVerificationReport {
    const ref = options.ref ?? DEFAULT_MEMORY_REF;
    const repoPath = options.repoPath;
    const git = new GitMemoryJournal({
        repoPath,
        ref,
        ...(options.gitBin ? { gitBin: options.gitBin } : {}),
    });
    const problems: string[] = [];
    if (!git.isRepository()) {
        return {
            ok: false,
            repoPath,
            ref,
            head: null,
            entries: 0,
            revision: 0,
            snapshotRevision: null,
            snapshotMatches: false,
            problems: ['repository is not initialized'],
        };
    }
    const head = git.headCommit(ref) ?? null;
    if (!head) {
        const snapshot = git.read(ref).snapshot;
        return {
            ok: true,
            repoPath,
            ref,
            head: null,
            entries: 0,
            revision: 0,
            snapshotRevision: snapshot?.revision ?? null,
            snapshotMatches: snapshot === undefined,
            problems: snapshot === undefined ? [] : ['snapshot exists without a ref commit'],
        };
    }

    const journalText = git.readFile(ref, 'journal.jsonl');
    let entries: ReturnType<typeof parseMemoryJournal> = [];
    if (journalText === undefined) {
        problems.push('journal.jsonl is missing from the ref tree');
    } else {
        const nonEmptyLines = journalText.split('\n').filter((line) => line.trim().length > 0);
        entries = parseMemoryJournal(journalText);
        if (entries.length !== nonEmptyLines.length) {
            problems.push(`journal contains malformed lines (${entries.length}/${nonEmptyLines.length} parsed)`);
        }
        for (let index = 1; index < entries.length; index += 1) {
            if (entries[index]!.rev <= entries[index - 1]!.rev) {
                problems.push(`journal revisions are not strictly increasing at index ${index}`);
                break;
            }
        }
    }

    let revision = entries.length > 0 ? entries[entries.length - 1]!.rev : 0;
    let snapshotRevision: number | null = null;
    let snapshotMatches = false;
    try {
        const state = foldMemoryJournal(entries);
        revision = state.revision;
        const expected = createMemorySnapshot(state);
        const snapshotText = git.readFile(ref, 'snapshot.json');
        if (snapshotText === undefined) {
            problems.push('snapshot.json is missing from the ref tree');
        } else {
            try {
                const stored = JSON.parse(snapshotText) as { revision?: unknown };
                snapshotRevision = typeof stored?.revision === 'number' ? stored.revision : null;
                snapshotMatches = JSON.stringify(stored) === JSON.stringify(expected);
                if (!snapshotMatches) {
                    problems.push('snapshot.json does not match the journal');
                }
            } catch {
                problems.push('snapshot.json is not valid JSON');
            }
        }
    } catch (error) {
        problems.push(`journal replay failed: ${error instanceof Error ? error.message : String(error)}`);
    }

    return {
        ok: problems.length === 0,
        repoPath,
        ref,
        head,
        entries: entries.length,
        revision,
        snapshotRevision,
        snapshotMatches,
        problems,
    };
}
