/**
 * Pure Grok OAuth credential helpers shared by the profile vault, ACP, Happy Agent and usage.
 *
 * The official Grok CLI owns `$GROK_HOME/auth.json`: a JSON object keyed by
 * `<oidc_issuer>::<oidc_client_id>`, with the xAI OAuth session under
 * `https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828`. The record carries the access token
 * (`key`), refresh token, expiry, issuer/client and account metadata. Happy keeps only that OAuth
 * record in its account-scoped login document and materialises it into a managed `GROK_HOME`.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';

export const GROK_OAUTH_SCOPE = 'https://auth.x.ai::b1a00492-073a-47ea-816f-4c329264a828';
export const GROK_DEFAULT_OIDC_ISSUER = 'https://auth.x.ai';
export const GROK_DEFAULT_OIDC_CLIENT_ID = 'b1a00492-073a-47ea-816f-4c329264a828';
export const GROK_AUTH_REFERENCE_PLACEHOLDER_KEY = 'happyGrokAuthReference';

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

export type GrokAuthStore = Record<string, GrokAuthRecord>;

export type GrokAuthClaims = {
    parsed: GrokAuthStore | null;
    record?: GrokAuthRecord;
    accountId?: string;
    email?: string;
    reason?: 'invalid-json' | 'missing-scope' | 'unusable-scope' | 'missing-account-id';
};

function nonEmpty(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function stringField(record: GrokAuthRecord, key: string): string | undefined {
    return nonEmpty(record[key]);
}

/** Decode a JWT payload without verifying it; display/identity convenience only. */
export function parseGrokJwtPayload(token: string | undefined): Record<string, unknown> | null {
    if (!token) return null;
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    try {
        const normalized = parts[1]!.replace(/-/g, '+').replace(/_/g, '/');
        const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
        const parsed = JSON.parse(Buffer.from(padded, 'base64').toString('utf8')) as unknown;
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            ? parsed as Record<string, unknown>
            : null;
    } catch {
        return null;
    }
}

function accountIdFromRecord(record: GrokAuthRecord): string | undefined {
    const explicit = stringField(record, 'user_id');
    if (explicit) return explicit;
    const payload = parseGrokJwtPayload(stringField(record, 'key'));
    if (!payload) return undefined;
    return nonEmpty(payload.sub)
        ?? nonEmpty(payload.user_id)
        ?? nonEmpty(payload.uid);
}

function emailFromRecord(record: GrokAuthRecord): string | undefined {
    const explicit = stringField(record, 'email');
    if (explicit) return explicit;
    const payload = parseGrokJwtPayload(stringField(record, 'key'));
    if (!payload) return undefined;
    return nonEmpty(payload.email);
}

export function isUsableGrokAuthRecord(value: unknown): value is GrokAuthRecord {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const record = value as GrokAuthRecord;
    const mode = nonEmpty(record.auth_mode);
    if (mode && mode !== 'oidc') return false;
    return nonEmpty(record.key) !== undefined || nonEmpty(record.refresh_token) !== undefined;
}

export function normalizeGrokAccountId(value: string): string {
    return value.trim();
}

/** Decode the OAuth scope from an auth.json body and validate its usable identity. */
export function grokAuthClaimsFromJson(authJson: string): GrokAuthClaims {
    let parsed: unknown;
    try {
        parsed = JSON.parse(authJson);
    } catch {
        return { parsed: null, reason: 'invalid-json' };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { parsed: null, reason: 'invalid-json' };
    }
    const store = parsed as GrokAuthStore;
    const record = store[GROK_OAUTH_SCOPE];
    if (record === undefined) {
        return { parsed: store, reason: 'missing-scope' };
    }
    if (!isUsableGrokAuthRecord(record)) {
        return { parsed: store, reason: 'unusable-scope' };
    }
    const accountId = accountIdFromRecord(record);
    if (!accountId) {
        return { parsed: store, record, reason: 'missing-account-id' };
    }
    const email = emailFromRecord(record);
    return {
        parsed: store,
        record,
        accountId: normalizeGrokAccountId(accountId),
        ...(email ? { email } : {}),
    };
}

export function grokAuthClaimsFromRecord(record: GrokAuthRecord): { accountId?: string; email?: string } {
    const accountId = accountIdFromRecord(record);
    const email = emailFromRecord(record);
    return {
        ...(accountId ? { accountId: normalizeGrokAccountId(accountId) } : {}),
        ...(email ? { email } : {}),
    };
}

/** Access-token expiry in epoch milliseconds; absent `expires_at` falls back to 30 days. */
export function grokAuthExpiresAt(record: GrokAuthRecord): number | null {
    const expires = stringField(record, 'expires_at');
    if (expires) {
        const ms = Date.parse(expires);
        if (Number.isFinite(ms)) return ms;
    }
    const created = stringField(record, 'create_time');
    if (created) {
        const ms = Date.parse(created);
        if (Number.isFinite(ms)) return ms + 30 * 24 * 60 * 60 * 1000;
    }
    return null;
}

