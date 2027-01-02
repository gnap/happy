import { describe, expect, it } from 'vitest';
import { MemoryStore } from './store';
import { foldMemoryJournal } from './journal';
import { entityIdFor, opaqueId, SYSTEM_SOURCE } from './model';
import { projectV0MemoryGraph } from './v0';

/**
 * A compact copy of the read parser in
 * apps/happy-desktop/packages/happy-desktop-state/src/happyAgent/happyAgentMemoryRead.ts.
 * Keeping it here makes the adapter tests assert the actual client contract rather than only our
 * own TypeScript types: unknown fields are ignored, values are interpreted by predicate value type,
 * and a graph answer is refused only when it is structurally not a graph.
 */
function parseGraphAnswer(answer: unknown) {
    const source = answer as Record<string, unknown>;
    if (!source || !Array.isArray(source.entities) || !Array.isArray(source.assertions)) {
        throw new Error('not a graph');
    }
    const predicates = (Array.isArray(source.predicates) ? source.predicates : []).map((item) => {
        const p = item as Record<string, unknown>;
        return {
            id: p.id as string,
            name: p.name as string,
            valueType: p.valueType as string,
            cardinality: p.cardinality === 'many' ? 'many' : 'one',
            description: typeof p.description === 'string' ? p.description : '',
            builtIn: p.builtIn === true,
        };
    });
    const valueTypes = new Map(predicates.map((p) => [p.id, p.valueType]));
    const readAssertion = (item: unknown) => {
        const a = item as Record<string, unknown>;
        let value: Record<string, unknown>;
        if (typeof a.objectId === 'string') {
            value = { kind: 'entity', entityId: a.objectId };
        } else if (a.value === undefined) {
            return undefined;
        } else {
            const declared = valueTypes.get(a.predicateId as string);
            if (declared === 'timestamp' && typeof a.value === 'number' && Number.isFinite(a.value)) {
                value = { kind: 'timestamp', at: a.value };
            } else if (declared !== 'json' && typeof a.value === 'string') {
                value = { kind: 'text', text: a.value };
            } else if (declared !== 'json' && typeof a.value === 'number' && Number.isFinite(a.value)) {
                value = { kind: 'number', number: a.value };
            } else if (declared !== 'json' && typeof a.value === 'boolean') {
                value = { kind: 'boolean', boolean: a.value };
            } else {
                value = { kind: 'json', json: JSON.stringify(a.value, null, 2) };
            }
        }
        const src = a.source as Record<string, unknown>;
        return {
            id: a.id as string,
            subjectId: a.subjectId as string,
            predicateId: a.predicateId as string,
            value,
            source: {
                kind: ['system', 'agent', 'user'].includes(src?.kind as string) ? src.kind : 'unknown',
                id: typeof src?.id === 'string' ? src.id : null,
            },
            evidence: typeof a.evidence === 'string' && a.evidence.length > 0 ? a.evidence : null,
            assertedAt: a.assertedAt as number,
            retractedAt: typeof a.retractedAt === 'number' ? a.retractedAt : null,
        };
    };
    const entities = (source.entities as unknown[]).map((item) => {
        const e = item as Record<string, unknown>;
        const reflected = typeof e.baseType === 'string'
            && ['session', 'user', 'computer', 'repository', 'predicate'].includes(e.baseType);
        return {
            id: e.id as string,
            kind: typeof e.baseType !== 'string' ? 'agent' : reflected ? e.baseType : 'other',
            baseId: typeof e.baseId === 'string' ? e.baseId : null,
            types: Array.isArray(e.types) ? (e.types as unknown[]).filter((t): t is string => typeof t === 'string') : [],
            name: typeof e.name === 'string' && e.name.length > 0 ? e.name : null,
            createdAt: e.createdAt as number,
            updatedAt: typeof e.updatedAt === 'number' ? e.updatedAt : e.createdAt as number,
            disabled: e.disabled === true,
        };
    });
    const assertions = (source.assertions as unknown[])
        .map(readAssertion)
        .filter((item): item is NonNullable<ReturnType<typeof readAssertion>> => item !== undefined);
    return {
        revision: typeof source.revision === 'string' ? source.revision : '',
        entities,
        predicates,
        assertions,
        truncated: source.truncated === true,
    };
}

