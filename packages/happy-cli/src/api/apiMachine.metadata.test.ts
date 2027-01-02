import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const state = vi.hoisted(() => ({ happyHome: '/tmp/happy-machine-metadata-test' }));

vi.mock('@/configuration', () => ({
    configuration: {
        get happyHomeDir() {
            return state.happyHome;
        },
        currentCliVersion: '0.14.0-test',
        serverUrl: 'http://127.0.0.1:1',
    },
    serverHttpsAgent: undefined,
}));

vi.mock('@/ui/logger', () => ({
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
}));

import { ApiMachineClient } from './apiMachine';
import { decrypt, encodeBase64, encrypt } from './encryption';
import { decodeBase64 } from './encryption';
import type { Machine, MachineMetadata } from './types';

const machineKey = new Uint8Array(32).fill(9);
const baseMetadata: MachineMetadata = {
    host: 'host-1',
    platform: 'linux',
    happyCliVersion: '0.14.0-test',
    homeDir: '/home/test',
    happyHomeDir: '/home/test/.happy',
    happyLibDir: '/home/test/happy',
};

describe('ApiMachineClient.updateMachineMetadataFromLan', () => {
    let home: string;

    beforeEach(() => {
        home = mkdtempSync(join(tmpdir(), 'happy-machine-metadata-'));
        state.happyHome = home;
    });

    afterEach(() => {
        rmSync(home, { recursive: true, force: true });
    });

    function clientWith(metadataVersion = 0) {
        const machine: Machine = {
            id: 'machine-1',
            encryptionKey: machineKey,
            encryptionVariant: 'dataKey',
            metadata: { ...baseMetadata },
            metadataVersion,
            daemonState: null,
            daemonStateVersion: 0,
        };
        return { machine, client: new ApiMachineClient('token', machine) };
    }

    function encrypted(metadata: MachineMetadata & { displayName?: string }): string {
        return encodeBase64(encrypt(machineKey, 'dataKey', metadata));
    }

    it('accepts and queues an edit locally when the server is unreachable', async () => {
        const { client, machine } = clientWith(0);
        const next = { ...baseMetadata, displayName: 'Renamed over LAN' };
        const answer = await client.updateMachineMetadataFromLan({
            metadata: encrypted(next),
            expectedVersion: 0,
        });

        expect(answer).toMatchObject({ result: 'success', version: 1 });
        expect(machine.metadataVersion).toBe(1);
        expect(machine.metadata).toEqual(next);
        expect(existsSync(join(home, 'machine-metadata-pending.json'))).toBe(true);
    });

    it('answers version-mismatch with the current ciphertext and keeps state', async () => {
        const { client, machine } = clientWith(2);
        const answer = await client.updateMachineMetadataFromLan({
            metadata: encrypted({ ...baseMetadata, displayName: 'Stale writer' }),
            expectedVersion: 1,
        });

        expect(answer.result).toBe('version-mismatch');
        if (answer.result !== 'version-mismatch') return;
        expect(answer.version).toBe(2);
        expect(decrypt(machineKey, 'dataKey', decodeBase64(answer.metadata))).toEqual(baseMetadata);
        expect(machine.metadataVersion).toBe(2);
        expect(machine.metadata).toEqual(baseMetadata);
    });

    it('syncs served route names into metadata and clears them when none remain', async () => {
        writeFileSync(join(home, 'proxy-routes.json'), JSON.stringify({ 'route-a': 57316 }));
        const { client, machine } = clientWith(0);
        machine.metadata = { ...baseMetadata, proxyRoutes: ['stale'] };

        await client.syncStaticMachineMetadata();
        expect(machine.metadata?.proxyRoutes).toEqual(['route-a']);

        rmSync(join(home, 'proxy-routes.json'));
        await client.syncStaticMachineMetadata();
        expect(machine.metadata?.proxyRoutes).toBeUndefined();
    });

    it('refuses metadata encrypted for another key', async () => {
        const { client, machine } = clientWith(0);
        const answer = await client.updateMachineMetadataFromLan({
            metadata: encodeBase64(encrypt(new Uint8Array(32).fill(7), 'dataKey', baseMetadata)),
            expectedVersion: 0,
        });

        expect(answer).toEqual({ result: 'error', message: 'metadata is not encrypted for this machine' });
        expect(machine.metadataVersion).toBe(0);
    });
});
