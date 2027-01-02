/**
 * Pure adapter from the folded memory state to the Happy Agent v0 memory wire contract.
 *
 * The shapes here are deliberately the ones `happyAgentMemoryRead.ts` on the desktop parses:
 * graph answers carry a decimal revision, reflected + agent entities, predicate definitions and
 * live assertions only; entity detail adds retracted history and live incoming links, plus a
 * compiled Gen UI render document when the entity has presentation-tagged fields.
 */
import { BUILTIN_PREDICATE_BY_NAME, type MemoryAssertionRecord, type MemoryEntityRecord, type MemoryPredicateDefinition, type MemorySource, type MemoryValue } from './model';
import type { MemoryState } from './journal';

export type V0MemoryEntity = {
    id: string;
    baseType: string | null;
    baseId: string | null;
    createdAt: number;
    updatedAt: number;
    disabled: boolean;
    types: string[];
    name: string | null;
};

export type V0MemoryPredicate = {
    id: string;
    name: string;
    valueType: MemoryPredicateDefinition['valueType'];
    cardinality: MemoryPredicateDefinition['cardinality'];
    description: string;
    builtIn: boolean;
    ui: unknown | null;
    createdBy: MemorySource;
};

export type V0MemoryAssertion = {
    id: string;
    subjectId: string;
    predicateId: string;
    value?: unknown;
    objectId?: string;
    source: MemorySource;
    evidence: string | null;
    assertedAt: number;
    retractedAt: number | null;
};

export type V0MemoryGraph = {
    revision: string;
    entities: V0MemoryEntity[];
    predicates: V0MemoryPredicate[];
    assertions: V0MemoryAssertion[];
    truncated: boolean;
};

export type V0GenUiRenderDocument = {
    genuiRender: 1;
    fallback: string;
    root: string;
    elements: Record<string, unknown>;
};

export type V0MemoryEntityDetail = {
    entity: V0MemoryEntity;
    assertions: V0MemoryAssertion[];
    incoming: V0MemoryAssertion[];
    ui: V0GenUiRenderDocument | null;
};

const CORE_TYPE = BUILTIN_PREDICATE_BY_NAME.get('core/type')!.id;
const CORE_NAME = BUILTIN_PREDICATE_BY_NAME.get('core/name')!.id;

function toV0Predicate(predicate: MemoryPredicateDefinition): V0MemoryPredicate {
    return {
        id: predicate.id,
        name: predicate.name,
        valueType: predicate.valueType,
        cardinality: predicate.cardinality,
        description: predicate.description,
        builtIn: predicate.builtIn,
        ui: predicate.ui ?? null,
        createdBy: predicate.createdBy,
    };
}

function toV0Assertion(assertion: MemoryAssertionRecord): V0MemoryAssertion {
    const base: V0MemoryAssertion = {
        id: assertion.id,
        subjectId: assertion.subjectId,
        predicateId: assertion.predicateId,
        source: assertion.source,
        evidence: assertion.evidence,
        assertedAt: assertion.assertedAt,
        retractedAt: assertion.retractedAt,
    };
    switch (assertion.value.kind) {
        case 'entity':
            return { ...base, objectId: assertion.value.entityId };
        case 'text':
            return { ...base, value: assertion.value.text };
        case 'number':
            return { ...base, value: assertion.value.number };
        case 'boolean':
            return { ...base, value: assertion.value.boolean };
        case 'timestamp':
            return { ...base, value: assertion.value.at };
        case 'json': {
            let parsed: unknown;
            try {
                parsed = JSON.parse(assertion.value.json);
            } catch {
                parsed = assertion.value.json;
            }
            return { ...base, value: parsed };
        }
    }
}

function entityUpdatedAt(entity: MemoryEntityRecord, assertions: readonly MemoryAssertionRecord[]): number {
    let updatedAt = entity.createdAt;
    for (const assertion of assertions) {
        if (assertion.subjectId === entity.id) {
            updatedAt = Math.max(updatedAt, assertion.retractedAt ?? assertion.assertedAt);
        }
    }
    return updatedAt;
}

function toV0Entity(state: MemoryState, entity: MemoryEntityRecord): V0MemoryEntity {
    const about = state.assertions.filter((assertion) => assertion.subjectId === entity.id);
    const live = about.filter((assertion) => assertion.retractedAt === null);
    const types = live
        .filter((assertion) => assertion.predicateId === CORE_TYPE && assertion.value.kind === 'text')
        .map((assertion) => (assertion.value as { kind: 'text'; text: string }).text);
    const nameAssertion = live.find(
        (assertion) => assertion.predicateId === CORE_NAME && assertion.value.kind === 'text' && assertion.value.text.length > 0,
    );
    return {
        id: entity.id,
        baseType: entity.baseType,
        baseId: entity.baseId,
        createdAt: entity.createdAt,
        updatedAt: entityUpdatedAt(entity, state.assertions),
        disabled: entity.disabled,
        types,
        name: nameAssertion && nameAssertion.value.kind === 'text' ? nameAssertion.value.text : null,
    };
}

