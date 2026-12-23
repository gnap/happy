/**
 * Account-scoped Codex login documents.
 *
 * A Codex ChatGPT login rotates its refresh token on every refresh, so the login cannot live as a
 * static snapshot inside synced profiles: two machines would each spend the same single-use token.
 * The login lives in one account document (namespace `codex`), wrapped to the account and every
 * verified daemon vault key. The App publishes/re-wraps it on login; daemons refresh it under the
 * relay lease and write the rotated document back with CAS.
 */
import { appVaultCrypto, type VaultCrypto } from './profileVault';
import { codexAuthReferencePlaceholder } from './settings';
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

export const CODEX_AUTH_SIGNING_PREFIX = 'happy-codex-auth-v1.put';
export const CODEX_AUTH_READ_PREFIX = 'happy-codex-auth-v1.get';

export type CodexAuthWrap = AccountAuthWrap;
export type CodexAuthEnvelope = AccountAuthEnvelope;
export type CodexAuthProof = AccountAuthProof;
export type CodexAuthDocument = AccountAuthDocument;
export type CodexAuthMachineRecipient = AccountAuthMachineRecipient;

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

export async function codexAuthDocIdOf(accountId: string, crypto: VaultCrypto = appVaultCrypto()): Promise<string> {
    return accountAuthDocIdOf('codex', accountId, crypto);
}

export function codexAuthSigningMessage(envelope: CodexAuthEnvelope): string {
    return accountAuthSigningMessage('codex', envelope);
}

export function codexAuthReadMessage(vaultId: string, docId: string, at: number): string {
    return accountAuthReadMessage('codex', vaultId, docId, at);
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

export async function fetchCodexAuthDocument(options: {
    relayUrl: string;
    vaultId: string;
    docId: string;
    accountSigningSecret: Uint8Array;
    crypto?: VaultCrypto;
    fetch?: typeof fetch;
    now?: number;
}): Promise<CodexAuthDocument | null> {
    return await fetchAccountAuthDocument({ namespace: 'codex', ...options });
}

export async function publishCodexAuthDocument(options: {
    relayUrl: string;
    accountSigningSecret: Uint8Array;
    expectedVersion: number;
    envelope: CodexAuthEnvelope;
    crypto?: VaultCrypto;
    fetch?: typeof fetch;
}): Promise<PublishAccountAuthResult> {
    return await publishAccountAuthDocument({ namespace: 'codex', ...options });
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
    const docId = await codexAuthDocIdOf(claims.accountId, crypto);
    const payload: CodexAuthPayload = {
        schema: 1,
        accountId: claims.accountId,
        auth: claims.parsed,
        savedAt: options.savedAt,
        ...(claims.email ? { email: claims.email } : {}),
        ...(claims.planType ? { planType: claims.planType } : {}),
    };
    const document = await buildAccountAuthDocument({
        namespace: 'codex',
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
    const payload = await openAccountAuthPayload<CodexAuthPayload>(options);
    if (!payload || payload.schema !== 1 || typeof payload.accountId !== 'string') return null;
    return payload;
}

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
    return await ensureAccountAuthDocumentWraps({ namespace: 'codex', ...options });
}
