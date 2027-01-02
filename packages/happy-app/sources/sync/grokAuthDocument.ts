/**
 * Account-scoped Grok OAuth login documents.
 *
 * The device-code sign-in produces `$GROK_HOME/auth.json` with the xAI OAuth session under
 * `https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828`. The login lives in one account
 * document (namespace `grok`), wrapped to the account and every verified daemon vault key, so
 * every machine can materialise a managed GROK_HOME and daemons can coordinate proactive refresh
 * under a relay lease. The profile stores only a non-secret reference.
 */
import { appVaultCrypto, type VaultCrypto } from './profileVault';
import { grokAuthReferencePlaceholder } from './settings';
import {
    accountAuthDocIdOf,
    accountAuthReadMessage,
    accountAuthSigningMessage,
    buildAccountAuthDocument,
    ensureAccountAuthDocumentWraps,
    fetchAccountAuthDocument,
    openAccountAuthPayload,
    publishAccountAuthDocument,
    type AccountAuthDocument,
    type AccountAuthEnvelope,
    type AccountAuthMachineRecipient,
    type AccountAuthProof,
    type AccountAuthWrap,
    type PublishAccountAuthResult,
} from './accountAuthDocument';

export const GROK_AUTH_SIGNING_PREFIX = 'happy-grok-auth-v1.put';
export const GROK_AUTH_READ_PREFIX = 'happy-grok-auth-v1.get';
export const GROK_OAUTH_SCOPE = 'https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828';

export type GrokAuthWrap = AccountAuthWrap;
export type GrokAuthEnvelope = AccountAuthEnvelope;
export type GrokAuthProof = AccountAuthProof;
export type GrokAuthDocument = AccountAuthDocument;
export type GrokAuthMachineRecipient = AccountAuthMachineRecipient;

export type GrokAuthRecord = {
    auth_mode?: string;
    key?: string;
    refresh_token?: string;
    expires_at?: string;
    create_time?: string;
    oidc_issuer?: string;
    oidc_client_id?: string;
    user_id?: string;
    email?: string;
    principal_type?: string;
    principal_id?: string;
    [key: string]: unknown;
};

export type GrokAuthPayload = {
    schema: 1;
    accountId: string;
    record: GrokAuthRecord;
    savedAt: number;
    email?: string;
};

/** A profile's non-secret pointer to an account-scoped Grok login. */
export type GrokAuthReference = {
    accountId: string;
    savedAt: number;
    userId?: string;
    email?: string;
    authJson: string;
};

