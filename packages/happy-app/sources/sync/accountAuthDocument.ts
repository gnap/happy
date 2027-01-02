/**
 * Account-scoped provider login documents.
 *
 * Each rotating provider login (Codex ChatGPT, Antigravity Google) lives in one relay document
 * under its namespace, encrypted with a random DEK wrapped to the account and every verified
 * daemon vault key. Provider-specific modules build/parse their payloads; transport, signing,
 * wrapping, CAS and account-box decryption are shared here.
 */
import { decodeBase64, encodeBase64 } from '@/encryption/base64';
import { encodeHex } from '@/encryption/hex';
import { appVaultCrypto, type VaultCrypto } from './profileVault';

export const ACCOUNT_AUTH_NAMESPACES = ['codex', 'agy', 'grok', 'usage'] as const;
export type AccountAuthNamespace = (typeof ACCOUNT_AUTH_NAMESPACES)[number];

const ACCOUNT_AUTH_CONFIG: Record<AccountAuthNamespace, {
    signingPrefix: string;
    readPrefix: string;
    docIdPrefix: string;
}> = {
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
    usage: {
        signingPrefix: 'happy-usage-v1.put',
        readPrefix: 'happy-usage-v1.get',
        docIdPrefix: 'happy-usage-v1',
    },
};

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

export type AccountAuthProof = {
    kind: 'account' | 'daemon';
    tag?: string;
    publicKey: string;
    signature: string;
};

export type AccountAuthDocument = {
    version: number;
    envelope: AccountAuthEnvelope;
    proof: AccountAuthProof;
};

export type AccountAuthMachineRecipient = {
    tag: string;
    machineKey: Uint8Array;
    vaultPublicKey: string;
    proof: string;
};

export async function accountAuthDocIdOf(
    namespace: AccountAuthNamespace,
    accountId: string,
    crypto: VaultCrypto = appVaultCrypto(),
): Promise<string> {
    return encodeHex(await crypto.sha256(
        new TextEncoder().encode(`${ACCOUNT_AUTH_CONFIG[namespace].docIdPrefix}\n${accountId}`),
    )).toLowerCase();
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

function isAccountAuthEnvelope(value: unknown): value is AccountAuthEnvelope {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const e = value as Record<string, unknown>;
    return e.schema === 1
        && typeof e.vaultId === 'string'
        && typeof e.docId === 'string'
        && typeof e.version === 'number'
        && typeof e.keyEpoch === 'string'
        && typeof e.nonce === 'string'
        && typeof e.ciphertext === 'string'
        && Array.isArray(e.wraps)
        && typeof e.updatedAt === 'number';
}

function parseDocument(value: unknown): AccountAuthDocument | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    if (typeof record.version !== 'number' || !isAccountAuthEnvelope(record.envelope)) return null;
    const proof = record.proof;
    if (!proof || typeof proof !== 'object' || Array.isArray(proof)) return null;
    const p = proof as Record<string, unknown>;
    if (typeof p.kind !== 'string' || typeof p.publicKey !== 'string' || typeof p.signature !== 'string') return null;
    return { version: record.version, envelope: record.envelope, proof: proof as AccountAuthProof };
}

async function accountReadHeaders(
    namespace: AccountAuthNamespace,
    vaultId: string,
    docId: string,
    accountSigningSecret: Uint8Array,
    crypto: VaultCrypto,
    now = Date.now(),
): Promise<Record<string, string>> {
    const sign = crypto.signKeyPairFromSeed(accountSigningSecret);
    const message = accountAuthReadMessage(namespace, vaultId, docId, now);
    const signature = crypto.signDetached(new TextEncoder().encode(message), sign.secretKey);
    return {
        accept: 'application/json',
        'x-happy-account-pub': encodeBase64(sign.publicKey),
        'x-happy-account-at': String(now),
        'x-happy-account-sig': encodeBase64(signature),
    };
}

export async function fetchAccountAuthDocument(options: {
    namespace: AccountAuthNamespace;
    relayUrl: string;
    vaultId: string;
    docId: string;
    accountSigningSecret: Uint8Array;
    crypto?: VaultCrypto;
    fetch?: typeof fetch;
    now?: number;
}): Promise<AccountAuthDocument | null> {
    const crypto = options.crypto ?? appVaultCrypto();
    const fetcher = options.fetch ?? fetch;
    const response = await fetcher(
        `${options.relayUrl.replace(/\/+$/, '')}/account-auth/${options.namespace}/${options.vaultId}/${options.docId}`,
        {
            headers: await accountReadHeaders(
                options.namespace,
                options.vaultId,
                options.docId,
                options.accountSigningSecret,
                crypto,
                options.now,
            ),
        },
    );
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`${options.namespace} login fetch answered ${response.status}`);
    const doc = parseDocument(await response.json());
    if (!doc) throw new Error(`${options.namespace} login fetch returned a malformed document`);
    return doc;
}

