import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
    defaultAssertionScope,
    materializeMemoryScope,
    memoryScopeRank,
    normalizeGitRemote,
    resolveMemoryScope,
    selectScopedAssertions,
    type MemoryScopeInput,
} from './scope';
import { MemoryStore } from './store';
import { opaqueId, SYSTEM_SOURCE } from './model';

const baseInput = (overrides: Partial<MemoryScopeInput> = {}): MemoryScopeInput => ({
    sessionKey: 'session-a',
    sessionName: 'Session A',
    workspacePath: '/repos/happy',
    gitRoot: '/repos/happy',
    gitRemote: 'git@github.com:gnap/happy.git',
    branchName: 'main',
    projectName: 'happy',
    userId: 'user-1',
    userName: 'George',
    computerId: 'machine-1',
    computerName: 'GeorgedeMac-mini.local',
    ...overrides,
});

describe('resolveMemoryScope', () => {
    it('shares repository and worktree anchors across harness-agnostic sessions', () => {
        const a = resolveMemoryScope(baseInput({ sessionKey: 'session-a' }));
        const b = resolveMemoryScope(baseInput({ sessionKey: 'session-b', sessionName: 'Session B' }));

        expect(a.repositoryId).toBeDefined();
        expect(a.repositoryId).toBe(b.repositoryId);
        expect(a.worktreeId).toBeDefined();
        expect(a.worktreeId).toBe(b.worktreeId);
        expect(a.sessionId).toBeDefined();
        expect(b.sessionId).toBeDefined();
        expect(a.sessionId).not.toBe(b.sessionId);
        expect(a.sessionId).toBe(`session:${opaqueId('session session-a')}`);
        expect(a.sessionId).toBeDefined();
        expect(a.entities.find((e) => e.id === a.sessionId)).toMatchObject({ baseType: 'session', type: 'Session', name: 'Session A' });
        expect(a.entities.find((e) => e.id === a.repositoryId)).toMatchObject({
            baseType: 'repository',
            type: 'Repository',
            name: 'happy',
        });
        expect(a.entities.find((e) => e.id === a.worktreeId)).toMatchObject({ baseType: 'worktree', type: 'Worktree', name: 'main' });

        expect(a.relations).toEqual(expect.arrayContaining([
            { subjectId: a.sessionId, predicateId: 'core:repository', predicateName: 'core/repository', value: { kind: 'entity', entityId: a.repositoryId } },
            { subjectId: a.sessionId, predicateId: 'core:owner', predicateName: 'core/owner', value: { kind: 'entity', entityId: a.userId } },
            { subjectId: a.sessionId, predicateId: 'core:computer', predicateName: 'core/computer', value: { kind: 'entity', entityId: a.computerId } },
            { subjectId: a.worktreeId, predicateId: 'core:repository', predicateName: 'core/repository', value: { kind: 'entity', entityId: a.repositoryId } },
        ]));
    });

    it('shares the repository but separates worktrees and branches', () => {
        const main = resolveMemoryScope(baseInput({ sessionKey: 'a' }));
        const otherWorktree = resolveMemoryScope(baseInput({
            sessionKey: 'b',
            workspacePath: '/repos/happy-wt',
            gitRoot: '/repos/happy-wt',
            isWorktree: true,
            branchName: 'feature/memory',
        }));
        const otherBranch = resolveMemoryScope(baseInput({
            sessionKey: 'c',
            branchName: 'dev',
        }));

        expect(otherWorktree.repositoryId).toBe(main.repositoryId);
        expect(otherWorktree.worktreeId).not.toBe(main.worktreeId);
        expect(otherBranch.repositoryId).toBe(main.repositoryId);
        expect(otherBranch.worktreeId).not.toBe(main.worktreeId);
        expect(otherBranch.worktreeId).not.toBe(otherWorktree.worktreeId);
    });

    it('keeps different repositories isolated', () => {
        const happy = resolveMemoryScope(baseInput({ sessionKey: 'a' }));
        const billing = resolveMemoryScope(baseInput({
            sessionKey: 'b',
            workspacePath: '/repos/billing',
            gitRoot: '/repos/billing',
            gitRemote: 'https://github.com/acme-dev/billing-service.git',
            projectName: 'billing-service',
        }));

        expect(billing.repositoryId).not.toBe(happy.repositoryId);
        expect(billing.worktreeId).not.toBe(happy.worktreeId);
        // User and computer anchors can still be shared; repository/worktree/session anchors are not.
        expect(billing.userId).toBe(happy.userId);
        expect(billing.computerId).toBe(happy.computerId);
    });

    it('normalizes Git remotes across scp and https forms', () => {
        expect(normalizeGitRemote('git@github.com:gnap/happy.git')).toBe('github.com/gnap/happy');
        expect(normalizeGitRemote('https://user:pass@github.com/gnap/happy.git/')).toBe('github.com/gnap/happy');
        expect(normalizeGitRemote('ssh://git@github.com/gnap/happy')).toBe('github.com/gnap/happy');

        expect(normalizeGitRemote('git@ssh.bitbucket.org:gnap/mymemory.git')).toBe('bitbucket.org/gnap/mymemory');
        expect(normalizeGitRemote('ssh://git@ssh.bitbucket.org:22/gnap/mymemory.git')).toBe('bitbucket.org/gnap/mymemory');
        expect(normalizeGitRemote('git@ssh.github.com:gnap/happy.git')).toBe('github.com/gnap/happy');
        const scp = resolveMemoryScope(baseInput({ sessionKey: 'a', gitRemote: 'git@github.com:gnap/happy.git' }));
        const https = resolveMemoryScope(baseInput({ sessionKey: 'b', gitRemote: 'https://github.com/gnap/happy.git' }));
        expect(scp.repositoryIdentity).toEqual({ key: 'remote:github.com/gnap/happy', source: 'git-remote' });
        expect(https.repositoryId).toBe(scp.repositoryId);
    });

    it('prefers stable project ids over remote and path identities', () => {
        const one = resolveMemoryScope(baseInput({
            sessionKey: 'a',
            projectId: 'project-42',
            workspacePath: '/machine-one/checkout',
            gitRoot: '/machine-one/checkout',
            gitRemote: 'git@github.com:gnap/happy.git',
        }));
        const two = resolveMemoryScope(baseInput({
            sessionKey: 'b',
            projectId: 'project-42',
            workspacePath: '/machine-two/other',
            gitRoot: '/machine-two/other',
            gitRemote: 'git@github.com:gnap/renamed.git',
        }));
        expect(one.repositoryIdentity).toEqual({ key: 'project:project-42', source: 'project-id' });
        expect(two.repositoryId).toBe(one.repositoryId);
        // A stable repository identity normalizes the same branch across different checkout paths.
        expect(two.worktreeId).toBe(one.worktreeId);
    });

    it('normalizes the same branch across machine checkout paths only for stable repository identities', () => {
        const localRemote = resolveMemoryScope(baseInput({
            sessionKey: 'a',
            workspacePath: '/machine-one/checkout',
            gitRoot: '/machine-one/checkout',
            branchName: 'main',
        }));
        const otherMachine = resolveMemoryScope(baseInput({
            sessionKey: 'b',
            workspacePath: '/machine-two/other',
            gitRoot: '/machine-two/other',
            branchName: 'main',
        }));
        expect(otherMachine.repositoryId).toBe(localRemote.repositoryId);
        expect(otherMachine.worktreeId).toBe(localRemote.worktreeId);

        const noRemoteOne = resolveMemoryScope(baseInput({
            sessionKey: 'c',
            gitRemote: undefined,
            workspacePath: '/machine-one/checkout',
            gitRoot: '/machine-one/checkout',
            branchName: 'main',
        }));
        const noRemoteTwo = resolveMemoryScope(baseInput({
            sessionKey: 'd',
            gitRemote: undefined,
            workspacePath: '/machine-two/other',
            gitRoot: '/machine-two/other',
            branchName: 'main',
        }));
        expect(noRemoteTwo.worktreeId).not.toBe(noRemoteOne.worktreeId);
    });

    it('falls back to canonical workspace paths for non-git projects', () => {
        const one = resolveMemoryScope(baseInput({
            sessionKey: 'a',
            gitRemote: undefined,
            gitRoot: undefined,
            workspacePath: '/tmp/happy-project/',
        }));
        expect(one.repositoryIdentity).toEqual({
            key: 'workspace:/tmp/happy-project',
            source: 'workspace-path',
        });
        const two = resolveMemoryScope(baseInput({
            sessionKey: 'b',
            gitRemote: undefined,
            gitRoot: undefined,
            workspacePath: '/tmp/other-project',
        }));
        expect(two.repositoryId).not.toBe(one.repositoryId);
    });

    it('normalizes symlinked checkout paths with realpath', () => {
        const root = mkdtempSync(join(tmpdir(), 'happy-memory-scope-'));
        const real = join(root, 'real-repo');
        const link = join(root, 'link-repo');
        mkdirSync(real);
        symlinkSync(real, link);
        const one = resolveMemoryScope({ sessionKey: 'a', workspacePath: link, branchName: 'main', resolvePath: undefined });
        const two = resolveMemoryScope({ sessionKey: 'b', workspacePath: real, branchName: 'main' });
        expect(one.repositoryId).toBe(two.repositoryId);
        expect(one.worktreeId).toBe(two.worktreeId);
    });

    it('links a child session to its parent session and materializes it', () => {
        const scope = resolveMemoryScope(baseInput({ sessionKey: 'child', parentSessionKey: 'parent' }));
        const parentId = `session:${opaqueId('session parent')}`;
        expect(scope.entities.some((entity) => entity.id === parentId && entity.type === 'Session')).toBe(true);
        expect(scope.relations).toContainEqual({
            subjectId: scope.sessionId,
            predicateId: 'core:parent',
            predicateName: 'core/parent',
            value: { kind: 'entity', entityId: parentId },
        });
    });

    it('orders scopes nearest-first and exposes ranks', () => {
        const scope = resolveMemoryScope(baseInput({ sessionKey: 'a' }));
        expect(scope.scopes.map((entry) => entry.level)).toEqual([
            'session',
            'worktree',
            'repository',
            'user',
            'computer',
            'global',
        ]);
        expect(memoryScopeRank(scope, scope.sessionId)).toBe(0);
        expect(memoryScopeRank(scope, scope.worktreeId)).toBe(1);
        expect(memoryScopeRank(scope, scope.repositoryId)).toBe(2);
        expect(memoryScopeRank(scope, 'global')).toBe(4);
        expect(memoryScopeRank(scope, 'repository:not-mine')).toBe(Number.POSITIVE_INFINITY);
        expect(defaultAssertionScope(scope)).toBe(scope.sessionId);
    });
});

