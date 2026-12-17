/**
 * Durable, versioned profile-vault storage for the relay.
 *
 * The relay is the central version authority for App-published profile vaults, but it never holds
 * plaintext or a decryption key: it stores only the client-encrypted envelope and enforces
 * optimistic concurrency (compare-and-swap on a monotonic version). The latest version is kept
 * on disk so a relay restart cannot reset the counter and let an old snapshot overwrite a newer
 * one.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import nacl from 'tweetnacl';

export const VAULT_SIGNING_PREFIX = 'happy-vault-v1.put';
export const VAULT_READ_PREFIX = 'happy-vault-v1.get';
export const VAULT_READ_WINDOW_MS = 60_000;
export const VAULT_ID_RE = /^[0-9a-f]{64}$/;

export type VaultWrap = {
    recipient: string;
    kind: 'daemon' | 'account';
    box: string;
};

export type VaultEnvelope = {
    vaultId: string;
    version: number;
    keyEpoch: string;
    nonce: string;
    ciphertext: string;
    wraps: VaultWrap[];
    updatedAt: number;
};

export type StoredVault = {
    version: number;
    envelope: VaultEnvelope;
    /** Account signature over the envelope, kept so daemons can verify what they fetch. */
    proof: string;
};

/** Stable vault id for an account signing public key. */
export function vaultIdOf(accountPublicKey: Uint8Array): string {
    return createHash('sha256').update(accountPublicKey).digest('hex');
}

/**
 * Canonical bytes a publisher signs and the relay/daemon verify.
 *
 * Positional rather than JSON so every implementation agrees without depending on object key order.
 */
export function vaultSigningMessage(vaultId: string, version: number, envelope: VaultEnvelope): string {
    const wraps = [...envelope.wraps]
        .sort((a, b) => (a.recipient < b.recipient ? -1 : a.recipient > b.recipient ? 1 : 0) || (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0))
        .map((wrap) => `${wrap.recipient}:${wrap.kind}:${wrap.box}`)
        .join(',');
    return [
        VAULT_SIGNING_PREFIX,
        vaultId,
        String(version),
        envelope.keyEpoch,
        envelope.nonce,
        envelope.ciphertext,
        wraps,
    ].join('\n');
}

/** Canonical bytes a daemon or the account signs to read a vault. */
export function vaultReadMessage(vaultId: string, at: number): string {
    return [VAULT_READ_PREFIX, vaultId, String(at)].join('\n');
}

/** Verify a read authorization from a daemon or the account against its public key. */
export function verifyVaultReadProof(args: {
    vaultId: string;
    at: number;
    publicKey: Uint8Array;
    signature: Uint8Array;
    now?: number;
    windowMs?: number;
}): boolean {
    if (!Number.isFinite(args.at) || args.publicKey.length !== nacl.sign.publicKeyLength
        || args.signature.length !== nacl.sign.signatureLength) {
        return false;
    }
    const now = args.now ?? Date.now();
    if (Math.abs(now - args.at) > (args.windowMs ?? VAULT_READ_WINDOW_MS)) return false;
    try {
        return nacl.sign.detached.verify(
            new TextEncoder().encode(vaultReadMessage(args.vaultId, args.at)),
            args.signature,
            args.publicKey,
        );
    } catch {
        return false;
    }
}

