import { describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { handleMemoryRpc } from './daemon';
import { MemoryService } from './service';
import { resolveMemoryScope, type MemoryScopeInput } from './scope';

const tempRepo = () => join(mkdtempSync(join(tmpdir(), 'happy-memory-rpc-')), 'memory.git');

const scopeInput = (overrides: Partial<MemoryScopeInput> = {}): MemoryScopeInput => ({
    sessionKey: 'session-a',
    sessionName: 'Session A',
    workspacePath: '/repos/happy',
    gitRoot: '/repos/happy',
    gitRemote: 'git@github.com:gnap/happy.git',
    branchName: 'main',
    projectName: 'happy',
    computerId: 'machine-1',
    computerName: 'mac-mini',
    ...overrides,
});

describe('handleMemoryRpc', () => {
    it('serves preamble, context, search, remember and retract for the caller scope', async () => {
        const repoPath = tempRepo();
        const service = MemoryService.open({ repoPath });
        const scope = resolveMemoryScope(scopeInput());

        const preamble = await handleMemoryRpc({ service, scope: scopeInput() }, { op: 'preamble' });
        expect(preamble).toMatchObject({ ok: true });
        expect(preamble.text).toContain('Happy memory');
        expect(preamble.text).toContain(scope.sessionId);
        expect(preamble.scope).toMatchObject({
            sessionId: scope.sessionId,
            repositoryId: scope.repositoryId,
            worktreeId: scope.worktreeId,
        });

        const initialContext = await handleMemoryRpc({ service, scope: scopeInput() }, { op: 'context' });
        expect(initialContext).toMatchObject({ ok: true, truncated: false });

        const remembered = await handleMemoryRpc({ service, scope: scopeInput() }, {
            op: 'remember',
            subjectId: scope.repositoryId,
            predicateName: 'eng/state',
            value: { kind: 'text', text: 'In review' },
            evidence: 'PR #212 is open',
            scope: scope.repositoryId,
            createPredicate: { valueType: 'text', cardinality: 'one', description: 'State' },
        });
        expect(remembered).toMatchObject({
            ok: true,
            assertion: {
                subjectId: scope.repositoryId,
                value: { kind: 'text', text: 'In review' },
                evidence: 'PR #212 is open',
                source: { kind: 'agent', id: scope.sessionId },
                scope: scope.repositoryId,
            },
        });
        const assertionId = (remembered.assertion as { id: string }).id;

        const context = await handleMemoryRpc({ service, scope: scopeInput() }, {
            op: 'context',
            focus: 'review',
            maxChars: 2_000,
            maxFacts: 10,
        });
        expect(context).toMatchObject({ ok: true });
        expect((context.facts as Array<{ value: string }>).map((fact) => fact.value)).toContain('In review');
        expect(context.text).toContain('PR #212 is open');

        const search = await handleMemoryRpc({ service, scope: scopeInput() }, {
            op: 'search',
            query: 'review',
            predicate: 'eng/state',
        });
        expect(search).toMatchObject({ ok: true });
        expect((search.assertions as Array<{ assertionId: string }>).map((a) => a.assertionId)).toContain(assertionId);

        const retracted = await handleMemoryRpc({ service, scope: scopeInput() }, {
            op: 'retract',
            assertionId,
        });
        expect(retracted).toEqual({ ok: true, retracted: true });

        const afterRetract = await handleMemoryRpc({ service, scope: scopeInput() }, {
            op: 'context',
            focus: 'review',
        });
        expect((afterRetract.facts as Array<{ value: string }>).map((fact) => fact.value)).not.toContain('In review');

        // Writes flush to Git; a new service opened from the same repo sees the same history.
        const reopened = MemoryService.open({ repoPath });
        expect(reopened.graph()).toEqual(service.graph());
        expect(reopened.revision).toBe(service.revision);
    });

    it('rejects malformed operations and unauthorized retractions', async () => {
        const service = MemoryService.open({ repoPath: tempRepo() });
        const scope = resolveMemoryScope(scopeInput());
        const other = resolveMemoryScope(scopeInput({
            sessionKey: 'other-session',
            workspacePath: '/repos/billing',
            gitRoot: '/repos/billing',
            gitRemote: 'git@github.com:gnap/billing.git',
        }));

        expect(await handleMemoryRpc({ service, scope: scopeInput() }, {})).toMatchObject({ ok: false });
        expect(await handleMemoryRpc({ service, scope: scopeInput() }, { op: 'nope' })).toMatchObject({ ok: false });
        expect(await handleMemoryRpc({ service, scope: scopeInput() }, {
            op: 'remember',
            subjectId: scope.repositoryId,
            predicateName: 'core/note',
            value: { kind: 'number', number: 42 },
        })).toMatchObject({ ok: false });
        expect(await handleMemoryRpc({ service, scope: scopeInput() }, {
            op: 'search',
        })).toMatchObject({ ok: false });

        const remembered = await handleMemoryRpc({ service, scope: scopeInput() }, {
            op: 'remember',
            subjectId: scope.repositoryId,
            predicateName: 'core/note',
            value: { kind: 'text', text: 'private to repo' },
            scope: scope.repositoryId,
        });
        const assertionId = (remembered.assertion as { id: string }).id;
        expect(await handleMemoryRpc({ service, scope: scopeInput() }, { op: 'retract', assertionId: 'missing' }))
            .toMatchObject({ ok: false, error: expect.stringContaining('not visible') });
        expect(await handleMemoryRpc({ service, scope: other }, { op: 'retract', assertionId }))
            .toMatchObject({ ok: false, error: expect.stringContaining('not visible') });
    });
});
