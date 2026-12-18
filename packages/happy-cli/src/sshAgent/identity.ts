/**
 * The machine's Git SSH identity, derived from the machine key.
 *
 * The App derives the exact same public key for GitHub/Bitbucket registration; nothing new needs
 * to be stored or transferred. The private half stays in memory here (re-derived from the machine
 * key at daemon start) and signs local SSH agent requests without touching ~/.ssh.
 */
import { createHash, createHmac } from 'node:crypto';
import { hostname as osHostname } from 'node:os';
import nacl from 'tweetnacl';

/** Must match `MACHINE_SSH_KEY_CONTEXT` in packages/happy-app/sources/sync/gitProviders/machineKeys.ts. */
export const MACHINE_SSH_KEY_CONTEXT = 'happy-machine-ssh-key-v1';

export type MachineSshIdentity = {
    readonly hostname: string;
    readonly publicKey: Uint8Array;
    readonly secretKey: Uint8Array;
    readonly publicKeyBlob: Uint8Array;
    readonly publicKeyLine: string;
    readonly fingerprint: string;
};

function sshString(value: string | Uint8Array): Uint8Array {
    const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value;
    const out = new Uint8Array(4 + bytes.length);
    new DataView(out.buffer).setUint32(0, bytes.length, false);
    out.set(bytes, 4);
    return out;
}

export function sanitizeMachineSshHostname(value: string): string {
    const safe = value.trim().replace(/[^A-Za-z0-9._@-]+/g, '-').replace(/^-+|-+$/g, '');
    return safe || 'happy-machine';
}

export function ed25519OpenSshPublicKeyBlob(publicKey: Uint8Array): Uint8Array {
    if (publicKey.length !== 32) throw new Error('Ed25519 public key must be 32 bytes');
    const type = sshString('ssh-ed25519');
    const key = sshString(publicKey);
    const blob = new Uint8Array(type.length + key.length);
    blob.set(type, 0);
    blob.set(key, type.length);
    return blob;
}

export function fingerprintOfSshPublicKeyBlob(blob: Uint8Array): string {
    return `SHA256:${createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')}`;
}

export function deriveMachineSshIdentity(
    machineKey: Uint8Array,
    hostname: string = osHostname(),
): MachineSshIdentity {
    if (machineKey.length !== 32) {
        throw new Error('Machine key must be 32 bytes');
    }
    const seed = createHmac('sha256', machineKey)
        .update(`${MACHINE_SSH_KEY_CONTEXT}\n`)
        .digest();
    const pair = nacl.sign.keyPair.fromSeed(new Uint8Array(seed));
    const blob = ed25519OpenSshPublicKeyBlob(pair.publicKey);
    const comment = sanitizeMachineSshHostname(hostname);
    const encoded = Buffer.from(blob).toString('base64');
    return {
        hostname: comment,
        publicKey: pair.publicKey,
        secretKey: pair.secretKey,
        publicKeyBlob: blob,
        publicKeyLine: `ssh-ed25519 ${encoded} ${comment}`,
        fingerprint: fingerprintOfSshPublicKeyBlob(blob),
    };
}
