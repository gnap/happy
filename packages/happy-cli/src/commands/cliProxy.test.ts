import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const {
    callServicesCliProxyStatus,
    createServicesCliProxyKey,
    restartServicesCliProxy,
    revokeServicesCliProxyKey,
    startServicesCliProxy,
    stopServicesCliProxy,
    installCliProxy,
    finalizeCliProxyInstall,
    rollbackCliProxyInstall,
} = vi.hoisted(() => ({
    callServicesCliProxyStatus: vi.fn(),
    createServicesCliProxyKey: vi.fn(),
    restartServicesCliProxy: vi.fn(),
    revokeServicesCliProxyKey: vi.fn(),
    startServicesCliProxy: vi.fn(),
    stopServicesCliProxy: vi.fn(),
    installCliProxy: vi.fn(),
    finalizeCliProxyInstall: vi.fn(),
    rollbackCliProxyInstall: vi.fn(),
}));

vi.mock('@/services/controlClient', () => ({
    callServicesCliProxyStatus,
    createServicesCliProxyKey,
    restartServicesCliProxy,
    revokeServicesCliProxyKey,
    startServicesCliProxy,
    stopServicesCliProxy,
}));

describe('happy cli-proxy command', () => {
    const homes: string[] = [];
    let previousHome: string | undefined;
    let logSpy: ReturnType<typeof vi.spyOn>;

    beforeEach(() => {
        previousHome = process.env.HAPPY_HOME_DIR;
        logSpy = vi.spyOn(console, 'log').mockImplementation(() => {});
        callServicesCliProxyStatus.mockReset();
        createServicesCliProxyKey.mockReset();
        restartServicesCliProxy.mockReset();
        revokeServicesCliProxyKey.mockReset();
        startServicesCliProxy.mockReset();
        stopServicesCliProxy.mockReset();
        installCliProxy.mockReset();
        finalizeCliProxyInstall.mockReset();
        rollbackCliProxyInstall.mockReset();
    });

    afterEach(() => {
        logSpy.mockRestore();
        if (previousHome === undefined) delete process.env.HAPPY_HOME_DIR;
        else process.env.HAPPY_HOME_DIR = previousHome;
        for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
        vi.resetModules();
    });

    function tempHome(): string {
        const home = mkdtempSync(join(tmpdir(), 'happy-cli-proxy-command-'));
        homes.push(home);
        process.env.HAPPY_HOME_DIR = home;
        return home;
    }

    async function loadCommand() {
        vi.resetModules();
        vi.doMock('@/daemon/cliProxyInstall', async () => {
            const actual = await vi.importActual<typeof import('@/daemon/cliProxyInstall')>('@/daemon/cliProxyInstall');
            return {
                ...actual,
                installCliProxy,
                finalizeCliProxyInstall,
                rollbackCliProxyInstall,
            };
        });
        return await import('./cliProxy');
    }

    it('prints command help', async () => {
        tempHome();
        const { handleCliProxyCommand } = await loadCommand();
        logSpy.mockClear();
        await handleCliProxyCommand(['--help']);
        const output = logSpy.mock.calls.map((call) => String(call[0])).join('\n');
        expect(output).toContain('happy cli-proxy install');
        expect(output).toContain('happy cli-proxy keys create');
        expect(output).toContain('happy cli-proxy uninstall [--purge]');
        expect(output).toContain('happy services');
    });

    it('prints stable status JSON without exposing client key secrets', async () => {
        const home = tempHome();
        mkdirSync(join(home, 'cli-proxy'), { recursive: true });
        writeFileSync(join(home, 'cli-proxy', 'config.json'), JSON.stringify({
            v: 1,
            enabled: true,
            host: '127.0.0.1',
            port: 8317,
            managementKey: 'm'.repeat(32),
            apiKeys: [{ id: 'key_1', label: 'Codex', secret: 'hpy_local_secret', createdAt: 1 }],
        }));
        callServicesCliProxyStatus.mockResolvedValue({
            ok: true,
            value: {
                id: 'cli-proxy',
                kind: 'machine-service',
                state: 'ready',
                enabled: true,
                version: '8.2.0',
                baseUrl: 'http://127.0.0.1:8317',
                listen: { host: '127.0.0.1', port: 8317 },
                endpoints: [{ id: 'openai', baseUrl: 'http://127.0.0.1:8317/v1' }],
                apiKeys: [{ id: 'key_1', label: 'Codex', key: 'hpy_service_secret', createdAt: 1 }],
                pid: 4242,
                updatedAt: 2,
            },
        });
        const { handleCliProxyCommand } = await loadCommand();
        logSpy.mockClear();
        await handleCliProxyCommand(['status', '--json']);
        expect(logSpy).toHaveBeenCalledTimes(1);
        const payload = JSON.parse(String(logSpy.mock.calls[0]![0]));
        expect(payload).toMatchObject({
            installed: null,
            binaryExists: false,
            servicesReachable: true,
            servicesError: null,
            service: {
                state: 'ready',
                enabled: true,
                version: '8.2.0',
                baseUrl: 'http://127.0.0.1:8317',
                endpoints: [{ id: 'openai', baseUrl: 'http://127.0.0.1:8317/v1' }],
                apiKeys: [{ id: 'key_1', label: 'Codex', createdAt: 1 }],
                pid: 4242,
            },
            localConfig: { enabled: true, host: '127.0.0.1', port: 8317, apiKeyCount: 1 },
            projectedAccounts: 0,
        });
        const serialized = JSON.stringify(payload);
        expect(serialized).not.toContain('hpy_service_secret');
        expect(serialized).not.toContain('hpy_local_secret');
        expect(serialized).not.toContain('m'.repeat(32));
    });

    it('reports status locally when local services are unavailable', async () => {
        tempHome();
        callServicesCliProxyStatus.mockResolvedValue({
            ok: false,
            error: 'Happy local services are not running',
        });
        const { handleCliProxyCommand } = await loadCommand();
        logSpy.mockClear();
        await handleCliProxyCommand(['status', '--json']);
        const payload = JSON.parse(String(logSpy.mock.calls[0]![0]));
        expect(payload).toMatchObject({
            installed: null,
            servicesReachable: false,
            servicesError: 'Happy local services are not running',
            service: null,
            localConfig: null,
        });
    });

    it('starts the proxy through local services rather than the daemon', async () => {
        tempHome();
        startServicesCliProxy.mockResolvedValue({
            ok: true,
            value: {
                success: true,
                service: {
                    state: 'ready',
                    pid: 777,
                    baseUrl: 'http://127.0.0.1:8317',
                },
            },
        });
        const { handleCliProxyCommand } = await loadCommand();
        logSpy.mockClear();
        await handleCliProxyCommand(['start']);
        expect(startServicesCliProxy).toHaveBeenCalledTimes(1);
        const output = logSpy.mock.calls.map((call) => String(call[0])).join('\n');
        expect(output).toContain('CLI proxy started: ready');
        expect(output).toContain('pid 777');
    });

    it('does not restart an enabled proxy when update finds the pinned version already installed', async () => {
        tempHome();
        installCliProxy.mockResolvedValue({
            status: 'up-to-date',
            manifest: { version: '8.2.0', target: 'darwin-aarch64' },
            binaryPath: '/tmp/cli-proxy-api',
            previousManifest: null,
            hadPreviousBinary: false,
        });
        callServicesCliProxyStatus.mockResolvedValue({
            ok: true,
            value: { enabled: true, state: 'ready' },
        });
        const { handleCliProxyCommand } = await loadCommand();
        logSpy.mockClear();
        await handleCliProxyCommand(['update']);
        expect(restartServicesCliProxy).not.toHaveBeenCalled();
        expect(finalizeCliProxyInstall).not.toHaveBeenCalled();
        const output = logSpy.mock.calls.map((call) => String(call[0])).join('\n');
        expect(output).toContain('already installed');
    });

    it('restarts the local services module after changing the binary when it is enabled', async () => {
        tempHome();
        installCliProxy.mockResolvedValue({
            status: 'updated',
            manifest: { version: '8.2.0', target: 'darwin-aarch64' },
            binaryPath: '/tmp/cli-proxy-api',
            previousManifest: { version: '8.1.0' },
            hadPreviousBinary: true,
        });
        callServicesCliProxyStatus.mockResolvedValue({
            ok: true,
            value: { enabled: true, state: 'ready' },
        });
        restartServicesCliProxy.mockResolvedValue({
            ok: true,
            value: {
                success: true,
                service: { state: 'ready', pid: 901, baseUrl: 'http://127.0.0.1:8317' },
            },
        });
        const { handleCliProxyCommand } = await loadCommand();
        logSpy.mockClear();
        await handleCliProxyCommand(['update', '--force']);
        expect(installCliProxy).toHaveBeenCalledWith(expect.objectContaining({ force: true }));
        expect(restartServicesCliProxy).toHaveBeenCalledTimes(1);
        expect(finalizeCliProxyInstall).toHaveBeenCalledTimes(1);
        const output = logSpy.mock.calls.map((call) => String(call[0])).join('\n');
        expect(output).toContain('CLIProxyAPI service ready (pid 901)');
    });

    it('leaves a disabled module stopped after a fresh install', async () => {
        tempHome();
        installCliProxy.mockResolvedValue({
            status: 'installed',
            manifest: { version: '8.2.0', target: 'darwin-aarch64' },
            binaryPath: '/tmp/cli-proxy-api',
            previousManifest: null,
            hadPreviousBinary: false,
        });
        callServicesCliProxyStatus.mockResolvedValue({
            ok: true,
            value: { enabled: false, state: 'stopped' },
        });
        const { handleCliProxyCommand } = await loadCommand();
        logSpy.mockClear();
        await handleCliProxyCommand(['install']);
        expect(restartServicesCliProxy).not.toHaveBeenCalled();
        expect(finalizeCliProxyInstall).toHaveBeenCalledTimes(1);
    });
});
