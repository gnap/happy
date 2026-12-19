/**
 * Core types for the daemon-owned project memory system.
 *
 * The model mirrors the v0 Happy Agent memory reader (`happyAgentMemoryRead.ts` in
 * apps/happy-desktop) closely enough that the adapter in `v0.ts` can serve its wire contract:
 * reflected entities use `<baseType>:<baseId>`, built-in predicates use `core:<name>`, agent-made
 * entities and predicates use 24-character opaque ids, and values are typed per predicate.
 */

import { randomBytes } from 'node:crypto';

export type MemoryValueType =
    | 'text'
    | 'number'
    | 'boolean'
    | 'timestamp'
    | 'json'
    | 'entity';

export type MemoryCardinality = 'one' | 'many';

/** Who recorded a fact. The v0 wire reader treats any other value as `unknown`. */
export type MemorySourceKind = 'system' | 'agent' | 'user';

export type MemorySource = {
    readonly kind: MemorySourceKind;
    readonly id: string | null;
};

export const SYSTEM_SOURCE: MemorySource = Object.freeze({ kind: 'system', id: null });

export type MemoryValue =
    | { readonly kind: 'entity'; readonly entityId: string }
    | { readonly kind: 'text'; readonly text: string }
    | { readonly kind: 'number'; readonly number: number }
    | { readonly kind: 'boolean'; readonly boolean: boolean }
    | { readonly kind: 'timestamp'; readonly at: number }
    | { readonly kind: 'json'; readonly json: string };

export type MemoryPredicateDefinition = {
    readonly id: string;
    readonly name: string;
    readonly valueType: MemoryValueType;
    readonly cardinality: MemoryCardinality;
    readonly description: string;
    readonly builtIn: boolean;
    /** Optional presentation metadata carried through to the v0 predicate payload. */
    readonly ui?: unknown;
    readonly createdBy: MemorySource;
};

export type MemoryEntityRecord = {
    readonly id: string;
    /** Null for an entity an agent made; otherwise the reflected object's kind. */
    readonly baseType: string | null;
    readonly baseId: string | null;
    readonly createdAt: number;
    readonly disabled: boolean;
    readonly disabledAt?: number;
};

export type MemoryAssertionRecord = {
    id: string;
    subjectId: string;
    predicateId: string;
    value: MemoryValue;
    source: MemorySource;
    evidence: string | null;
    assertedAt: number;
    /** Mutable during journal replay: a retraction updates the live record's history. */
    retractedAt: number | null;
    /**
     * Which retrieval scope owns the fact: `global` or an anchor entity id
     * (`session:<baseId>`, `worktree:<baseId>`, `repository:<baseId>`, `user:<baseId>`,
     * `computer:<baseId>`). Absent means legacy/unscoped, treated as `global` by scoped reads.
     */
    scope?: string;
};

/**
 * Fixture-compatible 24-char opaque id (FNV-1a rounds, base36).
 *
 * The same algorithm is used by the desktop memory fixture server, so keys like `user steve`
 * produce the same ids in tests and fixtures that exercise the v0 contract.
 */
export function opaqueId(key: string): string {
    let id = '';
    let hash = 0x811c9dc5;
    for (let round = 0; id.length < 24; round += 1) {
        for (const character of `${key}#${String(round)}`) {
            hash ^= character.charCodeAt(0);
            hash = Math.imul(hash, 0x01000193);
        }
        id += (hash >>> 0).toString(36);
    }
    return id.slice(0, 24);
}

/**
 * A random 24-character opaque id for operations whose identity is not derived from a stable
 * key. Random rather than revision-based so two machines writing at the same revision cannot
 * mint colliding ids when their journals merge.
 */
export function newOpaqueId(): string {
    return randomBytes(24).toString('hex').slice(0, 24);
}

export function reflectedBaseId(baseType: string, key: string): string {
    return opaqueId(`${baseType} ${key}`);
}

export function reflectedEntityId(baseType: string, baseId: string): string {
    return `${baseType}:${baseId}`;
}

/** The entity id for a reflected object named by a stable canonical key. */
export function entityIdFor(baseType: string, key: string): string {
    return reflectedEntityId(baseType, reflectedBaseId(baseType, key));
}

/** Built-in predicates have `<namespace>:<name>` ids; agent-made predicates use opaque ids. */
export function predicateIdForName(name: string, source: MemorySource = SYSTEM_SOURCE): string {
    return source.kind === 'system' ? name.replace('/', ':') : opaqueId(`predicate ${name}`);
}

const TEXT_UI = { component: 'text' } as const;
const BADGE_UI = { component: 'badge' } as const;
const LINK_UI = { component: 'link' } as const;
const MARKDOWN_UI = { component: 'markdown' } as const;

