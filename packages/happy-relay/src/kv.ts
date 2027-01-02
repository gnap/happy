/**
 * Durable, versioned, account-scoped encrypted KV storage for the relay.
 *
 * This is the generic store behind App-side encrypted documents (Git provider connections,
 * future SSH/memory documents). The relay is the version/CAS coordinator and never sees plaintext:
 * each value is an opaque account-encrypted envelope. Every key belongs to one account vaultId
 * (vaultIdOf(accountPublicKey)), and every proof binds vaultId + key + version so one account can
 * never read or write another account's namespace.
 */
import { createHmac } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import nacl from 'tweetnacl';

export const KV_PUT_PREFIX = 'happy-kv-v1.put';
export const KV_READ_PREFIX = 'happy-kv-v1.get';
export const KV_READ_WINDOW_MS = 60_000;
export const KV_KEY_RE = /^[0-9a-f]{64}$/;
export const KV_VAULT_RE = /^[0-9a-f]{64}$/;
export const KV_MAX_CIPHERTEXT_BYTES = 1_000_000;

export type KvEnvelope = {
    vaultId: string;
    key: string;
    version: number;
    nonce: string;
    ciphertext: string;
    updatedAt: number;
    deleted?: boolean;
};

export type StoredKv = {
    version: number;
    envelope: KvEnvelope;
    /** Account signature over the envelope, kept so Apps can verify any replica. */
    proof: string;
};

function nonce(value: unknown): string | undefined {
    return typeof value === 'string' && value.length > 0 && value.length <= 256 ? value : undefined;
}

/** Canonical bytes a publisher signs for one KV key. */
export function kvSigningMessage(envelope: KvEnvelope): string {
    return JSON.stringify([
        KV_PUT_PREFIX,
        envelope.vaultId,
        envelope.key,
        envelope.version,
        envelope.nonce,
        envelope.ciphertext,
        envelope.deleted === true ? 1 : 0,
        envelope.updatedAt,
    ]);
}

/** Canonical bytes an account signs to read one KV key. */
export function kvReadMessage(vaultId: string, key: string, at: number): string {
    return [KV_READ_PREFIX, vaultId, key, String(at)].join('\n');
}

export function verifyKvReadProof(args: {
    vaultId: string;
    key: string;
    at: number;
    publicKey: Uint8Array;
    signature: Uint8Array;
    now?: number;
    windowMs?: number;
}): boolean {
    if (
        !Number.isFinite(args.at) ||
        args.publicKey.length !== nacl.sign.publicKeyLength ||
        args.signature.length !== nacl.sign.signatureLength
    ) {
        return false;
    }
    const now = args.now ?? Date.now();
    if (Math.abs(now - args.at) > (args.windowMs ?? KV_READ_WINDOW_MS)) return false;
    try {
        return nacl.sign.detached.verify(
            new TextEncoder().encode(kvReadMessage(args.vaultId, args.key, args.at)),
            args.signature,
            args.publicKey,
        );
    } catch {
        return false;
    }
}

export function isKvEnvelope(value: unknown): value is KvEnvelope {
    if (!value || typeof value !== 'object') return false;
    const e = value as Record<string, unknown>;
    if (typeof e.vaultId !== 'string' || !KV_VAULT_RE.test(e.vaultId)) return false;
    if (typeof e.key !== 'string' || !KV_KEY_RE.test(e.key)) return false;
    if (typeof e.version !== 'number' || !Number.isInteger(e.version) || e.version < 1) return false;
    if (!nonce(e.nonce)) return false;
    if (typeof e.ciphertext !== 'string' || e.ciphertext.length > KV_MAX_CIPHERTEXT_BYTES) return false;
    if (e.deleted === true && e.ciphertext.length !== 0) return false;
    if (e.deleted !== undefined && e.deleted !== true) return false;
    if (e.deleted !== true && e.ciphertext.length === 0) return false;
    if (typeof e.updatedAt !== 'number' || !Number.isFinite(e.updatedAt)) return false;
    return true;
}

