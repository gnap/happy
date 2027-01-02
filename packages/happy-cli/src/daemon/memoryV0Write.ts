/**
 * Additive local v0 memory writes.
 *
 * Upstream v0 memory has only been observed as a read surface, so these three routes are our own
 * extension until an official write contract exists. They keep the v0 path names and return the
 * same result objects as the memory service so the loopback control server and the authenticated
 * LAN API stay interchangeable.
 *
 * On the LAN these routes sit behind the same checks as every other mutation: a short-lived
 * machine token *and* an account signature naming the action and what it applies to. The loopback
 * control server remains unauthenticated by design (it is bound to 127.0.0.1).
 */
import { normalizeMemoryToolValue } from '@/memory/tools';
import type { MemoryScopeInput } from '@/memory/scope';
import type { MemorySource } from '@/memory/model';

export type MemoryV0Target = {
    scope?: MemoryScopeInput;
    sessionId?: string;
    sessionTag?: string;
};

export type MemoryV0RequestInput = MemoryV0Target & {
    request: unknown;
    source?: MemorySource;
};

export type MemoryV0EntityInput = MemoryV0Target & {
    key?: string;
    type: string;
    name: string;
    source?: MemorySource;
};

export type MemoryV0Memory = {
    request: (body: MemoryV0RequestInput) => Promise<Record<string, unknown>>;
    createEntity?: (body: MemoryV0EntityInput) => Promise<Record<string, unknown>>;
};

export type MemoryV0Result = { status: number; body: Record<string, unknown> };

export const MEMORY_V0_UNAVAILABLE = { ok: false as const, error: 'memory service is not available' };

export function memoryV0Body(body: unknown): Record<string, unknown> {
    return body && typeof body === 'object' && !Array.isArray(body) ? body as Record<string, unknown> : {};
}

export function parseMemoryV0Target(body: Record<string, unknown>): MemoryV0Target | undefined {
    const scope = body.scope && typeof body.scope === 'object' && !Array.isArray(body.scope)
        ? body.scope as MemoryScopeInput
        : undefined;
    const sessionId = typeof body.sessionId === 'string' && body.sessionId.trim() ? body.sessionId.trim() : undefined;
    const sessionTag = typeof body.sessionTag === 'string' && body.sessionTag.trim() ? body.sessionTag.trim() : undefined;
    if (!scope && !sessionId && !sessionTag) return undefined;
    return {
        ...(scope ? { scope } : {}),
        ...(sessionId ? { sessionId } : {}),
        ...(sessionTag ? { sessionTag } : {}),
    };
}

export function parseMemoryV0Source(value: unknown): MemorySource | undefined | 'invalid' {
    if (value === undefined) return undefined;
    const raw = memoryV0Body(value);
    if (
        (raw.kind !== 'system' && raw.kind !== 'agent' && raw.kind !== 'user')
        || (raw.id !== null && typeof raw.id !== 'string')
    ) {
        return 'invalid';
    }
    return { kind: raw.kind, id: raw.id as string | null };
}

const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);

export async function handleMemoryV0Assertion(memory: MemoryV0Memory, rawBody: unknown): Promise<MemoryV0Result> {
    const body = memoryV0Body(rawBody);
    const target = parseMemoryV0Target(body);
    if (!target) {
        return { status: 400, body: { ok: false, error: 'scope, sessionId or sessionTag is required' } };
    }
    const subjectId = typeof body.subjectId === 'string' ? body.subjectId.trim() : '';
    if (!subjectId) return { status: 400, body: { ok: false, error: 'subjectId is required' } };
    let predicateId = typeof body.predicateId === 'string' && body.predicateId.trim()
        ? body.predicateId.trim()
        : undefined;
    let predicateName = typeof body.predicateName === 'string' && body.predicateName.trim()
        ? body.predicateName.trim()
        : undefined;
    const predicate = typeof body.predicate === 'string' ? body.predicate.trim() : '';
    if (!predicateId && !predicateName) {
        if (!predicate) return { status: 400, body: { ok: false, error: 'predicate, predicateId or predicateName is required' } };
        if (predicate.includes('/')) predicateName = predicate;
        else predicateId = predicate;
    }
    let value;
    try {
        value = normalizeMemoryToolValue(body.value);
    } catch (error) {
        return { status: 400, body: { ok: false, error: errorMessage(error) } };
    }
    if (body.evidence !== undefined && body.evidence !== null && typeof body.evidence !== 'string') {
        return { status: 400, body: { ok: false, error: 'evidence must be a string or null' } };
    }
    const assertionScope = typeof body.assertionScope === 'string' && body.assertionScope.trim()
        ? body.assertionScope.trim()
        : undefined;
    if (body.assertionScope !== undefined && !assertionScope) {
        return { status: 400, body: { ok: false, error: 'assertionScope must be a non-empty string' } };
    }
    const source = parseMemoryV0Source(body.source);
    if (source === 'invalid') return { status: 400, body: { ok: false, error: 'invalid memory source' } };
    try {
        const response = await memory.request({
            ...target,
            source: source ?? { kind: 'user', id: 'v0-api' },
            request: {
                op: 'remember',
                subjectId,
                ...(predicateId ? { predicateId } : {}),
                ...(predicateName ? { predicateName } : {}),
                value,
                ...(body.evidence !== undefined ? { evidence: body.evidence } : {}),
                ...(assertionScope ? { scope: assertionScope } : {}),
                ...(body.createPredicate !== undefined ? { createPredicate: body.createPredicate } : {}),
            },
        });
        return { status: 200, body: response };
    } catch (error) {
        return { status: 500, body: { ok: false, error: errorMessage(error) } };
    }
}

