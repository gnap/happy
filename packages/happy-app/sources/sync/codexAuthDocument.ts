/**
 * Account-scoped Codex login documents.
 *
 * A Codex ChatGPT login rotates its refresh token on every refresh, so the login cannot live as a
 * static snapshot inside synced profiles: two machines would each spend the same single-use token.
 * The login lives in one relay document instead, encrypted with a random DEK wrapped to the account
 * and every verified daemon vault key. The App publishes/re-wraps it on login; daemons refresh it
 * under the relay lease and write the rotated document back with CAS.
 */
import { decodeBase64, encodeBase64 } from '@/encryption/base64';
import { encodeHex } from '@/encryption/hex';
import { appVaultCrypto, vaultKeyProof, type VaultCrypto } from './profileVault';
import { codexAuthReferencePlaceholder } from './settings';

export const CODEX_AUTH_SIGNING_PREFIX = 'happy-codex-auth-v1.put';
export const CODEX_AUTH_READ_PREFIX = 'happy-codex-auth-v1.get';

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

export type CodexAuthProof = {
    kind: 'account' | 'daemon';
    tag?: string;
    publicKey: string;
    signature: string;
};

export type CodexAuthDocument = {
    version: number;
    envelope: CodexAuthEnvelope;
    proof: CodexAuthProof;
};

export type CodexAuthPayload = {
    schema: 1;
    accountId: string;
    auth: Record<string, unknown>;
    savedAt: number;
    email?: string;
    planType?: string;
};

/**
 * A profile's non-secret pointer to an account-scoped Codex login.
 *
 * Older App builds require `codexConfig.auth.authJson` to parse settings; a missing field makes
 * that build fall back to default settings and overwrite the account. The reference therefore
 * carries a placeholder in `authJson` (never a token) so older builds keep the profile intact.
 * New readers identify the placeholder and use `accountId`; the CLI also understands the
 * placeholder if an older App sends it through `CODEX_AUTH_JSON`.
 */
export type CodexAuthReference = {
    accountId: string;
    savedAt: number;
    email?: string;
    planType?: string;
    authJson: string;
};

export type CodexAuthMachineRecipient = {
    tag: string;
    machineKey: Uint8Array;
    vaultPublicKey: string;
    proof: string;
};

export async function codexAuthDocIdOf(accountId: string, crypto: VaultCrypto = appVaultCrypto()): Promise<string> {
    return encodeHex(await crypto.sha256(new TextEncoder().encode(`happy-codex-auth-v1\n${accountId}`))).toLowerCase();
}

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

/** Display/hand-off metadata decoded from a Codex auth.json snapshot. */
export function codexAuthClaimsFromJson(authJson: string): {
    parsed: Record<string, unknown> | null;
    accountId?: string;
    email?: string;
    planType?: string;
} {
    try {
        const parsed = JSON.parse(authJson) as Record<string, unknown>;
        const tokens = parsed?.tokens as { account_id?: unknown; id_token?: unknown; access_token?: unknown } | undefined;
        const result: { parsed: Record<string, unknown> | null; accountId?: string; email?: string; planType?: string } = { parsed };
        if (typeof tokens?.account_id === 'string' && tokens.account_id) result.accountId = tokens.account_id;
        const token = typeof tokens?.id_token === 'string' ? tokens.id_token : tokens?.access_token;
        if (typeof token !== 'string') return result;
        const encoded = token.split('.')[1];
        if (!encoded) return result;
        const normalized = encoded.replace(/-/g, '+').replace(/_/g, '/');
        const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
        const payload = JSON.parse(atob(padded)) as {
            email?: unknown;
            'https://api.openai.com/profile'?: { email?: unknown };
            'https://api.openai.com/auth'?: { chatgpt_account_id?: unknown; chatgpt_plan_type?: unknown };
        };
        if (typeof payload.email === 'string') result.email = payload.email;
        else if (typeof payload['https://api.openai.com/profile']?.email === 'string') result.email = payload['https://api.openai.com/profile']!.email as string;
        const auth = payload['https://api.openai.com/auth'];
        if (typeof auth?.chatgpt_account_id === 'string') result.accountId ??= auth.chatgpt_account_id;
        if (typeof auth?.chatgpt_plan_type === 'string') result.planType = auth.chatgpt_plan_type;
        return result;
    } catch {
        return { parsed: null };
    }
}

