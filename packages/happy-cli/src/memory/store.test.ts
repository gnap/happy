import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryStore } from './store';
import { createMemorySnapshot, memoryStateFromSnapshot } from './journal';
import { entityIdFor, opaqueId, SYSTEM_SOURCE } from './model';

function tempJournal(): string {
    return join(mkdtempSync(join(tmpdir(), 'happy-memory-store-')), 'journal.jsonl');
}

describe('MemoryStore', () => {
    it('appends to the journal and replays identically on reopen', () => {
        const journalPath = tempJournal();
        let now = 10;
        const store = new MemoryStore({ journalPath, now: () => (now += 5) });
        const session = store.reflectEntity({ baseType: 'session', key: 's1', type: 'Session', name: 'Session 1' });
        expect(session).toBe(`session:${opaqueId('session s1')}`);
        const statePredicate = store.definePredicate({ name: 'eng/state', valueType: 'text', cardinality: 'one', description: 'State', source: { kind: 'agent', id: 'a1' } });
        const assertion = store.assert({
            subjectId: session,
            predicateName: 'eng/state',
            value: { kind: 'text', text: 'In review' },
            source: { kind: 'agent', id: 'a1' },
            evidence: 'PR #212 is open',
            scope: 'global',
        });
        expect(store.retract(assertion.id)).toBe(true);
        store.assert({
            subjectId: session,
            predicateName: 'eng/state',
            value: { kind: 'text', text: 'Merged' },
            source: { kind: 'agent', id: 'a1' },
            scope: 'global',
        });

        const reopened = new MemoryStore({ journalPath });
        expect(reopened.revision).toBe(store.revision);
        expect(reopened.graph()).toEqual(store.graph());
        expect(reopened.graph().assertions.map((a) => a.value)).toContain('Merged');
        expect(reopened.graph().assertions.map((a) => a.value)).not.toContain('In review');
        expect(
            reopened.entityDetail(session)!.assertions.filter((a) => a.predicateId === statePredicate.id),
        ).toHaveLength(2);
    });

    it('writes and rebuilds a derived snapshot without changing read projections', () => {
        const journalPath = tempJournal();
        const store = new MemoryStore({ journalPath, now: () => 1_000 });
        const session = store.reflectEntity({ baseType: 'session', key: 's1', type: 'Session', name: 'Session 1' });
        const acme = store.createEntity({
            key: 'acme',
            type: 'Organization',
            name: 'Acme',
            originSessionId: session,
            source: { kind: 'agent', id: 'a1' },
        });
        store.assert({ subjectId: acme, predicateName: 'core/note', value: { kind: 'text', text: 'Important' }, source: { kind: 'agent', id: 'a1' } });

        const snapshotPath = join(mkdtempSync(join(tmpdir(), 'happy-memory-snapshot-')), 'snapshot.json');
        const written = store.writeSnapshot(snapshotPath);
        expect(JSON.parse(readFileSync(snapshotPath, 'utf8'))).toEqual(written);
        const rebuilt = MemoryStore.fromSnapshot(JSON.parse(readFileSync(snapshotPath, 'utf8')));
        expect(rebuilt.graph()).toEqual(store.graph());
        expect(rebuilt.entityDetail(acme)).toEqual(store.entityDetail(acme));
        expect(createMemorySnapshot(memoryStateFromSnapshot(written))).toEqual(written);
    });

    it('rejects invalid writes instead of creating a broken graph', () => {
        const store = new MemoryStore({ now: () => 100 });
        const session = store.reflectEntity({ baseType: 'session', key: 's1', type: 'Session' });
        expect(() => store.definePredicate({ name: 'invalid', valueType: 'text', cardinality: 'one' })).toThrow(/namespaced/);
        const predicate = store.definePredicate({ name: 'eng/state', valueType: 'text', cardinality: 'one', source: { kind: 'agent', id: 'a1' } });
        expect(() => store.definePredicate({ name: 'eng/state', valueType: 'number', cardinality: 'one', source: { kind: 'agent', id: 'a1' } })).toThrow(/already defined differently/);
        expect(() => store.assert({
            subjectId: session,
            predicateName: 'missing/predicate',
            value: { kind: 'text', text: 'x' },
            source: SYSTEM_SOURCE,
        })).toThrow(/Unknown memory predicate/);
        expect(() => store.assert({
            subjectId: 'session:missing',
            predicateName: 'eng/state',
            value: { kind: 'text', text: 'x' },
            source: SYSTEM_SOURCE,
        })).toThrow(/Unknown memory subject/);
        expect(() => store.assert({
            subjectId: session,
            predicateName: 'eng/state',
            value: { kind: 'number', number: 1 },
            source: SYSTEM_SOURCE,
        })).toThrow(/does not match predicate/);
        expect(() => store.assert({
            subjectId: session,
            predicateId: predicate.id,
            value: { kind: 'text', text: 'x' },
            source: SYSTEM_SOURCE,
            id: 'dup',
        })).not.toThrow();
        expect(() => store.assert({
            subjectId: session,
            predicateId: predicate.id,
            value: { kind: 'text', text: 'y' },
            source: SYSTEM_SOURCE,
            id: 'dup',
        })).toThrow(/already exists/);
        expect(() => store.createEntity({
            type: 'Note',
            name: 'Bad',
            originSessionId: entityIdFor('session', 'missing'),
            source: SYSTEM_SOURCE,
        })).toThrow(/Unknown origin session/);
    });

    it('validates before writing so a rejected store operation rolls back completely', () => {
        const journalPath = tempJournal();
        const store = new MemoryStore({ journalPath, now: () => 100 });
        const session = store.reflectEntity({ baseType: 'session', key: 's1', type: 'Session' });
        const beforeRevision = store.revision;
        const beforeFile = readFileSync(journalPath, 'utf8');
        expect(() => store.assert({
            subjectId: session,
            predicateName: 'core/note',
            value: { kind: 'number', number: 1 },
            source: SYSTEM_SOURCE,
        })).toThrow(/does not match predicate/);
        expect(store.revision).toBe(beforeRevision);
        expect(store.journalEntries()).toHaveLength(beforeRevision);
        expect(readFileSync(journalPath, 'utf8')).toBe(beforeFile);

        // Duplicate assertion ids are caught by fold before the file is appended.
        store.assert({
            subjectId: session,
            predicateName: 'core/note',
            value: { kind: 'text', text: 'ok' },
            source: SYSTEM_SOURCE,
            id: 'fixed-id',
        });
        const afterFirst = readFileSync(journalPath, 'utf8');
        const afterFirstRevision = store.revision;
        expect(() => store.assert({
            subjectId: session,
            predicateName: 'core/note',
            value: { kind: 'text', text: 'duplicate' },
            source: SYSTEM_SOURCE,
            id: 'fixed-id',
        })).toThrow(/already exists/);
        expect(store.revision).toBe(afterFirstRevision);
        expect(readFileSync(journalPath, 'utf8')).toBe(afterFirst);
    });

    it('is idempotent for reflected entities and ensuring links, and reports no-op retracts', () => {
        const store = new MemoryStore({ now: () => 200 });
        const session = store.reflectEntity({ baseType: 'session', key: 's1', type: 'Session', name: 'Session 1' });
        const repository = store.reflectEntity({ baseType: 'repository', key: 'happy', type: 'Repository', name: 'happy' });
        const revision = store.revision;
        expect(store.reflectEntity({ baseType: 'session', key: 's1', type: 'Session', name: 'Session 1' })).toBe(session);
        expect(store.revision).toBe(revision);
        const link = store.ensureAssertion({
            subjectId: session,
            predicateId: 'core:repository',
            value: { kind: 'entity', entityId: repository },
            scope: session,
            source: SYSTEM_SOURCE,
        });
        const second = store.ensureAssertion({
            subjectId: session,
            predicateId: 'core:repository',
            value: { kind: 'entity', entityId: repository },
            scope: session,
            source: SYSTEM_SOURCE,
        });
        expect(second).toBe(link);
        expect(store.retract(link)).toBe(true);
        expect(store.retract(link)).toBe(false);
        expect(store.disableEntity(repository)).toBe(true);
        expect(store.disableEntity(repository)).toBe(false);
        expect(store.retract('missing')).toBe(false);
        expect(store.disableEntity('missing')).toBe(false);
    });
});
