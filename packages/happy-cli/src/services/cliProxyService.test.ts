import { describe, expect, it } from 'vitest';
import { existsSync, mkdtempSync, readFileSync, statSync, writeFileSync, mkdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
    CLI_PROXY_CAPABILITY_ID,
    CLI_PROXY_DEFAULT_PORT,
    CliProxyService,
} from './cliProxyService';

function tempRoot() {
    return mkdtempSync(join(tmpdir(), 'happy-cliproxy-test-'));
}

function installFakeBinary(root: string): string {
    const binDir = join(root, 'bin');
    mkdirSync(binDir, { recursive: true });
    const bin = join(binDir, 'cli-proxy-api');
    writeFileSync(bin, '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    return bin;
}

function healthyFetch(): typeof fetch {
    return (async () => ({ ok: true } as Response)) as unknown as typeof fetch;
}

describe('CliProxyService', () => {
    it('reports not-installed without exposing secrets', async () => {
        const root = tempRoot();
        const service = new CliProxyService({ rootDir: root, binaryPath: join(root, 'missing') });
        const status = await service.status();
        expect(status).toMatchObject({
            id: CLI_PROXY_CAPABILITY_ID,
            kind: 'machine-service',
            state: 'not-installed',
            enabled: false,
            baseUrl: `http://127.0.0.1:${CLI_PROXY_DEFAULT_PORT}`,
            listen: { host: '127.0.0.1', port: CLI_PROXY_DEFAULT_PORT },
            endpoints: [
                { id: 'anthropic', baseUrl: `http://127.0.0.1:${CLI_PROXY_DEFAULT_PORT}` },
                { id: 'openai', baseUrl: `http://127.0.0.1:${CLI_PROXY_DEFAULT_PORT}/v1` },
                { id: 'gemini', baseUrl: `http://127.0.0.1:${CLI_PROXY_DEFAULT_PORT}` },
            ],
            apiKeys: [],
        });
        const start = await service.start();
        expect(start.success).toBe(false);
        expect(start.error).toContain('not installed');
    });

    it('creates keys with a one-time secret, persists the proxy config privately, and revokes them', async () => {
        const root = tempRoot();
        installFakeBinary(root);
        const service = new CliProxyService({ rootDir: root });
        const created = await service.createKey('Claude Code');
        expect(created.success).toBe(true);
        expect(created.key).toMatchObject({ label: 'Claude Code' });
        expect(created.secret).toMatch(/^hpy_/);
        expect(created.service.apiKeys).toEqual([{ ...created.key, key: created.secret }]);
        expect(JSON.stringify(created.service)).not.toContain('managementKey');
        expect(JSON.stringify(created.service)).toContain(created.secret!);

        const yamlPath = join(root, 'config.yaml');
        const configPath = join(root, 'config.json');
        expect(statSync(yamlPath).mode & 0o077).toBe(0);
        expect(statSync(configPath).mode & 0o077).toBe(0);
        const yaml = readFileSync(yamlPath, 'utf8');
        expect(yaml).toContain('host: "127.0.0.1"');
        expect(yaml).toContain('port: 8317');
        expect(yaml).toContain(created.secret!);
        expect(yaml).toContain('auth-dir:');
        expect(yaml).not.toContain('${');

        const revoked = await service.revokeKey(created.key!.id);
        expect(revoked.success).toBe(true);
        expect(revoked.service.apiKeys).toEqual([]);
        expect(readFileSync(yamlPath, 'utf8')).not.toContain(created.secret!);
    });

    it('applies projected auth files safely and preserves explicit transient failures', () => {
        const root = tempRoot();
        const service = new CliProxyService({ rootDir: root, binaryPath: join(root, 'missing') });
        const authDir = join(root, 'auths');
        mkdirSync(authDir, { recursive: true });
        writeFileSync(join(authDir, 'manual-user-file.json'), '{"keep":true}');
        const fileName = `happy-codex-${'b'.repeat(24)}.json`;
        const content = JSON.stringify({
            type: 'codex',
            label: 'B',
            priority: 1,
            access_token: 'token-b',
            account_id: 'acct-b',
        }) + '\n';

        expect(service.applyProjectedCodexAuths({
            files: [{ fileName, content }],
        })).toEqual({ written: 1, removed: 0, keptStale: 0, managedCount: 1 });
        expect(readFileSync(join(authDir, fileName), 'utf8')).toBe(content);

        const preserved = service.applyProjectedCodexAuths({
            files: [],
            preserveFileNames: [fileName],
        });
        expect(preserved).toEqual({ written: 0, removed: 0, keptStale: 1, managedCount: 1 });
        expect(existsSync(join(authDir, fileName))).toBe(true);

        const rejected = service.applyProjectedCodexAuths({
            files: [{
                fileName,
                content: JSON.stringify({ type: 'codex', refresh_token: 'must-not-write' }),
            }],
        });
        // The disallowed write is ignored, and the previously managed file is cleaned up.
        expect(rejected).toEqual({ written: 0, removed: 1, keptStale: 0, managedCount: 0 });
        expect(existsSync(join(authDir, fileName))).toBe(false);
        expect(existsSync(join(authDir, 'manual-user-file.json'))).toBe(true);
    });

    it('does not rewrite a projected auth file when only proxy-managed fields differ', () => {
        const root = tempRoot();
        const service = new CliProxyService({ rootDir: root, binaryPath: join(root, 'missing') });
        const authDir = join(root, 'auths');
        const fileName = `happy-codex-${'c'.repeat(24)}.json`;
        const daemonContent = JSON.stringify({
            type: 'codex',
            label: 'C',
            priority: 2,
            access_token: 'token-c',
            account_id: 'acct-c',
        }) + '\n';

        // First projection writes the file.
        expect(service.applyProjectedCodexAuths({ files: [{ fileName, content: daemonContent }] }))
            .toEqual({ written: 1, removed: 0, keptStale: 0, managedCount: 1 });

        // CLIProxyAPI normalizes the file into its own schema, adding `disabled`.
        const proxyNormalized = JSON.stringify({
            type: 'codex',
            label: 'C',
            priority: 2,
            access_token: 'token-c',
            account_id: 'acct-c',
            disabled: false,
        }, null, 2) + '\n';
        writeFileSync(join(authDir, fileName), proxyNormalized);

        // Same daemon projection again: daemon-owned fields are unchanged, so no rewrite, and the
        // proxy's `disabled` field is preserved (no ping-pong, no credential reload).
        const again = service.applyProjectedCodexAuths({ files: [{ fileName, content: daemonContent }] });
        expect(again).toEqual({ written: 0, removed: 0, keptStale: 0, managedCount: 1 });
        expect(readFileSync(join(authDir, fileName), 'utf8')).toBe(proxyNormalized);

        // A real change to a daemon-owned field (token refresh) still rewrites.
        const refreshed = JSON.stringify({
            type: 'codex',
            label: 'C',
            priority: 2,
            access_token: 'token-c2',
            account_id: 'acct-c',
        }) + '\n';
        const rewrote = service.applyProjectedCodexAuths({ files: [{ fileName, content: refreshed }] });
        expect(rewrote).toEqual({ written: 1, removed: 0, keptStale: 0, managedCount: 1 });
        expect(readFileSync(join(authDir, fileName), 'utf8')).toBe(refreshed);
    });

    it('starts a detached process, becomes ready when healthy, and stops it', async () => {
        const root = tempRoot();
        const binaryPath = installFakeBinary(root);
        let alive = false;
        const spawned: string[][] = [];
        const service = new CliProxyService({
            rootDir: root,
            binaryPath,
            fetchImpl: healthyFetch(),
            isPidAlive: () => alive,
            killProcess: () => { alive = false; },
            spawnProcess: (command, args) => {
                spawned.push([command, ...args]);
                alive = true;
                return { pid: 4242, unref: () => {} };
            },
        });
        const started = await service.start();
        expect(started.success).toBe(true);
        expect(started.service).toMatchObject({ state: 'ready', enabled: true, pid: 4242 });
        expect(spawned).toHaveLength(1);
        expect(spawned[0][0]).toBe(binaryPath);
        expect(spawned[0]).toContain('--config');

        const stopped = await service.stop();
        expect(stopped.success).toBe(true);
        expect(stopped.service).toMatchObject({ state: 'stopped', enabled: false });
    });

    it('shutdown stops the proxy process without disabling the persisted service', async () => {
        const root = tempRoot();
        const binaryPath = installFakeBinary(root);
        let alive = false;
        const service = new CliProxyService({
            rootDir: root,
            binaryPath,
            fetchImpl: healthyFetch(),
            isPidAlive: () => alive,
            killProcess: () => { alive = false; },
            spawnProcess: () => {
                alive = true;
                return { pid: 4243, unref: () => {} };
            },
            watchdogIntervalMs: 0,
        });
        expect((await service.start()).success).toBe(true);
        await service.shutdown();
        expect(alive).toBe(false);
        expect(JSON.parse(readFileSync(join(root, 'config.json'), 'utf8')).enabled).toBe(true);
    });

    it('restarts with a new loopback port after a config change and rejects unsafe configs', async () => {
        const root = tempRoot();
        const binaryPath = installFakeBinary(root);
        let alive = false;
        let nextPid = 5000;
        const service = new CliProxyService({
            rootDir: root,
            binaryPath,
            fetchImpl: healthyFetch(),
            isPidAlive: () => alive,
            killProcess: () => { alive = false; },
            spawnProcess: () => {
                alive = true;
                return { pid: ++nextPid, unref: () => {} };
            },
        });
        await service.start();
        const updated = await service.updateConfig({ port: 9317 });
        expect(updated.success).toBe(true);
        expect(updated.service).toMatchObject({
            state: 'ready',
            listen: { host: '127.0.0.1', port: 9317 },
            baseUrl: 'http://127.0.0.1:9317',
            pid: nextPid,
        });
        expect(readFileSync(join(root, 'config.yaml'), 'utf8')).toContain('port: 9317');

        const exposed = await service.updateConfig({ host: '0.0.0.0' });
        expect(exposed.success).toBe(false);
        expect(exposed.error).toContain('loopback');
        const invalid = await service.updateConfig({ port: 70000 });
        expect(invalid.success).toBe(false);
        expect(invalid.error).toContain('Port');
    });
});
