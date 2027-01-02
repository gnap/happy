/**
 * Append-only memory journal and its deterministic replay into an indexed state.
 *
 * `journal.jsonl` is the source of truth. Every line is one operation with a monotonically
 * increasing decimal revision (`rev`). `snapshot.json` is only a rebuildable view of the folded
 * state; replaying the journal always produces the same state.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import {
    BUILTIN_PREDICATES,
    cloneMemoryValue,
    clonePredicate,
    cloneSource,
    SYSTEM_SOURCE,
    valueMatchesPredicate,
    type MemoryAssertionRecord,
    type MemoryCardinality,
    type MemoryEntityRecord,
    type MemoryPredicateDefinition,
    type MemorySource,
    type MemoryValue,
    type MemoryValueType,
} from './model';

export const MEMORY_JOURNAL_VERSION = 1 as const;

export type MemoryPredicateEntry = {
    readonly v: typeof MEMORY_JOURNAL_VERSION;
    readonly rev: number;
    readonly at: number;
    readonly op: 'predicate';
    readonly id: string;
    readonly name: string;
    readonly valueType: MemoryValueType;
    readonly cardinality: MemoryCardinality;
    readonly description: string;
    readonly builtIn: boolean;
    readonly ui?: unknown;
    readonly createdBy: MemorySource;
};

export type MemoryEntityEntry = {
    readonly v: typeof MEMORY_JOURNAL_VERSION;
    readonly rev: number;
    readonly at: number;
    readonly op: 'entity';
    readonly id: string;
    readonly baseType: string | null;
    readonly baseId: string | null;
};

export type MemoryAssertEntry = {
    readonly v: typeof MEMORY_JOURNAL_VERSION;
    readonly rev: number;
    readonly at: number;
    readonly op: 'assert';
    readonly id: string;
    readonly subjectId: string;
    readonly predicateId: string;
    readonly value: MemoryValue;
    readonly source: MemorySource;
    readonly evidence: string | null;
    readonly scope?: string;
};

export type MemoryRetractEntry = {
    readonly v: typeof MEMORY_JOURNAL_VERSION;
    readonly rev: number;
    readonly at: number;
    readonly op: 'retract';
    readonly id: string;
    /** Who retracted the assertion, for audit/debug history. */
    readonly source?: MemorySource;
    readonly evidence?: string | null;
};

export type MemoryDisableEntry = {
    readonly v: typeof MEMORY_JOURNAL_VERSION;
    readonly rev: number;
    readonly at: number;
    readonly op: 'disable';
    readonly id: string;
};

export type MemoryJournalEntry =
    | MemoryPredicateEntry
    | MemoryEntityEntry
    | MemoryAssertEntry
    | MemoryRetractEntry
    | MemoryDisableEntry;

export type MemoryState = {
    revision: number;
    predicates: Map<string, MemoryPredicateDefinition>;
    entities: Map<string, MemoryEntityRecord>;
    assertions: MemoryAssertionRecord[];
    assertionsById: Map<string, MemoryAssertionRecord>;
};

export type MemorySnapshot = {
    readonly version: 1;
    readonly revision: number;
    readonly predicates: readonly MemoryPredicateDefinition[];
    readonly entities: readonly MemoryEntityRecord[];
    readonly assertions: readonly MemoryAssertionRecord[];
};

function record(value: unknown): Record<string, unknown> | undefined {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined;
}

