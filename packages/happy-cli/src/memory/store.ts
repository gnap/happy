/**
 * Single-writer memory store backed by an append-only journal.
 *
 * The store validates writes against predicate definitions and entity existence, gives every
 * operation the next monotonic revision, appends one JSON line, and folds the replay state. It also
 * exposes the v0 read projections and the scoped retrieval selection used by harness injection.
 */
import { mkdirSync, renameSync, writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import {
    appendMemoryJournalEntry,
    createMemorySnapshot,
    emptyMemoryState,
    foldMemoryJournal,
    memoryStateFromSnapshot,
    readMemoryJournalFile,
    type MemoryAssertEntry,
    type MemoryJournalEntry,
    type MemorySnapshot,
    type MemoryState,
} from './journal';
import {
    BUILTIN_PREDICATE_BY_NAME,
    cloneMemoryValue,
    cloneSource,
    memoryValuesEqual,
    newOpaqueId,
    opaqueId,
    predicateIdForBuiltin,
    predicateIdForName,
    valueMatchesPredicate,
    SYSTEM_SOURCE,
    type MemoryAssertionRecord,
    type MemoryCardinality,
    type MemoryEntityRecord,
    type MemoryPredicateDefinition,
    type MemorySource,
    type MemoryValue,
    type MemoryValueType,
} from './model';
import { selectScopedAssertions, type MemoryScope, type MemoryScopeWriter, type ScopedAssertionSelection } from './scope';
import {
    projectV0MemoryEntityDetail,
    projectV0MemoryGraph,
    type V0MemoryEntityDetail,
    type V0MemoryGraph,
} from './v0';

export type MemoryStoreOptions = {
    journalPath?: string;
    now?: () => number;
};

export type ReflectEntityInput = {
    id?: string;
    /** Canonical reflected key, used to derive the id when `id` is absent. */
    key?: string;
    baseType: string;
    baseId?: string;
    type: string;
    name?: string;
    url?: string;
    source?: MemorySource;
    at?: number;
};

export type DefinePredicateInput = {
    id?: string;
    name: string;
    valueType: MemoryValueType;
    cardinality: MemoryCardinality;
    description?: string;
    builtIn?: boolean;
    ui?: unknown;
    source?: MemorySource;
    at?: number;
};

export type AssertMemoryInput = {
    id?: string;
    subjectId: string;
    predicateId?: string;
    predicateName?: string;
    value: MemoryValue;
    source: MemorySource;
    evidence?: string | null;
    scope?: string;
    at?: number;
};

export class MemoryStore implements MemoryScopeWriter {
    private entries: MemoryJournalEntry[];
    private state: MemoryState;
    private readonly journalPath?: string;
    private readonly now: () => number;

    constructor(options: MemoryStoreOptions = {}) {
        this.journalPath = options.journalPath;
        this.now = options.now ?? (() => Date.now());
        this.entries = options.journalPath ? readMemoryJournalFile(options.journalPath) : [];
        this.state = this.entries.length > 0 ? foldMemoryJournal(this.entries) : emptyMemoryState();
    }

    static fromSnapshot(snapshot: MemorySnapshot, options: MemoryStoreOptions = {}): MemoryStore {
        const store = new MemoryStore(options);
        store.state = memoryStateFromSnapshot(snapshot);
        store.entries = [];
        return store;
    }

    /** Build a store from an already-replayed journal (for example read from a Git ref). */
    static fromJournalEntries(
        entries: readonly MemoryJournalEntry[],
        options: MemoryStoreOptions = {},
    ): MemoryStore {
        const store = new MemoryStore(options);
        store.entries = entries.map((entry) => entry);
        store.state = foldMemoryJournal(store.entries);
        return store;
    }

    get revision(): number {
        return this.state.revision;
    }

    /** A copy of every journal line the store has written or read. */
    journalEntries(): MemoryJournalEntry[] {
        return this.entries.slice();
    }

    getState(): MemoryState {
        return this.state;
    }

    /** `GET /v0/memory/graph` payload. */
    graph(options?: { truncated?: boolean }): V0MemoryGraph {
        return projectV0MemoryGraph(this.state, options);
    }

    /** `GET /v0/memory/entities/:id` payload. */
    entityDetail(entityId: string): V0MemoryEntityDetail | undefined {
        return projectV0MemoryEntityDetail(this.state, entityId);
    }

    snapshot(): MemorySnapshot {
        return createMemorySnapshot(this.state);
    }

    writeSnapshot(path: string): MemorySnapshot {
        const snapshot = this.snapshot();
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
        const tmp = join(dirname(path), `.${basename(path)}.${process.pid}.${Date.now()}.tmp`);
        writeFileSync(tmp, `${JSON.stringify(snapshot, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
        renameSync(tmp, path);
        return snapshot;
    }

    selectScoped(scope: MemoryScope, options?: { includeDisabled?: boolean }): ScopedAssertionSelection {
        return selectScopedAssertions(this.state, scope, options);
    }

    definePredicate(input: DefinePredicateInput): MemoryPredicateDefinition {
        const name = input.name.trim();
        if (!name || !name.includes('/')) {
            throw new Error(`Memory predicate name must be namespaced (for example core/note): ${input.name}`);
        }
        if (!['text', 'number', 'boolean', 'timestamp', 'json', 'entity'].includes(input.valueType)) {
            throw new Error(`Invalid memory value type: ${String(input.valueType)}`);
        }
        if (input.cardinality !== 'one' && input.cardinality !== 'many') {
            throw new Error(`Invalid memory cardinality: ${String(input.cardinality)}`);
        }
        const source = input.source ? cloneSource(input.source) : SYSTEM_SOURCE;
        const id = input.id ?? predicateIdForName(name, source);
        const existing = this.state.predicates.get(id)
            ?? [...this.state.predicates.values()].find((predicate) => predicate.name === name);
        if (existing) {
            if (existing.name !== name || existing.valueType !== input.valueType || existing.cardinality !== input.cardinality) {
                throw new Error(`Memory predicate ${name} is already defined differently`);
            }
            return existing;
        }
        const builtIn = input.builtIn ?? source.kind === 'system';
        const at = this.timestamp(input.at);
        this.commit({
            v: 1,
            rev: this.nextRevision(),
            at,
            op: 'predicate',
            id,
            name,
            valueType: input.valueType,
            cardinality: input.cardinality,
            description: input.description ?? '',
            builtIn,
            ...(input.ui !== undefined ? { ui: input.ui } : {}),
            createdBy: source,
        });
        return this.state.predicates.get(id)!;
    }

    ensureReflectedEntity(input: {
        id: string;
        baseType: string;
        baseId: string;
        type: string;
        name?: string;
        url?: string;
        source?: MemorySource;
        at?: number;
    }): string {
        return this.reflectEntity(input);
    }

    /** Ensure a reflected entity exists and carries its type/name/url facts (idempotent). */
    reflectEntity(input: ReflectEntityInput): string {
        const baseType = input.baseType.trim();
        if (!baseType) throw new Error('Reflected entity baseType is required');
        const key = input.key?.trim();
        const baseId = input.baseId?.trim()
            ?? (key ? opaqueId(`${baseType} ${key}`) : undefined);
        const id = input.id?.trim()
            ?? (baseId ? `${baseType}:${baseId}` : undefined);
        if (!id || !baseId) {
            throw new Error('Reflected entity needs an id/baseId or a key');
        }
        const source = input.source ? cloneSource(input.source) : SYSTEM_SOURCE;
        const at = this.timestamp(input.at);
        const existing = this.state.entities.get(id);
        if (!existing) {
            this.commit({
                v: 1,
                rev: this.nextRevision(),
                at,
                op: 'entity',
                id,
                baseType,
                baseId,
            });
        } else if (existing.baseType !== baseType || existing.baseId !== baseId) {
            throw new Error(`Entity ${id} already exists with different reflected identity`);
        }
        this.ensureAssertion({
            subjectId: id,
            predicateId: predicateIdForBuiltin('core/type'),
            value: { kind: 'text', text: input.type },
            source,
            scope: 'global',
            at,
        });
        if (input.name !== undefined) {
            this.ensureAssertion({
                subjectId: id,
                predicateId: predicateIdForBuiltin('core/name'),
                value: { kind: 'text', text: input.name },
                source,
                scope: 'global',
                at,
            });
        }
        if (input.url !== undefined) {
            this.ensureAssertion({
                subjectId: id,
                predicateId: predicateIdForBuiltin('core/url'),
                value: { kind: 'text', text: input.url },
                source,
                scope: 'global',
                at,
            });
        }
        return id;
    }

    /** Create an agent-made entity with `core/origin`, `core/type` and `core/name`. */
    createEntity(input: {
        id?: string;
        key?: string;
        type: string;
        name: string;
        originSessionId: string;
        source: MemorySource;
        at?: number;
    }): string {
        if (!this.state.entities.has(input.originSessionId)) {
            throw new Error(`Unknown origin session entity ${input.originSessionId}`);
        }
        const id = input.id?.trim()
            ?? (input.key ? opaqueId(`entity ${input.key}`) : newOpaqueId());
        if (this.state.entities.has(id)) {
            throw new Error(`Memory entity ${id} already exists`);
        }
        const source = cloneSource(input.source);
        const at = this.timestamp(input.at);
        this.commit({
            v: 1,
            rev: this.nextRevision(),
            at,
            op: 'entity',
            id,
            baseType: null,
            baseId: null,
        });
        this.assert({
            subjectId: id,
            predicateName: 'core/origin',
            value: { kind: 'entity', entityId: input.originSessionId },
            source: SYSTEM_SOURCE,
            scope: input.originSessionId,
            at,
        });
        this.assert({
            subjectId: id,
            predicateName: 'core/type',
            value: { kind: 'text', text: input.type },
            source,
            scope: input.originSessionId,
            at,
        });
        this.assert({
            subjectId: id,
            predicateName: 'core/name',
            value: { kind: 'text', text: input.name },
            source,
            scope: input.originSessionId,
            at,
        });
        return id;
    }

    assert(input: AssertMemoryInput): MemoryAssertionRecord {
        const predicate = this.resolvePredicate(input);
        if (!this.state.entities.has(input.subjectId)) {
            throw new Error(`Unknown memory subject ${input.subjectId}`);
        }
        if (!valueMatchesPredicate(input.value, predicate)) {
            throw new Error(`Memory value does not match predicate ${predicate.name}`);
        }
        if (input.value.kind === 'entity' && !this.state.entities.has(input.value.entityId)) {
            throw new Error(`Unknown memory link target ${input.value.entityId}`);
        }
        const id = input.id?.trim() ?? newOpaqueId();
        if (this.state.assertionsById.has(id)) {
            throw new Error(`Memory assertion ${id} already exists`);
        }
        if (input.evidence !== undefined && input.evidence !== null && typeof input.evidence !== 'string') {
            throw new Error('Memory evidence must be a string or null');
        }
        const source = cloneSource(input.source);
        const at = this.timestamp(input.at);
        const entry: MemoryAssertEntry = {
            v: 1,
            rev: this.nextRevision(),
            at,
            op: 'assert',
            id,
            subjectId: input.subjectId,
            predicateId: predicate.id,
            value: cloneMemoryValue(input.value),
            source,
            evidence: input.evidence ?? null,
            ...(input.scope !== undefined ? { scope: input.scope } : {}),
        };
        this.commit(entry);
        return this.state.assertionsById.get(id)!;
    }

    ensureAssertion(input: {
        subjectId: string;
        predicateId: string;
        value: MemoryValue;
        source?: MemorySource;
        scope: string;
        evidence?: string | null;
        at?: number;
    }): string {
        for (const assertion of this.state.assertions) {
            if (
                assertion.retractedAt === null
                && assertion.subjectId === input.subjectId
                && assertion.predicateId === input.predicateId
                && (assertion.scope ?? 'global') === input.scope
                && memoryValuesEqual(assertion.value, input.value)
            ) {
                return assertion.id;
            }
        }
        return this.assert({
            subjectId: input.subjectId,
            predicateId: input.predicateId,
            value: input.value,
            source: input.source ?? SYSTEM_SOURCE,
            evidence: input.evidence ?? null,
            scope: input.scope,
            at: input.at,
        }).id;
    }

    retract(
        assertionId: string,
        at?: number,
        options: { source?: MemorySource; evidence?: string | null } = {},
    ): boolean {
        const assertion = this.state.assertionsById.get(assertionId);
        if (!assertion || assertion.retractedAt !== null) return false;
        if (options.evidence !== undefined && options.evidence !== null && typeof options.evidence !== 'string') {
            throw new Error('Memory retract evidence must be a string or null');
        }
        this.commit({
            v: 1,
            rev: this.nextRevision(),
            at: this.timestamp(at),
            op: 'retract',
            id: assertionId,
            ...(options.source ? { source: cloneSource(options.source) } : {}),
            ...(options.evidence !== undefined ? { evidence: options.evidence } : {}),
        });
        return true;
    }

    disableEntity(entityId: string, at?: number): boolean {
        const entity = this.state.entities.get(entityId);
        if (!entity || entity.disabled) return false;
        this.commit({
            v: 1,
            rev: this.nextRevision(),
            at: this.timestamp(at),
            op: 'disable',
            id: entityId,
        });
        return true;
    }

    private resolvePredicate(input: Pick<AssertMemoryInput, 'predicateId' | 'predicateName'>): MemoryPredicateDefinition {
        if (input.predicateId) {
            const predicate = this.state.predicates.get(input.predicateId);
            if (!predicate) throw new Error(`Unknown memory predicate ${input.predicateId}`);
            return predicate;
        }
        const name = input.predicateName?.trim();
        if (!name) throw new Error('Memory assertion requires predicateId or predicateName');
        const builtIn = BUILTIN_PREDICATE_BY_NAME.get(name);
        if (builtIn) return builtIn;
        const predicate = [...this.state.predicates.values()].find((candidate) => candidate.name === name);
        if (!predicate) throw new Error(`Unknown memory predicate ${name}`);
        return predicate;
    }

    private timestamp(value: number | undefined): number {
        const at = value ?? this.now();
        if (!Number.isFinite(at)) throw new Error('Memory timestamp must be finite');
        return at;
    }

    private nextRevision(): number {
        return this.state.revision + 1;
    }

    private commit(entry: MemoryJournalEntry): void {
        // Fold before touching the file or store: a rejected operation must leave both unchanged.
        const nextEntries = [...this.entries, entry];
        const nextState = foldMemoryJournal(nextEntries);
        if (this.journalPath) {
            appendMemoryJournalEntry(this.journalPath, entry);
        }
        this.entries = nextEntries;
        this.state = nextState;
    }
}