function renderV0MemoryUi(state: MemoryState, entityId: string): V0GenUiRenderDocument | null {
    const elements: Record<string, unknown> = {};
    const addText = (
        key: string,
        value: string,
        role: string,
        more: Record<string, unknown> = {},
    ): string => {
        elements[key] = {
            type: 'text',
            props: { spans: [{ text: value }], role, ...more },
        };
        return key;
    };
    const fields = state.assertions.filter((assertion) =>
        assertion.subjectId === entityId
        && assertion.retractedAt === null
        && assertion.value.kind !== 'entity');
    const badges: string[] = [];
    const pairs: string[] = [];
    const notes: string[] = [];
    for (const [index, assertion] of fields.entries()) {
        const predicate = state.predicates.get(assertion.predicateId);
        const ui = predicate?.ui as { component?: unknown; label?: unknown } | undefined;
        if (!predicate || !ui || predicate.name === 'core/name' || predicate.name === 'core/type') {
            continue;
        }
        const key = `field.${String(index)}`;
        const value = assertion.value.kind === 'timestamp'
            ? new Date(assertion.value.at).toISOString().slice(0, 10)
            : assertion.value.kind === 'text'
                ? assertion.value.text
                : assertion.value.kind === 'number'
                    ? String(assertion.value.number)
                    : assertion.value.kind === 'boolean'
                        ? String(assertion.value.boolean)
                        : assertion.value.kind === 'json'
                            ? assertion.value.json
                            : '';
        if (ui.component === 'badge') {
            elements[key] = {
                type: 'pill',
                props: {
                    text: value,
                    tone: /^active|enterprise|fixed/iu.test(value)
                        ? 'success'
                        : /draining|revoked|blocked/iu.test(value)
                            ? 'warning'
                            : 'neutral',
                },
            };
            badges.push(key);
        } else if (ui.component === 'markdown') {
            notes.push(addText(key, value, 'body'));
        } else {
            pairs.push(
                addText(`${key}.label`, typeof ui.label === 'string' ? ui.label : predicate.name, 'label'),
                addText(
                    `${key}.value`,
                    value,
                    'body',
                    ui.component === 'link' ? { spans: [{ text: value, link: value }] } : {},
                ),
            );
        }
    }
    const children: string[] = [];
    if (badges.length > 0) {
        elements.badges = {
            type: 'box',
            props: { direction: 'row', gap: 'inline', wrap: true, align: 'center' },
            children: badges,
        };
        children.push('badges');
    }
    if (pairs.length > 0) {
        elements.pairs = {
            type: 'grid',
            props: { columns: [{ width: 'auto' }, { width: 'fill' }], density: 'pairs' },
            children: pairs,
        };
        children.push('pairs');
    }
    if (notes.length > 0) {
        elements.notes = { type: 'box', props: { gap: 'items' }, children: notes };
        children.push('notes');
    }
    if (children.length === 0) return null;
    elements.root = { type: 'box', props: { gap: 'blocks' }, children };
    return {
        genuiRender: 1,
        fallback: "This entity's fields.",
        root: 'root',
        elements,
    };
}

function closedInGraph(state: MemoryState, assertion: MemoryAssertionRecord): boolean {
    if (assertion.retractedAt !== null) return false;
    if (!state.entities.has(assertion.subjectId)) return false;
    if (assertion.value.kind === 'entity' && !state.entities.has(assertion.value.entityId)) {
        return false;
    }
    return true;
}

/** `GET /v0/memory/graph` answer. */
export function projectV0MemoryGraph(
    state: MemoryState,
    options: { truncated?: boolean } = {},
): V0MemoryGraph {
    return {
        revision: String(state.revision),
        entities: [...state.entities.values()].map((entity) => toV0Entity(state, entity)),
        predicates: [...state.predicates.values()].map(toV0Predicate),
        assertions: state.assertions
            .filter((assertion) => closedInGraph(state, assertion))
            .map(toV0Assertion),
        truncated: options.truncated === true,
    };
}

/**
 * `GET /v0/memory/entities/:id` answer. A predicate definition's id answers with its synthetic
 * predicate entity, whose assertions are normally empty (the graph never lists predicate entities).
 */
export function projectV0MemoryEntityDetail(
    state: MemoryState,
    entityId: string,
): V0MemoryEntityDetail | undefined {
    const entity = state.entities.get(entityId);
    if (entity) {
        return {
            entity: toV0Entity(state, entity),
            assertions: state.assertions
                .filter((assertion) => assertion.subjectId === entityId)
                .map(toV0Assertion),
            incoming: state.assertions
                .filter((assertion) =>
                    assertion.retractedAt === null
                    && assertion.value.kind === 'entity'
                    && assertion.value.entityId === entityId)
                .map(toV0Assertion),
            ui: renderV0MemoryUi(state, entityId),
        };
    }
    const predicate = state.predicates.get(entityId);
    if (!predicate) return undefined;
    const synthetic: MemoryEntityRecord = {
        id: entityId,
        baseType: 'predicate',
        baseId: null,
        createdAt: 0,
        disabled: false,
    };
    return {
        entity: toV0Entity(state, synthetic),
        assertions: state.assertions
            .filter((assertion) => assertion.subjectId === entityId)
            .map(toV0Assertion),
        incoming: state.assertions
            .filter((assertion) =>
                assertion.retractedAt === null
                && assertion.value.kind === 'entity'
                && assertion.value.entityId === entityId)
            .map(toV0Assertion),
        ui: renderV0MemoryUi(state, entityId),
    };
}
