/**
 * Durable, versioned, account-scoped Codex login documents for the relay.
 *
 * A Codex ChatGPT login is a rotating single-use OAuth credential: only one writer may spend its
 * refresh token at a time, and every machine must read the same updated copy. The App creates and
 * re-wraps the document; daemons may update it after a coordinated refresh. The relay stores only
 * ciphertext, wraps and a writer proof, and enforces the CAS version.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import nacl from 'tweetnacl';

export const CODEX_AUTH_SIGNING_PREFIX = 'happy-codex-auth-v1.put';
export const CODEX_AUTH_READ_PREFIX = 'happy-codex-auth-v1.get';
export const CODEX_AUTH_READ_WINDOW_MS = 60_000;
export const CODEX_AUTH_DOC_ID_RE = /^[0-9a-f]{64}$/;
export const CODEX_AUTH_VAULT_RE = /^[0-9a-f]{64}$/;
export const CODEX_AUTH_MAX_CIPHERTEXT_BYTES = 128_000;

export type CodexAuthWrap = {
    recipient: string;
    kind: 'daemon' | 'account';
    box: string;
};

export type CodexAuthEnvelope = {
    schema: 1;
    vaultId: string;
    docId: string;
    version: number;
    keyEpoch: string;
    nonce: string;
    ciphertext: string;
    wraps: CodexAuthWrap[];
    updatedAt: number;
};

export type CodexAuthProof =
    | { kind: 'account'; publicKey: string; signature: string }
    | { kind: 'daemon'; tag: string; publicKey: string; signature: string };

export type StoredCodexAuth = {
    version: number;
    envelope: CodexAuthEnvelope;
    proof: CodexAuthProof;
};

/** Stable opaque document key for a ChatGPT account inside one account vault. */
export function codexAuthDocIdOf(accountId: string): string {
    return createHash('sha256').update(`happy-codex-auth-v1\n${accountId}`).digest('hex');
}

/** Canonical bytes signed by an account or daemon for a document write. */
export function codexAuthSigningMessage(envelope: CodexAuthEnvelope): string {
    const wraps = [...envelope.wraps]
        .sort((a, b) => (a.recipient < b.recipient ? -1 : a.recipient > b.recipient ? 1 : 0) || (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0))
        .map((wrap) => `${wrap.recipient}:${wrap.kind}:${wrap.box}`)
        .join(',');
    return [
        CODEX_AUTH_SIGNING_PREFIX,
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

export function codexAuthReadMessage(vaultId: string, docId: string, at: number): string {
    return [CODEX_AUTH_READ_PREFIX, vaultId, docId, String(at)].join('\n');
}

export function verifyCodexAuthReadProof(args: {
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
    if (Math.abs(now - args.at) > (args.windowMs ?? CODEX_AUTH_READ_WINDOW_MS)) return false;
    try {
        return nacl.sign.detached.verify(
            new TextEncoder().encode(codexAuthReadMessage(args.vaultId, args.docId, args.at)),
            args.signature,
            args.publicKey,
        );
    } catch {
        return false;
    }
}

export function verifyCodexAuthProof(
    envelope: CodexAuthEnvelope,
    publicKey: Uint8Array,
    signature: Uint8Array,
): boolean {
    if (publicKey.length !== nacl.sign.publicKeyLength || signature.length !== nacl.sign.signatureLength) {
        return false;
    }
    try {
        return nacl.sign.detached.verify(
            new TextEncoder().encode(codexAuthSigningMessage(envelope)),
            signature,
            publicKey,
        );
    } catch {
        return false;
    }
}

export function isCodexAuthEnvelope(value: unknown): value is CodexAuthEnvelope {
    if (!value || typeof value !== 'object') return false;
    const e = value as Record<string, unknown>;
    if (e.schema !== 1) return false;
    if (typeof e.vaultId !== 'string' || !CODEX_AUTH_VAULT_RE.test(e.vaultId)) return false;
    if (typeof e.docId !== 'string' || !CODEX_AUTH_DOC_ID_RE.test(e.docId)) return false;
    if (typeof e.version !== 'number' || !Number.isInteger(e.version) || e.version < 1) return false;
    if (typeof e.keyEpoch !== 'string' || e.keyEpoch.length === 0 || e.keyEpoch.length > 128) return false;
    if (typeof e.nonce !== 'string' || e.nonce.length === 0 || e.nonce.length > 128) return false;
    if (typeof e.ciphertext !== 'string' || e.ciphertext.length === 0 || e.ciphertext.length > CODEX_AUTH_MAX_CIPHERTEXT_BYTES) return false;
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

function isCodexAuthProof(value: unknown): value is CodexAuthProof {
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

export class CodexAuthStore {
    private readonly cache = new Map<string, StoredCodexAuth | null>();

    constructor(private readonly dir?: string) {
        if (dir) mkdirSync(dir, { recursive: true, mode: 0o700 });
    }

    private key(vaultId: string, docId: string): string {
        return `${vaultId}:${docId}`;
    }

    private path(vaultId: string, docId: string): string | null {
        return this.dir ? join(this.dir, `${vaultId}-${docId}.json`) : null;
    }

    get(vaultId: string, docId: string): StoredCodexAuth | null {
        const key = this.key(vaultId, docId);
        if (this.cache.has(key)) return this.cache.get(key) ?? null;
        const file = this.path(vaultId, docId);
        if (!file || !existsSync(file)) {
            this.cache.set(key, null);
            return null;
        }
        try {
            const parsed = JSON.parse(readFileSync(file, 'utf8')) as {
                version?: unknown; envelope?: unknown; proof?: unknown;
            };
            if (typeof parsed.version !== 'number' || !Number.isInteger(parsed.version) || parsed.version < 1
                || !isCodexAuthEnvelope(parsed.envelope)
                || parsed.envelope.vaultId !== vaultId || parsed.envelope.docId !== docId
                || parsed.envelope.version !== parsed.version
                || !isCodexAuthProof(parsed.proof)) {
                throw new Error('invalid stored codex-auth document');
            }
            const stored: StoredCodexAuth = {
                version: parsed.version,
                envelope: parsed.envelope,
                proof: parsed.proof,
            };
            this.cache.set(key, stored);
            return stored;
        } catch (error) {
            throw new Error(`codex-auth store corrupted for ${docId.slice(0, 8)}: ${error instanceof Error ? error.message : String(error)}`);
        }
    }

    put(
        vaultId: string,
        docId: string,
        expectedVersion: number,
        envelope: CodexAuthEnvelope,
        proof: CodexAuthProof,
    ): StoredCodexAuth | null {
        const current = this.get(vaultId, docId);
        if (current !== null && current.version !== expectedVersion) return null;
        if (current === null && expectedVersion !== 0) return null;
        if (envelope.vaultId !== vaultId || envelope.docId !== docId || envelope.version !== expectedVersion + 1) {
            throw new Error('envelope version does not follow expectedVersion');
        }
        const stored: StoredCodexAuth = { version: envelope.version, envelope, proof };
        const file = this.path(vaultId, docId);
        if (file) {
            const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
            writeFileSync(tmp, JSON.stringify(stored), { encoding: 'utf8', mode: 0o600 });
            renameSync(tmp, file);
        }
        this.cache.set(this.key(vaultId, docId), stored);
        return stored;
    }
}
