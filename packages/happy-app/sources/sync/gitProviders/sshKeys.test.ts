import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { findProviderKeyForPublicKey, parseSshPublicKey, sshPublicKeyFingerprint } from './sshKeys';
import type { VaultCrypto } from '@/sync/profileVault';

const sha256Crypto = {
    sha256: async (data: Uint8Array) => new Uint8Array(createHash('sha256').update(data).digest()),
} as VaultCrypto;

describe('SSH public key helpers', () => {
    it('parses a public key and drops its comment from the upload form', () => {
        const parsed = parseSshPublicKey('  ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl me@laptop  ');
        expect(parsed.type).toBe('ssh-ed25519');
        expect(parsed.key).toBe('ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl');
        expect(parsed.blob.length).toBeGreaterThan(32);
    });

    it('rejects private keys and malformed public keys', () => {
        expect(() => parseSshPublicKey('-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----'))
            .toThrow(/public key/i);
        expect(() => parseSshPublicKey('')).toThrow();
        expect(() => parseSshPublicKey('not-a-key AAAA')).toThrow();
        expect(() => parseSshPublicKey('ssh-ed25519 not base64!!')).toThrow();
        expect(() => parseSshPublicKey('ssh-ed25519 AAAA!!')).toThrow();
    });

    it('computes the OpenSSH SHA256 fingerprint over the decoded key blob', async () => {
        const key = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl me@laptop';
        const parsed = parseSshPublicKey(key);
        const expected = 'SHA256:' + createHash('sha256').update(parsed.blob).digest('base64').replace(/=+$/, '');
        expect(await sshPublicKeyFingerprint(key, sha256Crypto)).toBe(expected);
    });

    it('matches a machine public key against provider key comments', () => {
        const machineKey = 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl mac-mini';
        const keys = [
            {
                provider: 'github' as const,
                remoteKeyId: '7',
                publicKey: 'ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl older-label',
                fingerprint: 'SHA256:test',
                label: 'older',
            },
        ];
        expect(findProviderKeyForPublicKey(keys, machineKey)?.remoteKeyId).toBe('7');
        expect(findProviderKeyForPublicKey(keys, 'not-a-key')).toBeUndefined();
    });
});
