import { describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { GitMemoryJournal, DEFAULT_MEMORY_REF } from './gitJournal';
import { MemoryService } from './service';
import { startMemoryServiceServer } from './serviceServer';
import { callMemoryService } from './serviceClient';
import type { MemoryScopeInput } from './scope';
import type { MemoryJournalEntry } from './journal';

function git(cwd: string, args: string[]): string {
    const env = {
        ...process.env,
        GIT_AUTHOR_NAME: 'Memory Test',
        GIT_AUTHOR_EMAIL: 'memory-test@example.com',
        GIT_COMMITTER_NAME: 'Memory Test',
        GIT_COMMITTER_EMAIL: 'memory-test@example.com',
    };
    const result = spawnSync('git', ['-C', cwd, ...args], { encoding: 'utf8', env });
    if (result.status !== 0) {
        throw new Error(`git ${args.join(' ')} failed: ${result.stderr || result.stdout}`);
    }
    return result.stdout;
}

function makeRemote(root: string, seed: boolean): string {
    const remote = join(root, 'remote.git');
    git(root, ['init', '--bare', '-q', remote]);
    git(remote, ['symbolic-ref', 'HEAD', 'refs/heads/main']);
    if (seed) {
        const seedRepo = join(root, 'seed');
        git(root, ['init', '-q', '-b', 'main', seedRepo]);
        writeFileSync(join(seedRepo, '.gitignore'), 'node_modules/\n');
        git(seedRepo, ['add', '.gitignore']);
        git(seedRepo, ['commit', '-q', '-m', 'Initial commit']);
        git(seedRepo, ['push', '-q', remote, 'main:refs/heads/main']);
    }
    return remote;
}

function makeMemoryRepo(root: string, name: string, remote: string): string {
    const repo = join(root, `${name}.git`);
    new GitMemoryJournal({ repoPath: repo }).ensureRepository();
    git(repo, ['remote', 'add', 'origin', remote]);
    return repo;
}

const sessionInput = (sessionKey: string): MemoryScopeInput => ({
    sessionKey,
    sessionName: sessionKey,
    workspacePath: '/repos/happy',
    gitRoot: '/repos/happy',
    gitRemote: 'git@github.com:gnap/happy.git',
    branchName: 'main',
    projectName: 'happy',
    computerId: 'machine-1',
    computerName: 'mac-mini',
});

const remoteOptions = { name: 'origin', branch: 'main' };

function assertionTexts(entries: readonly MemoryJournalEntry[]): string[] {
    const values: string[] = [];
    for (const entry of entries) {
        if (entry.op === 'assert' && entry.value.kind === 'text') values.push(entry.value.text);
    }
    return values;
}

describe('memory remote sync', () => {
    it('syncs facts between two repositories and preserves remote template files', async () => {
        const root = mkdtempSync(join(tmpdir(), 'happy-memory-remote-'));
        const remote = makeRemote(root, true);
        const repoA = makeMemoryRepo(root, 'a', remote);
        const repoB = makeMemoryRepo(root, 'b', remote);

        const serviceA = MemoryService.open({ repoPath: repoA, remote: remoteOptions });
        const firstSync = await serviceA.syncRemote();
        expect(firstSync.synced).toBe(true);
        expect(firstSync.remoteHead).toBeTruthy();
        expect(serviceA.remoteStatus()).toMatchObject({
            name: 'origin',
            branch: 'main',
            configured: true,
        });

        const scopeA = serviceA.prepareScope(sessionInput('session-a'));
        serviceA.remember(scopeA, {
            subjectId: scopeA.repositoryId!,
            predicateName: 'core/note',
            value: { kind: 'text', text: 'fact from A' },
            source: { kind: 'agent', id: scopeA.sessionId! },
            evidence: 'A wrote this',
            scope: scopeA.repositoryId,
        });
        const pushedA = await serviceA.syncRemote();
        expect(pushedA.pushed).toBe(true);
        expect(serviceA.lastSyncErrorMessage).toBeNull();

        const remoteHead = git(remote, ['rev-parse', 'refs/heads/main']).trim();
        const remoteFiles = git(remote, ['ls-tree', '-r', '--name-only', remoteHead]).trim().split('\n');
        expect(remoteFiles).toEqual(expect.arrayContaining(['.gitignore', 'journal.jsonl', 'snapshot.json']));
        const remoteJournal = git(remote, ['show', `${remoteHead}:journal.jsonl`]);
        expect(remoteJournal).toContain('fact from A');

        // A second local commit keeps non-memory files from its parent tree.
        serviceA.remember(scopeA, {
            subjectId: scopeA.repositoryId!,
            predicateName: 'core/note',
            value: { kind: 'text', text: 'second fact from A' },
            source: { kind: 'agent', id: scopeA.sessionId! },
            evidence: 'A wrote this too',
            scope: scopeA.repositoryId,
        });
        await serviceA.syncRemote();
        const afterSecond = git(remote, ['rev-parse', 'refs/heads/main']).trim();
        expect(git(remote, ['ls-tree', '-r', '--name-only', afterSecond])).toContain('.gitignore');

        const serviceB = MemoryService.open({ repoPath: repoB, remote: remoteOptions });
        const pulledB = await serviceB.syncRemote();
        expect(pulledB.pulled).toBe(true);
        const valuesB = serviceB.repository.getState().assertions
            .filter((assertion) => assertion.retractedAt === null)
            .map((assertion) => assertion.value.kind === 'text' ? assertion.value.text : '');
        expect(valuesB).toEqual(expect.arrayContaining(['fact from A', 'second fact from A']));

        const scopeB = serviceB.prepareScope(sessionInput('session-b'));
        serviceB.remember(scopeB, {
            subjectId: scopeB.repositoryId!,
            predicateName: 'core/note',
            value: { kind: 'text', text: 'fact from B' },
            source: { kind: 'agent', id: scopeB.sessionId! },
            evidence: 'B wrote this',
            scope: scopeB.repositoryId,
        });
        const pushedB = await serviceB.syncRemote();
        expect(pushedB.pushed).toBe(true);

        const pulledA = await serviceA.syncRemote();
        expect(pulledA.pulled).toBe(true);
        const valuesA = serviceA.repository.getState().assertions
            .filter((assertion) => assertion.retractedAt === null)
            .map((assertion) => assertion.value.kind === 'text' ? assertion.value.text : '');
        expect(valuesA).toEqual(expect.arrayContaining(['fact from A', 'second fact from A', 'fact from B']));
        expect(assertionTexts(serviceA.repository.journalEntries())).toContain('fact from B');
    });

    it('merges diverged local and remote histories with a merge commit', async () => {
        const root = mkdtempSync(join(tmpdir(), 'happy-memory-remote-'));
        const remote = makeRemote(root, false);
        const repoA = makeMemoryRepo(root, 'a', remote);
        const repoB = makeMemoryRepo(root, 'b', remote);
        const serviceA = MemoryService.open({ repoPath: repoA, remote: remoteOptions });
        const serviceB = MemoryService.open({ repoPath: repoB, remote: remoteOptions });
        await serviceA.syncRemote();
        await serviceB.syncRemote();

        const scopeA = serviceA.prepareScope(sessionInput('session-a'));
        serviceA.remember(scopeA, {
            subjectId: scopeA.repositoryId!,
            predicateName: 'core/note',
            value: { kind: 'text', text: 'base from A' },
            source: { kind: 'agent', id: scopeA.sessionId! },
            scope: scopeA.repositoryId,
        });
        await serviceA.syncRemote();
        await serviceB.syncRemote();

        // B writes locally without pushing, while A moves the remote head.
        const scopeB = serviceB.prepareScope(sessionInput('session-b'));
        serviceB.remember(scopeB, {
            subjectId: scopeB.repositoryId!,
            predicateName: 'core/note',
            value: { kind: 'text', text: 'diverged from B' },
            source: { kind: 'agent', id: scopeB.sessionId! },
            scope: scopeB.repositoryId,
        });
        serviceA.remember(scopeA, {
            subjectId: scopeA.repositoryId!,
            predicateName: 'core/note',
            value: { kind: 'text', text: 'diverged from A' },
            source: { kind: 'agent', id: scopeA.sessionId! },
            scope: scopeA.repositoryId,
        });
        await serviceA.syncRemote();

        const merged = await serviceB.syncRemote();
        expect(merged.pushed).toBe(true);
        expect(merged.pulled).toBe(true);
        const texts = assertionTexts(serviceB.repository.journalEntries());
        expect(texts).toEqual(expect.arrayContaining(['base from A', 'diverged from A', 'diverged from B']));

        const remoteHead = git(remote, ['rev-parse', 'refs/heads/main']).trim();
        const parents = git(remote, ['rev-list', '--parents', '-n', '1', remoteHead]).trim().split(' ').slice(1);
        expect(parents).toHaveLength(2);

        await serviceA.syncRemote();
        const textsA = assertionTexts(serviceA.repository.journalEntries());
        expect(textsA).toEqual(expect.arrayContaining(['diverged from A', 'diverged from B']));
    });

    it('pushes shortly after a socket write without waiting for the periodic timer', async () => {
        const root = mkdtempSync(join(tmpdir(), 'happy-memory-remote-'));
        const remote = makeRemote(root, true);
        const repo = makeMemoryRepo(root, 'auto', remote);
        const service = MemoryService.open({ repoPath: repo, remote: remoteOptions });
        const scope = service.prepareScope(sessionInput('session-auto'));
        const socketPath = join(root, 'memory.sock');
        const server = await startMemoryServiceServer(service, { socketPath, syncIntervalMs: 30_000 });
        try {
            const reply = await callMemoryService({
                type: 'request',
                scope: sessionInput('session-auto'),
                request: {
                    op: 'remember',
                    subjectId: scope.repositoryId!,
                    predicateName: 'core/note',
                    value: { kind: 'text', text: 'auto pushed fact' },
                    evidence: 'auto sync test',
                    scope: scope.repositoryId,
                },
            }, 5_000, socketPath);
            expect(reply?.ok).toBe(true);
            const deadline = Date.now() + 5_000;
            let found = false;
            while (Date.now() < deadline) {
                const head = spawnSync('git', ['-C', remote, 'rev-parse', '--verify', '--quiet', 'refs/heads/main'], { encoding: 'utf8' }).stdout.trim();
                if (head) {
                    const show = spawnSync('git', ['-C', remote, 'show', `${head}:journal.jsonl`], { encoding: 'utf8' });
                    if (show.status === 0 && show.stdout.includes('auto pushed fact')) {
                        found = true;
                        break;
                    }
                }
                await new Promise((resolve) => setTimeout(resolve, 100));
            }
            expect(found).toBe(true);
        } finally {
            await server.close();
        }
    });

    it('configures the remote through the memory service setRemote RPC', async () => {
        const root = mkdtempSync(join(tmpdir(), 'happy-memory-remote-'));
        const remote = makeRemote(root, true);
        const repo = join(root, 'configured.git');
        new GitMemoryJournal({ repoPath: repo }).ensureRepository();
        const service = MemoryService.open({ repoPath: repo, remote: { name: 'origin' } });
        const scope = service.prepareScope(sessionInput('session-configured'));
        service.remember(scope, {
            subjectId: scope.repositoryId!,
            predicateName: 'core/note',
            value: { kind: 'text', text: 'configured through socket' },
            source: { kind: 'agent', id: scope.sessionId! },
            scope: scope.repositoryId,
        });
        const socketPath = join(root, 'memory.sock');
        const server = await startMemoryServiceServer(service, { socketPath, syncIntervalMs: 0 });
        try {
            const reply = await callMemoryService({
                type: 'setRemote',
                url: remote,
            }, 5_000, socketPath);
            expect(reply?.ok).toBe(true);
            expect(reply?.pushed).toBe(true);
            expect(git(repo, ['remote', 'get-url', 'origin']).trim()).toBe(remote);
            const remoteHead = git(remote, ['rev-parse', 'refs/heads/main']).trim();
            expect(git(remote, ['show', `${remoteHead}:journal.jsonl`])).toContain('configured through socket');
            expect(service.remoteStatus()).toMatchObject({
                configured: true,
                url: remote,
                branch: 'main',
            });

            const cleared = await callMemoryService({ type: 'setRemote', url: null }, 5_000, socketPath);
            expect(cleared?.ok).toBe(true);
            expect(service.remoteStatus()).toMatchObject({ configured: false });
        } finally {
            await server.close();
        }
    });

    it('keeps local writes while the remote is unreachable and syncs once restored', async () => {
        const root = mkdtempSync(join(tmpdir(), 'happy-memory-remote-'));
        const missingRemote = join(root, 'missing.git');
        const repo = makeMemoryRepo(root, 'offline', missingRemote);
        const service = MemoryService.open({ repoPath: repo, remote: remoteOptions });
        const scope = service.prepareScope(sessionInput('session-offline'));
        service.remember(scope, {
            subjectId: scope.repositoryId!,
            predicateName: 'core/note',
            value: { kind: 'text', text: 'written offline' },
            source: { kind: 'agent', id: scope.sessionId! },
            scope: scope.repositoryId,
        });

        await expect(service.syncRemote()).rejects.toThrow();
        expect(service.lastSyncErrorMessage).toBeTruthy();
        expect(assertionTexts(service.repository.journalEntries())).toContain('written offline');
        expect(existsSync(join(repo, 'journal.jsonl'))).toBe(false);

        const remote = makeRemote(root, false);
        git(repo, ['remote', 'set-url', 'origin', remote]);
        const recovered = await service.syncRemote();
        expect(recovered.pushed).toBe(true);
        const remoteHead = git(remote, ['rev-parse', 'refs/heads/main']).trim();
        expect(git(remote, ['show', `${remoteHead}:journal.jsonl`])).toContain('written offline');
        expect(git(repo, ['rev-parse', 'refs/happy/global']).trim()).toBe(remoteHead);
    });
});
