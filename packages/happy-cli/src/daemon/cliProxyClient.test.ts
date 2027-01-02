import { beforeEach, describe, expect, it, vi } from 'vitest';

const {
    callServicesCliProxyStatus,
    createServicesCliProxyKey,
    restartServicesCliProxy,
    revokeServicesCliProxyKey,
    startServicesCliProxy,
    stopServicesCliProxy,
    updateServicesCliProxyConfig,
} = vi.hoisted(() => ({
    callServicesCliProxyStatus: vi.fn(),
    createServicesCliProxyKey: vi.fn(),
    restartServicesCliProxy: vi.fn(),
    revokeServicesCliProxyKey: vi.fn(),
    startServicesCliProxy: vi.fn(),
    stopServicesCliProxy: vi.fn(),
    updateServicesCliProxyConfig: vi.fn(),
}));

vi.mock('@/services/controlClient', () => ({
    callServicesCliProxyStatus,
    createServicesCliProxyKey,
    restartServicesCliProxy,
    revokeServicesCliProxyKey,
    startServicesCliProxy,
    stopServicesCliProxy,
    updateServicesCliProxyConfig,
}));

import { CliProxyClient } from './cliProxyClient';

function snapshot(overrides: Record<string, unknown> = {}) {
    return {
        id: 'cli-proxy',
        kind: 'machine-service',
        state: 'ready',
        enabled: true,
        version: '8.2.0',
        baseUrl: 'http://127.0.0.1:8317',
        listen: { host: '127.0.0.1', port: 8317 },
        endpoints: [{ id: 'openai', baseUrl: 'http://127.0.0.1:8317/v1' }],
        apiKeys: [],
        pid: 4242,
        updatedAt: 1,
        ...overrides,
    };
}

describe('daemon CLI proxy client facade', () => {
    beforeEach(() => {
        callServicesCliProxyStatus.mockReset();
        createServicesCliProxyKey.mockReset();
        restartServicesCliProxy.mockReset();
        revokeServicesCliProxyKey.mockReset();
        startServicesCliProxy.mockReset();
        stopServicesCliProxy.mockReset();
        updateServicesCliProxyConfig.mockReset();
    });

    it('reflects local services status in the machine capability provider', async () => {
        const onProviderChange = vi.fn();
        const client = new CliProxyClient({ onProviderChange });
        expect(client.providerRegistration().capabilities[0]).toMatchObject({
            id: 'cli-proxy',
            kind: 'machine-service',
            state: 'unavailable',
        });

        callServicesCliProxyStatus.mockResolvedValue({ ok: true, value: snapshot() });
        const status = await client.status();
        expect(status.state).toBe('ready');
        expect(client.providerRegistration()).toMatchObject({
            providerId: 'service:cli-proxy',
            providerKind: 'managed-service',
            capabilities: [{
                id: 'cli-proxy',
                version: 1,
                kind: 'machine-service',
                state: 'available',
            }],
        });
        expect(onProviderChange).toHaveBeenCalledTimes(1);

        // Same capability state does not churn the registry.
        await client.refreshProvider();
        expect(onProviderChange).toHaveBeenCalledTimes(1);
    });

    it('reports local services unavailability without throwing to LAN/RPC callers', async () => {
        const client = new CliProxyClient();
        callServicesCliProxyStatus.mockResolvedValue({
            ok: false,
            error: 'Happy local services are not running',
        });
        const status = await client.status();
        expect(status).toMatchObject({
            state: 'error',
            enabled: false,
            apiKeys: [],
            lastError: 'Happy local services are not running',
        });
        startServicesCliProxy.mockResolvedValue({
            ok: false,
            error: 'Happy local services are not running',
        });
        const start = await client.start();
        expect(start).toMatchObject({
            success: false,
            error: 'Happy local services are not running',
        });
        expect(start.service.lastError).toBe('Happy local services are not running');
    });

    it('delegates lifecycle and key operations to local services', async () => {
        const client = new CliProxyClient();
        const ready = snapshot();
        startServicesCliProxy.mockResolvedValue({ ok: true, value: { success: true, service: ready } });
        expect(await client.start()).toMatchObject({ success: true, service: { state: 'ready' } });

        const created = {
            success: true,
            service: ready,
            key: { id: 'key_1', label: 'Codex', createdAt: 1 },
            secret: 'hpy_secret',
        };
        createServicesCliProxyKey.mockResolvedValue({ ok: true, value: created });
        expect(await client.createKey('Codex')).toEqual(created);

        revokeServicesCliProxyKey.mockResolvedValue({
            ok: true,
            value: { success: true, service: ready },
        });
        expect(await client.revokeKey('key_1')).toMatchObject({ success: true });
        expect(revokeServicesCliProxyKey).toHaveBeenCalledWith('key_1');

        updateServicesCliProxyConfig.mockResolvedValue({
            ok: true,
            value: { success: true, service: snapshot({ listen: { host: '127.0.0.1', port: 9317 } }) },
        });
        expect(await client.updateConfig({ port: 9317 })).toMatchObject({
            success: true,
            service: { listen: { port: 9317 } },
        });
        expect(updateServicesCliProxyConfig).toHaveBeenCalledWith({ port: 9317 });
    });
});
