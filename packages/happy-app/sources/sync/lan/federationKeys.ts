/**
 * The public half of a daemon's federation identity, derived where the machine key already is.
 *
 * The App paired each daemon and unwrapped its machine key, so it can compute exactly what the
 * daemon computes: the relay signing key and the bridge box key. Only public keys leave this
 * module; the linking request installs them on the other daemon.
 *
 * The box derivation must match `deriveBoxKeyPair` in the CLI and libsodium's
 * `crypto_box_seed_keypair`: SHA-512 the HKDF output and use the first 32 bytes as the X25519
 * secret. The two implementations are pinned against the same test vector.
 */

import { encodeBase64 } from '@/encryption/base64';
import { hkdfSha256, relayIdentityFor, type RelayCrypto } from './relayTag';

const BOX_INFO = new TextEncoder().encode('happy-bridge-v1');
const BOX_SEED_BYTES = 32;

export type FederationCrypto = RelayCrypto & {
    boxKeyPairFromSeed: (seed: Uint8Array) => { publicKey: Uint8Array };
};

export type FederationPublicKeys = {
    tag: string;
    signPublicKey: string;
    boxPublicKey: string;
};

export async function federationKeysFor(
    machineKey: Uint8Array,
    crypto: FederationCrypto,
): Promise<FederationPublicKeys> {
    const sign = await relayIdentityFor(machineKey, crypto);
    const boxSeed = await hkdfSha256(machineKey, BOX_INFO, BOX_SEED_BYTES, crypto);
    const box = crypto.boxKeyPairFromSeed(boxSeed);
    return {
        tag: sign.tag,
        signPublicKey: encodeBase64(sign.publicKey),
        boxPublicKey: encodeBase64(box.publicKey),
    };
}
