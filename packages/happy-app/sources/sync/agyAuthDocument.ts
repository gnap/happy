/**
 * Account-scoped Antigravity login documents.
 *
 * A Google login carries a unified OAuth token file whose access token is refreshed by Agy. The
 * login cannot live as a static snapshot inside synced profiles: whole-profile settings writes can
 * drop it and each machine would keep a stale copy. The login lives in one account document
 * (namespace `agy`), wrapped to the account and every verified daemon vault key. The App
 * publishes/re-wraps it on login; daemons sync refreshed tokens back through CAS.
 */
import { appVaultCrypto, type VaultCrypto } from './profileVault';
import { agyAuthReferencePlaceholder } from './settings';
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

export const AGY_AUTH_SIGNING_PREFIX = 'happy-agy-auth-v1.put';
export const AGY_AUTH_READ_PREFIX = 'happy-agy-auth-v1.get';

export type AgyAuthWrap = AccountAuthWrap;
export type AgyAuthEnvelope = AccountAuthEnvelope;
export type AgyAuthProof = AccountAuthProof;
export type AgyAuthDocument = AccountAuthDocument;
export type AgyAuthMachineRecipient = AccountAuthMachineRecipient;

export type AgyAuthPayload = {
    schema: 1;
    accountId: string;
    tokenJson: string;
    savedAt: number;
    email?: string;
    tier?: string;
};

/** A profile's non-secret pointer to an account-scoped Antigravity login. */
export type AgyAuthReference = {
    accountId: string;
    savedAt: number;
    email?: string;
    tier?: string;
    tokenJson: string;
};

export function normalizeAgyAccountId(email: string): string {
    return email.trim().toLowerCase();
}

export async function agyAuthDocIdOf(accountId: string, crypto: VaultCrypto = appVaultCrypto()): Promise<string> {
    return accountAuthDocIdOf('agy', normalizeAgyAccountId(accountId), crypto);
}

export function agyAuthSigningMessage(envelope: AgyAuthEnvelope): string {
    return accountAuthSigningMessage('agy', envelope);
}

export function agyAuthReadMessage(vaultId: string, docId: string, at: number): string {
    return accountAuthReadMessage('agy', vaultId, docId, at);
}

/** Display/hand-off metadata decoded from an Antigravity unified token file. */
export function agyAuthClaimsFromJson(tokenJson: string, fallback?: { email?: string; tier?: string }): {
    parsed: Record<string, unknown> | null;
    accountId?: string;
    email?: string;
    tier?: string;
} {
    try {
        const parsed = JSON.parse(tokenJson) as Record<string, unknown>;
        const token = parsed?.token as { access_token?: unknown; refresh_token?: unknown } | undefined;
        const usable = (typeof token?.access_token === 'string' && token.access_token.length > 0)
            || (typeof token?.refresh_token === 'string' && token.refresh_token.length > 0);
        if (!usable) return { parsed: null };
        const rawEmail = typeof parsed.id_token_email === 'string'
            ? parsed.id_token_email
            : typeof parsed.email === 'string'
                ? parsed.email
                : fallback?.email;
        const rawTier = typeof parsed.tier_display_name === 'string'
            ? parsed.tier_display_name
            : typeof parsed.user_tier === 'string'
                ? parsed.user_tier
                : fallback?.tier;
        const email = rawEmail && rawEmail.trim() ? rawEmail.trim() : undefined;
        return {
            parsed,
            ...(email ? { accountId: normalizeAgyAccountId(email), email } : {}),
            ...(rawTier && rawTier.trim() ? { tier: rawTier.trim() } : {}),
        };
    } catch {
        return { parsed: null };
    }
}

export async function fetchAgyAuthDocument(options: {
    relayUrl: string;
    vaultId: string;
    docId: string;
    accountSigningSecret: Uint8Array;
    crypto?: VaultCrypto;
    fetch?: typeof fetch;
    now?: number;
}): Promise<AgyAuthDocument | null> {
    return await fetchAccountAuthDocument({ namespace: 'agy', ...options });
}

export async function publishAgyAuthDocument(options: {
    relayUrl: string;
    accountSigningSecret: Uint8Array;
    expectedVersion: number;
    envelope: AgyAuthEnvelope;
    crypto?: VaultCrypto;
    fetch?: typeof fetch;
}): Promise<PublishAccountAuthResult> {
    return await publishAccountAuthDocument({ namespace: 'agy', ...options });
}

export async function buildAgyAuthDocumentForLogin(options: {
    tokenJson: string;
    savedAt: number;
    email?: string;
    tier?: string;
    vaultId: string;
    expectedVersion: number;
    accountSigningSecret: Uint8Array;
    accountBoxPublicKey: Uint8Array;
    machines: readonly AgyAuthMachineRecipient[];
    crypto?: VaultCrypto;
    now?: number;
}): Promise<{ document: AgyAuthDocument; reference: AgyAuthReference }> {
    const crypto = options.crypto ?? appVaultCrypto();
    const claims = agyAuthClaimsFromJson(options.tokenJson, {
        email: options.email,
        tier: options.tier,
    });
    if (!claims.parsed || !claims.accountId) {
        throw new Error('The Antigravity sign-in did not contain an account email');
    }
    const docId = await agyAuthDocIdOf(claims.accountId, crypto);
    const payload: AgyAuthPayload = {
        schema: 1,
        accountId: claims.accountId,
        tokenJson: options.tokenJson,
        savedAt: options.savedAt,
        ...(claims.email ? { email: claims.email } : {}),
        ...(claims.tier ? { tier: claims.tier } : {}),
    };
    const document = await buildAccountAuthDocument({
        namespace: 'agy',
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
    return {
        document,
        reference: {
            accountId: claims.accountId,
            savedAt: options.savedAt,
            ...(claims.email ? { email: claims.email } : {}),
            ...(claims.tier ? { tier: claims.tier } : {}),
            tokenJson: agyAuthReferencePlaceholder(claims.accountId),
        },
    };
}

export async function decryptAgyAuthPayload(options: {
    document: AgyAuthDocument;
    openAccountBox: (bundle: Uint8Array) => Uint8Array | null | Promise<Uint8Array | null>;
    crypto?: VaultCrypto;
}): Promise<AgyAuthPayload | null> {
    const payload = await openAccountAuthPayload<AgyAuthPayload>(options);
    if (!payload || payload.schema !== 1 || typeof payload.accountId !== 'string'
        || typeof payload.tokenJson !== 'string') return null;
    return payload;
}

export async function ensureAgyAuthDocumentWraps(options: {
    relayUrl: string;
    vaultId: string;
    docId: string;
    accountSigningSecret: Uint8Array;
    accountBoxPublicKey: Uint8Array;
    machines: readonly AgyAuthMachineRecipient[];
    openAccountBox: (bundle: Uint8Array) => Uint8Array | null | Promise<Uint8Array | null>;
    crypto?: VaultCrypto;
    fetch?: typeof fetch;
    now?: number;
}): Promise<'unchanged' | 'updated' | 'missing'> {
    return await ensureAccountAuthDocumentWraps({ namespace: 'agy', ...options });
}
