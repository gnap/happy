import type { MemoryService } from './service';
import { resolveMemoryScope, type MemoryScopeInput } from './scope';
import type { MemorySource } from './model';

/** Shared status projection used by the memory service and daemon debug routes. */
export function memoryServiceStatus(
    service: MemoryService,
    scopeInput?: MemoryScopeInput,
): Record<string, unknown> {
    const state = service.repository.getState();
    const scope = scopeInput ? resolveMemoryScope(scopeInput) : undefined;
    const remote = service.remoteStatus();
    return {
        ref: service.refName,
        head: service.head ?? null,
        baseHead: service.baseHead,
        revision: service.revision,
        pendingFlush: service.pendingFlush,
        pendingSpoolEntries: service.pendingSpoolEntries,
        lastFlushError: service.lastFlushErrorMessage,
        journalEntries: service.repository.journalEntries().length,
        entities: state.entities.size,
        predicates: state.predicates.size,
        assertions: state.assertions.length,
        liveAssertions: state.assertions.filter((assertion) => assertion.retractedAt === null).length,
        ...(remote ? { remote } : {}),
        ...(scope ? {
            scope: {
                ...(scope.sessionId ? { sessionId: scope.sessionId } : {}),
                ...(scope.worktreeId ? { worktreeId: scope.worktreeId } : {}),
                ...(scope.repositoryId ? { repositoryId: scope.repositoryId } : {}),
                ...(scope.userId ? { userId: scope.userId } : {}),
                ...(scope.computerId ? { computerId: scope.computerId } : {}),
                ...(scope.repositoryIdentity ? { repositoryIdentity: scope.repositoryIdentity } : {}),
                scopes: scope.scopes.map((entry) => ({ key: entry.key, level: entry.level, rank: entry.rank })),
            },
        } : {}),
    };
}

export function memoryServiceCreateEntity(
    service: MemoryService,
    input: {
        scope: MemoryScopeInput;
        key?: string;
        type: string;
        name: string;
        source?: MemorySource;
    },
): { ok: true; entityId: string; entity: unknown; warning?: string } {
    const scope = service.prepareScope(input.scope);
    const originSessionId = scope.sessionId;
    if (!originSessionId) {
        throw new Error('creating a memory entity requires a session scope');
    }
    const actor = input.source ?? { kind: 'agent' as const, id: originSessionId };
    const entityId = service.repository.createEntity({
        ...(input.key ? { key: input.key } : {}),
        type: input.type,
        name: input.name,
        originSessionId,
        source: actor,
    });
    let warning: string | undefined;
    try {
        service.flush();
    } catch (error) {
        warning = `memory saved but not persisted: ${error instanceof Error ? error.message : String(error)}`;
    }
    const detail = service.entityDetail(entityId);
    return {
        ok: true,
        entityId,
        entity: detail?.entity ?? null,
        ...(warning ? { warning } : {}),
    };
}