export function isGrokAuthExpired(
    record: GrokAuthRecord,
    options: { now?: number; earlyInvalidationMs?: number } = {},
): boolean {
    const expiresAt = grokAuthExpiresAt(record);
    if (expiresAt === null) return true;
    const now = options.now ?? Date.now();
    return now >= expiresAt - (options.earlyInvalidationMs ?? 0);
}

/** Freshness ordering for reconciling local, session and relay copies. */
export function grokAuthFreshness(record: GrokAuthRecord): number {
    const expires = stringField(record, 'expires_at');
    const created = stringField(record, 'create_time');
    const expiresMs = expires ? Date.parse(expires) : NaN;
    const createdMs = created ? Date.parse(created) : NaN;
    const values = [expiresMs, createdMs].filter((value) => Number.isFinite(value));
    return values.length > 0 ? Math.max(...values) : 0;
}

export function readGrokAuthStoreFile(path: string): GrokAuthStore | null {
    if (!existsSync(path)) return null;
    try {
        const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
        return parsed as GrokAuthStore;
    } catch {
        return null;
    }
}

export function readGrokAuthRecordFile(path: string): GrokAuthRecord | null {
    const store = readGrokAuthStoreFile(path);
    const record = store?.[GROK_OAUTH_SCOPE];
    return isUsableGrokAuthRecord(record) ? record : null;
}

/** Atomically merge this OAuth scope into an auth store, preserving unrelated scopes. */
export function writeGrokAuthRecordFile(path: string, record: GrokAuthRecord): void {
    const existing = readGrokAuthStoreFile(path) ?? {};
    const next: GrokAuthStore = { ...existing, [GROK_OAUTH_SCOPE]: record };
    const dir = dirname(path);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(next, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, path);
}

export function profileGrokAuthAccountDir(happyHomeDir: string, accountId: string): string {
    const safe = normalizeGrokAccountId(accountId).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 128) || 'account';
    return join(happyHomeDir, 'grok', 'auth', safe);
}

export function grokAuthFilePath(happyHomeDir: string, accountId: string): string {
    return join(profileGrokAuthAccountDir(happyHomeDir, accountId), 'auth.json');
}

/** Per-session GROK_HOME. */
export function profileGrokHomeDir(happyHomeDir: string, sessionKey: string): string {
    const safe = sessionKey.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64) || 'session';
    return join(happyHomeDir, 'grok', safe);
}

export function sessionGrokAuthPath(happyHomeDir: string, sessionKey: string): string {
    return join(profileGrokHomeDir(happyHomeDir, sessionKey), 'auth.json');
}

export function grokAuthReferencePlaceholder(accountId: string): string {
    return JSON.stringify({ [GROK_AUTH_REFERENCE_PLACEHOLDER_KEY]: { accountId } });
}

export function grokAuthReferenceAccountIdFromPlaceholder(authJson: string | undefined | null): string | undefined {
    if (!authJson) return undefined;
    try {
        const parsed = JSON.parse(authJson) as Record<string, unknown>;
        const reference = parsed?.[GROK_AUTH_REFERENCE_PLACEHOLDER_KEY];
        const accountId = reference && typeof reference === 'object'
            ? (reference as Record<string, unknown>).accountId
            : undefined;
        return nonEmpty(accountId);
    } catch {
        return undefined;
    }
}

export function readProfileGrokAuthAccountId(env: Record<string, string | undefined>): string | undefined {
    const explicit = nonEmpty(env.GROK_AUTH_ACCOUNT_ID);
    if (explicit) return normalizeGrokAccountId(explicit);
    const encoded = nonEmpty(env.GROK_AUTH_JSON);
    if (!encoded) return undefined;
    const direct = grokAuthReferenceAccountIdFromPlaceholder(encoded);
    if (direct) return normalizeGrokAccountId(direct);
    try {
        const decoded = Buffer.from(encoded, 'base64').toString('utf8');
        const placeholder = grokAuthReferenceAccountIdFromPlaceholder(decoded);
        return placeholder ? normalizeGrokAccountId(placeholder) : undefined;
    } catch {
        return undefined;
    }
}

export type ProfileGrokAuth = {
    authJson: string;
    savedAt: number;
};

/** Legacy inline auth snapshot, kept only for mixed-build compatibility during rollout. */
export function readProfileGrokAuth(env: Record<string, string | undefined>): ProfileGrokAuth | undefined {
    const encoded = nonEmpty(env.GROK_AUTH_JSON);
    if (!encoded) return undefined;
    let authJson: string;
    try {
        authJson = Buffer.from(encoded, 'base64').toString('utf8');
    } catch {
        return undefined;
    }
    if (!grokAuthClaimsFromJson(authJson).accountId) return undefined;
    const savedAt = Number(env.GROK_AUTH_SAVED_AT);
    return { authJson, savedAt: Number.isFinite(savedAt) ? savedAt : 0 };
}
