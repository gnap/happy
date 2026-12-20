import React from 'react';
import TestRenderer, { act } from 'react-test-renderer';
import { beforeEach, describe, expect, it, vi } from 'vitest';

(globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;

const env = vi.hoisted(() => ({
    connections: {
        github: {
            provider: 'github' as const,
            login: 'octocat',
            userId: 1,
            token: 'token',
            scopes: [],
            connectedAt: 1,
            lastVerifiedAt: 1,
        },
        bitbucket: null as null | {
            provider: 'bitbucket';
            email: string;
            accountId: string;
            displayName: string;
            token: string;
            connectedAt: number;
            lastVerifiedAt: number;
        },
    },
    machineKey: new Uint8Array(32).fill(7),
    listProviderSshKeys: vi.fn(),
    addProviderSshKey: vi.fn(),
    deleteProviderSshKey: vi.fn(),
}));

vi.mock('expo-router', async () => {
    const ReactModule = await import('react');
    return {
        useFocusEffect: (callback: () => void) => {
            ReactModule.useEffect(callback, [callback]);
        },
    };
});

vi.mock('@/sync/sync', () => ({
    sync: {
        getMachineKey: (machineId: string) => machineId === 'machine-1' && env.machineKey.length > 0 ? env.machineKey : null,
    },
}));

vi.mock('@/sync/gitProviders/store', () => ({
    useGitProviderConnection: (provider: 'github' | 'bitbucket') => ({
        connection: env.connections[provider],
        entry: { loaded: true },
        save: vi.fn(),
        ensureConnection: async () => env.connections[provider],
        withConnection: async (run: (connection: any) => Promise<unknown>) => {
            const connection = env.connections[provider];
            if (!connection) throw new Error('Not connected');
            return await run(connection);
        },
    }),
}));

vi.mock('@/sync/gitProviders/machineKeys', () => ({
    deriveMachineSshKey: vi.fn(async () => ({
        machineId: 'machine-1',
        hostname: 'mac-mini',
        key: 'ssh-ed25519 FAKE',
        publicKey: 'ssh-ed25519 FAKE mac-mini',
        fingerprint: 'SHA256:test',
    })),
    machineSshHostname: vi.fn(() => 'mac-mini'),
}));

vi.mock('@/sync/gitProviders/sshKeys', () => ({
    listProviderSshKeys: env.listProviderSshKeys,
    addProviderSshKey: env.addProviderSshKey,
    deleteProviderSshKey: env.deleteProviderSshKey,
    findProviderKeyForPublicKey: (keys: Array<{ publicKey: string }>, publicKey: string) => {
        const canonical = (value: string) => value.trim().split(/\s+/).slice(0, 2).join(' ');
        return keys.find((key) => canonical(key.publicKey) === canonical(publicKey));
    },
}));

import { useMachineGitAuthorizations, type MachineGitAuthorizations } from './useMachineGitAuthorizations';

let latest: MachineGitAuthorizations | null = null;

function Harness() {
    latest = useMachineGitAuthorizations({ machineId: 'machine-1', host: 'mac-mini' });
    return null;
}

async function renderHook() {
    let renderer: TestRenderer.ReactTestRenderer;
    await act(async () => {
        renderer = TestRenderer.create(React.createElement(Harness));
    });
    await act(async () => {
        await Promise.resolve();
        await Promise.resolve();
    });
    return renderer!;
}

describe('useMachineGitAuthorizations', () => {
    beforeEach(() => {
        latest = null;
        vi.clearAllMocks();
        env.machineKey = new Uint8Array(32).fill(7);
        env.connections.github = {
            provider: 'github',
            login: 'octocat',
            userId: 1,
            token: 'token',
            scopes: [],
            connectedAt: 1,
            lastVerifiedAt: 1,
        } as any;
        env.connections.bitbucket = null;
        env.listProviderSshKeys.mockResolvedValue([]);
        env.addProviderSshKey.mockResolvedValue({
            provider: 'github',
            remoteKeyId: 'remote-1',
            publicKey: 'ssh-ed25519 FAKE mac-mini',
            fingerprint: 'SHA256:test',
            label: 'mac-mini',
        });
        env.deleteProviderSshKey.mockResolvedValue(undefined);
    });

    it('loads provider authorization and toggles the machine key', async () => {
        const renderer = await renderHook();
        await vi.waitFor(() => expect(latest?.machineKey).not.toBeNull());
        await vi.waitFor(() => expect(latest?.providers.github.loading).toBe(false));

        expect(latest?.providers.github).toMatchObject({
            connected: true,
            account: 'octocat',
            authorized: false,
        });
        expect(latest?.providers.bitbucket.connected).toBe(false);

        await act(async () => {
            await latest!.setAuthorized('github', true);
        });
        expect(env.addProviderSshKey).toHaveBeenCalledWith(
            expect.objectContaining({ provider: 'github' }),
            { key: 'ssh-ed25519 FAKE mac-mini', label: 'mac-mini' },
        );
        expect(latest?.providers.github.authorized).toBe(true);

        await act(async () => {
            await latest!.setAuthorized('github', false);
        });
        expect(env.deleteProviderSshKey).toHaveBeenCalledWith(
            expect.objectContaining({ provider: 'github' }),
            'remote-1',
        );
        expect(latest?.providers.github.authorized).toBe(false);

        await act(async () => { renderer.unmount(); });
    });

    it('starts authorized when the provider already has the machine key', async () => {
        env.listProviderSshKeys.mockResolvedValue([{
            provider: 'github',
            remoteKeyId: 'existing-key',
            publicKey: 'ssh-ed25519 FAKE older-comment',
            fingerprint: 'SHA256:test',
            label: 'mac-mini',
        }]);
        const renderer = await renderHook();
        await vi.waitFor(() => expect(latest?.providers.github.loading).toBe(false));
        expect(latest?.providers.github.authorized).toBe(true);

        await act(async () => {
            await latest!.setAuthorized('github', false);
        });
        expect(env.deleteProviderSshKey).toHaveBeenCalledWith(
            expect.objectContaining({ provider: 'github' }),
            'existing-key',
        );
        expect(latest?.providers.github.authorized).toBe(false);
        await act(async () => { renderer.unmount(); });
    });

    it('reports a machine whose key is not available on this device', async () => {
        env.machineKey = new Uint8Array(0);
        const renderer = await renderHook();
        await vi.waitFor(() => expect(latest?.machineKeyLoading).toBe(false));
        expect(latest?.machineKey).toBeNull();
        expect(latest?.providers.github.authorized).toBe(false);
        await act(async () => { renderer.unmount(); });
    });
});
