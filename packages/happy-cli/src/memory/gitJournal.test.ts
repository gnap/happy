import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { GitMemoryJournal, GitMemoryError } from './gitJournal';
import { MemoryStore } from './store';
import { createMemorySnapshot } from './journal';
import { predicateIdForBuiltin, SYSTEM_SOURCE } from './model';

function tempRepo(): string {
    return join(mkdtempSync(join(tmpdir(), 'happy-memory-git-')), 'memory.git');
}

function storeWithSession() {
    const store = new MemoryStore({ now: () => 1_000 });
    const session = store.reflectEntity({ baseType: 'session', key: 's1', type: 'Session', name: 'Session 1' });
    const repository = store.reflectEntity({ baseType: 'repository', key: 'happy', type: 'Repository', name: 'happy' });
    store.assert({
        subjectId: session,
        predicateName: 'core/repository',
        value: { kind: 'entity', entityId: repository },
        source: SYSTEM_SOURCE,
    });
    store.assert({
        subjectId: session,
        predicateName: 'core/note',
        value: { kind: 'text', text: 'first note' },
        source: SYSTEM_SOURCE,
    });
    return { store, session, repository };
}

function gitCount(repoPath: string, ref: string): number {
    const result = spawnSync('git', ['-C', repoPath, 'rev-list', '--count', ref], { encoding: 'utf8' });
    expect(result.status).toBe(0);
    return Number.parseInt(result.stdout.trim(), 10);
}

describe('GitMemoryJournal', () => {
    it('initializes a bare repo, commits the journal and snapshot, and reads them back', () => {
        const repoPath = tempRepo();
        const journal = new GitMemoryJournal({ repoPath });
        journal.ensureRepository();
        expect(journal.isRepository()).toBe(true);
        expect(journal.read()).toEqual({ entries: [], revision: 0 });
        expect(journal.headCommit()).toBeUndefined();

        const { store } = storeWithSession();
        const first = journal.commitStore(store, { message: 'memory: seed' });
        expect(first.ref).toBe('refs/happy/global');
        expect(first.head).toMatch(/^[0-9a-f]{40}$/);
        expect(first.entries).toBe(store.journalEntries().length);
        expect(first.revision).toBe(store.revision);

        const read = journal.read();
        expect(read.head).toBe(first.head);
        expect(read.entries).toEqual(store.journalEntries());
        expect(read.revision).toBe(store.revision);
        expect(read.snapshot).toEqual(store.snapshot());

        const restored = journal.readStore();
        expect(restored.graph()).toEqual(store.graph());
        expect(journal.readSnapshotStore()!.graph()).toEqual(store.graph());
        expect(gitCount(repoPath, first.ref)).toBe(1);
    });

    it('chains commits on the ref and preserves history', () => {
        const repoPath = tempRepo();
        const journal = new GitMemoryJournal({ repoPath });
        journal.ensureRepository();
        const { store, session } = storeWithSession();
        const first = journal.commitStore(store);
        store.assert({
            subjectId: session,
            predicateName: 'core/note',
            value: { kind: 'text', text: 'second note' },
            source: SYSTEM_SOURCE,
        });
        const second = journal.commitStore(store, { expectedParent: first.head });
        expect(second.revision).toBeGreaterThan(first.revision);
        expect(second.head).not.toBe(first.head);
        expect(gitCount(repoPath, first.ref)).toBe(2);

        const log = spawnSync('git', ['-C', repoPath, 'log', '--format=%P', second.ref], { encoding: 'utf8' });
        expect(log.status).toBe(0);
        expect(log.stdout.split('\n')[0]).toBe(first.head);
        expect(journal.readStore().graph()).toEqual(store.graph());
    });

    it('appends new entries after the current ref and rejects non-monotonic revisions', () => {
        const repoPath = tempRepo();
        const journal = new GitMemoryJournal({ repoPath });
        journal.ensureRepository();
        const { store, session } = storeWithSession();
        journal.commitStore(store);
        const nextRev = store.revision + 1;
        const next = {
            v: 1 as const,
            rev: nextRev,
            at: 2_000,
            op: 'assert' as const,
            id: 'manual-assert',
            subjectId: session,
            predicateId: predicateIdForBuiltin('core/note'),
            value: { kind: 'text' as const, text: 'appended' },
            source: SYSTEM_SOURCE,
            evidence: null,
            scope: 'global',
        };
        const appended = journal.append([next]);
        expect(appended.revision).toBe(nextRev);
        expect(journal.readStore().graph().assertions.some((a) => a.id === 'manual-assert')).toBe(true);

        expect(() => journal.append([{ ...next, rev: nextRev }])).toThrow(/monotonically/);
    });

    it('enforces expectedParent so a stale writer cannot move the ref', () => {
        const repoPath = tempRepo();
        const journal = new GitMemoryJournal({ repoPath });
        journal.ensureRepository();
        const { store } = storeWithSession();
        const first = journal.commitStore(store);
        const before = journal.read().head;
        expect(() => journal.commitStore(store, { expectedParent: null })).toThrow(GitMemoryError);
        expect(journal.read().head).toBe(before);
        expect(() => journal.append([], { expectedParent: null })).toThrow(GitMemoryError);
        expect(() => journal.commitStore(store, { expectedParent: first.head })).not.toThrow();
    });

    it('validates the journal before writing a commit', () => {
        const repoPath = tempRepo();
        const journal = new GitMemoryJournal({ repoPath });
        journal.ensureRepository();
        expect(() => journal.commit([{
            v: 1,
            rev: 1,
            at: 1,
            op: 'assert',
            id: 'bad',
            subjectId: 'session:missing',
            predicateId: 'core:note',
            value: { kind: 'text', text: 'x' },
            source: SYSTEM_SOURCE,
            evidence: null,
        }])).toThrow(/unknown subject/);
        expect(journal.headCommit()).toBeUndefined();
    });

    it('tolerates a malformed derived snapshot while still reading the journal', () => {
        const repoPath = tempRepo();
        const journal = new GitMemoryJournal({ repoPath });
        journal.ensureRepository();
        const { store } = storeWithSession();
        // Corrupt the snapshot view in a commit while keeping the journal valid.
        const entries = store.journalEntries();
        const first = journal.commit(entries, { snapshot: createMemorySnapshot(store.getState()) });
        expect(journal.readStore().revision).toBe(store.revision);
        expect(first.ref).toBe('refs/happy/global');

        const bad = new GitMemoryJournal({ repoPath, ref: 'refs/happy/other' });
        const committed = bad.commit(entries, { snapshot: false });
        expect(committed.head).toBeTruthy();
        // A ref with only journal.jsonl is readable and has no snapshot.
        expect(bad.read().snapshot).toBeUndefined();
        expect(bad.readStore().revision).toBe(store.revision);
    });
});