export type PublishAccountAuthResult =
    | { kind: 'published'; version: number }
    | { kind: 'conflict'; current: AccountAuthDocument | null }
    | { kind: 'error'; status: number; error?: string };

export async function publishAccountAuthDocument(options: {
    namespace: AccountAuthNamespace;
    relayUrl: string;
    accountSigningSecret: Uint8Array;
    expectedVersion: number;
    envelope: AccountAuthEnvelope;
    crypto?: VaultCrypto;
    fetch?: typeof fetch;
}): Promise<PublishAccountAuthResult> {
    const crypto = options.crypto ?? appVaultCrypto();
    const fetcher = options.fetch ?? fetch;
    const sign = crypto.signKeyPairFromSeed(options.accountSigningSecret);
    if (!isAccountAuthEnvelope(options.envelope) || options.envelope.version !== options.expectedVersion + 1) {
        throw new Error(`invalid ${options.namespace} login envelope`);
    }
    const signature = crypto.signDetached(
        new TextEncoder().encode(accountAuthSigningMessage(options.namespace, options.envelope)),
        sign.secretKey,
    );
    const response = await fetcher(
        `${options.relayUrl.replace(/\/+$/, '')}/account-auth/${options.namespace}/${options.envelope.vaultId}/${options.envelope.docId}`,
        {
            method: 'PUT',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({
                expectedVersion: options.expectedVersion,
                envelope: options.envelope,
                proof: {
                    kind: 'account',
                    publicKey: encodeBase64(sign.publicKey),
                    signature: encodeBase64(signature),
                },
            }),
        },
    );
    if (response.ok) {
        const body = await response.json().catch(() => ({})) as { version?: unknown };
        return { kind: 'published', version: typeof body.version === 'number' ? body.version : options.envelope.version };
    }
    if (response.status === 409) {
        const body = await response.json().catch(() => null) as { version?: unknown; envelope?: unknown; proof?: unknown } | null;
        const current = body ? parseDocument({ version: body.version, envelope: body.envelope, proof: body.proof }) : null;
        return { kind: 'conflict', current };
    }
    const body = await response.json().catch(() => ({})) as { error?: unknown };
    return {
        kind: 'error',
        status: response.status,
        ...(typeof body.error === 'string' ? { error: body.error } : {}),
    };
}

async function verifiedMachineRecipients(
    machines: readonly AccountAuthMachineRecipient[],
    crypto: VaultCrypto,
): Promise<AccountAuthMachineRecipient[]> {
    const verified: AccountAuthMachineRecipient[] = [];
    for (const machine of machines) {
        if (!machine.tag || !machine.vaultPublicKey || !machine.proof) continue;
        const expected = encodeBase64(await crypto.hmacSha256(
            machine.machineKey,
            new TextEncoder().encode(`happy-vault-key-v1\n${machine.vaultPublicKey}`),
        ));
        if (expected !== machine.proof) continue;
        verified.push(machine);
    }
    return verified;
}

function buildWraps(
    dek: Uint8Array,
    verifiedMachines: readonly AccountAuthMachineRecipient[],
    accountBoxPublicKey: Uint8Array,
    existing: readonly AccountAuthWrap[],
    crypto: VaultCrypto,
    preserveExistingDaemons = false,
): AccountAuthWrap[] {
    const existingByTag = new Map(existing.filter((w) => w.kind === 'daemon').map((w) => [w.recipient, w.box]));
    const wrapByTag = new Map<string, AccountAuthWrap>();
    if (preserveExistingDaemons) {
        for (const wrap of existing) {
            if (wrap.kind === 'daemon') wrapByTag.set(wrap.recipient, wrap);
        }
    }
    for (const machine of verifiedMachines) {
        if (wrapByTag.has(machine.tag)) continue;
        wrapByTag.set(machine.tag, {
            recipient: machine.tag,
            kind: 'daemon' as const,
            box: existingByTag.get(machine.tag) ?? encodeBase64(crypto.boxEncrypt(dek, decodeBase64(machine.vaultPublicKey))),
        });
    }
    const wraps: AccountAuthWrap[] = [...wrapByTag.values()];
    const existingAccount = existing.find((w) => w.kind === 'account');
    wraps.push(existingAccount ?? {
        recipient: 'account',
        kind: 'account',
        box: encodeBase64(crypto.boxEncrypt(dek, accountBoxPublicKey)),
    });
    return wraps;
}