function isCodexAuthEnvelope(value: unknown): value is CodexAuthEnvelope {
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

function parseDocument(value: unknown): CodexAuthDocument | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    if (typeof record.version !== 'number' || !isCodexAuthEnvelope(record.envelope)) return null;
    const proof = record.proof;
    if (!proof || typeof proof !== 'object' || Array.isArray(proof)) return null;
    const p = proof as Record<string, unknown>;
    if (typeof p.kind !== 'string' || typeof p.publicKey !== 'string' || typeof p.signature !== 'string') return null;
    return { version: record.version, envelope: record.envelope, proof: proof as CodexAuthProof };
}

async function accountReadHeaders(
    vaultId: string,
    docId: string,
    accountSigningSecret: Uint8Array,
    crypto: VaultCrypto,
    now = Date.now(),
): Promise<Record<string, string>> {
    const sign = crypto.signKeyPairFromSeed(accountSigningSecret);
    const message = codexAuthReadMessage(vaultId, docId, now);
    const signature = crypto.signDetached(new TextEncoder().encode(message), sign.secretKey);
    return {
        accept: 'application/json',
        'x-happy-account-pub': encodeBase64(sign.publicKey),
        'x-happy-account-at': String(now),
        'x-happy-account-sig': encodeBase64(signature),
    };
}

export async function fetchCodexAuthDocument(options: {
    relayUrl: string;
    vaultId: string;
    docId: string;
    accountSigningSecret: Uint8Array;
    crypto?: VaultCrypto;
    fetch?: typeof fetch;
    now?: number;
}): Promise<CodexAuthDocument | null> {
    const crypto = options.crypto ?? appVaultCrypto();
    const fetcher = options.fetch ?? fetch;
    const response = await fetcher(
        `${options.relayUrl.replace(/\/+$/, '')}/codex-auth/${options.vaultId}/${options.docId}`,
        {
            headers: await accountReadHeaders(
                options.vaultId,
                options.docId,
                options.accountSigningSecret,
                crypto,
                options.now,
            ),
        },
    );
    if (response.status === 404) return null;
    if (!response.ok) throw new Error(`Codex login fetch answered ${response.status}`);
    const doc = parseDocument(await response.json());
    if (!doc) throw new Error('Codex login fetch returned a malformed document');
    return doc;
}

export type PublishCodexAuthResult =
    | { kind: 'published'; version: number }
    | { kind: 'conflict'; current: CodexAuthDocument | null }
    | { kind: 'error'; status: number; error?: string };