function fixture() {
    let now = 10_000;
    const store = new MemoryStore({ now: () => (now += 10) });
    const agent = { kind: 'agent' as const, id: 'agent-1' };
    const user = { kind: 'user' as const, id: 'steve-base' };
    const steve = store.reflectEntity({ baseType: 'user', key: 'steve', type: 'User', name: 'Steve' });
    const macbook = store.reflectEntity({ baseType: 'computer', key: 'macbook', type: 'Computer', name: "Steve's MacBook Pro" });
    const desktop = store.reflectEntity({
        baseType: 'repository',
        key: 'desktop',
        type: 'Repository',
        name: 'happy-desktop',
        url: 'https://github.com/slopus/happy-desktop',
    });
    const session = store.reflectEntity({ baseType: 'session', key: 'research', type: 'Session', name: 'Customer research' });
    store.assert({ subjectId: session, predicateName: 'core/owner', value: { kind: 'entity', entityId: steve }, source: SYSTEM_SOURCE });
    store.assert({ subjectId: session, predicateName: 'core/computer', value: { kind: 'entity', entityId: macbook }, source: SYSTEM_SOURCE });
    store.assert({ subjectId: session, predicateName: 'core/repository', value: { kind: 'entity', entityId: desktop }, source: SYSTEM_SOURCE });
    store.assert({ subjectId: session, predicateName: 'core/status', value: { kind: 'text', text: 'active' }, source: SYSTEM_SOURCE });

    store.definePredicate({ name: 'crm/plan', valueType: 'text', cardinality: 'one', description: 'Plan', ui: { component: 'badge', label: 'Plan' }, source: agent });
    store.definePredicate({ name: 'crm/seats', valueType: 'number', cardinality: 'one', description: 'Seats', source: agent });
    store.definePredicate({ name: 'crm/renewal', valueType: 'timestamp', cardinality: 'one', description: 'Renewal', ui: { component: 'text', label: 'Renewal' }, source: agent });
    store.definePredicate({ name: 'crm/meta', valueType: 'json', cardinality: 'one', description: 'Metadata', source: agent });
    store.definePredicate({ name: 'crm/contact', valueType: 'entity', cardinality: 'many', description: 'Contact', source: agent });
    store.definePredicate({ name: 'crm/website', valueType: 'text', cardinality: 'one', description: 'Website', ui: { component: 'link', label: 'Website' }, source: agent });

    const acme = store.createEntity({
        key: 'acme',
        type: 'Organization',
        name: 'Acme',
        originSessionId: session,
        source: agent,
    });
    store.assert({ subjectId: acme, predicateName: 'crm/plan', value: { kind: 'text', text: 'Team' }, source: agent, evidence: 'CRM export, row 14' });
    store.assert({ subjectId: acme, predicateName: 'crm/plan', value: { kind: 'text', text: 'Enterprise' }, source: agent, evidence: 'Order form signed 24 Nov' });
    store.assert({ subjectId: acme, predicateName: 'crm/seats', value: { kind: 'number', number: 58 }, source: agent, evidence: 'Order form signed 24 Nov' });
    store.assert({ subjectId: acme, predicateName: 'crm/renewal', value: { kind: 'timestamp', at: Date.UTC(2027, 1, 1) }, source: agent });
    store.assert({ subjectId: acme, predicateName: 'crm/meta', value: { kind: 'json', json: '{"region":"EU","tier":2}' }, source: agent });
    store.assert({ subjectId: acme, predicateName: 'crm/website', value: { kind: 'text', text: 'https://acme.example' }, source: agent });
    store.assert({ subjectId: acme, predicateName: 'core/note', value: { kind: 'text', text: 'Renewal call went well.' }, source: user, evidence: 'Call on 21 Nov' });
    store.assert({ subjectId: acme, predicateName: 'core/note', value: { kind: 'text', text: 'They want invoices as PDF.' }, source: agent });

    const order = store.createEntity({
        key: 'order',
        type: 'Order',
        name: 'Order 1',
        originSessionId: session,
        source: agent,
    });
    const contact = store.assert({
        subjectId: order,
        predicateName: 'crm/contact',
        value: { kind: 'entity', entityId: acme },
        source: agent,
        evidence: 'Email of 12 Nov',
    });

    const stale = store.reflectEntity({ baseType: 'computer', key: 'runner', type: 'Computer', name: 'build-runner-2' });
    store.assert({ subjectId: stale, predicateName: 'core/status', value: { kind: 'text', text: 'draining' }, source: SYSTEM_SOURCE });
    store.disableEntity(stale);

    return { store, steve, macbook, desktop, session, acme, order, contact, stale, agent };
}