function finite(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

const VALUE_TYPES: ReadonlySet<string> = new Set(['text', 'number', 'boolean', 'timestamp', 'json', 'entity']);
const CARDINALITIES: ReadonlySet<string> = new Set(['one', 'many']);
const SOURCE_KINDS: ReadonlySet<string> = new Set(['system', 'agent', 'user']);

function readSource(value: unknown): MemorySource | undefined {
    const source = record(value);
    if (!source || typeof source.kind !== 'string' || !SOURCE_KINDS.has(source.kind)) return undefined;
    if (source.id !== null && typeof source.id !== 'string') return undefined;
    return { kind: source.kind as MemorySource['kind'], id: source.id };
}

function readValue(value: unknown): MemoryValue | undefined {
    const source = record(value);
    if (!source || typeof source.kind !== 'string') return undefined;
    switch (source.kind) {
        case 'entity':
            return typeof source.entityId === 'string' ? { kind: 'entity', entityId: source.entityId } : undefined;
        case 'text':
            return typeof source.text === 'string' ? { kind: 'text', text: source.text } : undefined;
        case 'number':
            return finite(source.number) !== undefined ? { kind: 'number', number: source.number as number } : undefined;
        case 'boolean':
            return typeof source.boolean === 'boolean' ? { kind: 'boolean', boolean: source.boolean } : undefined;
        case 'timestamp':
            return finite(source.at) !== undefined ? { kind: 'timestamp', at: source.at as number } : undefined;
        case 'json':
            if (typeof source.json !== 'string') return undefined;
            try {
                JSON.parse(source.json);
                return { kind: 'json', json: source.json };
            } catch {
                return undefined;
            }
        default:
            return undefined;
    }
}

/** Parse one journal line; malformed or unknown lines return null. */
export function parseMemoryJournalEntry(line: string): MemoryJournalEntry | null {
    if (!line.trim()) return null;
    try {
        const parsed = record(JSON.parse(line));
        if (!parsed || parsed.v !== MEMORY_JOURNAL_VERSION || !Number.isInteger(parsed.rev) || (parsed.rev as number) < 0) {
            return null;
        }
        const rev = parsed.rev as number;
        const at = finite(parsed.at);
        if (at === undefined) return null;
        switch (parsed.op) {
            case 'predicate': {
                if (
                    typeof parsed.id !== 'string'
                    || typeof parsed.name !== 'string'
                    || typeof parsed.valueType !== 'string'
                    || !VALUE_TYPES.has(parsed.valueType)
                    || typeof parsed.cardinality !== 'string'
                    || !CARDINALITIES.has(parsed.cardinality)
                    || typeof parsed.description !== 'string'
                    || typeof parsed.builtIn !== 'boolean'
                ) {
                    return null;
                }
                const createdBy = readSource(parsed.createdBy);
                if (!createdBy) return null;
                return {
                    v: MEMORY_JOURNAL_VERSION,
                    rev,
                    at,
                    op: 'predicate',
                    id: parsed.id,
                    name: parsed.name,
                    valueType: parsed.valueType as MemoryValueType,
                    cardinality: parsed.cardinality as MemoryCardinality,
                    description: parsed.description,
                    builtIn: parsed.builtIn,
                    ...(parsed.ui !== undefined ? { ui: parsed.ui } : {}),
                    createdBy,
                };
            }
            case 'entity': {
                if (typeof parsed.id !== 'string') return null;
                if (parsed.baseType !== null && typeof parsed.baseType !== 'string') return null;
                if (parsed.baseId !== null && typeof parsed.baseId !== 'string') return null;
                return {
                    v: MEMORY_JOURNAL_VERSION,
                    rev,
                    at,
                    op: 'entity',
                    id: parsed.id,
                    baseType: parsed.baseType,
                    baseId: parsed.baseId,
                };
            }
            case 'assert': {
                if (
                    typeof parsed.id !== 'string'
                    || typeof parsed.subjectId !== 'string'
                    || typeof parsed.predicateId !== 'string'
                ) {
                    return null;
                }
                const value = readValue(parsed.value);
                const source = readSource(parsed.source);
                if (!value || !source) return null;
                if (parsed.evidence !== null && parsed.evidence !== undefined && typeof parsed.evidence !== 'string') return null;
                if (parsed.scope !== undefined && typeof parsed.scope !== 'string') return null;
                return {
                    v: MEMORY_JOURNAL_VERSION,
                    rev,
                    at,
                    op: 'assert',
                    id: parsed.id,
                    subjectId: parsed.subjectId,
                    predicateId: parsed.predicateId,
                    value,
                    source,
                    evidence: typeof parsed.evidence === 'string' ? parsed.evidence : null,
                    ...(parsed.scope !== undefined ? { scope: parsed.scope } : {}),
                };
            }
            case 'retract': {
                if (typeof parsed.id !== 'string') return null;
                const source = parsed.source === undefined ? undefined : readSource(parsed.source);
                if (parsed.source !== undefined && !source) return null;
                if (parsed.evidence !== undefined && parsed.evidence !== null && typeof parsed.evidence !== 'string') {
                    return null;
                }
                return {
                    v: MEMORY_JOURNAL_VERSION,
                    rev,
                    at,
                    op: 'retract',
                    id: parsed.id,
                    ...(source ? { source } : {}),
                    ...(parsed.evidence !== undefined ? { evidence: parsed.evidence as string | null } : {}),
                };
            }
            case 'disable':
                if (typeof parsed.id !== 'string') return null;
                return { v: MEMORY_JOURNAL_VERSION, rev, at, op: 'disable', id: parsed.id };
            default:
                return null;
        }
    } catch {
        return null;
    }
}

export function serializeMemoryJournalEntry(entry: MemoryJournalEntry): string {
    return JSON.stringify(entry);
}

/**
 * Read every valid line up to the first torn/invalid one.
 *
 * Journal writes are append-only single lines, so a partial line can only be the tail of a crash;
 * continuing past it could reorder facts, which is why replay stops there like the lifecycle log.
 */
export function parseMemoryJournal(text: string): MemoryJournalEntry[] {
    const entries: MemoryJournalEntry[] = [];
    for (const line of text.split('\n')) {
        if (!line.trim()) continue;
        const entry = parseMemoryJournalEntry(line);
        if (!entry) break;
        entries.push(entry);
    }
    return entries;
}

export function readMemoryJournalFile(path: string): MemoryJournalEntry[] {
    if (!existsSync(path)) return [];
    return parseMemoryJournal(readFileSync(path, 'utf8'));
}

/** Append one journal line durably enough for a single writer (fsync is the OS default on close). */
export function appendMemoryJournalEntry(path: string, entry: MemoryJournalEntry): void {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    appendFileSync(path, `${serializeMemoryJournalEntry(entry)}\n`, { encoding: 'utf8', mode: 0o600 });
}

export function emptyMemoryState(): MemoryState {
    const predicates = new Map<string, MemoryPredicateDefinition>();
    for (const predicate of BUILTIN_PREDICATES) {
        predicates.set(predicate.id, clonePredicate(predicate));
    }
    return {
        revision: 0,
        predicates,
        entities: new Map(),
        assertions: [],
        assertionsById: new Map(),
    };
}

/**
 * Replay a journal into the indexed state.
 *
 * Predicate and entity declarations are collected first so an operation ordering that declares
 * an entity after an assertion about it still folds to a valid state; assertions, retractions and
 * disables then apply in order. A `cardinality: one` assertion retracts the previous live value
 * for the same subject and predicate at the same timestamp, matching the v0 backend semantics.
 */
export function foldMemoryJournal(entries: readonly MemoryJournalEntry[]): MemoryState {
    const state = emptyMemoryState();
    let revision = 0;
    for (const entry of entries) revision = Math.max(revision, entry.rev);

    for (const entry of entries) {
        if (entry.op === 'predicate') {
            if (state.predicates.has(entry.id)) continue;
            state.predicates.set(entry.id, clonePredicate({
                id: entry.id,
                name: entry.name,
                valueType: entry.valueType,
                cardinality: entry.cardinality,
                description: entry.description,
                builtIn: entry.builtIn,
                ...(entry.ui !== undefined ? { ui: entry.ui } : {}),
                createdBy: entry.createdBy,
            }));
            continue;
        }
        if (entry.op === 'entity') {
            if (state.entities.has(entry.id)) continue;
            state.entities.set(entry.id, {
                id: entry.id,
                baseType: entry.baseType,
                baseId: entry.baseId,
                createdAt: entry.at,
                disabled: false,
            });
        }
    }

    for (const entry of entries) {
        if (entry.op === 'assert') {
            const predicate = state.predicates.get(entry.predicateId);
            if (!predicate) {
                throw new Error(`Memory journal references unknown predicate ${entry.predicateId}`);
            }
            if (!state.entities.has(entry.subjectId)) {
                throw new Error(`Memory journal references unknown subject ${entry.subjectId}`);
            }
            if (!valueMatchesPredicate(entry.value, predicate)) {
                throw new Error(`Memory journal value does not match predicate ${predicate.name}`);
            }
            const entryScope = entry.scope ?? 'global';
            if (predicate.cardinality === 'one') {
                for (const existing of state.assertions) {
                    if (
                        existing.subjectId === entry.subjectId
                        && existing.predicateId === entry.predicateId
                        && (existing.scope ?? 'global') === entryScope
                        && existing.retractedAt === null
                    ) {
                        existing.retractedAt = entry.at;
                    }
                }
            }
            const assertion: MemoryAssertionRecord = {
                id: entry.id,
                subjectId: entry.subjectId,
                predicateId: entry.predicateId,
                value: cloneMemoryValue(entry.value),
                source: cloneSource(entry.source),
                evidence: entry.evidence,
                assertedAt: entry.at,
                retractedAt: null,
                ...(entry.scope !== undefined ? { scope: entry.scope } : {}),
            };
            if (state.assertionsById.has(assertion.id)) {
                throw new Error(`Memory journal contains duplicate assertion id ${assertion.id}`);
            }
            state.assertions.push(assertion);
            state.assertionsById.set(assertion.id, assertion);
            continue;
        }
        if (entry.op === 'retract') {
            const assertion = state.assertionsById.get(entry.id);
            if (assertion && assertion.retractedAt === null) {
                assertion.retractedAt = entry.at;
            }
            continue;
        }
        if (entry.op === 'disable') {
            const entity = state.entities.get(entry.id);
            if (entity && !entity.disabled) {
                state.entities.set(entry.id, { ...entity, disabled: true, disabledAt: entry.at });
            }
        }
    }

    state.revision = revision;
    return state;
}

function canonicalJson(value: unknown): string {
    if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
    if (value && typeof value === 'object') {
        const record = value as Record<string, unknown>;
        return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(',')}}`;
    }
    return JSON.stringify(value);
}

function withoutRevision(entry: MemoryJournalEntry): string {
    const { rev: _rev, ...rest } = entry as MemoryJournalEntry & { rev: number };
    return canonicalJson(rest);
}

type MergeEntryKey = {
    readonly key: string;
    readonly entry: MemoryJournalEntry;
    /** Exact operation payload (revision ignored) used for the fast-forward subset check. */
    readonly payload: string;
    /** Compatible definition content (creation time ignored for declarations). */
    readonly compatible: string;
    readonly at: number;
};

function mergeEntryKey(entry: MemoryJournalEntry): MergeEntryKey {
    const payload = withoutRevision(entry);
    switch (entry.op) {
        case 'predicate':
            return {
                key: `predicate:${entry.id}`,
                entry,
                payload,
                compatible: canonicalJson({
                    op: entry.op,
                    id: entry.id,
                    name: entry.name,
                    valueType: entry.valueType,
                    cardinality: entry.cardinality,
                    description: entry.description,
                    builtIn: entry.builtIn,
                    ...(entry.ui !== undefined ? { ui: entry.ui } : {}),
                    createdBy: entry.createdBy,
                }),
                at: entry.at,
            };
        case 'entity':
            return {
                key: `entity:${entry.id}`,
                entry,
                payload,
                compatible: canonicalJson({
                    op: entry.op,
                    id: entry.id,
                    baseType: entry.baseType,
                    baseId: entry.baseId,
                }),
                at: entry.at,
            };
        case 'assert':
            return { key: `assert:${entry.id}`, entry, payload, compatible: payload, at: entry.at };
        case 'retract':
            return { key: `retract:${entry.id}:${entry.at}`, entry, payload, compatible: payload, at: entry.at };
        case 'disable':
            return { key: `disable:${entry.id}:${entry.at}`, entry, payload, compatible: payload, at: entry.at };
    }
}

function entryOrder(entry: MemoryJournalEntry): number {
    switch (entry.op) {
        case 'predicate': return 0;
        case 'entity': return 1;
        case 'assert': return 2;
        case 'retract': return 3;
        case 'disable': return 4;
    }
}

/**
 * Merge two append-only journals written from a shared (or diverged) base.
 *
 * Shared history and retried writes dedupe by operation identity; conflicting rewrites of the
 * same predicate/entity/assertion id are rejected rather than silently picking one. Entries are
 * ordered deterministically by timestamp with definition and assertion ordering constraints, then
 * receive fresh monotonic revisions above both inputs so a v0 reader's decimal revision never
 * moves backwards. Merging is commutative and idempotent.
 */
export function mergeMemoryJournals(
    first: readonly MemoryJournalEntry[],
    second: readonly MemoryJournalEntry[],
): MemoryJournalEntry[] {
    if (first.length === 0) return second.map((entry) => ({ ...entry }));
    if (second.length === 0) return first.map((entry) => ({ ...entry }));

    const firstByKey = new Map<string, MergeEntryKey>();
    for (const entry of first) {
        const key = mergeEntryKey(entry);
        firstByKey.set(key.key, key);
    }
    const secondByKey = new Map<string, MergeEntryKey>();
    for (const entry of second) {
        const key = mergeEntryKey(entry);
        secondByKey.set(key.key, key);
    }

    // If one side already contains every operation of the other, keep its revisions unchanged.
    const subset = (inner: ReadonlyMap<string, MergeEntryKey>, outer: ReadonlyMap<string, MergeEntryKey>): boolean => {
        for (const [key, value] of inner) {
            if (outer.get(key)?.payload !== value.payload) return false;
        }
        return true;
    };
    const firstInSecond = subset(firstByKey, secondByKey);
    const secondInFirst = subset(secondByKey, firstByKey);
    if (firstInSecond && secondInFirst) {
        const signature = (entries: readonly MemoryJournalEntry[]): string =>
            entries.map(serializeMemoryJournalEntry).join('\n');
        // Identical operations with different revisions: deterministic pick independent of order.
        return signature(first) <= signature(second)
            ? first.map((entry) => ({ ...entry }))
            : second.map((entry) => ({ ...entry }));
    }
    if (firstInSecond) return second.map((entry) => ({ ...entry }));
    if (secondInFirst) return first.map((entry) => ({ ...entry }));

    const merged = new Map<string, MergeEntryKey>();
    for (const source of [firstByKey, secondByKey]) {
        for (const [key, value] of source) {
            const existing = merged.get(key);
            if (!existing) {
                merged.set(key, value);
                continue;
            }
            if (existing.compatible !== value.compatible) {
                throw new Error(`Memory journal merge conflict on ${key}`);
            }
            if (value.at < existing.at) merged.set(key, value);
        }
    }

    const assertionTimes = new Map<string, number>();
    for (const { entry } of merged.values()) {
        if (entry.op === 'assert') assertionTimes.set(entry.id, entry.at);
    }
    const entries = [...merged.values()].map((item) => ({
        ...item,
        sortAt: item.entry.op === 'retract'
            ? Math.max(item.at, assertionTimes.get(item.entry.id) ?? item.at)
            : item.at,
    }));
    entries.sort((a, b) =>
        a.sortAt - b.sortAt
        || entryOrder(a.entry) - entryOrder(b.entry)
        || a.key.localeCompare(b.key));

    let maxRevision = 0;
    for (const entry of [...first, ...second]) maxRevision = Math.max(maxRevision, entry.rev);
    const mergedEntries = entries.map((item, index) => ({
        ...item.entry,
        rev: maxRevision + index + 1,
    })) as MemoryJournalEntry[];
    foldMemoryJournal(mergedEntries);
    return mergedEntries;
}

/** Materialize a snapshot view (not a source of truth; rebuildable from the journal). */
export function createMemorySnapshot(state: MemoryState): MemorySnapshot {
    return {
        version: 1,
        revision: state.revision,
        predicates: [...state.predicates.values()].map((predicate) => clonePredicate(predicate)),
        entities: [...state.entities.values()].map((entity) => ({ ...entity })),
        assertions: state.assertions.map((assertion) => ({
            ...assertion,
            value: cloneMemoryValue(assertion.value),
            source: cloneSource(assertion.source),
        })),
    };
}

/** Rebuild the indexed state from a snapshot, validating its shape. */
export function memoryStateFromSnapshot(snapshot: MemorySnapshot): MemoryState {
    if (snapshot.version !== 1) {
        throw new Error(`Unsupported memory snapshot version: ${String(snapshot.version)}`);
    }
    const state = emptyMemoryState();
    state.revision = snapshot.revision;
    for (const predicate of snapshot.predicates) {
        state.predicates.set(predicate.id, clonePredicate(predicate));
    }
    for (const entity of snapshot.entities) {
        state.entities.set(entity.id, { ...entity });
    }
    for (const assertion of snapshot.assertions) {
        const copy: MemoryAssertionRecord = {
            ...assertion,
            value: cloneMemoryValue(assertion.value),
            source: cloneSource(assertion.source),
        };
        state.assertions.push(copy);
        state.assertionsById.set(copy.id, copy);
    }
    return state;
}

export { SYSTEM_SOURCE };
