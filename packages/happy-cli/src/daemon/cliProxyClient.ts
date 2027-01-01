/**
 * Daemon-side client facade for the CLIProxyAPI module owned by the independent local services
 * process. The daemon does not spawn or supervise the proxy; it exposes the same status/control
 * surface over LAN/server RPC to the App and keeps its machine capability provider in sync.
 */

import {
    CLI_PROXY_CAPABILITY_ID,
    CLI_PROXY_CAPABILITY_VERSION,
    CLI_PROXY_DEFAULT_HOST,
    CLI_PROXY_DEFAULT_PORT,
    CLI_PROXY_PROVIDER_ID,
    type CliProxyActionResult,
    type CliProxyControlSurface,
    type CliProxyEndpoint,
    type CliProxyKeyResult,
    type CliProxyServiceSnapshot,
} from '@/services/cliProxyService';
import {
    callServicesCliProxyStatus,
    createServicesCliProxyKey,
    restartServicesCliProxy,
    revokeServicesCliProxyKey,
    startServicesCliProxy,
    stopServicesCliProxy,
    updateServicesCliProxyConfig,
} from '@/services/controlClient';
import type { CapabilityProviderRegistration } from './machineCapabilities';

function endpointsFor(baseUrl: string): CliProxyEndpoint[] {
    return [
        { id: 'anthropic', baseUrl },
        { id: 'openai', baseUrl: `${baseUrl}/v1` },
        { id: 'gemini', baseUrl },
    ];
}

export function cliProxyProviderRegistration(
    snapshot: CliProxyServiceSnapshot,
): CapabilityProviderRegistration {
    const available = snapshot.state === 'ready';
    const reason = available
        ? undefined
        : {
            code: snapshot.state === 'not-installed' ? 'not-installed'
                : snapshot.state === 'error' ? 'error'
                    : snapshot.enabled ? 'starting' : 'stopped',
            message: snapshot.lastError
                ?? (snapshot.state === 'not-installed'
                    ? 'CLIProxyAPI is not installed on this machine.'
                    : snapshot.enabled
                        ? 'CLIProxyAPI is starting.'
                        : 'CLIProxyAPI is stopped.'),
            retryable: snapshot.state === 'starting',
        };
    return {
        providerId: CLI_PROXY_PROVIDER_ID,
        providerKind: 'managed-service',
        capabilities: [{
            id: CLI_PROXY_CAPABILITY_ID,
            version: CLI_PROXY_CAPABILITY_VERSION,
            kind: 'machine-service',
            state: available ? 'available' : 'unavailable',
            attributes: {
                enabled: snapshot.enabled,
                listen: snapshot.listen,
                baseUrl: snapshot.baseUrl,
            },
            ...(reason ? { reason } : {}),
        }],
    };
}

function unavailableSnapshot(error: string): CliProxyServiceSnapshot {
    const baseUrl = `http://${CLI_PROXY_DEFAULT_HOST}:${CLI_PROXY_DEFAULT_PORT}`;
    return {
        id: CLI_PROXY_CAPABILITY_ID,
        kind: 'machine-service',
        state: 'error',
        enabled: false,
        baseUrl,
        listen: { host: CLI_PROXY_DEFAULT_HOST, port: CLI_PROXY_DEFAULT_PORT },
        endpoints: endpointsFor(baseUrl),
        apiKeys: [],
        lastError: error,
        updatedAt: Date.now(),
    };
}

export class CliProxyClient implements CliProxyControlSurface {
    private snapshot: CliProxyServiceSnapshot;
    private readonly onProviderChange?: (provider: CapabilityProviderRegistration) => void;
    private readonly log: (message: string) => void;
    private lastProviderKey = '';

    constructor(options: {
        onProviderChange?: (provider: CapabilityProviderRegistration) => void;
        log?: (message: string) => void;
    } = {}) {
        this.onProviderChange = options.onProviderChange;
        this.log = options.log ?? (() => {});
        this.snapshot = unavailableSnapshot('Happy local services have not reported CLI proxy status yet.');
    }

    /** Sync view used when registering the provider before the first services query completes. */
    providerRegistration(): CapabilityProviderRegistration {
        return cliProxyProviderRegistration(this.snapshot);
    }

    private applySnapshot(snapshot: CliProxyServiceSnapshot): void {
        this.snapshot = snapshot;
        const provider = cliProxyProviderRegistration(snapshot);
        const key = JSON.stringify(provider);
        if (key === this.lastProviderKey) return;
        this.lastProviderKey = key;
        this.onProviderChange?.(provider);
    }

    /** Refresh the capability provider from the independent local services process. */
    async refreshProvider(): Promise<CliProxyServiceSnapshot> {
        const result = await callServicesCliProxyStatus();
        const snapshot = result.ok ? result.value : unavailableSnapshot(result.error);
        this.applySnapshot(snapshot);
        return snapshot;
    }

    async status(): Promise<CliProxyServiceSnapshot> {
        return await this.refreshProvider();
    }

    private async runAction(
        label: string,
        action: () => Promise<
            | { ok: true; value: CliProxyActionResult }
            | { ok: false; error: string }
        >,
    ): Promise<CliProxyActionResult> {
        const response = await action();
        if (!response.ok) {
            const service = unavailableSnapshot(response.error);
            this.applySnapshot(service);
            this.log(`${label} failed: ${response.error}`);
            return { success: false, service, error: response.error };
        }
        this.applySnapshot(response.value.service);
        return response.value;
    }

    async start(): Promise<CliProxyActionResult> {
        return await this.runAction('start', startServicesCliProxy);
    }

    async stop(): Promise<CliProxyActionResult> {
        return await this.runAction('stop', stopServicesCliProxy);
    }

    async restart(): Promise<CliProxyActionResult> {
        return await this.runAction('restart', restartServicesCliProxy);
    }

    async updateConfig(patch: { port?: unknown; host?: unknown }): Promise<CliProxyActionResult> {
        return await this.runAction('update config', () => updateServicesCliProxyConfig(patch));
    }

    async createKey(label?: string): Promise<CliProxyKeyResult> {
        const response = await createServicesCliProxyKey(label);
        if (!response.ok) {
            const service = unavailableSnapshot(response.error);
            this.applySnapshot(service);
            this.log(`create key failed: ${response.error}`);
            return { success: false, service, error: response.error };
        }
        this.applySnapshot(response.value.service);
        return response.value;
    }

    async revokeKey(keyId: string): Promise<CliProxyActionResult> {
        return await this.runAction('revoke key', () => revokeServicesCliProxyKey(keyId));
    }
}
