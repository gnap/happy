import { afterEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { MemoryService } from '@/memory/service';
import { resolveMemoryScope } from '@/memory/scope';

const tempDirs: string[] = [];
const cliPath = fileURLToPath(new URL('../../dist/index.mjs', import.meta.url));

function makeHome(): string {
    const home = mkdtempSync(join(tmpdir(), 'happy-memory-cli-'));
    tempDirs.push(home);
    return home;
}

function runCli(home: string, args: string[]) {
    const { DANGEROUSLY_LOG_TO_SERVER_FOR_AI_AUTO_DEBUGGING: _remoteLog, ...env } = process.env;
    return spawnSync(process.execPath, [cliPath, ...args], {
        encoding: 'utf8',
        env: { ...env, HAPPY_HOME_DIR: home },
    });
}

afterEach(() => {
    while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

describe('happy memory CLI (offline read/debug path)', () => {
    it('reads the local memory.git repository without a daemon', () => {
        const home = makeHome();
        const service = MemoryService.open({ repoPath: join(home, 'memory.git'), now: () => 5_000 });
        const scope = resolveMemoryScope({
            sessionKey: 'cli-session',
            workspacePath: '/repos/happy',
            gitRoot: '/repos/happy',
            gitRemote: 'git@github.com:gnap/happy.git',
            branchName: 'main',
            projectName: 'happy',
            computerId: 'machine-1',
        });
        service.prepareScope(scope);
        service.remember(scope, {
            subjectId: scope.repositoryId!,
            predicateName: 'core/note',
            value: { kind: 'text', text: 'cli debug fact' },
            source: { kind: 'user', id: 'happy-cli' },
            evidence: 'test',
            scope: scope.repositoryId,
            at: 5_100,
        });
        service.flush();

        const status = runCli(home, ['memory', 'status', '--json']);
        expect(status.status).toBe(0);
        const statusBody = JSON.parse(status.stdout);
        expect(statusBody).toMatchObject({
            mode: 'offline',
            revision: service.revision,
            pendingFlush: false,
        });

        const graph = runCli(home, ['memory', 'graph', '--json']);
        expect(graph.status).toBe(0);
        expect(JSON.parse(graph.stdout).assertions.some((a: any) => a.value === 'cli debug fact')).toBe(true);

        const entity = runCli(home, ['memory', 'entity', scope.repositoryId!]);
        expect(entity.status).toBe(0);
        expect(JSON.parse(entity.stdout).assertions.some((a: any) => a.value === 'cli debug fact')).toBe(true);

        const journal = runCli(home, ['memory', 'journal', '--json']);
        expect(journal.status).toBe(0);
        expect(JSON.parse(journal.stdout).some((entry: any) =>
            entry.op === 'assert' && entry.value?.text === 'cli debug fact')).toBe(true);

        const verify = runCli(home, ['memory', 'verify', '--json']);
        expect(verify.status).toBe(0);
        expect(JSON.parse(verify.stdout)).toMatchObject({ ok: true, revision: service.revision, snapshotMatches: true });

        const scopeOut = runCli(home, ['memory', 'scope', '--cwd', join(home, 'no-such-project'), '--session', 'cli-session', '--remote', 'git@github.com:gnap/happy.git', '--json']);
        expect(scopeOut.status).toBe(0);
        expect(JSON.parse(scopeOut.stdout)).toMatchObject({
            sessionId: expect.stringContaining('session:'),
            repositoryId: scope.repositoryId,
        });

        const remoteSet = runCli(home, ['memory', 'remote', 'set', 'git@ssh.bitbucket.org:gnap/mymemory.git', '--branch', 'main', '--json']);
        expect(remoteSet.status).toBe(0);
        expect(JSON.parse(remoteSet.stdout)).toMatchObject({
            ok: true,
            name: 'origin',
            url: 'git@ssh.bitbucket.org:gnap/mymemory.git',
            branch: 'main',
        });
        const remoteShow = runCli(home, ['memory', 'remote', '--json']);
        expect(remoteShow.status).toBe(0);
        expect(JSON.parse(remoteShow.stdout)).toMatchObject({
            ok: true,
            configured: true,
            url: 'git@ssh.bitbucket.org:gnap/mymemory.git',
            branch: 'main',
        });
        const remoteUnset = runCli(home, ['memory', 'remote', 'unset', '--json']);
        expect(remoteUnset.status).toBe(0);
        const remoteAfter = runCli(home, ['memory', 'remote', '--json']);
        expect(JSON.parse(remoteAfter.stdout)).toMatchObject({ ok: true, configured: false });
    });
});