export async function publishCodexAuthDocument(options: {
    relayUrl: string;
    accountSigningSecret: Uint8Array;
    expectedVersion: number;
    envelope: CodexAuthEnvelope;
    crypto?: VaultCrypto;
    fetch?: typeof fetch;
}): Promise<PublishCodexAuthResult> {
    const crypto = options.crypto ?? appVaultCrypto();
    const fetcher = options.fetch ?? fetch;
    const sign = crypto.signKeyPairFromSeed(options.accountSigningSecret);
    if (!isCodexAuthEnvelope(options.envelope) || options.envelope.version !== options.expectedVersion + 1) {
        throw new Error('invalid Codex login envelope');
    }
    const signature = crypto.signDetached(
        new TextEncoder().encode(codexAuthSigningMessage(options.envelope)),
        sign.secretKey,
    );
    const response = await fetcher(
        `${options.relayUrl.replace(/\/+$/, '')}/codex-auth/${options.envelope.vaultId}/${options.envelope.docId}`,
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
    machines: readonly CodexAuthMachineRecipient[],
    crypto: VaultCrypto,
): Promise<CodexAuthMachineRecipient[]> {
    const verified: CodexAuthMachineRecipient[] = [];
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
    verifiedMachines: readonly CodexAuthMachineRecipient[],
    accountBoxPublicKey: Uint8Array,
    existing: readonly CodexAuthWrap[],
    crypto: VaultCrypto,
    preserveExistingDaemons = false,
): CodexAuthWrap[] {
    const existingByTag = new Map(existing.filter((w) => w.kind === 'daemon').map((w) => [w.recipient, w.box]));
    const wrapByTag = new Map<string, CodexAuthWrap>();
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
    const wraps: CodexAuthWrap[] = [...wrapByTag.values()];
    const existingAccount = existing.find((w) => w.kind === 'account');
    wraps.push(existingAccount ?? {
        recipient: 'account',
        kind: 'account',
        box: encodeBase64(crypto.boxEncrypt(dek, accountBoxPublicKey)),
    });
    return wraps;
}

export async function buildCodexAuthDocumentForLogin(options: {
    authJson: string;
    savedAt: number;
    vaultId: string;
    expectedVersion: number;
    accountSigningSecret: Uint8Array;
    accountBoxPublicKey: Uint8Array;
    machines: readonly CodexAuthMachineRecipient[];
    crypto?: VaultCrypto;
    now?: number;
}): Promise<{ document: CodexAuthDocument; reference: CodexAuthReference }> {
    const crypto = options.crypto ?? appVaultCrypto();
    const claims = codexAuthClaimsFromJson(options.authJson);
    if (!claims.parsed || !claims.accountId) {
        throw new Error('The Codex sign-in did not contain an account id');
    }
    const now = options.now ?? Date.now();
    const docId = await codexAuthDocIdOf(claims.accountId, crypto);
    const machines = await verifiedMachineRecipients(options.machines, crypto);
    const dek = crypto.randomBytes(32);
    const nonce = crypto.randomBytes(24);
    const payload: CodexAuthPayload = {
        schema: 1,
        accountId: claims.accountId,
        auth: claims.parsed,
        savedAt: options.savedAt,
        ...(claims.email ? { email: claims.email } : {}),
        ...(claims.planType ? { planType: claims.planType } : {}),
    };
    const ciphertext = crypto.secretboxEncrypt(
        new TextEncoder().encode(JSON.stringify(payload)),
        dek,
        nonce,
    );
    const envelope: CodexAuthEnvelope = {
        schema: 1,
        vaultId: options.vaultId,
        docId,
        version: options.expectedVersion + 1,
        keyEpoch: encodeHex(crypto.randomBytes(16)),
        nonce: encodeBase64(nonce),
        ciphertext: encodeBase64(ciphertext),
        wraps: buildWraps(dek, machines, options.accountBoxPublicKey, [], crypto),
        updatedAt: now,
    };
    const sign = crypto.signKeyPairFromSeed(options.accountSigningSecret);
    const signature = crypto.signDetached(
        new TextEncoder().encode(codexAuthSigningMessage(envelope)),
        sign.secretKey,
    );
    return {
        document: {
            version: envelope.version,
            envelope,
            proof: { kind: 'account', publicKey: encodeBase64(sign.publicKey), signature: encodeBase64(signature) },
        },
        reference: {
            accountId: claims.accountId,
            savedAt: options.savedAt,
            ...(claims.email ? { email: claims.email } : {}),
            ...(claims.planType ? { planType: claims.planType } : {}),
            authJson: codexAuthReferencePlaceholder(claims.accountId),
        },
    };
}

/** Decrypt the account-wrapped payload of a document, for migration conflict checks. */
export async function decryptCodexAuthPayload(options: {
    document: CodexAuthDocument;
    openAccountBox: (bundle: Uint8Array) => Uint8Array | null | Promise<Uint8Array | null>;
    crypto?: VaultCrypto;
}): Promise<CodexAuthPayload | null> {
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
        const payload = JSON.parse(new TextDecoder().decode(opened)) as CodexAuthPayload;
        return payload && payload.schema === 1 && typeof payload.accountId === 'string' ? payload : null;
    } catch {
        return null;
    }
}

/**
 * Add missing daemon wraps (and drop removed machines) on an existing document.
 *
 * The key epoch is unchanged because the payload/DEK is unchanged; removing a machine still stops
 * its relay reads immediately because relay authorization checks the current envelope's wraps.
 */
export async function ensureCodexAuthDocumentWraps(options: {
    relayUrl: string;
    vaultId: string;
    docId: string;
    accountSigningSecret: Uint8Array;
    accountBoxPublicKey: Uint8Array;
    machines: readonly CodexAuthMachineRecipient[];
    openAccountBox: (bundle: Uint8Array) => Uint8Array | null | Promise<Uint8Array | null>;
    crypto?: VaultCrypto;
    fetch?: typeof fetch;
    now?: number;
}): Promise<'unchanged' | 'updated' | 'missing'> {
    const crypto = options.crypto ?? appVaultCrypto();
    const fetcher = options.fetch ?? fetch;
    for (let attempt = 0; attempt < 3; attempt += 1) {
        const current = await fetchCodexAuthDocument({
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
        if (!dek || dek.length !== 32) throw new Error('Could not open the Codex login document key');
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
        const envelope: CodexAuthEnvelope = {
            ...current.envelope,
            version: current.version + 1,
            wraps,
            updatedAt: now,
        };
        const result = await publishCodexAuthDocument({
            relayUrl: options.relayUrl,
            accountSigningSecret: options.accountSigningSecret,
            expectedVersion: current.version,
            envelope,
            crypto,
            fetch: fetcher,
        });
        if (result.kind === 'published') return 'updated';
        if (result.kind === 'conflict') continue;
        throw new Error(`Codex login wrap update failed (${result.status}${result.error ? ` ${result.error}` : ''})`);
    }
    return 'unchanged';
}
