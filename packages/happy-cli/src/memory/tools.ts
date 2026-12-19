/**
 * Session-side memory tool helpers shared by the Happy MCP server and Happy Harness plan.
 *
 * Tools submit operations to the daemon over the existing session socket; the daemon owns scope
 * resolution, validation, attribution and journal persistence. A session without a daemon socket
 * gets a clear unavailable answer instead of writing a private side store.
 */
import { requestDaemonMemory } from '@/daemon/unixSocketClient';
import { callMemoryService } from './serviceClient';
import type { MemoryRpcRequest } from './daemon';
import type { MemoryCardinality, MemoryValue, MemoryValueType } from './model';
import { emptyMemoryState } from './journal';
import { renderMemoryPreamble, memoryScopeInputFromSessionMetadata } from './service';
import { resolveMemoryScope, type MemoryScopeInput } from './scope';

export type MemoryToolBridge = {
    request(request: MemoryRpcRequest): Promise<Record<string, unknown> | null>;
};

export type MemoryToolResult = {
    text: string;
    isError: boolean;
};

/** Legacy daemon-socket bridge, kept for compatibility with older callers/tests. */
export function createDaemonMemoryBridge(): MemoryToolBridge {
    return {
        request: (request) => requestDaemonMemory(request as unknown as Record<string, unknown>),
    };
}

/**
 * Direct bridge to the merged local services memory socket. The scope is resolved once per
 * session and attached to every request, so memory no longer depends on the daemon registry.
 */
export function createMemoryServiceBridge(
    scope: MemoryScopeInput | (() => MemoryScopeInput),
    options: { socketPath?: string; retryDelayMs?: number } = {},
): MemoryToolBridge {
    let cached: MemoryScopeInput | undefined = typeof scope === 'function' ? undefined : scope;
    const scopeInput = (): MemoryScopeInput => {
        if (!cached) cached = (scope as () => MemoryScopeInput)();
        return cached;
    };
    const call = (payload: Parameters<typeof callMemoryService>[0]) =>
        callMemoryService(payload, undefined, options.socketPath);
    return {
        request: async (request) => {
            const payload = { type: 'request' as const, scope: scopeInput(), request };
            const first = await call(payload);
            if (first !== null) return first;
            // A short retry covers a memory service restart without hiding a real outage.
            // Retract is skipped to avoid a duplicate call reporting retracted=false after the
            // first request already succeeded but its reply was lost.
            if (request.op === 'retract') return null;
            await new Promise((resolve) => setTimeout(resolve, options.retryDelayMs ?? 150));
            return await call(payload);
        },
    };
}

export type MemorySessionInput = {
    sessionUid?: string | null;
    sessionTag?: string | null;
    sessionName?: string | null;
    workspacePath?: string | null;
    projectPath?: string | null;
    projectId?: string | null;
    projectName?: string | null;
    branchName?: string | null;
    isWorktree?: boolean;
    machineId?: string | null;
    host?: string | null;
    userId?: string | null;
    userName?: string | null;
};

export function memoryScopeInputForSession(input: MemorySessionInput): MemoryScopeInput {
    return memoryScopeInputFromSessionMetadata(input);
}

/**
 * Canonical memory instructions for a session's system/developer prompt.
 *
 * Only the preamble and scope anchors are injected here; facts are fetched on demand through the
 * memory tools. That keeps prompt size bounded and avoids a service round trip during startup.
 */
export function memoryInstructionsForSession(input: MemorySessionInput): string {
    const scope = resolveMemoryScope(memoryScopeInputFromSessionMetadata(input));
    return renderMemoryPreamble(scope, emptyMemoryState());
}

/** Combine a user/App append-system-prompt with the daemon memory preamble. */
export function composeMemoryInstructions(base: string | undefined | null, memory: string | null | undefined): string | undefined {
    const parts = [base?.trim(), memory?.trim()].filter((part): part is string => !!part);
    return parts.length > 0 ? parts.join('\n\n') : undefined;
}

