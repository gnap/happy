import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import {
    existsSync,
    mkdirSync,
    mkdtempSync,
    readFileSync,
    statSync,
    symlinkSync,
    writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { c as createTar } from 'tar';
import {
    CLI_PROXY_BINARY_NAME,
    CLI_PROXY_PREVIOUS_BINARY_NAME,
    cliProxyInstallManifestPath,
    cliProxyRootDir,
    disableCliProxyServiceConfig,
    finalizeCliProxyInstall,
    installCliProxy,
    isSafeCliProxyArchiveEntry,
    readCliProxyInstallManifest,
    rollbackCliProxyInstall,
    uninstallCliProxy,
} from './cliProxyInstall';
import {
    cliProxyReleaseAsset,
    cliProxyReleaseUrl,
    cliProxyTargetFor,
} from './cliProxyRelease';
import { CliProxyService } from '@/services/cliProxyService';
import { CLI_PROXY_LOG_MAX_BYTES } from './cliProxyInstall';

function tempDir(prefix: string): string {
    return mkdtempSync(join(tmpdir(), prefix));
}

async function makeArchive(content: string): Promise<{ archive: string; sha256: string }> {
    const dir = tempDir('happy-cliproxy-archive-');
    const src = join(dir, 'src');
    mkdirSync(src, { recursive: true });
    writeFileSync(join(src, CLI_PROXY_BINARY_NAME), content, { mode: 0o755 });
    const archive = join(dir, 'CLIProxyAPI_test.tar.gz');
    await createTar({ gzip: true, file: archive, cwd: src }, [CLI_PROXY_BINARY_NAME]);
    const sha256 = createHash('sha256').update(readFileSync(archive)).digest('hex');
    return { archive, sha256 };
}

describe('CLI proxy release pinning', () => {
    it('maps supported platforms and keeps pinned assets and SHA-256 values', () => {
        expect(cliProxyTargetFor('darwin', 'arm64')).toBe('darwin-aarch64');
        expect(cliProxyTargetFor('darwin', 'x64')).toBe('darwin-x64');
        expect(cliProxyTargetFor('linux', 'arm64')).toBe('linux-aarch64');
        expect(cliProxyTargetFor('linux', 'x64')).toBe('linux-x64');
        expect(cliProxyTargetFor('win32', 'x64')).toBeNull();
        expect(cliProxyTargetFor('darwin', 'ia32')).toBeNull();
        expect(cliProxyReleaseAsset('darwin-aarch64')).toMatchObject({
            asset: 'CLIProxyAPI_8.2.0_darwin_aarch64.tar.gz',
            sha256: 'd882f85dfd0c3d37c4cb25d64abe2567d2cb36d23a397c0ea1673e9b96add385',
        });
        expect(cliProxyReleaseAsset('linux-x64').asset).toBe('CLIProxyAPI_8.2.0_linux_amd64.tar.gz');
        expect(cliProxyReleaseUrl('linux-x64', 'https://mirror.example/v8.2.0/'))
            .toBe('https://mirror.example/v8.2.0/CLIProxyAPI_8.2.0_linux_amd64.tar.gz');
    });

    it('rejects unsafe archive entries', () => {
        expect(isSafeCliProxyArchiveEntry('cli-proxy-api', 'File')).toBe(true);
        expect(isSafeCliProxyArchiveEntry('dir/cli-proxy-api', 'File')).toBe(true);
        expect(isSafeCliProxyArchiveEntry('../cli-proxy-api', 'File')).toBe(false);
        expect(isSafeCliProxyArchiveEntry('/tmp/cli-proxy-api', 'File')).toBe(false);
        expect(isSafeCliProxyArchiveEntry('C:/cli-proxy-api', 'File')).toBe(false);
        expect(isSafeCliProxyArchiveEntry('cli-proxy-api', 'SymbolicLink')).toBe(false);
    });
});

describe('CLI proxy installation', () => {
    it('installs, is idempotent, updates with rollback support, and preserves service data', async () => {
        const root = tempDir('happy-cliproxy-install-');
        const config = JSON.stringify({ v: 1, enabled: false, host: '127.0.0.1', port: 8317, managementKey: 'm'.repeat(32), apiKeys: [] });
        writeFileSync(join(root, 'config.json'), config, { mode: 0o600 });
        mkdirSync(join(root, 'auths'), { recursive: true });
        writeFileSync(join(root, 'auths', 'happy-codex-keep.json'), '{"keep":true}');

        const first = await makeArchive('#!/bin/sh\necho v1\n');
        const pin1 = { version: '8.2.0-test1', asset: 'CLIProxyAPI_test1.tar.gz', sha256: first.sha256 };
        const installed = await installCliProxy({
            rootDir: root,
            platform: 'darwin',
            arch: 'arm64',
            archive: first.archive,
            pinnedRelease: pin1,
            now: () => 1234,
        });
        expect(installed).toMatchObject({
            status: 'installed',
            hadPreviousBinary: false,
            previousManifest: null,
            manifest: {
                schema: 1,
                version: '8.2.0-test1',
                target: 'darwin-aarch64',
                asset: 'CLIProxyAPI_test1.tar.gz',
                sha256: first.sha256,
                source: 'archive',
                binary: `bin/${CLI_PROXY_BINARY_NAME}`,
                installedAt: 1234,
            },
        });
        const binaryPath = join(root, 'bin', CLI_PROXY_BINARY_NAME);
        expect(readFileSync(binaryPath, 'utf8')).toContain('echo v1');
        expect(statSync(root).mode & 0o077).toBe(0);
        expect(statSync(join(root, 'bin')).mode & 0o077).toBe(0);
        expect(statSync(binaryPath).mode & 0o077).toBe(0);
        expect(statSync(cliProxyInstallManifestPath(root)).mode & 0o077).toBe(0);
        expect(readFileSync(join(root, 'config.json'), 'utf8')).toBe(config);
        expect(readFileSync(join(root, 'auths', 'happy-codex-keep.json'), 'utf8')).toBe('{"keep":true}');

        const upToDate = await installCliProxy({
            rootDir: root,
            platform: 'darwin',
            arch: 'arm64',
            pinnedRelease: pin1,
        });
        expect(upToDate.status).toBe('up-to-date');

        const second = await makeArchive('#!/bin/sh\necho v2\n');
        const pin2 = { version: '8.2.0-test2', asset: 'CLIProxyAPI_test2.tar.gz', sha256: second.sha256 };
        const updated = await installCliProxy({
            rootDir: root,
            platform: 'darwin',
            arch: 'arm64',
            archive: second.archive,
            pinnedRelease: pin2,
            now: () => 5678,
        });
        expect(updated).toMatchObject({ status: 'updated', hadPreviousBinary: true });
        expect(updated.previousManifest?.version).toBe('8.2.0-test1');
        expect(readFileSync(binaryPath, 'utf8')).toContain('echo v2');
        expect(readFileSync(join(root, 'bin', CLI_PROXY_PREVIOUS_BINARY_NAME), 'utf8')).toContain('echo v1');

        rollbackCliProxyInstall(root, updated.previousManifest);
        expect(readFileSync(binaryPath, 'utf8')).toContain('echo v1');
        expect(readCliProxyInstallManifest(root)?.version).toBe('8.2.0-test1');

        // Finalize removes a retained previous binary and can be called repeatedly.
        writeFileSync(join(root, 'bin', CLI_PROXY_PREVIOUS_BINARY_NAME), '#!/bin/sh\necho old\n');
        finalizeCliProxyInstall(root);
        expect(existsSync(join(root, 'bin', CLI_PROXY_PREVIOUS_BINARY_NAME))).toBe(false);
        finalizeCliProxyInstall(root);
    });

    it('rejects a checksum mismatch before replacing anything', async () => {
        const root = tempDir('happy-cliproxy-badsha-');
        const archive = await makeArchive('#!/bin/sh\necho bad\n');
        await expect(installCliProxy({
            rootDir: root,
            platform: 'linux',
            arch: 'x64',
            archive: archive.archive,
            pinnedRelease: { version: '8.2.0-test', asset: 'test.tar.gz', sha256: '0'.repeat(64) },
            now: () => 1,
        })).rejects.toThrow(/checksum mismatch/);
        expect(existsSync(join(root, 'bin', CLI_PROXY_BINARY_NAME))).toBe(false);
        expect(existsSync(cliProxyInstallManifestPath(root))).toBe(false);
    });

    it('downloads the pinned asset through a mirror and rejects unsafe archive entries', async () => {
        const root = tempDir('happy-cliproxy-download-');
        const archive = await makeArchive('#!/bin/sh\necho mirror\n');
        let requestedUrl = '';
        const installed = await installCliProxy({
            rootDir: root,
            platform: 'linux',
            arch: 'x64',
            releaseBaseUrl: 'https://mirror.example/cliproxy/v8.2.0/',
            fetchImpl: (async (input: string | URL | Request) => {
                requestedUrl = String(input);
                return new Response(readFileSync(archive.archive));
            }) as typeof fetch,
            pinnedRelease: { version: '8.2.0-test', asset: 'CLIProxyAPI_test.tar.gz', sha256: archive.sha256 },
            now: () => 99,
        });
        expect(requestedUrl).toBe('https://mirror.example/cliproxy/v8.2.0/CLIProxyAPI_test.tar.gz');
        expect(installed.manifest.source).toBe('mirror');
        expect(readFileSync(installed.binaryPath, 'utf8')).toContain('echo mirror');

        const symlinkDir = tempDir('happy-cliproxy-symlink-');
        const src = join(symlinkDir, 'src');
        mkdirSync(src, { recursive: true });
        symlinkSync('/etc/passwd', join(src, CLI_PROXY_BINARY_NAME));
        const unsafeArchive = join(symlinkDir, 'CLIProxyAPI_unsafe.tar.gz');
        await createTar({ gzip: true, file: unsafeArchive, cwd: src }, [CLI_PROXY_BINARY_NAME]);
        const sha = createHash('sha256').update(readFileSync(unsafeArchive)).digest('hex');
        const unsafeRoot = tempDir('happy-cliproxy-unsafe-');
        await expect(installCliProxy({
            rootDir: unsafeRoot,
            platform: 'linux',
            arch: 'x64',
            archive: unsafeArchive,
            pinnedRelease: { version: '8.2.0-test', asset: 'unsafe.tar.gz', sha256: sha },
        })).rejects.toThrow(/unsafe CLIProxyAPI archive entry/);
        expect(existsSync(join(unsafeRoot, 'bin', CLI_PROXY_BINARY_NAME))).toBe(false);
    });

    it('migrates an existing manual binary while preserving service config', async () => {
        const root = tempDir('happy-cliproxy-manual-');
        mkdirSync(join(root, 'bin'), { recursive: true });
        writeFileSync(join(root, 'bin', CLI_PROXY_BINARY_NAME), '#!/bin/sh\necho manual\n', { mode: 0o755 });
        writeFileSync(join(root, 'config.json'), '{"manual":true}', { mode: 0o600 });
        const archive = await makeArchive('#!/bin/sh\necho managed\n');
        const result = await installCliProxy({
            rootDir: root,
            platform: 'linux',
            arch: 'x64',
            archive: archive.archive,
            pinnedRelease: { version: '8.2.0-test', asset: 'test.tar.gz', sha256: archive.sha256 },
        });
        expect(result.status).toBe('updated');
        expect(result.previousManifest).toBeNull();
        expect(result.hadPreviousBinary).toBe(true);
        expect(readFileSync(result.binaryPath, 'utf8')).toContain('echo managed');
        expect(readFileSync(join(root, 'bin', CLI_PROXY_PREVIOUS_BINARY_NAME), 'utf8')).toContain('echo manual');
        expect(readFileSync(join(root, 'config.json'), 'utf8')).toBe('{"manual":true}');
        rollbackCliProxyInstall(root, result.previousManifest);
        expect(readFileSync(result.binaryPath, 'utf8')).toContain('echo manual');
        expect(existsSync(cliProxyInstallManifestPath(root))).toBe(false);
    });

    it('uninstall preserves config by default and purge removes the service root', async () => {
        const root = tempDir('happy-cliproxy-uninstall-');
        const archive = await makeArchive('#!/bin/sh\necho v1\n');
        await installCliProxy({
            rootDir: root,
            platform: 'linux',
            arch: 'arm64',
            archive: archive.archive,
            pinnedRelease: { version: '8.2.0-test', asset: 'test.tar.gz', sha256: archive.sha256 },
        });
        writeFileSync(join(root, 'config.json'), JSON.stringify({ v: 1, enabled: true, host: '127.0.0.1', port: 8317, managementKey: 'm'.repeat(32), apiKeys: [] }), { mode: 0o600 });
        writeFileSync(join(root, 'config.yaml'), 'config-version: 8\n');
        writeFileSync(join(root, 'state.json'), '{}\n');
        writeFileSync(join(root, 'projected-codex-auths.json'), '{"v":1,"files":[]}\n');
        writeFileSync(join(root, 'cli-proxy.log'), 'log\n');
        mkdirSync(join(root, 'auths'), { recursive: true });
        writeFileSync(join(root, 'auths', 'happy-codex-x.json'), '{}');
        disableCliProxyServiceConfig(root);
        expect(JSON.parse(readFileSync(join(root, 'config.json'), 'utf8')).enabled).toBe(false);

        const uninstalled = uninstallCliProxy({ rootDir: root });
        expect(existsSync(join(root, 'bin', CLI_PROXY_BINARY_NAME))).toBe(false);
        expect(existsSync(cliProxyInstallManifestPath(root))).toBe(false);
        expect(existsSync(join(root, 'config.yaml'))).toBe(false);
        expect(existsSync(join(root, 'state.json'))).toBe(false);
        expect(existsSync(join(root, 'projected-codex-auths.json'))).toBe(false);
        expect(existsSync(join(root, 'cli-proxy.log'))).toBe(false);
        expect(existsSync(join(root, 'auths'))).toBe(false);
        expect(existsSync(join(root, 'config.json'))).toBe(true);
        expect(uninstalled.preserved).toEqual([join(root, 'config.json')]);

        await installCliProxy({
            rootDir: root,
            platform: 'linux',
            arch: 'arm64',
            archive: archive.archive,
            pinnedRelease: { version: '8.2.0-test', asset: 'test.tar.gz', sha256: archive.sha256 },
        });
        uninstallCliProxy({ rootDir: root, purge: true });
        expect(existsSync(root)).toBe(false);
        expect(cliProxyRootDir(root)).toBe(root);
    });
});

describe('CLI proxy supervision support', () => {
    it('reports the installed manifest version and rotates oversized logs on start', async () => {
        const root = tempDir('happy-cliproxy-service-');
        mkdirSync(join(root, 'bin'), { recursive: true });
        writeFileSync(join(root, 'bin', CLI_PROXY_BINARY_NAME), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
        writeFileSync(join(root, 'install.json'), JSON.stringify({
            schema: 1,
            version: '9.9.9-test',
            target: 'darwin-aarch64',
            asset: 'test.tar.gz',
            sha256: 'abc',
            source: 'archive',
            binary: `bin/${CLI_PROXY_BINARY_NAME}`,
            installedAt: 1,
        }));
        const bigLog = Buffer.alloc(CLI_PROXY_LOG_MAX_BYTES + 1, 'x');
        writeFileSync(join(root, 'cli-proxy.log'), bigLog);
        let alive = false;
        const service = new CliProxyService({
            rootDir: root,
            binaryPath: join(root, 'bin', CLI_PROXY_BINARY_NAME),
            fetchImpl: (async () => ({ ok: true } as Response)) as unknown as typeof fetch,
            isPidAlive: () => alive,
            spawnProcess: () => {
                alive = true;
                return { pid: 4242, unref: () => {} };
            },
            watchdogIntervalMs: 0,
        });
        expect((await service.status()).version).toBe('9.9.9-test');
        const started = await service.start();
        expect(started.success).toBe(true);
        expect(existsSync(join(root, 'cli-proxy.log.1'))).toBe(true);
        expect(statSync(join(root, 'cli-proxy.log.1')).size).toBe(CLI_PROXY_LOG_MAX_BYTES + 1);
        expect(statSync(join(root, 'cli-proxy.log')).size).toBeLessThan(CLI_PROXY_LOG_MAX_BYTES);
        expect(statSync(root).mode & 0o077).toBe(0);
    });

    it('watchdog applies bounded 5s/15s/60s backoff after failed restarts', async () => {
        const root = tempDir('happy-cliproxy-backoff-');
        mkdirSync(join(root, 'bin'), { recursive: true });
        writeFileSync(join(root, 'bin', CLI_PROXY_BINARY_NAME), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
        writeFileSync(join(root, 'config.json'), JSON.stringify({
            v: 1,
            host: '127.0.0.1',
            port: 8317,
            enabled: true,
            managementKey: 'm'.repeat(32),
            apiKeys: [],
        }), { mode: 0o600 });
        let now = 1_000;
        const service = new CliProxyService({
            rootDir: root,
            binaryPath: join(root, 'bin', CLI_PROXY_BINARY_NAME),
            clock: () => now,
            watchdogIntervalMs: 0,
        });
        vi.spyOn(service, 'refreshStatus').mockResolvedValue({ state: 'error' } as any);
        const restart = vi.spyOn(service, 'restart').mockResolvedValue({ success: false, service: {} as any });

        await service.watchdogTick();
        expect(restart).toHaveBeenCalledTimes(1);
        now = 5_999;
        await service.watchdogTick();
        expect(restart).toHaveBeenCalledTimes(1);
        now = 6_000;
        await service.watchdogTick();
        expect(restart).toHaveBeenCalledTimes(2);
        now = 21_000;
        await service.watchdogTick();
        expect(restart).toHaveBeenCalledTimes(3);
        now = 81_000;
        await service.watchdogTick();
        expect(restart).toHaveBeenCalledTimes(4);

        vi.mocked(service.refreshStatus).mockResolvedValue({ state: 'ready' } as any);
        await service.watchdogTick();
        expect(restart).toHaveBeenCalledTimes(4);
    });

    it('watchdog restarts an enabled dead service and leaves a disabled one alone', async () => {
        const root = tempDir('happy-cliproxy-watchdog-');
        mkdirSync(join(root, 'bin'), { recursive: true });
        writeFileSync(join(root, 'bin', CLI_PROXY_BINARY_NAME), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
        const writeConfig = (enabled: boolean) => writeFileSync(join(root, 'config.json'), JSON.stringify({
            v: 1,
            host: '127.0.0.1',
            port: 8317,
            enabled,
            managementKey: 'm'.repeat(32),
            apiKeys: [],
        }), { mode: 0o600 });
        writeConfig(false);
        let alive = false;
        let nextPid = 5000;
        let spawns = 0;
        const service = new CliProxyService({
            rootDir: root,
            binaryPath: join(root, 'bin', CLI_PROXY_BINARY_NAME),
            clock: () => 1_000_000,
            fetchImpl: (async () => ({ ok: true } as Response)) as unknown as typeof fetch,
            isPidAlive: () => alive,
            killProcess: () => { alive = false; },
            spawnProcess: () => {
                alive = true;
                spawns += 1;
                return { pid: ++nextPid, unref: () => {} };
            },
            watchdogIntervalMs: 0,
        });
        await service.watchdogTick();
        expect(spawns).toBe(0);

        // Recreate with enabled state; watchdog detects the dead enabled service and starts it.
        writeConfig(true);
        const enabled = new CliProxyService({
            rootDir: root,
            binaryPath: join(root, 'bin', CLI_PROXY_BINARY_NAME),
            clock: () => 1_000_000,
            fetchImpl: (async () => ({ ok: true } as Response)) as unknown as typeof fetch,
            isPidAlive: () => alive,
            killProcess: () => { alive = false; },
            spawnProcess: () => {
                alive = true;
                spawns += 1;
                return { pid: ++nextPid, unref: () => {} };
            },
            watchdogIntervalMs: 0,
        });
        await enabled.watchdogTick();
        expect(spawns).toBe(1);
        expect((await enabled.status()).state).toBe('ready');
        alive = false;
        await enabled.watchdogTick();
        expect(spawns).toBe(2);
        expect((await enabled.status()).state).toBe('ready');
    });
});