export function verifyKvProof(
    envelope: KvEnvelope,
    accountPublicKey: Uint8Array,
    signature: Uint8Array,
): boolean {
    if (
        accountPublicKey.length !== nacl.sign.publicKeyLength ||
        signature.length !== nacl.sign.signatureLength
    ) {
        return false;
    }
    try {
        return nacl.sign.detached.verify(
            new TextEncoder().encode(kvSigningMessage(envelope)),
            signature,
            accountPublicKey,
        );
    } catch {
        return false;
    }
}

/**
 * Current record per `(vaultId, key)`, with an optional durable directory.
 *
 * Without a directory the store is process-local (tests/convenience); production passes a directory
 * so versions, ciphertext and tombstones survive relay restarts.
 */
export class KvStore {
    private readonly cache = new Map<string, StoredKv>();

    constructor(private readonly dir?: string) {
        if (dir) mkdirSync(dir, { recursive: true, mode: 0o700 });
    }

    private cacheKey(vaultId: string, key: string): string {
        return `${vaultId}:${key}`;
    }

    private path(vaultId: string, key: string): string | null {
        return this.dir ? join(this.dir, vaultId, `${key}.json`) : null;
    }

    get(vaultId: string, key: string): StoredKv | null {
        const id = this.cacheKey(vaultId, key);
        if (this.cache.has(id)) return this.cache.get(id) ?? null;
        const file = this.path(vaultId, key);
        if (!file || !existsSync(file)) {
            return null;
        }
        try {
            const parsed = JSON.parse(readFileSync(file, 'utf8')) as {
                version?: unknown;
                envelope?: unknown;
                proof?: unknown;
            };
            if (
                typeof parsed.version !== 'number' ||
                !Number.isInteger(parsed.version) ||
                parsed.version < 1 ||
                !isKvEnvelope(parsed.envelope) ||
                parsed.envelope.vaultId !== vaultId ||
                parsed.envelope.key !== key ||
                parsed.envelope.version !== parsed.version ||
                typeof parsed.proof !== 'string'
            ) {
                throw new Error('invalid stored kv record');
            }
            const stored: StoredKv = {
                version: parsed.version,
                envelope: parsed.envelope,
                proof: parsed.proof,
            };
            this.cache.set(id, stored);
            return stored;
        } catch (error) {
            // Corruption is not "absent": treating it as empty would let an old version win.
            throw new Error(
                `kv store corrupted for ${vaultId.slice(0, 8)}/${key.slice(0, 8)}: ${
                    error instanceof Error ? error.message : String(error)
                }`,
            );
        }
    }

    /** Compare-and-swap write. Returns the stored record or null on version conflict. */
    put(
        vaultId: string,
        key: string,
        expectedVersion: number,
        envelope: KvEnvelope,
        proof: string,
    ): StoredKv | null {
        const current = this.get(vaultId, key);
        if (current !== null && current.version !== expectedVersion) return null;
        if (current === null && expectedVersion !== 0) return null;
        if (
            envelope.vaultId !== vaultId ||
            envelope.key !== key ||
            envelope.version !== expectedVersion + 1
        ) {
            throw new Error('kv envelope does not follow expectedVersion');
        }
        const stored: StoredKv = { version: envelope.version, envelope, proof };
        const file = this.path(vaultId, key);
        if (file) {
            const dir = join(this.dir!, vaultId);
            mkdirSync(dir, { recursive: true, mode: 0o700 });
            const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
            writeFileSync(tmp, JSON.stringify(stored), { encoding: 'utf8', mode: 0o600 });
            renameSync(tmp, file);
        }
        this.cache.set(this.cacheKey(vaultId, key), stored);
        return stored;
    }
}

/** Key derivation helper shared by clients and tests (server never needs the secret to validate). */
export function opaqueKvKey(accountSecret: Uint8Array, logicalKey: string): string {
    return createHmac('sha256', accountSecret)
        .update('happy-kv-v1.key\n')
        .update(logicalKey)
        .digest('hex');
}
