import { describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createServer as createHttpServer } from 'node:http';
import { connect, createServer } from 'node:net';
import { fileURLToPath } from 'node:url';
import { callMemoryService } from '@/memory/serviceClient';
import { sendServicesControl } from '@/services/controlClient';
import type { HappyServicesState } from './types';

const cliPath = fileURLToPath(new URL('../../dist/index.mjs', import.meta.url));

function isPidAlive(pid: number): boolean {
    try { process.kill(pid, 0); return true; } catch { return false; }
}

async function waitForFile(path: string, timeoutMs = 8_000): Promise<string> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        try {
            // eslint-disable-next-line @typescript-eslint/no-require-imports
            const foo = await import('node:fs');
            if (foo.existsSync(path)) return foo.readFileSync(path, 'utf8');
        } catch {
            // retry
        }
        await new Promise((resolve) => setTimeout(resolve, 50));
    }
    throw new Error(`timed out waiting for ${path}`);
}

describe('merged local services process', () => {
    async function freePort(): Promise<number> {
        return await new Promise((resolve, reject) => {
            const server = createServer();
            server.once('error', reject);
            server.listen(0, '127.0.0.1', () => {
                const address = server.address() as { port: number };
                server.close(() => resolve(address.port));
            });
        });
    }

    async function canConnect(port: number): Promise<boolean> {
        return await new Promise((resolve) => {
            const socket = connect(port, '127.0.0.1');
            const done = (value: boolean) => {
                socket.destroy();
                resolve(value);
            };
            socket.once('connect', () => done(true));
            socket.once('error', () => done(false));
            setTimeout(() => done(false), 1_000);
        });
    }

    it('starts bridge + memory in one process, writes state and exits cleanly', async () => {
        const home = mkdtempSync(join(tmpdir(), 'happy-services-start-'));
        const { DANGEROUSLY_LOG_TO_SERVER_FOR_AI_AUTO_DEBUGGING: _remote, ...env } = process.env;
        const child = spawn(process.execPath, [cliPath, 'services', 'serve'], {
            env: { ...env, HAPPY_HOME_DIR: home },
            stdio: 'ignore',
        });
        try {
            const statePath = join(home, 'services', 'state.json');
            const raw = await waitForFile(statePath);
            const state = JSON.parse(raw) as HappyServicesState;
            expect(state).toMatchObject({
                pid: child.pid,
                protocol: 1,
                modules: {
                    bridge: { protocol: 1 },
                    memory: { socketPath: join(home, 'memory.sock') },
                },
            });
            expect(state.modules.bridge?.port).toBeGreaterThan(0);
            expect(state.modules.proxy?.port).toBeGreaterThan(0);

            const proxyControlSocket = join(home, 'services', 'services.sock');
            const setRoute = await sendServicesControl({
                type: 'setProxyRoute',
                token: 'token-a',
                route: { viaRelay: false, label: 'test' },
            }, 2_000, proxyControlSocket);
            expect(setRoute).toEqual({ ok: true });
            const fetchedRoutes = await sendServicesControl({ type: 'getProxyRoutes' }, 2_000, proxyControlSocket);
            expect(fetchedRoutes).toMatchObject({
                ok: true,
                routes: { 'token-a': { viaRelay: false, label: 'test' } },
            });

            const status = await callMemoryService(
                { type: 'status' },
                2_000,
                join(home, 'memory.sock'),
            );
            expect(status).toMatchObject({ ok: true, revision: 0 });
            const bridgeStatus = await fetch(`http://127.0.0.1:${state.modules.bridge?.port}/health`);
            expect(bridgeStatus.status).toBe(200);

            const scopeOut = spawnSync(process.execPath, [cliPath, 'memory', 'scope', '--cwd', home, '--session', 'cli-service', '--remote', 'git@github.com:gnap/happy.git', '--json'], {
                encoding: 'utf8',
                env: { ...env, HAPPY_HOME_DIR: home },
            });
            expect(scopeOut.status).toBe(0);
            const repositoryId = JSON.parse(scopeOut.stdout).repositoryId as string;
            const remembered = spawnSync(process.execPath, [
                cliPath, 'memory', 'remember', repositoryId, 'core/note', 'service cli fact',
                '--cwd', home, '--session', 'cli-service', '--remote', 'git@github.com:gnap/happy.git', '--json',
            ], { encoding: 'utf8', env: { ...env, HAPPY_HOME_DIR: home } });
            expect(remembered.status).toBe(0);
            expect(JSON.parse(remembered.stdout)).toMatchObject({ ok: true });
            const cliStatus = spawnSync(process.execPath, [cliPath, 'memory', 'status', '--json'], {
                encoding: 'utf8',
                env: { ...env, HAPPY_HOME_DIR: home },
            });
            expect(cliStatus.status).toBe(0);
            expect(JSON.parse(cliStatus.stdout)).toMatchObject({ mode: 'services', pendingFlush: false });

            child.kill('SIGTERM');
            const exitCode = await new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
            expect(exitCode).toBe(0);
        } finally {
            if (child.exitCode === null) child.kill('SIGKILL');
            rmSync(home, { recursive: true, force: true });
        }
    }, 20_000);

    it('adds and removes named route listeners over the control socket', async () => {
        const home = mkdtempSync(join(tmpdir(), 'happy-services-routes-'));
        const { DANGEROUSLY_LOG_TO_SERVER_FOR_AI_AUTO_DEBUGGING: _remote, ...env } = process.env;
        const child = spawn(process.execPath, [cliPath, 'services', 'serve'], {
            env: { ...env, HAPPY_HOME_DIR: home },
            stdio: 'ignore',
        });
        try {
            const statePath = join(home, 'services', 'state.json');
            const controlSocket = join(home, 'services', 'services.sock');
            const state = JSON.parse(await waitForFile(statePath)) as HappyServicesState;
            expect(state.modules.proxy?.namedRoutes).toEqual([]);

            const routePort = await freePort();
            const applied = await sendServicesControl({
                type: 'replaceNamedRoutes',
                routes: [{ name: 'work', port: routePort }],
            }, 3_000, controlSocket);
            expect(applied).toEqual({ ok: true, namedRoutes: ['work'] });
            expect(await canConnect(routePort)).toBe(true);
            expect(JSON.parse(readFileSync(statePath, 'utf8')).modules.proxy.namedRoutes).toEqual(['work']);

            const cleared = await sendServicesControl({
                type: 'replaceNamedRoutes',
                routes: [],
            }, 3_000, controlSocket);
            expect(cleared).toEqual({ ok: true, namedRoutes: [] });
            expect(await canConnect(routePort)).toBe(false);

            child.kill('SIGTERM');
            const exitCode = await new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
            expect(exitCode).toBe(0);
        } finally {
            if (child.exitCode === null) child.kill('SIGKILL');
            rmSync(home, { recursive: true, force: true });
        }
    }, 20_000);

    it('starts, restarts and stops detached services in an isolated home', async () => {
        const home = mkdtempSync(join(tmpdir(), 'happy-services-cli-'));
        const { DANGEROUSLY_LOG_TO_SERVER_FOR_AI_AUTO_DEBUGGING: _remote, ...env } = process.env;
        const run = (...args: string[]) => spawnSync(process.execPath, [cliPath, 'services', ...args], {
            encoding: 'utf8',
            env: { ...env, HAPPY_HOME_DIR: home },
        });
        let pid: number | undefined;
        try {
            const started = run('start');
            expect(started.status).toBe(0);
            const statePath = join(home, 'services', 'state.json');
            const first = JSON.parse(await waitForFile(statePath)) as HappyServicesState;
            pid = first.pid;
            const memorySocket = join(home, 'memory.sock');
            const memoryScope = {
                sessionKey: 'service-restart-session',
                workspacePath: '/repos/happy',
                gitRoot: '/repos/happy',
                gitRemote: 'git@github.com:gnap/happy.git',
                branchName: 'main',
                projectName: 'happy',
                computerId: 'machine-1',
            };
            const statusBefore = await callMemoryService({ type: 'status', scope: memoryScope }, 2_000, memorySocket);
            expect(statusBefore).toMatchObject({ ok: true });
            const repositoryId = (statusBefore!.scope as Record<string, string>).repositoryId;
            const remembered = await callMemoryService({
                type: 'request',
                scope: memoryScope,
                source: { kind: 'user', id: 'test' },
                request: {
                    op: 'remember',
                    subjectId: repositoryId,
                    predicateName: 'core/note',
                    value: { kind: 'text', text: 'survives restart' },
                },
            }, 2_000, memorySocket);
            expect(remembered).toMatchObject({ ok: true });

            const restarted = run('restart');
            expect(restarted.status).toBe(0);
            const second = JSON.parse(await waitForFile(statePath)) as HappyServicesState;
            expect(second.pid).not.toBe(first.pid);
            expect(second.modules.proxy?.port).toBe(first.modules.proxy?.port);
            pid = second.pid;
            const contextAfter = await callMemoryService({
                type: 'request',
                scope: memoryScope,
                request: { op: 'context' },
            }, 2_000, memorySocket);
            expect(contextAfter).toMatchObject({ ok: true });
            expect((contextAfter!.facts as Array<{ value: string }>).map((fact) => fact.value)).toContain('survives restart');

            const stopped = run('stop');
            expect(stopped.status).toBe(0);
            expect(isPidAlive(second.pid)).toBe(false);
            pid = undefined;
        } finally {
            if (pid) {
                try { process.kill(pid, 'SIGKILL'); } catch { /* gone */ }
            }
            rmSync(home, { recursive: true, force: true });
        }
    }, 20_000);

    it('starts the machine SSH agent inside services and exposes a stable socket', async () => {
        const home = mkdtempSync(join(tmpdir(), 'happy-services-ssh-'));
        writeFileSync(join(home, 'access.key'), JSON.stringify({
            token: 'test-token',
            encryption: {
                publicKey: Buffer.alloc(32, 3).toString('base64'),
                machineKey: Buffer.alloc(32, 7).toString('base64'),
            },
        }), { mode: 0o600 });
        const { DANGEROUSLY_LOG_TO_SERVER_FOR_AI_AUTO_DEBUGGING: _remote, ...env } = process.env;
        const child = spawn(process.execPath, [cliPath, 'services', 'serve'], {
            env: { ...env, HAPPY_HOME_DIR: home },
            stdio: 'ignore',
        });
        try {
            const raw = await waitForFile(join(home, 'services', 'state.json'));
            const state = JSON.parse(raw) as HappyServicesState;
            expect(state.modules.sshAgent).toMatchObject({
                socketPath: join(home, 'ssh-agent.sock'),
                publicKeyPath: join(home, 'ssh-agent.pub'),
                fingerprint: expect.stringMatching(/^SHA256:/),
            });
            expect(existsSync(join(home, 'ssh-agent.sock'))).toBe(true);
            expect(readFileSync(join(home, 'ssh-agent.pub'), 'utf8')).toMatch(/^ssh-ed25519 /);
            child.kill('SIGTERM');
            await new Promise<void>((resolve) => child.once('exit', () => resolve()));
            expect(existsSync(join(home, 'ssh-agent.sock'))).toBe(false);
        } finally {
            if (child.exitCode === null) child.kill('SIGKILL');
            rmSync(home, { recursive: true, force: true });
        }
    }, 20_000);

    it('serves routed session HTTP proxy requests through the merged service', async () => {
        const home = mkdtempSync(join(tmpdir(), 'happy-services-proxy-'));
        const target = createHttpServer((_req, res) => {
            res.writeHead(200, { 'Content-Type': 'text/plain' });
            res.end('PROXY_OK');
        });
        await new Promise<void>((resolve) => target.listen(0, '127.0.0.1', resolve));
        const targetPort = (target.address() as { port: number }).port;
        const { DANGEROUSLY_LOG_TO_SERVER_FOR_AI_AUTO_DEBUGGING: _remote, ...env } = process.env;
        const child = spawn(process.execPath, [cliPath, 'services', 'serve'], {
            env: { ...env, HAPPY_HOME_DIR: home },
            stdio: 'ignore',
        });
        try {
            const state = JSON.parse(await waitForFile(join(home, 'services', 'state.json'))) as HappyServicesState;
            const proxyPort = state.modules.proxy?.port;
            expect(proxyPort).toBeGreaterThan(0);
            const socketPath = join(home, 'services', 'services.sock');
            expect(await sendServicesControl({
                type: 'setProxyRoute',
                token: 'token-proxy',
                route: { viaRelay: false, only: ['api.example'] },
            }, 2_000, socketPath)).toEqual({ ok: true });

            const rawResponse = await new Promise<string>((resolve, reject) => {
                const socket = connect(proxyPort!, '127.0.0.1');
                let data = '';
                socket.setEncoding('utf8');
                socket.on('connect', () => {
                    socket.write(
                        `GET http://127.0.0.1:${targetPort}/ HTTP/1.1\r\n`
                        + `Host: 127.0.0.1:${targetPort}\r\n`
                        + `Proxy-Authorization: Basic ${Buffer.from('token-proxy:').toString('base64')}\r\n`
                        + 'Connection: close\r\n\r\n',
                    );
                });
                socket.on('data', (chunk: string) => { data += chunk; });
                socket.on('end', () => resolve(data));
                socket.on('error', reject);
            });
            expect(rawResponse).toContain('200 OK');
            expect(rawResponse).toContain('PROXY_OK');

            child.kill('SIGTERM');
            await new Promise<void>((resolve) => child.once('exit', () => resolve()));
        } finally {
            if (child.exitCode === null) child.kill('SIGKILL');
            await new Promise<void>((resolve) => target.close(() => resolve()));
            rmSync(home, { recursive: true, force: true });
        }
    }, 20_000);

    it('runs the CLI proxy module in local services and applies projected auth files', async () => {
        const home = mkdtempSync(join(tmpdir(), 'happy-services-cliproxy-'));
        const { DANGEROUSLY_LOG_TO_SERVER_FOR_AI_AUTO_DEBUGGING: _remote, ...env } = process.env;
        const child = spawn(process.execPath, [cliPath, 'services', 'serve'], {
            env: { ...env, HAPPY_HOME_DIR: home },
            stdio: 'ignore',
        });
        try {
            const statePath = join(home, 'services', 'state.json');
            const controlSocket = join(home, 'services', 'services.sock');
            const state = JSON.parse(await waitForFile(statePath)) as HappyServicesState;
            expect(state.modules.cliProxy).toMatchObject({
                state: 'not-installed',
                enabled: false,
                baseUrl: 'http://127.0.0.1:8317',
                apiKeyCount: 0,
            });

            const created = await sendServicesControl({
                type: 'cliProxyCreateKey',
                label: 'CLI test',
            }, 5_000, controlSocket);
            expect(created).toMatchObject({
                ok: true,
                keyResult: {
                    success: true,
                    key: { label: 'CLI test' },
                    secret: expect.stringMatching(/^hpy_/),
                },
            });
            const secret = (created as { keyResult: { secret: string } }).keyResult.secret;
            expect(readFileSync(statePath, 'utf8')).not.toContain(secret);
            expect((JSON.parse(readFileSync(statePath, 'utf8')) as HappyServicesState).modules.cliProxy?.apiKeyCount).toBe(1);

            const status = await sendServicesControl({ type: 'cliProxyStatus' }, 5_000, controlSocket);
            expect(status).toMatchObject({
                ok: true,
                service: {
                    state: 'not-installed',
                    apiKeys: [{ label: 'CLI test' }],
                },
            });

            const fileName = `happy-codex-${'a'.repeat(24)}.json`;
            const content = JSON.stringify({
                type: 'codex',
                label: 'A',
                priority: 1,
                access_token: 'token-a',
                account_id: 'acct-a',
            }) + '\n';
            const applied = await sendServicesControl({
                type: 'replaceCliProxyCodexAuths',
                request: { files: [{ fileName, content }] },
            }, 5_000, controlSocket);
            expect(applied).toMatchObject({
                ok: true,
                projection: { written: 1, removed: 0, keptStale: 0, managedCount: 1 },
            });
            const authPath = join(home, 'cli-proxy', 'auths', fileName);
            expect(readFileSync(authPath, 'utf8')).toBe(content);

            const preserved = await sendServicesControl({
                type: 'replaceCliProxyCodexAuths',
                request: { files: [], preserveFileNames: [fileName] },
            }, 5_000, controlSocket);
            expect(preserved).toMatchObject({
                ok: true,
                projection: { written: 0, removed: 0, keptStale: 1, managedCount: 1 },
            });
            expect(existsSync(authPath)).toBe(true);

            const removed = await sendServicesControl({
                type: 'replaceCliProxyCodexAuths',
                request: { files: [] },
            }, 5_000, controlSocket);
            expect(removed).toMatchObject({
                ok: true,
                projection: { written: 0, removed: 1, keptStale: 0, managedCount: 0 },
            });
            expect(existsSync(authPath)).toBe(false);

            const rejected = await sendServicesControl({
                type: 'replaceCliProxyCodexAuths',
                request: {
                    files: [{
                        fileName,
                        content: JSON.stringify({ type: 'codex', refresh_token: 'must-not-write' }),
                    }],
                },
            }, 5_000, controlSocket);
            expect(rejected).toMatchObject({
                ok: true,
                projection: { written: 0, managedCount: 0 },
            });
            expect(existsSync(authPath)).toBe(false);

            const started = await sendServicesControl({ type: 'cliProxyStart' }, 5_000, controlSocket);
            expect(started).toMatchObject({
                ok: true,
                action: { success: false, error: expect.stringContaining('not installed') },
            });

            // The operator CLI talks directly to local services (no daemon required).
            const cliStatus = spawnSync(process.execPath, [cliPath, 'cli-proxy', 'status', '--json'], {
                encoding: 'utf8',
                env: { ...env, HAPPY_HOME_DIR: home },
            });
            expect(cliStatus.status).toBe(0);
            const lines = cliStatus.stdout.trim().split('\n');
            const jsonStart = lines.findIndex((line) => line.trim() === '{');
            expect(jsonStart).toBeGreaterThanOrEqual(0);
            expect(JSON.parse(lines.slice(jsonStart).join('\n'))).toMatchObject({
                servicesReachable: true,
                service: {
                    state: 'not-installed',
                    enabled: false,
                    apiKeys: [{ label: 'CLI test' }],
                },
            });
            expect(cliStatus.stdout).not.toContain(secret);

            child.kill('SIGTERM');
            const exitCode = await new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
            expect(exitCode).toBe(0);
        } finally {
            if (child.exitCode === null) child.kill('SIGKILL');
            rmSync(home, { recursive: true, force: true });
        }
    }, 20_000);

    it('starts local services with CLI proxy disabled without spawning the proxy', async () => {
        const home = mkdtempSync(join(tmpdir(), 'happy-services-cliproxy-disabled-'));
        const root = join(home, 'cli-proxy');
        const marker = join(root, 'spawned.marker');
        mkdirSync(join(root, 'bin'), { recursive: true });
        // A real-looking binary is installed, but the persisted module setting is disabled; it
        // must never be executed and the rest of local services must still start normally.
        writeFileSync(
            join(root, 'bin', 'cli-proxy-api'),
            `#!/bin/sh\ntouch ${JSON.stringify(marker)}\nexit 1\n`,
            { mode: 0o755 },
        );
        writeFileSync(join(root, 'config.json'), JSON.stringify({
            v: 1,
            host: '127.0.0.1',
            port: 8317,
            enabled: false,
            managementKey: 'm'.repeat(32),
            apiKeys: [],
        }), { mode: 0o600 });
        const { DANGEROUSLY_LOG_TO_SERVER_FOR_AI_AUTO_DEBUGGING: _remote, ...env } = process.env;
        const child = spawn(process.execPath, [cliPath, 'services', 'serve'], {
            env: { ...env, HAPPY_HOME_DIR: home },
            stdio: 'ignore',
        });
        try {
            const statePath = join(home, 'services', 'state.json');
            const state = JSON.parse(await waitForFile(statePath)) as HappyServicesState;
            expect(state.modules.bridge).toBeDefined();
            expect(state.modules.memory).toBeDefined();
            expect(state.modules.proxy?.port).toBeGreaterThan(0);
            expect(state.modules.cliProxy).toMatchObject({
                state: 'stopped',
                enabled: false,
                baseUrl: 'http://127.0.0.1:8317',
                apiKeyCount: 0,
            });
            expect(state.modules.cliProxy?.pid).toBeUndefined();
            // Give a hypothetical (buggy) child enough time to touch the marker.
            await new Promise((resolve) => setTimeout(resolve, 300));
            expect(existsSync(marker)).toBe(false);
            expect(JSON.parse(readFileSync(statePath, 'utf8')).modules.cliProxy?.state).toBe('stopped');

            child.kill('SIGTERM');
            const exitCode = await new Promise<number | null>((resolve) => child.once('exit', (code) => resolve(code)));
            expect(exitCode).toBe(0);
            expect(existsSync(marker)).toBe(false);
        } finally {
            if (child.exitCode === null) child.kill('SIGKILL');
            rmSync(home, { recursive: true, force: true });
        }
    }, 20_000);

    it('keeps other modules alive when one module fails to start', async () => {
        const home = mkdtempSync(join(tmpdir(), 'happy-services-isolation-'));
        mkdirSync(join(home, 'bridge'), { recursive: true });
        // A live foreign holder of the bridge lock simulates a bridge module startup failure.
        writeFileSync(join(home, 'bridge', 'bridge.lock'), String(process.pid), { mode: 0o600 });
        const { DANGEROUSLY_LOG_TO_SERVER_FOR_AI_AUTO_DEBUGGING: _remote, ...env } = process.env;
        const child = spawn(process.execPath, [cliPath, 'services', 'serve'], {
            env: { ...env, HAPPY_HOME_DIR: home },
            stdio: 'ignore',
        });
        try {
            const raw = await waitForFile(join(home, 'services', 'state.json'));
            const state = JSON.parse(raw) as HappyServicesState;
            expect(state.modules.bridge).toBeUndefined();
            expect(state.moduleErrors?.bridge).toContain('already running');
            expect(state.modules.memory).toBeDefined();
            expect(state.modules.proxy?.port).toBeGreaterThan(0);
            const status = await callMemoryService({ type: 'status' }, 2_000, join(home, 'memory.sock'));
            expect(status).toMatchObject({ ok: true });
            child.kill('SIGTERM');
            await new Promise<void>((resolve) => child.once('exit', () => resolve()));
        } finally {
            if (child.exitCode === null) child.kill('SIGKILL');
            rmSync(home, { recursive: true, force: true });
        }
    }, 20_000);
});