describe('v0 memory adapter (V1–V4)', () => {
    it('serves the graph shape the desktop memory reader parses', () => {
        const { store, steve, session, acme, order, stale } = fixture();
        const graph = store.graph();
        const parsed = parseGraphAnswer(graph);

        expect(parsed.revision).toBe(String(store.revision));
        expect(parsed.revision).toMatch(/^\d+$/);
        expect(parsed.truncated).toBe(false);
        expect(parsed.revision).toBe(String(graph.revision));

        const steveEntity = parsed.entities.find((entity) => entity.id === steve);
        expect(steveEntity).toMatchObject({
            id: steve,
            kind: 'user',
            baseId: steve.split(':')[1],
            types: ['User'],
            name: 'Steve',
            disabled: false,
        });
        expect(steve).toBe(`user:${opaqueId('user steve')}`);

        const sessionEntity = parsed.entities.find((entity) => entity.id === session);
        expect(sessionEntity).toMatchObject({ kind: 'session', name: 'Customer research' });
        expect(sessionEntity?.types).toContain('Session');

        const acmeEntity = parsed.entities.find((entity) => entity.id === acme);
        expect(acmeEntity).toMatchObject({
            kind: 'agent',
            baseId: null,
            types: ['Organization'],
            name: 'Acme',
        });
        expect(acme).toHaveLength(24);

        const staleEntity = parsed.entities.find((entity) => entity.id === stale);
        expect(staleEntity).toMatchObject({ kind: 'computer', name: 'build-runner-2', disabled: true });
        expect(staleEntity?.types).toEqual(['Computer']);

        expect(parsed.predicates.find((p) => p.name === 'core/name')).toMatchObject({
            id: 'core:name',
            cardinality: 'one',
            valueType: 'text',
            builtIn: true,
        });
        expect(parsed.predicates.find((p) => p.name === 'core/type')).toMatchObject({ id: 'core:type', cardinality: 'many' });
        expect(parsed.predicates.find((p) => p.name === 'core/origin')).toMatchObject({ id: 'core:origin', valueType: 'entity' });
        const planPredicate = parsed.predicates.find((p) => p.name === 'crm/plan');
        expect(planPredicate).toMatchObject({ cardinality: 'one', valueType: 'text', builtIn: false });
        expect(planPredicate?.id).toHaveLength(24);
        expect(parsed.entities.some((entity) => entity.id === planPredicate?.id)).toBe(false);

        // Live assertions are closed: both ends are entities and only the newest `one` value stays.
        const acmeAssertions = parsed.assertions.filter((a) => a.subjectId === acme && a.predicateId === planPredicate?.id);
        expect(acmeAssertions).toHaveLength(1);
        expect(acmeAssertions[0]).toMatchObject({
            value: { kind: 'text', text: 'Enterprise' },
            retractedAt: null,
            evidence: 'Order form signed 24 Nov',
            source: { kind: 'agent', id: 'agent-1' },
        });
        const contactPredicate = parsed.predicates.find((p) => p.name === 'crm/contact');
        expect(parsed.assertions.some((a) => a.subjectId === order && a.predicateId === contactPredicate?.id)).toBe(true);
        expect(parsed.assertions.some((a) => a.retractedAt !== null)).toBe(false);
        expect(parsed.assertions.every((a) =>
            parsed.entities.some((e) => e.id === a.subjectId)
            && (a.value.kind !== 'entity' || parsed.entities.some((e) => e.id === (a.value as { entityId: string }).entityId)),
        )).toBe(true);
    });

    it('round-trips literal kinds, entity links, json and timestamps through the reader semantics', () => {
        const { store, acme, order, contact } = fixture();
        const parsed = parseGraphAnswer(store.graph());
        const byPredicate = (subjectId: string, name: string) => parsed.assertions.find((a) => {
            const predicate = parsed.predicates.find((p) => p.name === name);
            return a.subjectId === subjectId && a.predicateId === predicate?.id;
        });

        expect(byPredicate(acme, 'crm/seats')?.value).toEqual({ kind: 'number', number: 58 });
        expect(byPredicate(acme, 'crm/renewal')?.value).toEqual({ kind: 'timestamp', at: Date.UTC(2027, 1, 1) });
        expect(byPredicate(acme, 'crm/meta')?.value).toEqual({
            kind: 'json',
            json: JSON.stringify({ region: 'EU', tier: 2 }, null, 2),
        });
        expect(byPredicate(order, 'crm/contact')?.value).toEqual({ kind: 'entity', entityId: acme });
        expect(contact.id).toBe(byPredicate(order, 'crm/contact')?.id);
        expect(byPredicate(acme, 'crm/plan')?.source).toEqual({ kind: 'agent', id: 'agent-1' });
    });

    it('serves entity detail with retracted history, live incoming links and Gen UI render', () => {
        const { store, acme, order, contact, session } = fixture();
        const detail = store.entityDetail(acme)!;
        expect(detail.entity.id).toBe(acme);
        expect(detail.ui).toMatchObject({
            genuiRender: 1,
            fallback: "This entity's fields.",
            root: 'root',
        });
        const elements = detail.ui!.elements as Record<string, Record<string, any>>;
        expect(elements.root).toMatchObject({ type: 'box', children: ['badges', 'pairs', 'notes'] });
        expect(elements.badges).toMatchObject({
            type: 'box',
            children: [expect.any(String)],
        });
        expect(elements[elements.badges!.children[0]!]).toMatchObject({
            type: 'pill',
            props: { text: 'Enterprise', tone: 'success' },
        });
        expect(elements.pairs).toMatchObject({ type: 'grid', children: expect.any(Array) });
        expect(elements.notes).toMatchObject({ type: 'box', children: [expect.any(String), expect.any(String)] });
        const rendered = JSON.stringify(detail.ui);
        expect(rendered).toContain('Website');
        expect(rendered).toContain('Renewal');
        expect(rendered).toContain('https://acme.example');
        expect(rendered).toContain('Renewal call went well.');

        const plans = detail.assertions.filter((a) => {
            const predicate = [...store.getState().predicates.values()].find((p) => p.name === 'crm/plan');
            return a.predicateId === predicate?.id;
        });
        expect(plans).toHaveLength(2);
        expect(plans.map((a) => a.value)).toEqual(['Team', 'Enterprise']);
        expect(plans[0]!.retractedAt).not.toBeNull();
        expect(plans[1]!.retractedAt).toBeNull();

        expect(detail.incoming).toEqual([
            expect.objectContaining({ id: contact.id, subjectId: order, objectId: acme, retractedAt: null }),
        ]);
        store.retract(contact.id);
        const afterRetract = store.entityDetail(acme)!;
        expect(afterRetract.incoming).toEqual([]);
        expect(afterRetract.assertions).toEqual(detail.assertions); // retracting an incoming link doesn't change acme's own history
        expect(store.graph().assertions.some((a) => a.id === contact.id)).toBe(false);

        // A predicate id answers with its synthetic predicate entity and no history.
        const predicateDetail = store.entityDetail('core:name')!;
        expect(predicateDetail.entity).toMatchObject({ id: 'core:name', baseType: 'predicate', baseId: null });
        expect(predicateDetail.ui).toBeNull();
        expect(predicateDetail.assertions).toEqual([]);
        expect(predicateDetail.incoming).toEqual([]);

        // A session's own detail has the links it asserted and any incoming links (e.g. origin).
        const sessionDetail = store.entityDetail(session)!;
        expect(sessionDetail.assertions.some((a) => ['core:owner', 'core:computer', 'core:repository'].includes(a.predicateId))).toBe(true);
    });

    it('moves revision monotonically with every write and reports truncation', () => {
        const { store } = fixture();
        const start = store.revision;
        expect(Number.parseInt(store.graph().revision, 10)).toBe(start);
        store.assert({ subjectId: entityIdFor('session', 'research'), predicateName: 'core/note', value: { kind: 'text', text: 'one' }, source: SYSTEM_SOURCE });
        const afterOne = store.revision;
        expect(afterOne).toBeGreaterThan(start);
        store.assert({ subjectId: entityIdFor('session', 'research'), predicateName: 'core/note', value: { kind: 'text', text: 'two' }, source: SYSTEM_SOURCE });
        expect(store.revision).toBeGreaterThan(afterOne);
        expect(store.graph({ truncated: true }).truncated).toBe(true);
        expect(store.graph().truncated).toBe(false);
    });

    it('omits dangling links from the graph while keeping journal replay closed', () => {
        const session = entityIdFor('session', 's1');
        const state = foldMemoryJournal([
            { v: 1, rev: 1, at: 1, op: 'entity', id: session, baseType: 'session', baseId: session.split(':')[1]! },
            {
                v: 1,
                rev: 2,
                at: 2,
                op: 'assert',
                id: 'dangling',
                subjectId: session,
                predicateId: 'core:repository',
                value: { kind: 'entity', entityId: 'repository:missing' },
                source: SYSTEM_SOURCE,
                evidence: null,
            },
        ]);
        const graph = projectV0MemoryGraph(state);
        expect(graph.assertions).toEqual([]);
        expect(graph.revision).toBe('2');
    });

    it('round-trips through the real desktop v0 reader and Gen UI parser (V17/V18)', async () => {
        const readerUrl = new URL(
            '../../../../apps/happy-desktop/packages/happy-desktop-state/src/happyAgent/happyAgentMemoryRead.ts',
            import.meta.url,
        ).href;
        const reader = await import(/* @vite-ignore */ readerUrl) as {
            happyAgentMemoryGraphRead: (answer: unknown) => {
                revision: string;
                entities: Array<{ id: string }>;
                predicates: Array<{ name: string; valueType: string }>;
            };
            happyAgentMemoryEntityDetailRead: (answer: unknown, predicates: unknown[]) => {
                entity: { id: string };
                ui: string | null;
            };
        };
        const genUiUrl = new URL(
            '../../../../apps/happy-desktop/packages/happy-desktop-ui/src/genUi/genUiMessageDocument.ts',
            import.meta.url,
        ).href;
        const genUi = await import(/* @vite-ignore */ genUiUrl) as {
            genUiMessageDocumentParse: (value: unknown) => { root?: unknown; fallback?: string };
        };
        const { store, acme } = fixture();
        const graph = reader.happyAgentMemoryGraphRead(store.graph());
        expect(graph.revision).toBe(String(store.revision));
        expect(graph.entities.some((entity) => entity.id === acme)).toBe(true);
        expect(graph.predicates.find((predicate) => predicate.name === 'crm/plan')?.valueType).toBe('text');

        const detail = reader.happyAgentMemoryEntityDetailRead(store.entityDetail(acme), graph.predicates);
        expect(detail.entity.id).toBe(acme);
        expect(detail.ui).not.toBeNull();
        const parsedUi = genUi.genUiMessageDocumentParse(JSON.parse(detail.ui!));
        expect(parsedUi.root).toBeDefined();
        expect(parsedUi.fallback).toBe("This entity's fields.");
    });
});
