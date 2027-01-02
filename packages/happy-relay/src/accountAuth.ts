/**
 * Durable, versioned, account-scoped provider login documents for the relay.
 *
 * Rotating OAuth credentials (Codex ChatGPT, Antigravity Google) cannot live as static snapshots
 * inside synced profiles: only one writer may spend a refresh token at a time, and every machine
 * must read the same updated copy. Each login lives in one account-scoped document encrypted with
 * a random DEK wrapped to the account and every verified daemon vault key. The App creates and
 * re-wraps it; daemons may update it after a refresh. The relay stores only ciphertext, wraps and
 * a writer proof, keyed by a provider namespace, and enforces CAS versioning.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import nacl from 'tweetnacl';

export const ACCOUNT_AUTH_NAMESPACES = ['codex', 'agy', 'grok', 'usage'] as const;
export type AccountAuthNamespace = (typeof ACCOUNT_AUTH_NAMESPACES)[number];

export const ACCOUNT_AUTH_READ_WINDOW_MS = 60_000;
export const ACCOUNT_AUTH_DOC_ID_RE = /^[0-9a-f]{64}$/;
export const ACCOUNT_AUTH_VAULT_RE = /^[0-9a-f]{64}$/;
export const ACCOUNT_AUTH_MAX_CIPHERTEXT_BYTES = 128_000;

type AccountAuthNamespaceConfig = {
    signingPrefix: string;
    readPrefix: string;
    docIdPrefix: string;
};

const ACCOUNT_AUTH_CONFIG: Record<AccountAuthNamespace, AccountAuthNamespaceConfig> = {
    codex: {
        signingPrefix: 'happy-codex-auth-v1.put',
        readPrefix: 'happy-codex-auth-v1.get',
        docIdPrefix: 'happy-codex-auth-v1',
    },
    agy: {
        signingPrefix: 'happy-agy-auth-v1.put',
        readPrefix: 'happy-agy-auth-v1.get',
        docIdPrefix: 'happy-agy-auth-v1',
    },
    grok: {
        signingPrefix: 'happy-grok-auth-v1.put',
        readPrefix: 'happy-grok-auth-v1.get',
        docIdPrefix: 'happy-grok-auth-v1',
    },
    // Provider usage snapshots: one document per account, written by the elected daemon and
    // read by every daemon and App. Reuses the same account/daemon wrap and CAS layout.
    usage: {
        signingPrefix: 'happy-usage-v1.put',
        readPrefix: 'happy-usage-v1.get',
        docIdPrefix: 'happy-usage-v1',
    },
};

export function isAccountAuthNamespace(value: unknown): value is AccountAuthNamespace {
    return value === 'codex' || value === 'agy' || value === 'grok' || value === 'usage';
}

export type AccountAuthWrap = {
    recipient: string;
    kind: 'daemon' | 'account';
    box: string;
};

export type AccountAuthEnvelope = {
    schema: 1;
    vaultId: string;
    docId: string;
    version: number;
    keyEpoch: string;
    nonce: string;
    ciphertext: string;
    wraps: AccountAuthWrap[];
    updatedAt: number;
};

export type AccountAuthProof =
    | { kind: 'account'; publicKey: string; signature: string }
    | { kind: 'daemon'; tag: string; publicKey: string; signature: string };

export type StoredAccountAuth = {
    version: number;
    envelope: AccountAuthEnvelope;
    proof: AccountAuthProof;
};

/** Stable opaque document key for an account login inside one account vault. */
export function accountAuthDocIdOf(namespace: AccountAuthNamespace, accountId: string): string {
    return createHash('sha256')
        .update(`${ACCOUNT_AUTH_CONFIG[namespace].docIdPrefix}\n${accountId}`)
        .digest('hex');
}

/** Canonical bytes signed by an account or daemon for a document write. */
export function accountAuthSigningMessage(
    namespace: AccountAuthNamespace,
    envelope: AccountAuthEnvelope,
): string {
    const wraps = [...envelope.wraps]
        .sort((a, b) => (a.recipient < b.recipient ? -1 : a.recipient > b.recipient ? 1 : 0)
            || (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0))
        .map((wrap) => `${wrap.recipient}:${wrap.kind}:${wrap.box}`)
        .join(',');
    return [
        ACCOUNT_AUTH_CONFIG[namespace].signingPrefix,
        envelope.vaultId,
        envelope.docId,
        String(envelope.version),
        envelope.keyEpoch,
        envelope.nonce,
        envelope.ciphertext,
        wraps,
        String(envelope.updatedAt),
    ].join('\n');
}

export function accountAuthReadMessage(
    namespace: AccountAuthNamespace,
    vaultId: string,
    docId: string,
    at: number,
): string {
    return [ACCOUNT_AUTH_CONFIG[namespace].readPrefix, vaultId, docId, String(at)].join('\n');
}

