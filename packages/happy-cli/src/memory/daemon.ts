/**
 * Daemon-side memory request dispatcher.
 *
 * Session processes (and their MCP tools) send these operations over the existing daemon unix
 * socket. The daemon owns the single writer and resolves the caller's scope from its registered
 * session, so every harness reads and writes the same repository/worktree/session anchors.
 */
import type {
    MemoryCardinality,
    MemorySource,
    MemoryValue,
    MemoryValueType,
} from './model';
import type { MemoryScope, MemoryScopeInput } from './scope';
import type { MemoryService } from './service';

export type MemoryRpcRequest = { childAgentId?: string } & (
    | { op: 'preamble' }
    | { op: 'context'; focus?: string; maxChars?: number; maxFacts?: number }
    | { op: 'search'; query: string; entityId?: string; predicate?: string; limit?: number }
    | {
        op: 'remember';
        subjectId: string;
        predicateId?: string;
        predicateName?: string;
        value: MemoryValue;
        evidence?: string | null;
        scope?: string;
        createPredicate?: {
            valueType: MemoryValueType;
            cardinality: MemoryCardinality;
            description?: string;
        };
    }
    | { op: 'retract'; assertionId: string; evidence?: string | null }
);

const VALUE_TYPES: ReadonlySet<string> = new Set(['text', 'number', 'boolean', 'timestamp', 'json', 'entity']);
const CARDINALITIES: ReadonlySet<string> = new Set(['one', 'many']);

function record(value: unknown): Record<string, unknown> | undefined {
    return typeof value === 'object' && value !== null && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : undefined;
}

function finite(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export function parseMemoryRpcValue(value: unknown): MemoryValue | undefined {
    const source = record(value);
    if (!source || typeof source.kind !== 'string') return undefined;
    switch (source.kind) {
        case 'entity':
            return typeof source.entityId === 'string' && source.entityId.length > 0
                ? { kind: 'entity', entityId: source.entityId }
                : undefined;
        case 'text':
            return typeof source.text === 'string' ? { kind: 'text', text: source.text } : undefined;
        case 'number': {
            const number = finite(source.number);
            return number !== undefined ? { kind: 'number', number } : undefined;
        }
        case 'boolean':
            return typeof source.boolean === 'boolean' ? { kind: 'boolean', boolean: source.boolean } : undefined;
        case 'timestamp': {
            const at = finite(source.at);
            return at !== undefined ? { kind: 'timestamp', at } : undefined;
        }
        case 'json': {
            if (typeof source.json !== 'string') return undefined;
            try {
                JSON.parse(source.json);
                return { kind: 'json', json: source.json };
            } catch {
                return undefined;
            }
        }
        default:
            return undefined;
    }
}

function parseRequest(raw: unknown): MemoryRpcRequest {
    const source = record(raw);
    if (!source || typeof source.op !== 'string') {
        throw new Error('memory request must be an object with an op');
    }
    const childAgentId = typeof source.childAgentId === 'string' && source.childAgentId.trim()
        ? source.childAgentId.trim()
        : undefined;
    const context = childAgentId ? { childAgentId } : {};
    switch (source.op) {
        case 'preamble':
            return { ...context, op: 'preamble' };
        case 'context':
            return {
                ...context,
                op: 'context',
                ...(typeof source.focus === 'string' && source.focus.trim() ? { focus: source.focus } : {}),
                ...(finite(source.maxChars) !== undefined ? { maxChars: finite(source.maxChars)! } : {}),
                ...(finite(source.maxFacts) !== undefined ? { maxFacts: finite(source.maxFacts)! } : {}),
            };
        case 'search':
            if (typeof source.query !== 'string') throw new Error('memory_search requires query');
            return {
                ...context,
                op: 'search',
                query: source.query,
                ...(typeof source.entityId === 'string' && source.entityId ? { entityId: source.entityId } : {}),
                ...(typeof source.predicate === 'string' && source.predicate ? { predicate: source.predicate } : {}),
                ...(finite(source.limit) !== undefined ? { limit: finite(source.limit)! } : {}),
            };
        case 'remember': {
            if (typeof source.subjectId !== 'string' || !source.subjectId.trim()) {
                throw new Error('memory_remember requires subjectId');
            }
            const value = parseMemoryRpcValue(source.value);
            if (!value) throw new Error('memory_remember requires a valid value');
            const predicateId = typeof source.predicateId === 'string' && source.predicateId.trim()
                ? source.predicateId.trim()
                : undefined;
            const predicateName = typeof source.predicateName === 'string' && source.predicateName.trim()
                ? source.predicateName.trim()
                : undefined;
            if (!predicateId && !predicateName) {
                throw new Error('memory_remember requires predicateId or predicateName');
            }
            let createPredicate: Extract<MemoryRpcRequest, { op: 'remember' }>['createPredicate'];
            if (source.createPredicate !== undefined) {
                const shape = record(source.createPredicate);
                if (
                    !shape
                    || typeof shape.valueType !== 'string'
                    || !VALUE_TYPES.has(shape.valueType)
                    || typeof shape.cardinality !== 'string'
                    || !CARDINALITIES.has(shape.cardinality)
                ) {
                    throw new Error('memory_remember createPredicate is invalid');
                }
                createPredicate = {
                    valueType: shape.valueType as MemoryValueType,
                    cardinality: shape.cardinality as MemoryCardinality,
                    ...(typeof shape.description === 'string' ? { description: shape.description } : {}),
                };
            }
            if (source.evidence !== undefined && source.evidence !== null && typeof source.evidence !== 'string') {
                throw new Error('memory_remember evidence must be a string or null');
            }
            if (source.scope !== undefined && typeof source.scope !== 'string') {
                throw new Error('memory_remember scope must be a string');
            }
            return {
                ...context,
                op: 'remember',
                subjectId: source.subjectId.trim(),
                ...(predicateId ? { predicateId } : {}),
                ...(predicateName ? { predicateName } : {}),
                value,
                ...(typeof source.evidence === 'string' || source.evidence === null ? { evidence: source.evidence } : {}),
                ...(typeof source.scope === 'string' ? { scope: source.scope } : {}),
                ...(createPredicate ? { createPredicate } : {}),
            };
        }
        case 'retract':
            if (typeof source.assertionId !== 'string' || !source.assertionId.trim()) {
                throw new Error('memory_retract requires assertionId');
            }
            if (source.evidence !== undefined && source.evidence !== null && typeof source.evidence !== 'string') {
                throw new Error('memory_retract evidence must be a string or null');
            }
            return {
                ...context,
                op: 'retract',
                assertionId: source.assertionId.trim(),
                ...(source.evidence !== undefined ? { evidence: source.evidence } : {}),
            };
        default:
            throw new Error(`Unknown memory operation: ${source.op}`);
    }
}

function scopeWire(scope: MemoryScope): Record<string, unknown> {
    return {
        ...(scope.sessionId ? { sessionId: scope.sessionId } : {}),
        ...(scope.worktreeId ? { worktreeId: scope.worktreeId } : {}),
        ...(scope.repositoryId ? { repositoryId: scope.repositoryId } : {}),
        ...(scope.userId ? { userId: scope.userId } : {}),
        ...(scope.computerId ? { computerId: scope.computerId } : {}),
    };
}

function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : String(error);
}

