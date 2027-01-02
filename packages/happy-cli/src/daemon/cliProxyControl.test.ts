import { afterEach, describe, expect, it, vi } from 'vitest';
import { startDaemonControlServer } from './controlServer';

type ControlServerOptions = Parameters<typeof startDaemonControlServer>[0];

function baseOptions(cliProxy?: ControlServerOptions['cliProxy']): ControlServerOptions {
    return {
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
        ...(cliProxy ? { cliProxy } : {}),
    } as unknown as ControlServerOptions;
}

describe('daemon CLI proxy control routes', () => {
    const stops: Array<() => Promise<void>> = [];

    afterEach(async () => {
        while (stops.length > 0) await stops.pop()!();
    });

    it('exposes status, lifecycle, and key metadata through loopback routes', async () => {
        const snapshot = {
            id: 'cli-proxy',
            kind: 'machine-service',
            state: 'ready',
            enabled: true,
            version: '8.2.0',
            baseUrl: 'http://127.0.0.1:8317',
            listen: { host: '127.0.0.1', port: 8317 },
            endpoints: [{ id: 'openai', baseUrl: 'http://127.0.0.1:8317/v1' }],
            apiKeys: [{ id: 'key_1', label: 'Codex CLI', key: 'hpy_secret_value', createdAt: 123 }],
            pid: 4242,
            updatedAt: 1,
        };
        const cliProxy = {
            status: vi.fn(async () => snapshot),
            start: vi.fn(async () => ({ success: true, service: snapshot })),
            stop: vi.fn(async () => ({ success: true, service: { ...snapshot, state: 'stopped', enabled: false } })),
            restart: vi.fn(async () => ({ success: true, service: snapshot })),
            createKey: vi.fn(async (label?: string) => ({
                success: true,
                service: snapshot,
                key: { id: 'key_2', label: label ?? 'Key 2', createdAt: 456 },
                secret: 'hpy_new_secret',
            })),
            revokeKey: vi.fn(async () => ({ success: true, service: snapshot })),
        };
        const server = await startDaemonControlServer(baseOptions(cliProxy as unknown as ControlServerOptions['cliProxy']));
        stops.push(server.stop);
        const url = (path: string) => `http://127.0.0.1:${server.port}${path}`;
        const post = async (path: string, body: Record<string, unknown> = {}) => {
            const response = await fetch(url(path), {
                method: 'POST',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(body),
            });
            return { status: response.status, json: await response.json() as Record<string, any> };
        };

        const status = await fetch(url('/cli-proxy/status')).then((r) => r.json()) as Record<string, any>;
        expect(status.service).toMatchObject({ state: 'ready', version: '8.2.0', pid: 4242 });

        const keys = await fetch(url('/cli-proxy/keys')).then((r) => r.json()) as Record<string, any>;
        expect(keys).toEqual({ keys: [{ id: 'key_1', label: 'Codex CLI', createdAt: 123 }] });
        expect(JSON.stringify(keys)).not.toContain('hpy_secret_value');

        expect((await post('/cli-proxy/keys', { label: 'New Tool' })).json).toMatchObject({
            key: { id: 'key_2', label: 'New Tool' },
            secret: 'hpy_new_secret',
        });
        expect(cliProxy.createKey).toHaveBeenCalledWith('New Tool');

        expect((await post('/cli-proxy/keys/key_1/revoke')).json.success).toBe(true);
        expect(cliProxy.revokeKey).toHaveBeenCalledWith('key_1');
        expect((await post('/cli-proxy/start')).json.success).toBe(true);
        expect((await post('/cli-proxy/stop')).json.service.state).toBe('stopped');
        expect((await post('/cli-proxy/restart')).json.success).toBe(true);
    });

    it('returns 404 when the daemon does not expose the CLI proxy service', async () => {
        const server = await startDaemonControlServer(baseOptions());
        stops.push(server.stop);
        const response = await fetch(`http://127.0.0.1:${server.port}/cli-proxy/status`);
        expect(response.status).toBe(404);
    });

    it('returns the service error message when an action throws', async () => {
        const cliProxy = {
            status: async () => ({} as any),
            start: async () => { throw new Error('spawn failed'); },
            stop: async () => ({} as any),
            restart: async () => ({} as any),
            createKey: async () => ({} as any),
            revokeKey: async () => ({} as any),
        };
        const server = await startDaemonControlServer(baseOptions(cliProxy as unknown as ControlServerOptions['cliProxy']));
        stops.push(server.stop);
        const response = await fetch(`http://127.0.0.1:${server.port}/cli-proxy/start`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: '{}',
        });
        expect(response.status).toBe(500);
        expect(await response.json()).toEqual({ error: 'spawn failed' });
    });
});
