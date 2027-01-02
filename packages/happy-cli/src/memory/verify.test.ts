import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { GitMemoryJournal } from './gitJournal';
import { MemoryStore } from './store';
import { createMemorySnapshot } from './journal';
import { verifyMemoryRepository } from './verify';
import { SYSTEM_SOURCE } from './model';

const tempRepo = () => join(mkdtempSync(join(tmpdir(), 'happy-memory-verify-')), 'memory.git');

describe('verifyMemoryRepository', () => {
    it('accepts a valid journal/snapshot pair and reports a mismatched snapshot', () => {
        const repoPath = tempRepo();
        const git = new GitMemoryJournal({ repoPath });
        expect(verifyMemoryRepository({ repoPath })).toMatchObject({
            ok: false,
            problems: ['repository is not initialized'],
        });
        git.ensureRepository();
        const store = new MemoryStore({ now: () => 100 });
        const session = store.reflectEntity({ baseType: 'session', key: 's1', type: 'Session', name: 'S1' });
        store.assert({
            subjectId: session,
            predicateName: 'core/note',
            value: { kind: 'text', text: 'note' },
            source: SYSTEM_SOURCE,
        });
        git.commitStore(store);
        expect(verifyMemoryRepository({ repoPath })).toMatchObject({
            ok: true,
            entries: store.journalEntries().length,
            revision: store.revision,
            snapshotMatches: true,
            problems: [],
        });

        // Deliberately store an inconsistent derived snapshot; the journal still folds.
        const badSnapshot = { ...createMemorySnapshot(store.getState()), revision: store.revision + 5 };
        git.commit(store.journalEntries(), { snapshot: badSnapshot });
        const bad = verifyMemoryRepository({ repoPath });
        expect(bad.ok).toBe(false);
        expect(bad.snapshotMatches).toBe(false);
        expect(bad.problems.some((problem) => problem.includes('does not match'))).toBe(true);
        expect(bad.revision).toBe(store.revision);
    });
});