/**
 * Execute one memory operation for a session scope.
 *
 * Writes are attributed to `source` (the daemon supplies an agent source derived from the
 * session) and flushed to the configured Git ref; a flush failure is reported as a warning on an
 * otherwise accepted write so an in-memory retry does not duplicate an assertion.
 */
export async function handleMemoryRpc(
    options: {
        service: MemoryService;
        scope: MemoryScopeInput | MemoryScope;
        source?: MemorySource;
    },
    rawRequest: unknown,
): Promise<Record<string, unknown>> {
    try {
        const request = parseRequest(rawRequest);
        const scope = options.service.prepareScope(options.scope);
        const flushWrite = (): Record<string, unknown> => {
            try {
                options.service.flush();
                return {};
            } catch (error) {
                return { warning: `memory saved but not persisted: ${errorMessage(error)}` };
            }
        };

        switch (request.op) {
            case 'preamble':
                return {
                    ok: true,
                    text: options.service.preamble(scope),
                    scope: scopeWire(scope),
                };
            case 'context': {
                const context = options.service.context(scope, {
                    ...(request.focus !== undefined ? { focus: request.focus } : {}),
                    ...(request.maxChars !== undefined ? { maxChars: request.maxChars } : {}),
                    ...(request.maxFacts !== undefined ? { maxFacts: request.maxFacts } : {}),
                });
                return {
                    ok: true,
                    text: context.text,
                    truncated: context.truncated,
                    facts: context.facts,
                    suppressed: context.suppressed,
                    anchors: context.anchors,
                    scope: scopeWire(scope),
                };
            }
            case 'search': {
                const found = options.service.search(scope, request.query, {
                    ...(request.entityId ? { entityId: request.entityId } : {}),
                    ...(request.predicate ? { predicate: request.predicate } : {}),
                    ...(request.limit !== undefined ? { limit: request.limit } : {}),
                });
                return { ok: true, ...found };
            }
            case 'remember': {
                const source = options.source ?? { kind: 'agent' as const, id: scope.sessionId ?? null };
                const assertion = options.service.remember(scope, {
                    subjectId: request.subjectId,
                    ...(request.predicateId ? { predicateId: request.predicateId } : {}),
                    ...(request.predicateName ? { predicateName: request.predicateName } : {}),
                    value: request.value,
                    source,
                    ...(request.evidence !== undefined ? { evidence: request.evidence } : {}),
                    ...(request.scope !== undefined ? { scope: request.scope } : {}),
                    ...(request.createPredicate ? { createPredicate: request.createPredicate } : {}),
                });
                return { ok: true, assertion, ...flushWrite() };
            }
            case 'retract': {
                const source = options.source ?? { kind: 'agent' as const, id: scope.sessionId ?? null };
                const retracted = options.service.retract(scope, request.assertionId, {
                    source,
                    ...(request.evidence !== undefined ? { evidence: request.evidence } : {}),
                });
                return { ok: true, retracted, ...flushWrite() };
            }
        }
    } catch (error) {
        return { ok: false, error: errorMessage(error) };
    }
}
