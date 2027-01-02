import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import nacl from 'tweetnacl';
import { afterEach, describe, expect, it } from 'vitest';

import {
    decryptVaultSnapshot,
    findVaultProfile,
    loadOrCreateVaultKeyPair,
    ProfileVaultClient,
    vaultIdOf,
    vaultKeyProof,
    vaultReadMessage,
    vaultSigningMessage,
    type VaultEnvelope,
    type VaultPayload,
    type VaultSnapshot,
} from './profileVault';
import { deriveRelayIdentity } from './relay/identity';

const roots: string[] = [];
afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function sealBox(bytes: Uint8Array, recipientPublicKey: Uint8Array): string {
    const ephemeral = nacl.box.keyPair();
    const nonce = nacl.randomBytes(nacl.box.nonceLength);
    const ciphertext = nacl.box(bytes, nonce, recipientPublicKey, ephemeral.secretKey);
    const bundle = new Uint8Array(32 + 24 + ciphertext.length);
    bundle.set(ephemeral.publicKey, 0);
    bundle.set(nonce, 32);
    bundle.set(ciphertext, 32 + 24);
    return Buffer.from(bundle).toString('base64');
}

function fixture(home: string) {
    const account = nacl.sign.keyPair();
    const machineKey = new Uint8Array(32).fill(7);
    const machineTag = deriveRelayIdentity(machineKey).tag;
    const keyPair = loadOrCreateVaultKeyPair(home);
    const vaultId = vaultIdOf(account.publicKey);
    const payload: VaultPayload = {
        schema: 1,
        vaultId,
        version: 1,
        sourceSettingsVersion: 42,
        memoryGitRemote: 'git@ssh.bitbucket.org:gnap/mymemory.git',
        profiles: [{
            id: 'profile-a',
            name: 'Profile A',
            environmentVariables: { ANTHROPIC_BASE_URL: 'https://llm.example', ANTHROPIC_AUTH_TOKEN: 'secret-token' },
        }],
        publishedAt: 1_700_000_000_000,
    };
    const dek = nacl.randomBytes(32);
    const nonce = nacl.randomBytes(nacl.secretbox.nonceLength);
    const ciphertext = nacl.secretbox(
        new TextEncoder().encode(JSON.stringify(payload)),
        nonce,
        dek,
    );
    const envelope: VaultEnvelope = {
        vaultId,
        version: 1,
        keyEpoch: 'epoch-1',
        nonce: Buffer.from(nonce).toString('base64'),
        ciphertext: Buffer.from(ciphertext).toString('base64'),
        wraps: [
            { recipient: machineTag, kind: 'daemon', box: sealBox(dek, keyPair.publicKey) },
            { recipient: 'account', kind: 'account', box: sealBox(dek, keyPair.publicKey) },
        ],
        updatedAt: 1_700_000_000_000,
    };
    const proof = Buffer.from(nacl.sign.detached(
        new TextEncoder().encode(vaultSigningMessage(vaultId, 1, envelope)),
        account.secretKey,
    )).toString('base64');
    const snapshot: VaultSnapshot = { version: 1, envelope, proof };
    return { account, machineKey, machineTag, keyPair, vaultId, payload, envelope, snapshot };
}

