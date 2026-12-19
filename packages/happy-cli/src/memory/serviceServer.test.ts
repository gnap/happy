import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { MemoryService } from './service';
import { startMemoryServiceServer } from './serviceServer';
import { callMemoryService, subscribeMemoryChanges } from './serviceClient';
import { createMemoryServiceBridge } from './tools';

const scopeInput = {
    sessionKey: 'session-a',
    sessionName: 'Session A',
    workspacePath: '/repos/happy',
    gitRoot: '/repos/happy',
    gitRemote: 'git@github.com:gnap/happy.git',
    branchName: 'main',
    projectName: 'happy',
    computerId: 'machine-1',
    computerName: 'mac-mini',
};

describe('memory service socket', () => {
    it('serves status, graph, entity, journal, createEntity and scoped requests with events', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'happy-memory-service-'));
        const socketPath = join(dir, 'memory.sock');
        const service = MemoryService.open({ repoPath: join(dir, 'memory.git'), now: () => 5_000 });
        const server = await startMemoryServiceServer(service, { socketPath });
        const revisions: string[] = [];
        const subscription = subscribeMemoryChanges((revision) => revisions.push(revision), { socketPath });
        try {
            await new Promise((resolve) => setTimeout(resolve, 100));
            const initial = await callMemoryService({ type: 'status', scope: scopeInput }, 2_000, socketPath);
            expect(initial).toMatchObject({ ok: true, revision: service.revision });
            const scope = initial!.scope as Record<string, any>;
            expect(scope.repositoryId).toContain('repository:');
            expect(scope.sessionId).toContain('session:');

            const remembered = await callMemoryService({
                type: 'request',
                scope: scopeInput,
                source: { kind: 'agent', id: scope.sessionId },
                request: {
                    op: 'remember',
                    subjectId: scope.repositoryId,
                    predicateName: 'core/note',
                    value: { kind: 'text', text: 'service fact' },
                    evidence: 'test',
                    scope: scope.repositoryId,
                },
            }, 2_000, socketPath);
            expect(remembered).toMatchObject({
                ok: true,
                assertion: { subjectId: scope.repositoryId, value: { kind: 'text', text: 'service fact' } },
            });

            const graph = await callMemoryService({ type: 'graph' }, 2_000, socketPath);
            expect(graph).toMatchObject({ ok: true });
            expect((graph!.graph as any).assertions.some((a: any) => a.value === 'service fact')).toBe(true);

            const entity = await callMemoryService({ type: 'entity', entityId: scope.repositoryId }, 2_000, socketPath);
            expect(entity).toMatchObject({ ok: true, entity: { entity: { id: scope.repositoryId } } });
            expect(await callMemoryService({ type: 'entity', entityId: 'repository:missing' }, 2_000, socketPath))
                .toMatchObject({ ok: false });

            const journal = await callMemoryService({ type: 'journal', limit: 5, offset: 0 }, 2_000, socketPath);
            expect(journal).toMatchObject({ ok: true, limit: 5, offset: 0 });

            const created = await callMemoryService({
                type: 'createEntity',
                scope: scopeInput,
                key: 'service-note',
                entityType: 'Note',
                name: 'Service Note',
                source: { kind: 'agent', id: scope.sessionId },
            }, 2_000, socketPath);
            expect(created).toMatchObject({ ok: true, entity: { types: ['Note'], name: 'Service Note' } });

            // A child agent request omits the parent session anchor in its default scope.
            const childRemember = await callMemoryService({
                type: 'request',
                scope: scopeInput,
                request: {
                    op: 'remember',
                    childAgentId: 'child-agent-1',
                    subjectId: scope.repositoryId,
                    predicateName: 'core/note',
                    value: { kind: 'text', text: 'child fact' },
                },
            }, 2_000, socketPath);
            expect(childRemember).toMatchObject({ ok: true });
            const assertion = (childRemember!.assertion as Record<string, unknown>);
            expect(assertion.source).toEqual({ kind: 'agent', id: 'child-agent-1' });
            expect(assertion.scope).not.toBe(scope.sessionId);

            const retracted = await callMemoryService({
                type: 'request',
                scope: scopeInput,
                source: { kind: 'user', id: 'cli' },
                request: { op: 'retract', assertionId: (remembered!.assertion as any).id, evidence: 'done' },
            }, 2_000, socketPath);
            expect(retracted).toEqual({ ok: true, retracted: true });
            await new Promise((resolve) => setTimeout(resolve, 100));
            expect(revisions.length).toBeGreaterThanOrEqual(3);
            expect(Number(revisions.at(-1))).toBeGreaterThan(0);
        } finally {
            subscription.stop();
            await server.close();
        }
    });

    it('serves the session memory bridge directly over memory.sock', async () => {
        const dir = mkdtempSync(join(tmpdir(), 'happy-memory-bridge-'));
        const socketPath = join(dir, 'memory.sock');
        const service = MemoryService.open({ repoPath: join(dir, 'memory.git'), now: () => 5_000 });
        const server = await startMemoryServiceServer(service, { socketPath });
        try {
            const bridge = createMemoryServiceBridge(scopeInput, { socketPath, retryDelayMs: 10 });
            const context = await bridge.request({ op: 'context' });
            expect(context).toMatchObject({ ok: true });
            const repositoryId = (context!.scope as Record<string, string>).repositoryId;
            const remembered = await bridge.request({
                op: 'remember',
                subjectId: repositoryId,
                predicateName: 'core/note',
                value: { kind: 'text', text: 'bridge fact' },
            });
            expect(remembered).toMatchObject({ ok: true });
            const after = await bridge.request({ op: 'context', focus: 'bridge fact' });
            expect((after!.facts as Array<{ value: string }>).map((fact) => fact.value)).toContain('bridge fact');
        } finally {
            await server.close();
        }
    });
});