function nonEmpty(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function parseJwtPayload(token: string | undefined): Record<string, unknown> | null {
    if (!token) return null;
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    try {
        const normalized = parts[1]!.replace(/-/g, '+').replace(/_/g, '/');
        const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
        const parsed = JSON.parse(atob(padded)) as unknown;
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            ? parsed as Record<string, unknown>
            : null;
    } catch {
        return null;
    }
}

export function normalizeGrokAccountId(value: string): string {
    return value.trim();
}

export function isUsableGrokAuthRecord(value: unknown): value is GrokAuthRecord {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const record = value as GrokAuthRecord;
    const mode = nonEmpty(record.auth_mode);
    if (mode && mode !== 'oidc') return false;
    return nonEmpty(record.key) !== undefined || nonEmpty(record.refresh_token) !== undefined;
}

export function grokAuthClaimsFromJson(authJson: string): {
    parsed: Record<string, unknown> | null;
    record?: GrokAuthRecord;
    accountId?: string;
    email?: string;
} {
    try {
        const parsed = JSON.parse(authJson) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { parsed: null };
        const store = parsed as Record<string, unknown>;
        const record = store[GROK_OAUTH_SCOPE];
        if (!isUsableGrokAuthRecord(record)) return { parsed: store };
        const payload = parseJwtPayload(nonEmpty(record.key));
        const accountId = nonEmpty(record.user_id)
            ?? nonEmpty(payload?.sub)
            ?? nonEmpty(payload?.user_id)
            ?? nonEmpty(payload?.uid);
        if (!accountId) return { parsed: store, record };
        const email = nonEmpty(record.email) ?? nonEmpty(payload?.email);
        return {
            parsed: store,
            record,
            accountId: normalizeGrokAccountId(accountId),
            ...(email ? { email } : {}),
        };
    } catch {
        return { parsed: null };
    }
}

export async function grokAuthDocIdOf(accountId: string, crypto: VaultCrypto = appVaultCrypto()): Promise<string> {
    return accountAuthDocIdOf('grok', normalizeGrokAccountId(accountId), crypto);
}

export function grokAuthSigningMessage(envelope: GrokAuthEnvelope): string {
    return accountAuthSigningMessage('grok', envelope);
}

export function grokAuthReadMessage(vaultId: string, docId: string, at: number): string {
    return accountAuthReadMessage('grok', vaultId, docId, at);
}

export async function fetchGrokAuthDocument(options: {
    relayUrl: string;
    vaultId: string;
    docId: string;
    accountSigningSecret: Uint8Array;
    crypto?: VaultCrypto;
    fetch?: typeof fetch;
    now?: number;
}): Promise<GrokAuthDocument | null> {
    return await fetchAccountAuthDocument({ namespace: 'grok', ...options });
}

export async function publishGrokAuthDocument(options: {
    relayUrl: string;
    accountSigningSecret: Uint8Array;
    expectedVersion: number;
    envelope: GrokAuthEnvelope;
    crypto?: VaultCrypto;
    fetch?: typeof fetch;
}): Promise<PublishAccountAuthResult> {
    return await publishAccountAuthDocument({ namespace: 'grok', ...options });
}

export async function buildGrokAuthDocumentForLogin(options: {
    authJson: string;
    savedAt: number;
    vaultId: string;
    expectedVersion: number;
    accountSigningSecret: Uint8Array;
    accountBoxPublicKey: Uint8Array;
    machines: readonly GrokAuthMachineRecipient[];
    crypto?: VaultCrypto;
    now?: number;
}): Promise<{ document: GrokAuthDocument; reference: GrokAuthReference }> {
    const crypto = options.crypto ?? appVaultCrypto();
    const claims = grokAuthClaimsFromJson(options.authJson);
    if (!claims.parsed || !claims.record || !claims.accountId) {
        throw new Error('The Grok sign-in did not contain an xAI OAuth account');
    }
    const docId = await grokAuthDocIdOf(claims.accountId, crypto);
    const payload: GrokAuthPayload = {
        schema: 1,
        accountId: claims.accountId,
        record: claims.record,
        savedAt: options.savedAt,
        ...(claims.email ? { email: claims.email } : {}),
    };
    const document = await buildAccountAuthDocument({
        namespace: 'grok',
        docId,
        payload,
        vaultId: options.vaultId,
        expectedVersion: options.expectedVersion,
        accountSigningSecret: options.accountSigningSecret,
        accountBoxPublicKey: options.accountBoxPublicKey,
        machines: options.machines,
        crypto,
        now: options.now,
    });
    const userId = nonEmpty(claims.record.user_id) ?? claims.accountId;
    return {
        document,
        reference: {
            accountId: claims.accountId,
            savedAt: options.savedAt,
            userId,
            ...(claims.email ? { email: claims.email } : {}),
            authJson: grokAuthReferencePlaceholder(claims.accountId),
        },
    };
}

export async function decryptGrokAuthPayload(options: {
    document: GrokAuthDocument;
    openAccountBox: (bundle: Uint8Array) => Uint8Array | null | Promise<Uint8Array | null>;
    crypto?: VaultCrypto;
}): Promise<GrokAuthPayload | null> {
    const payload = await openAccountAuthPayload<GrokAuthPayload>(options);
    if (!payload || payload.schema !== 1 || typeof payload.accountId !== 'string'
        || !isUsableGrokAuthRecord(payload.record)) return null;
    const claims = grokAuthClaimsFromJson(JSON.stringify({ [GROK_OAUTH_SCOPE]: payload.record }));
    if (claims.accountId && normalizeGrokAccountId(claims.accountId) !== normalizeGrokAccountId(payload.accountId)) {
        return null;
    }
    return payload;
}

export async function ensureGrokAuthDocumentWraps(options: {
    relayUrl: string;
    vaultId: string;
    docId: string;
    accountSigningSecret: Uint8Array;
    accountBoxPublicKey: Uint8Array;
    machines: readonly GrokAuthMachineRecipient[];
    openAccountBox: (bundle: Uint8Array) => Uint8Array | null | Promise<Uint8Array | null>;
    crypto?: VaultCrypto;
    fetch?: typeof fetch;
    now?: number;
}): Promise<'unchanged' | 'updated' | 'missing'> {
    return await ensureAccountAuthDocumentWraps({ namespace: 'grok', ...options });
}
