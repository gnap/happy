import { describe, expect, it } from 'vitest';
import { encodeBase64 } from '@/api/encryption';
import { deriveFederationIdentity, deriveBoxKeyPair } from './identity';

// The machine key a fresh pairing would generate, pinned so the App's derivation can be tested
// against the exact same bytes rather than against a second implementation of the same idea.
const MACHINE_KEY = new Uint8Array(Array.from({ length: 32 }, (_, index) => index + 1));

describe('deriveFederationIdentity', () => {
    it('uses the relay identity for signing and a separate box key for encryption', () => {
        const identity = deriveFederationIdentity('machine-a', MACHINE_KEY);
        expect(identity.tag).toBe('66f146f5d2d651db8f5a9afbeb5c8eec');
        expect(encodeBase64(identity.signPublicKey)).toBe('5Hx2ZKtv4+xJ+2YdUCcFKrQuDZYN41AcEtCsG24jzvE=');
        expect(encodeBase64(identity.boxPublicKey)).toBe('OLj5dN9JWV3+lx9t7WOnhEqH0cWD7zUMzrorbFDKehE=');
    });

    it('derives the same box key from the same machine key', () => {
        expect(encodeBase64(deriveBoxKeyPair(MACHINE_KEY).secretKey))
            .toBe(encodeBase64(deriveBoxKeyPair(MACHINE_KEY).secretKey));
        expect(encodeBase64(deriveBoxKeyPair(MACHINE_KEY).publicKey))
            .toBe(encodeBase64(deriveBoxKeyPair(MACHINE_KEY).publicKey));
    });
});
