/**
 * Shared client for account-scoped provider login documents.
 *
 * Codex and Antigravity logins use the same relay document protocol: a namespace-specific signing
 * prefix, encrypted payload, DEK wraps for the account and each daemon, and CAS updates. Provider
 * stores own their payload format and refresh policy; this module owns the document envelope,
 * relay headers/proofs, decryption and writes.
 */
import { createHash, randomBytes } from 'node:crypto';
import nacl from 'tweetnacl';
import { deriveRelayIdentity, type RelayIdentity } from '@/daemon/relay/identity';
import { loadOrCreateVaultKeyPair, type VaultKeyPair } from '@/daemon/profileVault';

export const ACCOUNT_AUTH_NAMESPACES = ['codex', 'agy', 'grok', 'usage'] as const;
export type AccountAuthNamespace = (typeof ACCOUNT_AUTH_NAMESPACES)[number];

const ACCOUNT_AUTH_CONFIG: Record<AccountAuthNamespace, {
    signingPrefix: string;
    readPrefix: string;
    docIdPrefix: string;
    normalizeAccountId: (value: string) => string;
}> = {
    codex: {
        signingPrefix: 'happy-codex-auth-v1.put',
        readPrefix: 'happy-codex-auth-v1.get',
        docIdPrefix: 'happy-codex-auth-v1',
        normalizeAccountId: (value) => value,
    },
    agy: {
        signingPrefix: 'happy-agy-auth-v1.put',
        readPrefix: 'happy-agy-auth-v1.get',
        docIdPrefix: 'happy-agy-auth-v1',
        normalizeAccountId: (value) => value.trim().toLowerCase(),
    },
    grok: {
        signingPrefix: 'happy-grok-auth-v1.put',
        readPrefix: 'happy-grok-auth-v1.get',
        docIdPrefix: 'happy-grok-auth-v1',
        normalizeAccountId: (value) => value.trim(),
    },
    usage: {
        signingPrefix: 'happy-usage-v1.put',
        readPrefix: 'happy-usage-v1.get',
        docIdPrefix: 'happy-usage-v1',
        normalizeAccountId: (value) => value,
    },
};

export class AccountAuthError extends Error {
    constructor(public readonly code: string, message: string) {
        super(message);
        this.name = 'AccountAuthError';
    }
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

export type AccountAuthDocument = {
    version: number;
    envelope: AccountAuthEnvelope;
    proof: AccountAuthProof;
};

export type AccountAuthRelayContext = {
    namespace: AccountAuthNamespace;
    relayUrl: string;
    vaultId: string;
    docId: string;
    machineTag: string;
    relayIdentity: RelayIdentity;
    keyPair: VaultKeyPair;
    accountSigningPublicKey: Uint8Array;
};

export function normalizeAccountAuthAccountId(
    namespace: AccountAuthNamespace,
    accountId: string,
): string {
    return ACCOUNT_AUTH_CONFIG[namespace].normalizeAccountId(accountId);
}

export function accountAuthDocIdOf(namespace: AccountAuthNamespace, accountId: string): string {
    return createHash('sha256')
        .update(`${ACCOUNT_AUTH_CONFIG[namespace].docIdPrefix}\n${normalizeAccountAuthAccountId(namespace, accountId)}`)
        .digest('hex');
}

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

export function buildAccountAuthRelayContext(options: {
    namespace: AccountAuthNamespace;
    accountId: string;
    happyHomeDir: string;
    relayUrl?: string | null;
    machineKey?: Uint8Array;
    accountSigningPublicKey?: Uint8Array;
}): AccountAuthRelayContext | null {
    if (!options.relayUrl || !options.relayUrl.trim()) return null;
    if (!options.machineKey || options.machineKey.length !== 32) return null;
    if (!options.accountSigningPublicKey || options.accountSigningPublicKey.length !== 32) return null;
    const relayIdentity = deriveRelayIdentity(options.machineKey);
    return {
        namespace: options.namespace,
        relayUrl: options.relayUrl.trim().replace(/\/+$/, ''),
        vaultId: createHash('sha256').update(options.accountSigningPublicKey).digest('hex'),
        docId: accountAuthDocIdOf(options.namespace, options.accountId),
        machineTag: relayIdentity.tag,
        relayIdentity,
        keyPair: loadOrCreateVaultKeyPair(options.happyHomeDir),
        accountSigningPublicKey: options.accountSigningPublicKey,
    };
}

export function parseAccountAuthDocument(value: unknown): AccountAuthDocument | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    const envelope = record.envelope as Record<string, unknown> | undefined;
    const proof = record.proof as Record<string, unknown> | undefined;
    if (!envelope || !proof) return null;
    if (typeof record.version !== 'number' || envelope.schema !== 1
        || typeof envelope.vaultId !== 'string' || typeof envelope.docId !== 'string'
        || typeof envelope.version !== 'number' || typeof envelope.keyEpoch !== 'string'
        || typeof envelope.nonce !== 'string' || typeof envelope.ciphertext !== 'string'
        || !Array.isArray(envelope.wraps) || typeof envelope.updatedAt !== 'number') return null;
    if (typeof proof.kind !== 'string' || typeof proof.publicKey !== 'string' || typeof proof.signature !== 'string') return null;
    return {
        version: record.version,
        envelope: envelope as AccountAuthEnvelope,
        proof: proof as AccountAuthProof,
    };
}

