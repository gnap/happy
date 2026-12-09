import { createHash, createHmac, createPrivateKey, createPublicKey } from 'node:crypto';
import sodium from 'libsodium-wrappers';
import { beforeAll, describe, expect, it } from 'vitest';
import { federationKeysFor, type FederationCrypto } from './federationKeys';

// Same machine key as the CLI's `federation/identity.test.ts`. Both sides derive public keys, and
// a link only works if the bytes match; this vector is the contract.
const MACHINE_KEY = new Uint8Array(Array.from({ length: 32 }, (_, index) => index + 1));
const EXPECTED_TAG = '66f146f5d2d651db8f5a9afbeb5c8eec';
const EXPECTED_SIGN = '5Hx2ZKtv4+xJ+2YdUCcFKrQuDZYN41AcEtCsG24jzvE=';
const EXPECTED_BOX = 'OLj5dN9JWV3+lx9t7WOnhEqH0cWD7zUMzrorbFDKehE=';

const PKCS8_ED25519_PREFIX = Buffer.from('302e020100300506032b657004220420', 'hex');

let crypto: FederationCrypto;

beforeAll(async () => {
    await sodium.ready;
    crypto = {
        hmacSha256: async (key, data) => new Uint8Array(createHmac('sha256', key).update(data).digest()),
        sha256: async (data) => new Uint8Array(createHash('sha256').update(data).digest()),
        signKeyPairFromSeed: (seed) => {
            const privateKey = createPrivateKey({
                key: Buffer.concat([PKCS8_ED25519_PREFIX, Buffer.from(seed)]),
                format: 'der',
                type: 'pkcs8',
            });
            const raw = createPublicKey(privateKey).export({ format: 'der', type: 'spki' });
            return { publicKey: new Uint8Array(raw.subarray(raw.length - 32)) };
        },
        boxKeyPairFromSeed: (seed) => sodium.crypto_box_seed_keypair(seed),
    };
});

describe('federationKeysFor', () => {
    it('derives the same tag, signing key and box key as the CLI', async () => {
        const keys = await federationKeysFor(MACHINE_KEY, crypto);
        expect(keys.tag).toBe(EXPECTED_TAG);
        expect(keys.signPublicKey).toBe(EXPECTED_SIGN);
        expect(keys.boxPublicKey).toBe(EXPECTED_BOX);
    });

    it('changes every public key when the machine key changes', async () => {
        const keys = await federationKeysFor(new Uint8Array(32).fill(9), crypto);
        expect(keys.tag).not.toBe(EXPECTED_TAG);
        expect(keys.signPublicKey).not.toBe(EXPECTED_SIGN);
        expect(keys.boxPublicKey).not.toBe(EXPECTED_BOX);
    });
});