export function isVaultEnvelope(value: unknown): value is VaultEnvelope {
    if (!value || typeof value !== 'object') return false;
    const e = value as Record<string, unknown>;
    if (typeof e.vaultId !== 'string' || !VAULT_ID_RE.test(e.vaultId)) return false;
    if (typeof e.version !== 'number' || !Number.isInteger(e.version) || e.version < 1) return false;
    if (typeof e.keyEpoch !== 'string' || e.keyEpoch.length === 0 || e.keyEpoch.length > 128) return false;
    if (typeof e.nonce !== 'string' || e.nonce.length === 0 || e.nonce.length > 128) return false;
    if (typeof e.ciphertext !== 'string' || e.ciphertext.length === 0 || e.ciphertext.length > 2_500_000) return false;
    if (!Array.isArray(e.wraps) || e.wraps.length > 256) return false;
    for (const wrap of e.wraps) {
        if (!wrap || typeof wrap !== 'object') return false;
        const w = wrap as Record<string, unknown>;
        if (typeof w.recipient !== 'string' || w.recipient.length === 0 || w.recipient.length > 256) return false;
        if (w.kind !== 'daemon' && w.kind !== 'account') return false;
        if (typeof w.box !== 'string' || w.box.length === 0 || w.box.length > 8192) return false;
    }
    if (typeof e.updatedAt !== 'number' || !Number.isFinite(e.updatedAt)) return false;
    return true;
}

export function verifyVaultProof(
    envelope: VaultEnvelope,
    accountPublicKey: Uint8Array,
    signature: Uint8Array,
): boolean {
    if (accountPublicKey.length !== nacl.sign.publicKeyLength || signature.length !== nacl.sign.signatureLength) {
        return false;
    }
    try {
        return nacl.sign.detached.verify(
            new TextEncoder().encode(vaultSigningMessage(envelope.vaultId, envelope.version, envelope)),
            signature,
            accountPublicKey,
        );
    } catch {
        return false;
    }
}

/**
 * The current snapshot per vault, with an optional durable directory.
 *
 * Without a directory the store is process-local (tests/convenience); production passes a path so
 * versions survive restarts.
 */
export class VaultStore {
    private readonly cache = new Map<string, StoredVault | null>();

    constructor(private readonly dir?: string) {
        if (dir) mkdirSync(dir, { recursive: true, mode: 0o700 });
    }

    private path(vaultId: string): string | null {
        return this.dir ? join(this.dir, `${vaultId}.json`) : null;
    }

    get(vaultId: string): StoredVault | null {
        if (this.cache.has(vaultId)) return this.cache.get(vaultId) ?? null;
        const file = this.path(vaultId);
        if (!file || !existsSync(file)) {
            this.cache.set(vaultId, null);
            return null;
        }
        try {
            const parsed = JSON.parse(readFileSync(file, 'utf8')) as { version?: unknown; envelope?: unknown; proof?: unknown };
            if (typeof parsed.version !== 'number' || !Number.isInteger(parsed.version) || parsed.version < 1
                || !isVaultEnvelope(parsed.envelope) || parsed.envelope.vaultId !== vaultId
                || parsed.envelope.version !== parsed.version || typeof parsed.proof !== 'string') {
                throw new Error('invalid stored vault record');
            }
            const stored: StoredVault = { version: parsed.version, envelope: parsed.envelope, proof: parsed.proof };
            this.cache.set(vaultId, stored);
            return stored;
        } catch (error) {
            // Corruption is not "no vault": treating it as empty would let an old version win.
            throw new Error(`vault store corrupted for ${vaultId.slice(0, 8)}: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    /**
     * Compare-and-swap write. Returns the stored record on success, or null with the current
     * record available via `get` for the conflict response. Throws if two writers race in-process
     * (the server is single-threaded between awaits, and this method is synchronous).
     */
    put(vaultId: string, expectedVersion: number, envelope: VaultEnvelope, proof: string): StoredVault | null {
        const current = this.get(vaultId);
        if (current !== null && current.version !== expectedVersion) return null;
        if (current === null && expectedVersion !== 0) return null;
        if (envelope.vaultId !== vaultId || envelope.version !== expectedVersion + 1) {
            throw new Error('envelope version does not follow expectedVersion');
        }
        const stored: StoredVault = { version: envelope.version, envelope, proof };
        const file = this.path(vaultId);
        if (file) {
            const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
            writeFileSync(tmp, JSON.stringify(stored), { encoding: 'utf8', mode: 0o600 });
            renameSync(tmp, file);
        }
        this.cache.set(vaultId, stored);
        return stored;
    }
}
