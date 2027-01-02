import { describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
    appendMemoryJournalEntry,
    createMemorySnapshot,
    emptyMemoryState,
    foldMemoryJournal,
    memoryStateFromSnapshot,
    mergeMemoryJournals,
    parseMemoryJournal,
    parseMemoryJournalEntry,
    readMemoryJournalFile,
    serializeMemoryJournalEntry,
    type MemoryAssertEntry,
    type MemoryJournalEntry,
} from './journal';
import { entityIdFor, predicateIdForBuiltin, SYSTEM_SOURCE } from './model';
import { projectV0MemoryGraph } from './v0';

const at = (n: number) => 1_000 + n * 10;

function entityEntry(rev: number, id: string, baseType: string | null, baseId: string | null, time: number): MemoryJournalEntry {
    return { v: 1, rev, at: time, op: 'entity', id, baseType, baseId };
}

function assertEntry(
    rev: number,
    id: string,
    subjectId: string,
    predicateId: string,
    value: MemoryAssertEntry['value'],
    time: number,
    extra: Partial<MemoryAssertEntry> = {},
): MemoryAssertEntry {
    return {
        v: 1,
        rev,
        at: time,
        op: 'assert',
        id,
        subjectId,
        predicateId,
        value,
        source: SYSTEM_SOURCE,
        evidence: null,
        ...extra,
    };
}