export async function buildAccountAuthDocument(options: {
    namespace: AccountAuthNamespace;
    docId: string;
    payload: unknown;
    vaultId: string;
    expectedVersion: number;
    accountSigningSecret: Uint8Array;
    accountBoxPublicKey: Uint8Array;
    machines: readonly AccountAuthMachineRecipient[];
    crypto?: VaultCrypto;
    now?: number;
}): Promise<AccountAuthDocument> {
    const crypto = options.crypto ?? appVaultCrypto();
    const now = options.now ?? Date.now();
    const machines = await verifiedMachineRecipients(options.machines, crypto);
    const dek = crypto.randomBytes(32);
    const nonce = crypto.randomBytes(24);
    const ciphertext = crypto.secretboxEncrypt(
        new TextEncoder().encode(JSON.stringify(options.payload)),
        dek,
        nonce,
    );
    const envelope: AccountAuthEnvelope = {
        schema: 1,
        vaultId: options.vaultId,
        docId: options.docId,
        version: options.expectedVersion + 1,
        keyEpoch: encodeHex(crypto.randomBytes(16)),
        nonce: encodeBase64(nonce),
        ciphertext: encodeBase64(ciphertext),
        wraps: buildWraps(dek, machines, options.accountBoxPublicKey, [], crypto),
        updatedAt: now,
    };
    const sign = crypto.signKeyPairFromSeed(options.accountSigningSecret);
    const signature = crypto.signDetached(
        new TextEncoder().encode(accountAuthSigningMessage(options.namespace, envelope)),
        sign.secretKey,
    );
    return {
        version: envelope.version,
        envelope,
        proof: { kind: 'account', publicKey: encodeBase64(sign.publicKey), signature: encodeBase64(signature) },
    };
}

export async function openAccountAuthPayload<T>(options: {
    document: AccountAuthDocument;
    openAccountBox: (bundle: Uint8Array) => Uint8Array | null | Promise<Uint8Array | null>;
    crypto?: VaultCrypto;
}): Promise<T | null> {
    const crypto = options.crypto ?? appVaultCrypto();
    const wrap = options.document.envelope.wraps.find((w) => w.kind === 'account');
    if (!wrap) return null;
    const dek = await options.openAccountBox(decodeBase64(wrap.box));
    if (!dek || dek.length !== 32) return null;
    const opened = crypto.secretboxDecrypt(
        decodeBase64(options.document.envelope.ciphertext),
        decodeBase64(options.document.envelope.nonce),
        dek,
    );
    if (!opened) return null;
    try {
        return JSON.parse(new TextDecoder().decode(opened)) as T;
    } catch {
        return null;
    }
}

export async function ensureAccountAuthDocumentWraps(options: {
    namespace: AccountAuthNamespace;
    relayUrl: string;
    vaultId: string;
    docId: string;
    accountSigningSecret: Uint8Array;
    accountBoxPublicKey: Uint8Array;
    machines: readonly AccountAuthMachineRecipient[];
    openAccountBox: (bundle: Uint8Array) => Uint8Array | null | Promise<Uint8Array | null>;
    crypto?: VaultCrypto;
    fetch?: typeof fetch;
    now?: number;
}): Promise<'unchanged' | 'updated' | 'missing'> {
    const crypto = options.crypto ?? appVaultCrypto();
    const fetcher = options.fetch ?? fetch;
    for (let attempt = 0; attempt < 3; attempt += 1) {
        const current = await fetchAccountAuthDocument({
            namespace: options.namespace,
            relayUrl: options.relayUrl,
            vaultId: options.vaultId,
            docId: options.docId,
            accountSigningSecret: options.accountSigningSecret,
            crypto,
            fetch: fetcher,
            now: options.now,
        });
        if (!current) return 'missing';
        const accountWrap = current.envelope.wraps.find((w) => w.kind === 'account');
        if (!accountWrap) return 'missing';
        const dek = await options.openAccountBox(decodeBase64(accountWrap.box));
        if (!dek || dek.length !== 32) throw new Error(`Could not open the ${options.namespace} login document key`);
        const machines = await verifiedMachineRecipients(options.machines, crypto);
        const wraps = buildWraps(dek, machines, options.accountBoxPublicKey, current.envelope.wraps, crypto, true);
        const sameWraps = wraps.length === current.envelope.wraps.length
            && wraps.every((wrap) => current.envelope.wraps.some((candidate) => (
                candidate.recipient === wrap.recipient
                && candidate.kind === wrap.kind
                && candidate.box === wrap.box
            )));
        if (sameWraps) return 'unchanged';
        const now = options.now ?? Date.now();
        const envelope: AccountAuthEnvelope = {
            ...current.envelope,
            version: current.version + 1,
            wraps,
            updatedAt: now,
        };
        const result = await publishAccountAuthDocument({
            namespace: options.namespace,
            relayUrl: options.relayUrl,
            accountSigningSecret: options.accountSigningSecret,
            expectedVersion: current.version,
            envelope,
            crypto,
            fetch: fetcher,
        });
        if (result.kind === 'published') return 'updated';
        if (result.kind === 'conflict') continue;
        throw new Error(`${options.namespace} login wrap update failed (${result.status}${result.error ? ` ${result.error}` : ''})`);
    }
    return 'unchanged';
}
