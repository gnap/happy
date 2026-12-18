/**
 * Per-machine SSH identity keys derived from the machine key.
 *
 * Every machine has a stable 32-byte machine key shared with the account's paired App. Deriving
 * the machine's SSH signing key from it means the App can know the public key (and register or
 * remove it on a Git provider) without the daemon having to export any new key material. The
 * private key stays derivable only by this account's App/daemon and is never uploaded.
 *
 * The derivation uses HMAC-SHA256 with a dedicated context string and produces a standard
 * OpenSSH `ssh-ed25519` public key line. The comment is the machine's fixed hostname so external
 * tooling (including Python/Paramiko) sees a conventional `type base64 comment` public key.
 */
import { encodeBase64 } from '@/encryption/base64';
import { appVaultCrypto, type VaultCrypto } from '@/sync/profileVault';

export const MACHINE_SSH_KEY_CONTEXT = 'happy-machine-ssh-key-v1';

export type MachineSshKey = {
    readonly machineId: string;
    /** Fixed machine hostname used as the OpenSSH comment and provider key title. */
    readonly hostname: string;
    /** Canonical `ssh-ed25519 <base64>` without comment. */
    readonly key: string;
    /** OpenSSH public key line with the fixed hostname comment. */
    readonly publicKey: string;
    readonly fingerprint: string;
};

function sshString(value: string | Uint8Array): Uint8Array {
    const bytes = typeof value === 'string' ? new TextEncoder().encode(value) : value;
    const out = new Uint8Array(4 + bytes.length);
    new DataView(out.buffer).setUint32(0, bytes.length, false);
    out.set(bytes, 4);
    return out;
}

/** OpenSSH wire format for an Ed25519 public key. */
export function ed25519OpenSshPublicKeyBlob(publicKey: Uint8Array): Uint8Array {
    if (publicKey.length !== 32) throw new Error('Ed25519 public key must be 32 bytes');
    const type = sshString('ssh-ed25519');
    const key = sshString(publicKey);
    const blob = new Uint8Array(type.length + key.length);
    blob.set(type, 0);
    blob.set(key, type.length);
    return blob;
}

/**
 * Keep the hostname a single ASCII-safe token: it is an OpenSSH comment, a provider key title, and
 * what external tools (Python SSH libraries, ssh-keygen) read to recognize this machine.
 */
export function machineSshHostname(options: {
    machineId: string;
    host?: string | null;
    displayName?: string | null;
}): string {
    const candidate = (options.host ?? '').trim() || (options.displayName ?? '').trim();
    const safe = candidate.replace(/[^A-Za-z0-9._@-]+/g, '-').replace(/^-+|-+$/g, '');
    return safe || `machine-${options.machineId.slice(0, 8)}`;
}

export async function deriveMachineSshKey(options: {
    machineId: string;
    machineKey: Uint8Array;
    hostname: string;
    crypto?: VaultCrypto;
}): Promise<MachineSshKey> {
    if (options.machineKey.length !== 32) {
        throw new Error('Machine key must be 32 bytes');
    }
    const crypto = options.crypto ?? appVaultCrypto();
    const seed = await crypto.hmacSha256(
        options.machineKey,
        new TextEncoder().encode(`${MACHINE_SSH_KEY_CONTEXT}\n`),
    );
    const pair = crypto.signKeyPairFromSeed(seed);
    const blob = ed25519OpenSshPublicKeyBlob(pair.publicKey);
    const encoded = encodeBase64(blob);
    const key = `ssh-ed25519 ${encoded}`;
    const fingerprint = `SHA256:${encodeBase64(await crypto.sha256(blob)).replace(/=+$/, '')}`;
    const hostname = machineSshHostname({ machineId: options.machineId, host: options.hostname });
    return {
        machineId: options.machineId,
        hostname,
        key,
        publicKey: `${key} ${hostname}`,
        fingerprint,
    };
}