export async function handleMemoryV0Retract(memory: MemoryV0Memory, rawBody: unknown): Promise<MemoryV0Result> {
    const body = memoryV0Body(rawBody);
    const target = parseMemoryV0Target(body);
    if (!target) {
        return { status: 400, body: { ok: false, error: 'scope, sessionId or sessionTag is required' } };
    }
    const assertionId = typeof body.assertionId === 'string' ? body.assertionId.trim() : '';
    if (!assertionId) return { status: 400, body: { ok: false, error: 'assertionId is required' } };
    if (body.evidence !== undefined && body.evidence !== null && typeof body.evidence !== 'string') {
        return { status: 400, body: { ok: false, error: 'evidence must be a string or null' } };
    }
    const source = parseMemoryV0Source(body.source);
    if (source === 'invalid') return { status: 400, body: { ok: false, error: 'invalid memory source' } };
    try {
        const response = await memory.request({
            ...target,
            source: source ?? { kind: 'user', id: 'v0-api' },
            request: {
                op: 'retract',
                assertionId,
                ...(body.evidence !== undefined ? { evidence: body.evidence } : {}),
            },
        });
        return { status: 200, body: response };
    } catch (error) {
        return { status: 500, body: { ok: false, error: errorMessage(error) } };
    }
}

export async function handleMemoryV0Entity(memory: MemoryV0Memory, rawBody: unknown): Promise<MemoryV0Result> {
    if (!memory.createEntity) return { status: 503, body: MEMORY_V0_UNAVAILABLE };
    const body = memoryV0Body(rawBody);
    const target = parseMemoryV0Target(body);
    if (!target) {
        return { status: 400, body: { ok: false, error: 'scope, sessionId or sessionTag is required' } };
    }
    const type = typeof body.type === 'string' ? body.type.trim() : '';
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    if (!type || !name) return { status: 400, body: { ok: false, error: 'type and name are required' } };
    const key = typeof body.key === 'string' && body.key.trim() ? body.key.trim() : undefined;
    if (body.key !== undefined && !key) return { status: 400, body: { ok: false, error: 'key must be a non-empty string' } };
    const source = parseMemoryV0Source(body.source);
    if (source === 'invalid') return { status: 400, body: { ok: false, error: 'invalid memory source' } };
    try {
        const response = await memory.createEntity({
            ...target,
            ...(key ? { key } : {}),
            type,
            name,
            ...(source ? { source } : {}),
        });
        return { status: 200, body: response };
    } catch (error) {
        return { status: 500, body: { ok: false, error: errorMessage(error) } };
    }
}

/**
 * What the LAN account proof signs for each write route: the action, and the thing it applies to.
 * Kept here so the route and its tests cannot drift on how a malformed body maps to `-`.
 */
export function memoryV0ProofTarget(
    route: 'assertions' | 'entities' | 'retract',
    rawBody: unknown,
): { operation: string; target: string } {
    const body = memoryV0Body(rawBody);
    if (route === 'assertions') {
        const subjectId = typeof body.subjectId === 'string' ? body.subjectId.trim() : '';
        return { operation: 'memory-assert', target: subjectId || '-' };
    }
    if (route === 'retract') {
        const assertionId = typeof body.assertionId === 'string' ? body.assertionId.trim() : '';
        return { operation: 'memory-retract', target: assertionId || '-' };
    }
    const key = typeof body.key === 'string' && body.key.trim() ? body.key.trim() : undefined;
    if (key) return { operation: 'memory-entity', target: key };
    const type = typeof body.type === 'string' ? body.type.trim() : '';
    const name = typeof body.name === 'string' ? body.name.trim() : '';
    return { operation: 'memory-entity', target: type && name ? `${type}:${name}` : '-' };
}