describe('memory journal', () => {
    it('serializes and parses every operation shape', () => {
        const entries: MemoryJournalEntry[] = [
            {
                v: 1,
                rev: 1,
                at: at(0),
                op: 'predicate',
                id: 'crm/plan',
                name: 'crm/plan',
                valueType: 'text',
                cardinality: 'one',
                description: 'Plan',
                builtIn: false,
                ui: { component: 'badge' },
                createdBy: { kind: 'agent', id: 'a1' },
            },
            entityEntry(2, 'session:s1', 'session', 's1', at(1)),
            assertEntry(3, 'a1', 'session:s1', predicateIdForBuiltin('core/repository'), {
                kind: 'text',
                text: 'hello',
            }, at(2), {
                source: { kind: 'user', id: 'u1' },
                evidence: 'message 7',
                scope: 'session:s1',
            }),
            { v: 1, rev: 4, at: at(3), op: 'retract', id: 'a1' },
            { v: 1, rev: 5, at: at(4), op: 'disable', id: 'session:s1' },
        ];
        for (const entry of entries) {
            expect(parseMemoryJournalEntry(serializeMemoryJournalEntry(entry))).toEqual(entry);
        }
    });

    it('stops at the first torn line instead of reordering facts', () => {
        const entries = parseMemoryJournal([
            JSON.stringify(entityEntry(1, 'session:s1', 'session', 's1', at(0))),
            '{"v":1,"rev":2,"at":',
            JSON.stringify(entityEntry(3, 'session:s2', 'session', 's2', at(2))),
        ].join('\n'));
        expect(entries.map((entry) => entry.rev)).toEqual([1]);
    });

    it('rejects semantically malformed entries', () => {
        expect(parseMemoryJournalEntry('{"v":2,"rev":1,"at":1,"op":"disable","id":"x"}')).toBeNull();
        expect(parseMemoryJournalEntry('{"v":1,"rev":1,"at":1,"op":"assert","id":"a","subjectId":"s","predicateId":"p","value":{"kind":"number","number":"x"},"source":{"kind":"system","id":null}}')).toBeNull();
        expect(parseMemoryJournalEntry('{"v":1,"rev":1,"at":1,"op":"predicate","id":"p","name":"x/y","valueType":"nope","cardinality":"one","description":"","builtIn":false,"createdBy":{"kind":"system","id":null}}')).toBeNull();
    });

    it('folds predicate/entity declarations first and assertions in order', () => {
        const session = entityIdFor('session', 's1');
        const entries: MemoryJournalEntry[] = [
            // Entity declarations can arrive after an assertion in a fixture; predicates resolve
            // once declarations are collected.
            assertEntry(1, 'a1', session, predicateIdForBuiltin('core/note'), { kind: 'text', text: 'first' }, at(0)),
            entityEntry(2, session, 'session', session.split(':')[1]!, at(1)),
        ];
        const state = foldMemoryJournal(entries);
        expect(state.revision).toBe(2);
        expect(state.assertionsById.get('a1')?.assertedAt).toBe(at(0));
    });

    it('retracts the previous live value for cardinality: one at the same timestamp', () => {
        const session = entityIdFor('session', 's1');
        const state = foldMemoryJournal([
            entityEntry(1, session, 'session', session.split(':')[1]!, at(0)),
            assertEntry(2, 'a1', session, predicateIdForBuiltin('core/name'), { kind: 'text', text: 'Old' }, at(1)),
            assertEntry(3, 'a2', session, predicateIdForBuiltin('core/name'), { kind: 'text', text: 'New' }, at(2)),
        ]);
        expect(state.assertionsById.get('a1')?.retractedAt).toBe(at(2));
        expect(state.assertionsById.get('a2')?.retractedAt).toBeNull();
    });

    it('keeps every value for cardinality: many', () => {
        const session = entityIdFor('session', 's1');
        const state = foldMemoryJournal([
            entityEntry(1, session, 'session', session.split(':')[1]!, at(0)),
            assertEntry(2, 'a1', session, predicateIdForBuiltin('core/type'), { kind: 'text', text: 'One' }, at(1)),
            assertEntry(3, 'a2', session, predicateIdForBuiltin('core/type'), { kind: 'text', text: 'Two' }, at(2)),
        ]);
        expect(state.assertionsById.get('a1')?.retractedAt).toBeNull();
        expect(state.assertionsById.get('a2')?.retractedAt).toBeNull();
    });

    it('applies explicit retractions and disables in order', () => {
        const session = entityIdFor('session', 's1');
        const state = foldMemoryJournal([
            entityEntry(1, session, 'session', session.split(':')[1]!, at(0)),
            assertEntry(2, 'a1', session, predicateIdForBuiltin('core/note'), { kind: 'text', text: 'note' }, at(1)),
            { v: 1, rev: 3, at: at(2), op: 'retract', id: 'a1' },
            { v: 1, rev: 4, at: at(3), op: 'disable', id: session },
        ]);
        expect(state.assertionsById.get('a1')?.retractedAt).toBe(at(2));
        expect(state.entities.get(session)?.disabled).toBe(true);
        expect(state.entities.get(session)?.disabledAt).toBe(at(3));
    });

    it('rejects assertions with unknown predicates, unknown subjects or mismatched values', () => {
        const entries: MemoryJournalEntry[] = [
            assertEntry(1, 'a1', 'session:missing', predicateIdForBuiltin('core/note'), { kind: 'text', text: 'x' }, at(0)),
        ];
        expect(() => foldMemoryJournal(entries)).toThrow(/unknown subject/);
        expect(() => foldMemoryJournal([
            entityEntry(1, 'session:s1', 'session', 's1', at(0)),
            assertEntry(2, 'a1', 'session:s1', 'nope:p', { kind: 'text', text: 'x' }, at(1)),
        ])).toThrow(/unknown predicate/);
        expect(() => foldMemoryJournal([
            entityEntry(1, 'session:s1', 'session', 's1', at(0)),
            assertEntry(2, 'a1', 'session:s1', predicateIdForBuiltin('core/note'), { kind: 'number', number: 1 }, at(1)),
        ])).toThrow(/does not match predicate/);
    });

    it('merges diverged journals deterministically with monotonic revisions', () => {
        const session = entityIdFor('session', 's1');
        const base: MemoryJournalEntry[] = [
            entityEntry(1, session, 'session', session.split(':')[1]!, at(0)),
            assertEntry(2, 'a-base', session, predicateIdForBuiltin('core/type'), { kind: 'text', text: 'Session' }, at(1)),
        ];
        const left: MemoryJournalEntry[] = [
            ...base,
            assertEntry(3, 'a-left', session, predicateIdForBuiltin('core/note'), { kind: 'text', text: 'from left' }, at(2)),
            { v: 1, rev: 4, at: at(5), op: 'retract', id: 'a-left' },
        ];
        const right: MemoryJournalEntry[] = [
            ...base,
            assertEntry(3, 'a-right', session, predicateIdForBuiltin('core/note'), { kind: 'text', text: 'from right' }, at(3)),
            { v: 1, rev: 4, at: at(4), op: 'retract', id: 'a-left' },
        ];
        // A retraction that exists on one side only still applies after the assertion it targets
        // even when clock skew gives the retraction an earlier timestamp.
        const merged = mergeMemoryJournals(left, right);
        expect(mergeMemoryJournals(right, left)).toEqual(merged);
        expect(merged.map((entry) => entry.rev)).toEqual(merged.map((_, index) => 5 + index));
        const state = foldMemoryJournal(merged);
        expect(state.assertionsById.get('a-right')?.retractedAt).toBeNull();
        expect(state.assertionsById.get('a-left')?.retractedAt).toBe(at(4));

        // Subset merges keep the superset's revisions unchanged.
        expect(mergeMemoryJournals(base, left)).toEqual(left);
        expect(mergeMemoryJournals(left, base)).toEqual(left);
        expect(mergeMemoryJournals(merged, left)).toEqual(merged);
    });

    it('resolves independently materialized declarations deterministically', () => {
        const session = entityIdFor('session', 's1');
        const first = [
            entityEntry(1, session, 'session', session.split(':')[1]!, at(0)),
            assertEntry(2, 'a1', session, predicateIdForBuiltin('core/note'), { kind: 'text', text: 'note' }, at(1)),
        ];
        const second = [
            entityEntry(1, session, 'session', session.split(':')[1]!, at(5)),
            assertEntry(2, 'a2', session, predicateIdForBuiltin('core/note'), { kind: 'text', text: 'other' }, at(2)),
        ];
        const left = mergeMemoryJournals(first, second);
        const right = mergeMemoryJournals(second, first);
        expect(left).toEqual(right);
        const state = foldMemoryJournal(left);
        expect(state.entities.get(session)?.createdAt).toBe(at(0));
        expect(state.assertions.map((a) => a.id)).toEqual(expect.arrayContaining(['a1', 'a2']));
    });

    it('rejects a merge that rewrites the same operation id differently', () => {
        const session = entityIdFor('session', 's1');
        const base = [entityEntry(1, session, 'session', session.split(':')[1]!, at(0))];
        const left = [...base, assertEntry(2, 'same-id', session, predicateIdForBuiltin('core/note'), { kind: 'text', text: 'left' }, at(1))];
        const right = [...base, assertEntry(2, 'same-id', session, predicateIdForBuiltin('core/note'), { kind: 'text', text: 'right' }, at(2))];
        expect(() => mergeMemoryJournals(left, right)).toThrow(/merge conflict/);
    });

    it('rebuilds an equivalent state from a snapshot', () => {
        const session = entityIdFor('session', 's1');
        const state = foldMemoryJournal([
            entityEntry(1, session, 'session', session.split(':')[1]!, at(0)),
            assertEntry(2, 'a1', session, predicateIdForBuiltin('core/name'), { kind: 'text', text: 'Session' }, at(1)),
        ]);
        const snapshot = createMemorySnapshot(state);
        const rebuilt = memoryStateFromSnapshot(snapshot);
        expect(projectV0MemoryGraph(rebuilt)).toEqual(projectV0MemoryGraph(state));
        expect(createMemorySnapshot(rebuilt)).toEqual(snapshot);
    });

    it('round-trips a journal file and survives a torn tail without reading it', () => {
        const dir = mkdtempSync(join(tmpdir(), 'happy-memory-journal-'));
        const file = join(dir, 'journal.jsonl');
        const session = entityIdFor('session', 's1');
        appendMemoryJournalEntry(file, entityEntry(1, session, 'session', session.split(':')[1]!, at(0)));
        const second = assertEntry(2, 'a1', session, predicateIdForBuiltin('core/name'), { kind: 'text', text: 'Session' }, at(1));
        appendMemoryJournalEntry(file, second);
        expect(readMemoryJournalFile(file)).toHaveLength(2);
        writeFileSync(file, `${readFileSync(file, 'utf8')}{"v":1,"rev":3`, 'utf8');
        expect(readMemoryJournalFile(file).map((entry) => entry.rev)).toEqual([1, 2]);
        expect(emptyMemoryState().predicates.size).toBeGreaterThan(0);
    });
});
