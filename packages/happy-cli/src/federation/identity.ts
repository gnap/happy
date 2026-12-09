/**
 * The daemon's federation identity.
 *
 * Both keys are derived from the machine key, which the App already holds because it is what
 * pairing delivered. Nothing new has to be distributed: the App can compute the public halves, and
 * a daemon only has to keep the machine key it already has.
 *
 * - The signing key is the relay identity, unchanged. The relay already registers this public key,
 *   so a federation peer and the relay agree about who this daemon is.
 * - The encryption key is derived from a separate HKDF info string. It is a Curve25519 box key,
 *   because message bodies are sealed to the receiving daemon and the relay must not read them.
 *
 * The box derivation matches `crypto_box_seed_keypair` in libsodium: SHA-512 the HKDF output and
 * use its first 32 bytes as the X25519 secret. `libsodiumPublicKeyFromSecretKey` in the CLI's API
 * layer uses the same rule for the account key; the App test vector pins the two implementations.
 */

import { createHash, hkdfSync } from 'node:crypto';
import nacl from 'tweetnacl';
import { decodeBase64, encodeBase64 } from '@/api/encryption';
import { deriveRelayIdentity } from '@/daemon/relay/identity';

const BOX_INFO = new TextEncoder().encode('happy-bridge-v1');
const BOX_SEED_BYTES = 32;

export type FederationIdentity = {
    machineId: string;
    /** The relay tag: what a peer addresses this daemon by. */
    tag: string;
    signPublicKey: Uint8Array;
    signSecretKey: Uint8Array;
    boxPublicKey: Uint8Array;
    boxSecretKey: Uint8Array;
};

export type FederationPublicIdentity = {
    machineId: string;
    tag: string;
    signPublicKey: string;
    boxPublicKey: string;
};

/** The X25519 keypair for a machine key, matching libsodium's seed-keypair derivation. */
export function deriveBoxKeyPair(machineKey: Uint8Array): { publicKey: Uint8Array; secretKey: Uint8Array } {
    const seed = new Uint8Array(hkdfSync('sha256', machineKey, new Uint8Array(0), BOX_INFO, BOX_SEED_BYTES));
    const secret = new Uint8Array(createHash('sha512').update(seed).digest()).slice(0, 32);
    return nacl.box.keyPair.fromSecretKey(secret);
}

export function deriveFederationIdentity(machineId: string, machineKey: Uint8Array): FederationIdentity {
    const relay = deriveRelayIdentity(machineKey);
    const box = deriveBoxKeyPair(machineKey);
    return {
        machineId,
        tag: relay.tag,
        signPublicKey: relay.publicKey,
        signSecretKey: relay.secretKey,
        boxPublicKey: box.publicKey,
        boxSecretKey: box.secretKey,
    };
}

export function publicIdentityOf(identity: FederationIdentity): FederationPublicIdentity {
    return {
        machineId: identity.machineId,
        tag: identity.tag,
        signPublicKey: encodeBase64(identity.signPublicKey),
        boxPublicKey: encodeBase64(identity.boxPublicKey),
    };
}

export function decodePublicKey(value: string, field: string): Uint8Array {
    const bytes = decodeBase64(value);
    if (bytes.length !== 32) {
        throw new Error(`${field} must be a 32-byte key`);
    }
    return bytes;
}