function builtIn(
    name: string,
    valueType: MemoryValueType,
    cardinality: MemoryCardinality,
    description: string,
    ui?: unknown,
): MemoryPredicateDefinition {
    return {
        id: predicateIdForName(name, SYSTEM_SOURCE),
        name,
        valueType,
        cardinality,
        description,
        builtIn: true,
        ...(ui !== undefined ? { ui } : {}),
        createdBy: SYSTEM_SOURCE,
    };
}

/**
 * Built-in `core/*` predicates observed in the v0 fixture and reader contract.
 * `core/type` is the only many-valued default; `core/note` is the built-in learned field.
 */
export const BUILTIN_PREDICATES: readonly MemoryPredicateDefinition[] = Object.freeze([
    builtIn('core/name', 'text', 'one', 'What it is called.', TEXT_UI),
    builtIn('core/type', 'text', 'many', 'What kind of thing it is.', BADGE_UI),
    builtIn('core/status', 'text', 'one', 'Whether it is still in use.', { ...BADGE_UI, label: 'Status' }),
    builtIn('core/role', 'text', 'one', "A member's role on the team.", { ...BADGE_UI, label: 'Role' }),
    builtIn('core/url', 'text', 'one', 'Where it lives.', { ...LINK_UI, label: 'URL' }),
    builtIn('core/note', 'text', 'many', 'A free-form observation.', MARKDOWN_UI),
    builtIn('core/owner', 'entity', 'one', 'The person it belongs to.'),
    builtIn('core/parent', 'entity', 'one', 'The session that started this one.'),
    builtIn('core/computer', 'entity', 'one', 'The computer a session runs on.'),
    builtIn('core/repository', 'entity', 'many', 'A repository a session works in.'),
    builtIn('core/origin', 'entity', 'one', 'The session that created this entity.'),
]);

export const BUILTIN_PREDICATE_BY_NAME: ReadonlyMap<string, MemoryPredicateDefinition> = new Map(
    BUILTIN_PREDICATES.map((predicate) => [predicate.name, predicate]),
);

export function predicateIdForBuiltin(name: string): string {
    const predicate = BUILTIN_PREDICATE_BY_NAME.get(name);
    if (!predicate) {
        throw new Error(`Unknown built-in predicate: ${name}`);
    }
    return predicate.id;
}

/** Whether a value matches the predicate's declared value type. */
export function valueMatchesPredicate(value: MemoryValue, predicate: MemoryPredicateDefinition): boolean {
    switch (predicate.valueType) {
        case 'entity':
            return value.kind === 'entity';
        case 'text':
            return value.kind === 'text';
        case 'number':
            return value.kind === 'number' && Number.isFinite(value.number);
        case 'boolean':
            return value.kind === 'boolean';
        case 'timestamp':
            return value.kind === 'timestamp' && Number.isFinite(value.at);
        case 'json': {
            if (value.kind !== 'json') return false;
            try {
                JSON.parse(value.json);
                return true;
            } catch {
                return false;
            }
        }
    }
}

/** A shallow copy of a value, enough to keep journal/state objects independent. */
export function cloneMemoryValue(value: MemoryValue): MemoryValue {
    switch (value.kind) {
        case 'entity':
            return { kind: 'entity', entityId: value.entityId };
        case 'text':
            return { kind: 'text', text: value.text };
        case 'number':
            return { kind: 'number', number: value.number };
        case 'boolean':
            return { kind: 'boolean', boolean: value.boolean };
        case 'timestamp':
            return { kind: 'timestamp', at: value.at };
        case 'json':
            return { kind: 'json', json: value.json };
    }
}

export function cloneSource(source: MemorySource): MemorySource {
    return { kind: source.kind, id: source.id };
}

export function clonePredicate(predicate: MemoryPredicateDefinition): MemoryPredicateDefinition {
    return {
        ...predicate,
        ...(predicate.ui !== undefined ? { ui: structuredCloneSafe(predicate.ui) } : {}),
        createdBy: cloneSource(predicate.createdBy),
    };
}

function structuredCloneSafe(value: unknown): unknown {
    if (Array.isArray(value)) return value.map((item) => structuredCloneSafe(item));
    if (value && typeof value === 'object') {
        return Object.fromEntries(
            Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, structuredCloneSafe(item)]),
        );
    }
    return value;
}

export function memoryValuesEqual(a: MemoryValue, b: MemoryValue): boolean {
    if (a.kind !== b.kind) return false;
    switch (a.kind) {
        case 'entity':
            return a.entityId === (b as typeof a).entityId;
        case 'text':
            return a.text === (b as typeof a).text;
        case 'number':
            return a.number === (b as typeof a).number;
        case 'boolean':
            return a.boolean === (b as typeof a).boolean;
        case 'timestamp':
            return a.at === (b as typeof a).at;
        case 'json':
            return a.json === (b as typeof a).json;
    }
}
