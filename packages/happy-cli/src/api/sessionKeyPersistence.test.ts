import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';

const state = vi.hoisted(() => ({ happyHome: '/tmp/happy-key-test' }));

vi.mock('@/configuration', () => ({
    configuration: {
        get happyHomeDir() {
            return state.happyHome;
        },
        serverUrl: 'http://127.0.0.1:1',
    },
    serverHttpsAgent: undefined,
}));

vi.mock('@/ui/logger', () => ({
    logger: { debug: () => {}, info: () => {}, warn: () => {}, error: () => {} },
}));

import { ApiClient } from './api';
import { persistSessionKey, readLegacySessionKey, readSessionKey } from './sessionKeyPersistence';

describe('session content key persistence', () => {
    let home: string;

    beforeEach(() => {
        home = mkdtempSync(join(tmpdir(), 'happy-session-key-'));
        state.happyHome = home;
    });

    afterEach(() => {
        rmSync(home, { recursive: true, force: true });
    });

    const dataKeyClient = async () => ApiClient.create({
        token: 'token',
        encryption: {
            type: 'dataKey',
            publicKey: new Uint8Array(32),
            machineKey: new Uint8Array(32),
        },
    });

    it('uses the key persisted for the tag before a caller-provided key', async () => {
        // The daemon mints and persists the tag's key before spawning the child so the accepted
        // answer can hand the App a key it can decrypt. A child that then preferred its own stale
        // copy would encrypt with a different key, and the App's metadata updates would fail to
        // decrypt, turning the fresh chat into an anonymous "unknown" row.
        const api = await dataKeyClient();
        const minted = new Uint8Array(32).fill(7);
        const callerProvided = new Uint8Array(32).fill(9);
        persistSessionKey('tag-1', minted);

        const resolved = api.resolveSessionEncryption('tag-1', callerProvided);

        expect(resolved.encryptionKey).toEqual(minted);
        expect(readSessionKey('tag-1')).toEqual(minted);
    });

    it('accepts the caller key for a tag that has no persisted key yet', async () => {
        const api = await dataKeyClient();
        const restored = new Uint8Array(32).fill(5);

        const resolved = api.resolveSessionEncryption('tag-2', restored);

        expect(resolved.encryptionKey).toEqual(restored);
        expect(readSessionKey('tag-2')).toEqual(restored);
    });

    it('reads the legacy agent key for a tag, preferring the tag file over the shared one', () => {
        const tag = 'legacy-tag';
        const shared = new Uint8Array(32).fill(1);
        const perTag = new Uint8Array(32).fill(2);
        writeFileSync(join(home, 'claude-session-key'), Buffer.from(shared).toString('base64'));
        expect(readLegacySessionKey(tag, 'claude')).toEqual(shared);

        writeFileSync(join(home, `claude-session-key-${tag}`), Buffer.from(perTag).toString('base64'));
        expect(readLegacySessionKey(tag, 'claude')).toEqual(perTag);
        expect(readLegacySessionKey('another-tag', 'claude')).toEqual(shared);
        expect(readLegacySessionKey(tag, 'cursor')).toBeNull();
        expect(readLegacySessionKey(tag, 'codex')).toEqual(perTag);
    });
});
