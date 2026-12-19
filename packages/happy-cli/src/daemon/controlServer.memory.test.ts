import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startDaemonControlServer } from './controlServer';
import { MemoryService } from '@/memory/service';
import { handleMemoryRpc } from '@/memory/daemon';
import { resolveMemoryScope, type MemoryScopeInput } from '@/memory/scope';
import type { MemorySource } from '@/memory/model';

type ControlServerOptions = Parameters<typeof startDaemonControlServer>[0];

const tempRepo = () => join(mkdtempSync(join(tmpdir(), 'happy-control-memory-')), 'memory.git');

const scopeInput = {
    sessionKey: 'debug-session',
    sessionName: 'Debug Session',
    workspacePath: '/repos/happy',
    gitRoot: '/repos/happy',
    gitRemote: 'git@github.com:gnap/happy.git',
    branchName: 'main',
    projectName: 'happy',
    computerId: 'machine-1',
    computerName: 'mac-mini',
};

describe('daemon memory control routes', () => {
    const stops: Array<() => Promise<void>> = [];

    afterEach(async () => {
        while (stops.length > 0) await stops.pop()!();
    });

    it('exposes status, request, graph, entity and journal for local debugging', async () => {
        const repoPath = tempRepo();
        const service = MemoryService.open({ repoPath, now: () => 5_000 });
        const options = {
            getChildren: () => [],
            getRecentlyExited: () => [],
            stopSession: () => false,
            stopSessionByPid: () => false,
            port: 0,
            spawnSession: async () => ({ type: 'error', error: 'unused' }),
            restartSession: async () => ({ applied: false, known: false, error: 'unused' }),
            deleteSession: () => ({ applied: false, known: false }),
            archiveSession: () => ({ applied: false, known: false }),
            requestShutdown: () => {},
            onHappySessionWebhook: () => {},
            onSessionEnding: () => {},
            onProxyConfig: () => {},
            memory: {
                status: (target?: { scope?: MemoryScopeInput; sessionId?: string; sessionTag?: string }) => ({
                    ...(target?.scope || target?.sessionId === 'live-session' ? {
                        scope: (() => {
                            const resolved = resolveMemoryScope(target.scope ?? scopeInput);
                            return {
                                ...(resolved.repositoryId ? { repositoryId: resolved.repositoryId } : {}),
                                ...(resolved.worktreeId ? { worktreeId: resolved.worktreeId } : {}),
                                ...(resolved.sessionId ? { sessionId: resolved.sessionId } : {}),
                                scopes: resolved.scopes.map((entry) => ({ key: entry.key, level: entry.level, rank: entry.rank })),
                            };
                        })(),
                    } : {}),
                    ref: service.refName,
                    head: service.head ?? null,
                    revision: service.revision,
                    journalEntries: service.repository.journalEntries().length,
                    entities: service.repository.getState().entities.size,
                    predicates: service.repository.getState().predicates.size,
                    assertions: service.repository.getState().assertions.length,
                    liveAssertions: service.repository.getState().assertions.filter((a) => a.retractedAt === null).length,
                }),
                graph: (options?: { truncated?: boolean }) => service.graph(options),
                entity: (entityId: string) => service.entityDetail(entityId),
                journal: ({ limit = 50, offset = 0 }: { limit?: number; offset?: number } = {}) =>
                    service.repository.journalEntries().slice(offset, offset + limit),
                request: async ({ scope, sessionId, request, source }: {
                    scope?: MemoryScopeInput;
                    sessionId?: string;
                    sessionTag?: string;
                    request: unknown;
                    source?: MemorySource;
                }) => {
                    const resolvedScope = scope ?? (sessionId === 'live-session' ? scopeInput : undefined);
                    if (!resolvedScope) throw new Error('test expects an explicit scope');
                    return await handleMemoryRpc({ service, scope: resolvedScope, ...(source ? { source } : {}) }, request);
                },
            },
        } as unknown as ControlServerOptions;
        const server = await startDaemonControlServer(options);
        stops.push(server.stop);
        const post = async (path: string, body: Record<string, unknown>) => {
            const response = await fetch(`http://127.0.0.1:${server.port}${path}`, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
            });
            return await response.json() as Record<string, any>;
        };

        const scope = resolveMemoryScope(scopeInput);
        const remembered = await post('/memory/request', {
            scope: scopeInput,
            source: { kind: 'user', id: 'happy-cli' },
            request: {
                op: 'remember',
                subjectId: scope.repositoryId,
                predicateName: 'core/note',
                value: { kind: 'text', text: 'debug fact' },
                evidence: 'cli',
                scope: scope.repositoryId,
            },
        });
        expect(remembered).toMatchObject({
            ok: true,
            assertion: {
                subjectId: scope.repositoryId,
                source: { kind: 'user', id: 'happy-cli' },
                evidence: 'cli',
            },
        });

        const status = await post('/memory/status', { scope: scopeInput });
        expect(status).toMatchObject({
            ok: true,
            revision: service.revision,
            ref: 'refs/happy/global',
            scope: expect.objectContaining({ repositoryId: scope.repositoryId }),
        });
        expect(status.revision).toBeGreaterThan(0);

        const graph = await post('/memory/graph', {});
        expect(graph.ok).toBe(true);
        expect(graph.graph.assertions.some((a: any) => a.value === 'debug fact')).toBe(true);

        const detail = await post('/memory/entity', { entityId: scope.repositoryId });
        expect(detail).toMatchObject({ ok: true, entity: { entity: { id: scope.repositoryId } } });
        const missing = await post('/memory/entity', { entityId: 'repository:missing' });
        expect(missing.ok).toBe(false);

        const liveStatus = await post('/memory/status', { sessionId: 'live-session' });
        expect(liveStatus).toMatchObject({
            ok: true,
            scope: expect.objectContaining({ repositoryId: scope.repositoryId }),
        });
        const liveContext = await post('/memory/request', {
            sessionId: 'live-session',
            request: { op: 'context', focus: 'debug' },
        });
        expect(liveContext.ok).toBe(true);
        expect(liveContext.facts.some((fact: any) => fact.value === 'debug fact')).toBe(true);

        const journal = await post('/memory/journal', { limit: 2, offset: 0 });
        expect(journal.ok).toBe(true);
        expect(journal.entries).toHaveLength(2);
        expect(journal.entries[0]).toMatchObject({ rev: expect.any(Number) });

        const v0Graph = await fetch(`http://127.0.0.1:${server.port}/v0/memory/graph`).then((r) => r.json()) as Record<string, any>;
        expect(v0Graph.revision).toBe(String(service.revision));
        expect(v0Graph.assertions.some((a: any) => a.value === 'debug fact')).toBe(true);
        const v0Detail = await fetch(`http://127.0.0.1:${server.port}/v0/memory/entities/${encodeURIComponent(scope.repositoryId!)}`).then((r) => r.json()) as Record<string, any>;
        expect(v0Detail.entity.id).toBe(scope.repositoryId);
        expect(v0Detail.ui).toBeDefined();
        const missingResponse = await fetch(`http://127.0.0.1:${server.port}/v0/memory/entities/repository%3Amissing`);
        expect(missingResponse.status).toBe(404);
    });
});