describe('profile vault decryption', () => {
    it('verifies the account signature and decrypts only through this machine wrap', () => {
        const home = mkdtempSync(join(tmpdir(), 'happy-vault-'));
        roots.push(home);
        const f = fixture(home);

        const decrypted = decryptVaultSnapshot(f.snapshot, {
            vaultId: f.vaultId,
            accountPublicKey: f.account.publicKey,
            machineTag: f.machineTag,
            keyPair: f.keyPair,
        });
        expect(decrypted.version).toBe(1);
        expect(decrypted.payload.sourceSettingsVersion).toBe(42);
        expect(decrypted.payload.memoryGitRemote).toBe('git@ssh.bitbucket.org:gnap/mymemory.git');
        expect(decrypted.profiles).toEqual(f.payload.profiles);
    });

    it('rejects tampered signatures, wrong machines, and rollback versions', () => {
        const home = mkdtempSync(join(tmpdir(), 'happy-vault-'));
        roots.push(home);
        const f = fixture(home);
        const base = {
            vaultId: f.vaultId,
            accountPublicKey: f.account.publicKey,
            machineTag: f.machineTag,
            keyPair: f.keyPair,
        };

        expect(() => decryptVaultSnapshot({ ...f.snapshot, proof: Buffer.alloc(64).toString('base64') }, base))
            .toThrow(/not signed/);
        expect(() => decryptVaultSnapshot(f.snapshot, { ...base, machineTag: 'other-machine' }))
            .toThrow(/no key/);
        expect(() => decryptVaultSnapshot(f.snapshot, { ...base, lastVersion: 1 }))
            .toThrow(/not newer/);
        expect(() => decryptVaultSnapshot({
            ...f.snapshot,
            envelope: { ...f.envelope, ciphertext: Buffer.from('tampered').toString('base64') },
        }, base)).toThrow(/not signed/);
    });

    it('resolves vault profiles by id or unique name and rejects ambiguous names', () => {
        const profiles = [
            { id: 'p1', name: 'Shared', environmentVariables: {} },
            { id: 'p2', name: 'Shared', environmentVariables: {} },
            { id: 'p3', name: 'Unique', environmentVariables: {} },
        ];
        expect(findVaultProfile(profiles, 'p1')?.id).toBe('p1');
        expect(findVaultProfile(profiles, 'Unique')?.id).toBe('p3');
        expect(findVaultProfile(profiles, 'Shared')).toBeNull();
        expect(findVaultProfile(profiles, 'missing')).toBeNull();
    });

    it('persists a stable keypair and binds its public key with the machine key', () => {
        const home = mkdtempSync(join(tmpdir(), 'happy-vault-'));
        roots.push(home);
        const first = loadOrCreateVaultKeyPair(home);
        const second = loadOrCreateVaultKeyPair(home);
        expect(Buffer.from(second.publicKey).equals(Buffer.from(first.publicKey))).toBe(true);
        const machineKey = new Uint8Array(32).fill(3);
        const proof = vaultKeyProof(machineKey, first.publicKey);
        expect(proof).not.toBe(vaultKeyProof(new Uint8Array(32).fill(4), first.publicKey));
    });

    it('revalidates with If-None-Match and accepts a 304 as unchanged', async () => {
        const home = mkdtempSync(join(tmpdir(), 'happy-vault-'));
        roots.push(home);
        const f = fixture(home);
        const seen: Array<Record<string, string>> = [];
        let calls = 0;
        const client = new ProfileVaultClient({
            relayUrl: 'https://relay.example',
            vaultId: f.vaultId,
            accountPublicKey: f.account.publicKey,
            machineKey: f.machineKey,
            happyHomeDir: home,
            fetch: (async (_url: string, init?: RequestInit) => {
                seen.push({ ...(init?.headers as Record<string, string>) });
                calls += 1;
                if (calls === 1) return new Response(JSON.stringify(f.snapshot), { status: 200 });
                return new Response(null, { status: 304 });
            }) as typeof fetch,
        });
        expect((await client.refresh())?.version).toBe(1);
        expect(seen[0]['if-none-match']).toBeUndefined();
        expect(seen[0]['x-happy-daemon-pub']).toBe(Buffer.from(deriveRelayIdentity(f.machineKey).publicKey).toString('base64'));
        const readAt = Number(seen[0]['x-happy-daemon-at']);
        expect(nacl.sign.detached.verify(
            new TextEncoder().encode(vaultReadMessage(f.vaultId, readAt)),
            Buffer.from(seen[0]['x-happy-daemon-sig'], 'base64'),
            deriveRelayIdentity(f.machineKey).publicKey,
        )).toBe(true);
        const unchanged = await client.refresh();
        expect(unchanged?.version).toBe(1);
        expect(seen[1]['if-none-match']).toBe('"v1"');
    });

    it('refreshes from the relay, caches only ciphertext, and refuses a cheaper rollback', async () => {
        const home = mkdtempSync(join(tmpdir(), 'happy-vault-'));
        roots.push(home);
        const f = fixture(home);
        const client = new ProfileVaultClient({
            relayUrl: 'https://relay.example',
            vaultId: f.vaultId,
            accountPublicKey: f.account.publicKey,
            machineKey: f.machineKey,
            happyHomeDir: home,
            fetch: (async () => new Response(JSON.stringify(f.snapshot), { status: 200 })) as typeof fetch,
        });

        const refreshed = await client.refresh();
        expect(refreshed?.profiles[0].id).toBe('profile-a');
        const cache = readFileSync(join(home, 'profile-vault-cache.json'), 'utf8');
        expect(cache).not.toContain('secret-token');
        expect(cache).toContain(f.vaultId);

        // A fresh client hydrates from the ciphertext cache without the relay.
        const cached = new ProfileVaultClient({
            relayUrl: 'https://relay.example',
            vaultId: f.vaultId,
            accountPublicKey: f.account.publicKey,
            machineKey: f.machineKey,
            happyHomeDir: home,
            fetch: (async () => { throw new Error('offline'); }) as typeof fetch,
        });
        expect(cached.profiles()[0].id).toBe('profile-a');

        // The relay cannot later serve version 0 / older than the cached floor.
        const lower = new ProfileVaultClient({
            relayUrl: 'https://relay.example',
            vaultId: f.vaultId,
            accountPublicKey: f.account.publicKey,
            machineKey: f.machineKey,
            happyHomeDir: home,
            fetch: (async () => new Response(JSON.stringify({
                ...f.snapshot,
                version: 0,
                envelope: { ...f.envelope, version: 0 },
            }), { status: 200 })) as typeof fetch,
        });
        await expect(lower.refresh()).rejects.toThrow(/below cached/);
    });
});