export function normalizeMemoryToolValue(value: unknown): MemoryValue {
    if (typeof value === 'string') return { kind: 'text', text: value };
    if (typeof value === 'number' && Number.isFinite(value)) return { kind: 'number', number: value };
    if (typeof value === 'boolean') return { kind: 'boolean', boolean: value };
    if (value && typeof value === 'object' && !Array.isArray(value)) {
        const record = value as Record<string, unknown>;
        if (typeof record.kind === 'string') {
            switch (record.kind) {
                case 'entity':
                    if (typeof record.entityId === 'string') return { kind: 'entity', entityId: record.entityId };
                    throw new Error('entity value requires entityId');
                case 'text':
                    if (typeof record.text === 'string') return { kind: 'text', text: record.text };
                    throw new Error('text value requires text');
                case 'number':
                    if (typeof record.number === 'number' && Number.isFinite(record.number)) {
                        return { kind: 'number', number: record.number };
                    }
                    throw new Error('number value requires a finite number');
                case 'boolean':
                    if (typeof record.boolean === 'boolean') return { kind: 'boolean', boolean: record.boolean };
                    throw new Error('boolean value requires boolean');
                case 'timestamp':
                    if (typeof record.at === 'number' && Number.isFinite(record.at)) {
                        return { kind: 'timestamp', at: record.at };
                    }
                    throw new Error('timestamp value requires at');
                case 'json': {
                    if (typeof record.json === 'string') {
                        JSON.parse(record.json);
                        return { kind: 'json', json: record.json };
                    }
                    return { kind: 'json', json: JSON.stringify(record.json) };
                }
                default:
                    throw new Error(`Unsupported memory value kind: ${record.kind}`);
            }
        }
        if (typeof record.entityId === 'string' && Object.keys(record).length === 1) {
            return { kind: 'entity', entityId: record.entityId };
        }
        return { kind: 'json', json: JSON.stringify(value) };
    }
    if (Array.isArray(value)) return { kind: 'json', json: JSON.stringify(value) };
    throw new Error('Memory value must be a string, number, boolean, entity link or JSON object');
}

export type MemoryRememberToolArgs = {
    subjectId?: string;
    subject?: string;
    predicate: string;
    value: unknown;
    evidence?: string | null;
    scope?: string;
    valueType?: MemoryValueType;
    cardinality?: MemoryCardinality;
    description?: string;
};

export function rememberMemoryToolRequest(args: MemoryRememberToolArgs): MemoryRpcRequest {
    const subjectId = (args.subjectId ?? args.subject ?? '').trim();
    if (!subjectId) throw new Error('memory_remember requires subjectId');
    const predicate = args.predicate.trim();
    if (!predicate) throw new Error('memory_remember requires predicate');
    const isName = predicate.includes('/');
    return {
        op: 'remember',
        subjectId,
        ...(isName ? { predicateName: predicate } : { predicateId: predicate }),
        value: normalizeMemoryToolValue(args.value),
        ...(args.evidence !== undefined ? { evidence: args.evidence } : {}),
        ...(args.scope ? { scope: args.scope } : {}),
        ...(args.valueType
            ? {
                createPredicate: {
                    valueType: args.valueType,
                    cardinality: args.cardinality ?? 'one',
                    ...(args.description ? { description: args.description } : {}),
                },
            }
            : {}),
    };
}

/** Execute a memory RPC and render the text result shared by every harness tool adapter. */
export async function callMemoryTool(
    bridge: MemoryToolBridge,
    request: MemoryRpcRequest,
): Promise<MemoryToolResult> {
    let reply: Record<string, unknown> | null;
    try {
        reply = await bridge.request(request);
    } catch (error) {
        return {
            text: `Happy memory request failed: ${error instanceof Error ? error.message : String(error)}`,
            isError: true,
        };
    }
    if (!reply) {
        return {
            text: 'Happy memory service is unavailable: the daemon socket is not connected.',
            isError: true,
        };
    }
    if (reply.ok !== true) {
        return {
            text: `Happy memory error: ${typeof reply.error === 'string' ? reply.error : 'unknown error'}`,
            isError: true,
        };
    }
    if ((request.op === 'context' || request.op === 'preamble') && typeof reply.text === 'string') {
        return { text: reply.text, isError: false };
    }
    const { ok: _ok, ...rest } = reply;
    return { text: JSON.stringify(rest, null, 2), isError: false };
}