function b64(bytes: Uint8Array): string {
    return Buffer.from(bytes).toString('base64');
}

function unb64(text: string): Uint8Array {
    return new Uint8Array(Buffer.from(text, 'base64'));
}

function daemonReadHeaders(ctx: AccountAuthRelayContext, at: number): Record<string, string> {
    const message = accountAuthReadMessage(ctx.namespace, ctx.vaultId, ctx.docId, at);
    const signature = nacl.sign.detached(new TextEncoder().encode(message), ctx.relayIdentity.secretKey);
    return {
        accept: 'application/json',
        'x-happy-daemon-pub': b64(ctx.relayIdentity.publicKey),
        'x-happy-daemon-at': String(at),
        'x-happy-daemon-sig': b64(signature),
    };
}

export function accountAuthDaemonProof(
    ctx: AccountAuthRelayContext,
    envelope: AccountAuthEnvelope,
): AccountAuthProof {
    const signature = nacl.sign.detached(
        new TextEncoder().encode(accountAuthSigningMessage(ctx.namespace, envelope)),
        ctx.relayIdentity.secretKey,
    );
    return {
        kind: 'daemon',
        tag: ctx.machineTag,
        publicKey: b64(ctx.relayIdentity.publicKey),
        signature: b64(signature),
    };
}

function openBox(bundle: Uint8Array, recipientSecretKey: Uint8Array): Uint8Array | null {
    if (bundle.length <= 32 + 24) return null;
    const ephemeralPublicKey = bundle.slice(0, 32);
    const nonce = bundle.slice(32, 56);
    const ciphertext = bundle.slice(56);
    const opened = nacl.box.open(ciphertext, nonce, ephemeralPublicKey, recipientSecretKey);
    return opened ? new Uint8Array(opened) : null;
}