export function verifyAccountAuthReadProof(args: {
    namespace: AccountAuthNamespace;
    vaultId: string;
    docId: string;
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
    if (Math.abs(now - args.at) > (args.windowMs ?? ACCOUNT_AUTH_READ_WINDOW_MS)) return false;
    try {
        return nacl.sign.detached.verify(
            new TextEncoder().encode(
                accountAuthReadMessage(args.namespace, args.vaultId, args.docId, args.at),
            ),
            args.signature,
            args.publicKey,
        );
    } catch {
        return false;
    }
}

export function verifyAccountAuthProof(
    namespace: AccountAuthNamespace,
    envelope: AccountAuthEnvelope,
    publicKey: Uint8Array,
    signature: Uint8Array,
): boolean {
    if (publicKey.length !== nacl.sign.publicKeyLength || signature.length !== nacl.sign.signatureLength) {
        return false;
    }
    try {
        return nacl.sign.detached.verify(
            new TextEncoder().encode(accountAuthSigningMessage(namespace, envelope)),
            signature,
            publicKey,
        );
    } catch {
        return false;
    }
}

export function isAccountAuthEnvelope(value: unknown): value is AccountAuthEnvelope {
    if (!value || typeof value !== 'object') return false;
    const e = value as Record<string, unknown>;
    if (e.schema !== 1) return false;
    if (typeof e.vaultId !== 'string' || !ACCOUNT_AUTH_VAULT_RE.test(e.vaultId)) return false;
    if (typeof e.docId !== 'string' || !ACCOUNT_AUTH_DOC_ID_RE.test(e.docId)) return false;
    if (typeof e.version !== 'number' || !Number.isInteger(e.version) || e.version < 1) return false;
    if (typeof e.keyEpoch !== 'string' || e.keyEpoch.length === 0 || e.keyEpoch.length > 128) return false;
    if (typeof e.nonce !== 'string' || e.nonce.length === 0 || e.nonce.length > 128) return false;
    if (typeof e.ciphertext !== 'string' || e.ciphertext.length === 0 || e.ciphertext.length > ACCOUNT_AUTH_MAX_CIPHERTEXT_BYTES) return false;
    if (!Array.isArray(e.wraps) || e.wraps.length === 0 || e.wraps.length > 256) return false;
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

function isAccountAuthProof(value: unknown): value is AccountAuthProof {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const p = value as Record<string, unknown>;
    if (typeof p.publicKey !== 'string' || p.publicKey.length === 0 || p.publicKey.length > 256) return false;
    if (typeof p.signature !== 'string' || p.signature.length === 0 || p.signature.length > 512) return false;
    if (p.kind === 'account') return true;
    if (p.kind === 'daemon') {
        return typeof p.tag === 'string' && p.tag.length > 0 && p.tag.length <= 128;
    }
    return false;
}

export class AccountAuthStore {
    private readonly cache = new Map<string, StoredAccountAuth | null>();

    constructor(private readonly dir?: string) {
        if (dir) mkdirSync(dir, { recursive: true, mode: 0o700 });
    }

    private key(namespace: AccountAuthNamespace, vaultId: string, docId: string): string {
        return `${namespace}:${vaultId}:${docId}`;
    }

    private path(namespace: AccountAuthNamespace, vaultId: string, docId: string): string | null {
        return this.dir ? join(this.dir, namespace, `${vaultId}-${docId}.json`) : null;
    }

    get(namespace: AccountAuthNamespace, vaultId: string, docId: string): StoredAccountAuth | null {
        const key = this.key(namespace, vaultId, docId);
        if (this.cache.has(key)) return this.cache.get(key) ?? null;
        const file = this.path(namespace, vaultId, docId);
        if (!file || !existsSync(file)) {
            this.cache.set(key, null);
            return null;
        }
        try {
            const parsed = JSON.parse(readFileSync(file, 'utf8')) as {
                version?: unknown; envelope?: unknown; proof?: unknown;
            };
            if (typeof parsed.version !== 'number' || !Number.isInteger(parsed.version) || parsed.version < 1
                || !isAccountAuthEnvelope(parsed.envelope)
                || parsed.envelope.vaultId !== vaultId || parsed.envelope.docId !== docId
                || parsed.envelope.version !== parsed.version
                || !isAccountAuthProof(parsed.proof)) {
                throw new Error('invalid stored account-auth document');
            }
            const stored: StoredAccountAuth = {
                version: parsed.version,
                envelope: parsed.envelope,
                proof: parsed.proof,
            };
            this.cache.set(key, stored);
            return stored;
        } catch (error) {
            throw new Error(`account-auth store corrupted for ${namespace}/${docId.slice(0, 8)}: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    put(
        namespace: AccountAuthNamespace,
        vaultId: string,
        docId: string,
        expectedVersion: number,
        envelope: AccountAuthEnvelope,
        proof: AccountAuthProof,
    ): StoredAccountAuth | null {
        const current = this.get(namespace, vaultId, docId);
        if (current !== null && current.version !== expectedVersion) return null;
        if (current === null && expectedVersion !== 0) return null;
        if (envelope.vaultId !== vaultId || envelope.docId !== docId || envelope.version !== expectedVersion + 1) {
            throw new Error('envelope version does not follow expectedVersion');
        }
        const stored: StoredAccountAuth = { version: envelope.version, envelope, proof };
        const file = this.path(namespace, vaultId, docId);
        if (file) {
            mkdirSync(join(this.dir!, namespace), { recursive: true, mode: 0o700 });
            const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
            writeFileSync(tmp, JSON.stringify(stored), { encoding: 'utf8', mode: 0o600 });
            renameSync(tmp, file);
        }
        this.cache.set(this.key(namespace, vaultId, docId), stored);
        return stored;
    }
}
