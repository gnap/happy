import { createHash, createHmac } from 'node:crypto';
import nacl from 'tweetnacl';
import { describe, expect, it } from 'vitest';
import type { VaultCrypto } from '@/sync/profileVault';
import { deriveMachineSshKey, machineSshHostname } from './machineKeys';
import { parseSshPublicKey, sshPublicKeyFingerprint } from './sshKeys';

function testCrypto(): VaultCrypto {
    return {
        randomBytes: (length) => nacl.randomBytes(length),
        sha256: async (data) => new Uint8Array(createHash('sha256').update(data).digest()),
        hmacSha256: async (key, data) => new Uint8Array(createHmac('sha256', key).update(data).digest()),
        signKeyPairFromSeed: (seed) => {
            const pair = nacl.sign.keyPair.fromSeed(seed);
            return { publicKey: pair.publicKey, secretKey: pair.secretKey };
        },
        signDetached: (message, secretKey) => nacl.sign.detached(message, secretKey),
        signVerify: (message, signature, publicKey) => nacl.sign.detached.verify(message, signature, publicKey),
        boxEncrypt: () => new Uint8Array(),
        boxDecrypt: () => null,
        secretboxEncrypt: (data, key, nonce) => nacl.secretbox(data, nonce, key),
        secretboxDecrypt: (data, nonce, key) => {
            const opened = nacl.secretbox.open(data, nonce, key);
            return opened ? new Uint8Array(opened) : null;
        },
    };
}

describe('machine SSH keys', () => {
    const crypto = testCrypto();

    it('derives a deterministic standard OpenSSH ed25519 key with a fixed hostname comment', async () => {
        const machineKey = nacl.randomBytes(32);
        const first = await deriveMachineSshKey({
            machineId: 'machine-1',
            machineKey,
            hostname: 'GeorgedeMac-mini.local',
            crypto,
        });
        const second = await deriveMachineSshKey({
            machineId: 'machine-1',
            machineKey,
            hostname: 'GeorgedeMac-mini.local',
            crypto,
        });
        expect(second).toEqual(first);
        expect(first.publicKey).toMatch(/^ssh-ed25519 [A-Za-z0-9+/]+=* GeorgedeMac-mini\.local$/);
        expect(first.key).toBe(parseSshPublicKey(first.publicKey).key);
        expect(first.fingerprint).toBe(await sshPublicKeyFingerprint(first.publicKey, crypto));
        expect(first.fingerprint).toMatch(/^SHA256:[A-Za-z0-9+/]+$/);
    });

    it('matches the CLI cross-package test vector', async () => {
        const derived = await deriveMachineSshKey({
            machineId: 'vector',
            machineKey: Uint8Array.from({ length: 32 }, (_, i) => i),
            hostname: 'GeorgedeMac-mini.local',
            crypto,
        });
        expect(derived.publicKey).toBe(
            'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIDIWgwG5Ee91E+hOwD1Ik5fmon4WStUJLoCjlVmfhxIG GeorgedeMac-mini.local',
        );
        expect(derived.fingerprint).toBe('SHA256:uckxBZJnASgSsbdnO0qvSqD/c0+R62v3FHqjTWhvl3A');
    });

    it('uses different keys for different machine keys and avoids a comment in the canonical key', async () => {
        const a = await deriveMachineSshKey({ machineId: 'a', machineKey: nacl.randomBytes(32), hostname: 'host', crypto });
        const b = await deriveMachineSshKey({ machineId: 'b', machineKey: nacl.randomBytes(32), hostname: 'host', crypto });
        expect(a.key).not.toBe(b.key);
        expect(a.fingerprint).not.toBe(b.fingerprint);
        expect(a.key).toBe(`ssh-ed25519 ${a.key.split(' ')[1]}`);
    });

    it('sanitizes the fixed hostname for use as a comment/title', () => {
        expect(machineSshHostname({ machineId: 'm', host: ' George\'s Mac mini ', displayName: null }))
            .toBe('George-s-Mac-mini');
        expect(machineSshHostname({ machineId: 'abcdef123456', host: null, displayName: null }))
            .toBe('machine-abcdef12');
    });
});
