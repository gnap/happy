import { describe, it, expect, vi, beforeAll } from 'vitest';

vi.mock('expo-crypto', () => {
    const crypto = require('crypto');
    return {
        getRandomBytes: (n: number) => new Uint8Array(crypto.randomBytes(n)),
        randomUUID: () => crypto.randomUUID(),
        digest: async (_algorithm: string, data: Uint8Array) =>
            new Uint8Array(crypto.createHash('sha512').update(Buffer.from(data)).digest()),
        CryptoDigestAlgorithm: { SHA512: 'SHA-512' },
    };
});

vi.mock('@/encryption/libsodium.lib', () => {
    const sodium = require('libsodium-wrappers');
    return { default: sodium };
});

vi.mock('@/encryption/aes', () => ({
    encryptAESGCMString: vi.fn(),
    decryptAESGCMString: vi.fn(),
    encryptAESGCM: vi.fn(),
    decryptAESGCM: vi.fn(),
}));

import sodium from '@/encryption/libsodium.lib';
import { deriveKey } from '@/encryption/deriveKey';
import { encryptBlob, decryptBlob } from '@/encryption/blob';
import { Encryption } from './encryption';

beforeAll(async () => {
    await sodium.ready;
});

describe('Encryption session blob keys', () => {
    it('derives master blob key for legacy sessions and per-session blob key for new sessions', async () => {
        const masterSecret = new Uint8Array(32).fill(3);
        const dataKey = new Uint8Array(32).fill(7);
        const encryption = await Encryption.create(masterSecret);

        expect(encryption.getSessionBlobKey('legacy')).toBeNull();

        await encryption.initializeSessions(new Map<string, Uint8Array | null>([
            ['legacy', null],
            ['modern', dataKey],
        ]));

        const legacyKey = encryption.getSessionBlobKey('legacy');
        const modernKey = encryption.getSessionBlobKey('modern');
        expect(legacyKey).toEqual(await deriveKey(masterSecret, 'Happy Blobs', ['master']));
        expect(modernKey).toEqual(await deriveKey(dataKey, 'Happy Blobs', ['session']));
        expect(legacyKey).not.toEqual(modernKey);

        const payload = new Uint8Array([1, 2, 3, 4]);
        const bundle = encryptBlob(payload, modernKey!);
        expect(new Uint8Array(decryptBlob(bundle, modernKey!)!)).toEqual(payload);
        expect(decryptBlob(bundle, legacyKey!)).toBeNull();

        encryption.removeSessionEncryption('modern');
        expect(encryption.getSessionBlobKey('modern')).toBeNull();
    });
});