describe('scoped memory retrieval (V8)', () => {
    function storeWithScope(scopeInput: MemoryScopeInput = baseInput({ sessionKey: 'a' })) {
        const store = new MemoryStore({ now: () => 5_000 });
        const scope = resolveMemoryScope(scopeInput);
        materializeMemoryScope(scope, store);
        const statePredicate = store.definePredicate({
            name: 'eng/state',
            valueType: 'text',
            cardinality: 'one',
            description: 'State',
            source: SYSTEM_SOURCE,
        });
        const valuesFor = (selection: ReturnType<typeof selectScopedAssertions>, predicateId: string) =>
            selection.assertions
                .filter((assertion) => assertion.predicateId === predicateId)
                .map((assertion) => assertion.value)
                .sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
        return { store, scope, statePredicate, valuesFor };
    }

    it('shares facts by repository/worktree and never leaks another repository', () => {
        const { store, scope: a, statePredicate, valuesFor } = storeWithScope(baseInput({ sessionKey: 'a' }));
        const b = resolveMemoryScope(baseInput({ sessionKey: 'b' }));
        const otherWorktree = resolveMemoryScope(baseInput({
            sessionKey: 'c',
            workspacePath: '/repos/happy-wt',
            gitRoot: '/repos/happy-wt',
            isWorktree: true,
            branchName: 'feature',
        }));
        const otherRepo = resolveMemoryScope(baseInput({
            sessionKey: 'd',
            workspacePath: '/repos/other',
            gitRoot: '/repos/other',
            gitRemote: 'git@github.com:gnap/other.git',
        }));
        const subject = a.repositoryId!;
        store.assert({
            subjectId: subject,
            predicateName: 'eng/state',
            value: { kind: 'text', text: 'repo-state' },
            source: SYSTEM_SOURCE,
            scope: a.repositoryId,
            at: 1,
        });
        store.assert({
            subjectId: subject,
            predicateName: 'eng/state',
            value: { kind: 'text', text: 'worktree-state' },
            source: SYSTEM_SOURCE,
            scope: a.worktreeId,
            at: 2,
        });
        store.assert({
            subjectId: subject,
            predicateName: 'core/note',
            value: { kind: 'text', text: 'global note' },
            source: SYSTEM_SOURCE,
            scope: 'global',
            at: 3,
        });

        const forA = selectScopedAssertions(store.getState(), a);
        expect(valuesFor(forA, statePredicate.id)).toEqual([
            { kind: 'text', text: 'worktree-state' },
        ]);
        expect(valuesFor(forA, 'core:note')).toEqual([{ kind: 'text', text: 'global note' }]);
        expect(forA.suppressed).toEqual([
            expect.objectContaining({ reason: 'scope-precedence', winnerId: expect.any(String) }),
        ]);

        const forB = selectScopedAssertions(store.getState(), b);
        expect(valuesFor(forB, statePredicate.id)).toEqual([{ kind: 'text', text: 'worktree-state' }]);

        const forOtherWorktree = selectScopedAssertions(store.getState(), otherWorktree);
        expect(valuesFor(forOtherWorktree, statePredicate.id)).toEqual([{ kind: 'text', text: 'repo-state' }]);
        expect(valuesFor(forOtherWorktree, 'core:note')).toEqual([{ kind: 'text', text: 'global note' }]);

        const forOtherRepo = selectScopedAssertions(store.getState(), otherRepo);
        expect(valuesFor(forOtherRepo, statePredicate.id)).toEqual([]);
        expect(valuesFor(forOtherRepo, 'core:note')).toEqual([{ kind: 'text', text: 'global note' }]);
    });

    it('keeps session facts private and resolves same-scope conflicts by assertion time', () => {
        const { store, scope: a, statePredicate, valuesFor } = storeWithScope(baseInput({ sessionKey: 'a' }));
        const b = resolveMemoryScope(baseInput({ sessionKey: 'b' }));
        const subject = a.repositoryId!;
        store.assert({
            subjectId: subject,
            predicateName: 'eng/state',
            value: { kind: 'text', text: 'session-only' },
            source: SYSTEM_SOURCE,
            scope: a.sessionId,
            at: 1,
        });
        expect(valuesFor(selectScopedAssertions(store.getState(), a), statePredicate.id)).toEqual([
            { kind: 'text', text: 'session-only' },
        ]);
        expect(valuesFor(selectScopedAssertions(store.getState(), b), statePredicate.id)).toEqual([]);

        store.assert({
            subjectId: subject,
            predicateName: 'eng/state',
            value: { kind: 'text', text: 'old-repo' },
            source: SYSTEM_SOURCE,
            scope: a.repositoryId,
            at: 2,
        });
        store.assert({
            subjectId: subject,
            predicateName: 'eng/state',
            value: { kind: 'text', text: 'new-repo' },
            source: SYSTEM_SOURCE,
            scope: a.repositoryId,
            at: 3,
        });
        const forB = selectScopedAssertions(store.getState(), b);
        expect(valuesFor(forB, statePredicate.id)).toEqual([{ kind: 'text', text: 'new-repo' }]);
        // A same-scope newer value retracts the previous one at write time; the retracted fact
        // remains in history rather than surfacing as a live conflict.
        expect(forB.suppressed).toEqual([]);
        expect(store.getState().assertions.filter((assertion) => assertion.value.kind === 'text' && assertion.value.text === 'old-repo')[0]?.retractedAt).toBe(3);
    });

    it('excludes retracted and disabled facts by default', () => {
        const { store, scope } = storeWithScope(baseInput({ sessionKey: 'a' }));
        const entity = store.createEntity({
            key: 'note-entity',
            type: 'Note',
            name: 'Hidden',
            originSessionId: scope.sessionId!,
            source: { kind: 'agent', id: 'agent-1' },
        });
        const retained = store.assert({
            subjectId: entity,
            predicateName: 'core/note',
            value: { kind: 'text', text: 'keep' },
            source: { kind: 'agent', id: 'agent-1' },
            scope: scope.worktreeId,
            at: 1,
        });
        const retracted = store.assert({
            subjectId: entity,
            predicateName: 'core/note',
            value: { kind: 'text', text: 'gone' },
            source: { kind: 'agent', id: 'agent-1' },
            scope: scope.worktreeId,
            at: 2,
        });
        store.retract(retracted.id, 3);
        expect(selectScopedAssertions(store.getState(), scope).assertions.map((a) => a.id)).toContain(retained.id);
        expect(selectScopedAssertions(store.getState(), scope).assertions.map((a) => a.id)).not.toContain(retracted.id);

        store.disableEntity(entity, 4);
        expect(selectScopedAssertions(store.getState(), scope).assertions.map((a) => a.id)).not.toContain(retained.id);
        expect(selectScopedAssertions(store.getState(), scope, { includeDisabled: true }).assertions.map((a) => a.id)).toContain(retained.id);
    });

    it('materializes scope anchors idempotently', () => {
        const { store, scope } = storeWithScope(baseInput({ sessionKey: 'a' }));
        const before = store.revision;
        materializeMemoryScope(scope, store);
        expect(store.revision).toBe(before);
        expect(store.getState().entities.has(scope.sessionId!)).toBe(true);
        expect(store.getState().entities.has(scope.repositoryId!)).toBe(true);
        expect(store.getState().entities.has(scope.worktreeId!)).toBe(true);
    });
});