export function decryptAccountAuthDocument<T extends { accountId: string }>(
    doc: AccountAuthDocument,
    expectedAccountId: string,
    ctx: AccountAuthRelayContext,
    isValidPayload: (value: unknown) => value is T,
): { dek: Uint8Array; payload: T } {
    if (doc.envelope.vaultId !== ctx.vaultId || doc.envelope.docId !== ctx.docId) {
        throw new AccountAuthError('bad-doc', 'login document belongs to another account');
    }
    const wrap = doc.envelope.wraps.find((candidate) => candidate.kind === 'daemon' && candidate.recipient === ctx.machineTag);
    if (!wrap) {
        throw new AccountAuthError('no-wrap', 'This machine is not a recipient of the login; sign in again or save the profile from the App');
    }
    const dek = openBox(unb64(wrap.box), ctx.keyPair.secretKey);
    if (!dek || dek.length !== 32) {
        throw new AccountAuthError('unwrap-failed', 'Could not unwrap the login key for this machine');
    }
    const nonce = unb64(doc.envelope.nonce);
    if (nonce.length !== nacl.secretbox.nonceLength) {
        throw new AccountAuthError('bad-doc', 'login document has an invalid nonce');
    }
    const opened = nacl.secretbox.open(unb64(doc.envelope.ciphertext), nonce, dek);
    if (!opened) {
        throw new AccountAuthError('decrypt-failed', 'Could not decrypt the login document');
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(new TextDecoder().decode(opened));
    } catch {
        throw new AccountAuthError('bad-payload', 'login document payload is invalid');
    }
    if (!isValidPayload(parsed)
        || normalizeAccountAuthAccountId(ctx.namespace, parsed.accountId)
            !== normalizeAccountAuthAccountId(ctx.namespace, expectedAccountId)) {
        throw new AccountAuthError('bad-payload', 'login document does not match this account');
    }
    return { dek, payload: parsed };
}

export function sealAccountAuthDocument(
    base: AccountAuthEnvelope,
    payload: unknown,
    dek: Uint8Array,
    now: number,
): AccountAuthEnvelope {
    const nonce = new Uint8Array(randomBytes(nacl.secretbox.nonceLength));
    const ciphertext = nacl.secretbox(new TextEncoder().encode(JSON.stringify(payload)), nonce, dek);
    return {
        schema: 1,
        vaultId: base.vaultId,
        docId: base.docId,
        version: base.version + 1,
        keyEpoch: base.keyEpoch,
        nonce: b64(nonce),
        ciphertext: b64(ciphertext),
        wraps: base.wraps,
        updatedAt: now,
    };
}

export async function fetchAccountAuthDocument(
    ctx: AccountAuthRelayContext,
    fetcher: typeof fetch,
    now: number,
): Promise<AccountAuthDocument | null> {
    const response = await fetcher(
        `${ctx.relayUrl}/account-auth/${ctx.namespace}/${ctx.vaultId}/${ctx.docId}`,
        {
            headers: daemonReadHeaders(ctx, now),
            signal: AbortSignal.timeout(10_000),
        },
    );
    if (response.status === 404) return null;
    if (response.status === 401 || response.status === 403) {
        throw new AccountAuthError('unauthorized', `Relay refused the login read (${response.status})`);
    }
    if (!response.ok) {
        throw new AccountAuthError('relay-error', `Relay answered ${response.status} reading the login`);
    }
    const doc = parseAccountAuthDocument(await response.json());
    if (!doc) throw new AccountAuthError('bad-doc', 'Relay returned a malformed login document');
    return doc;
}

export async function writeAccountAuthDocument(
    ctx: AccountAuthRelayContext,
    fetcher: typeof fetch,
    expectedVersion: number,
    envelope: AccountAuthEnvelope,
    now: number,
): Promise<{ ok: true; version: number } | { ok: false; current: AccountAuthDocument | null }> {
    const response = await fetcher(
        `${ctx.relayUrl}/account-auth/${ctx.namespace}/${ctx.vaultId}/${ctx.docId}`,
        {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                expectedVersion,
                envelope,
                proof: accountAuthDaemonProof(ctx, envelope),
            }),
            signal: AbortSignal.timeout(10_000),
        },
    );
    if (response.ok) {
        const body = await response.json().catch(() => ({})) as { version?: unknown };
        return { ok: true, version: typeof body.version === 'number' ? body.version : envelope.version };
    }
    if (response.status === 409) {
        const body = await response.json().catch(() => null) as { version?: unknown; envelope?: unknown; proof?: unknown } | null;
        const current = body
            ? parseAccountAuthDocument({ version: body.version, envelope: body.envelope, proof: body.proof })
            : null;
        return { ok: false, current };
    }
    if (response.status === 401 || response.status === 403) {
        throw new AccountAuthError('unauthorized', `Relay refused the login write (${response.status})`);
    }
    throw new AccountAuthError('relay-error', `Relay answered ${response.status} writing the login`);
}
