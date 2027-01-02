/**
 * Shared Antigravity Google login documents.
 *
 * The unified OAuth token file cannot live as a static snapshot in synced profiles: whole-profile
 * settings writes can drop it, each machine would keep a stale access token, and Agy refreshes the
 * file while it runs. The canonical copy lives in one account document (namespace `agy`):
 *
 * - encrypted with a random DEK wrapped to the account and each daemon's vault key;
 * - each machine keeps `~/.happy/agy/auth/<account>/antigravity-oauth-token-unified` from it;
 * - session/usage dirs are seeded from that file, and refreshed tokens are written back with CAS;
 * - a local lock serializes updates across the sessions on one machine.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync, openSync, closeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { logger } from '@/ui/logger';
import {
    AccountAuthError as AgyAuthError,
    accountAuthDocIdOf,
    accountAuthSigningMessage,
    buildAccountAuthRelayContext,
    decryptAccountAuthDocument,
    fetchAccountAuthDocument,
    sealAccountAuthDocument,
    writeAccountAuthDocument,
    type AccountAuthDocument,
    type AccountAuthEnvelope,
    type AccountAuthProof,
    type AccountAuthRelayContext,
} from '@/auth/accountAuthDocument';
import { isUsableAgyAuth, normalizeAgyAccountId, profileAgyGeminiDir, readAgyAuthTokenFile, writeAgyAuthTokenFile } from './profileAgyAuth';

export { AgyAuthError };

const LOCAL_LOCK_TIMEOUT_MS = 30_000;
const LOCK_STALE_MS = 120_000;
const TOKEN_FILE = 'antigravity-oauth-token-unified';
const SESSION_FILE = 'antigravity-oauth-token-unified-session';
const WATCH_INTERVAL_MS = 2_000;

export type AgyAuthEnvelope = AccountAuthEnvelope;
export type AgyAuthProof = AccountAuthProof;
export type AgyAuthDocument = AccountAuthDocument;

export type AgyAuthPayload = {
    schema: 1;
    accountId: string;
    tokenJson: string;
    savedAt: number;
    email?: string;
    tier?: string;
};

export type AgyAuthRuntimeOptions = {
    happyHomeDir: string;
    relayUrl?: string | null;
    machineKey?: Uint8Array;
    accountSigningPublicKey?: Uint8Array;
    fetcher?: typeof fetch;
    now?: () => number;
};

export type EnsureAgyAuthOptions = AgyAuthRuntimeOptions & {
    accountId: string;
};

export type EnsureAgyAuthResult = {
    ok: true;
    accountId: string;
    tokenJson: string;
    authPath: string;
    relayDegraded: boolean;
};

export function agyAuthDocIdOf(accountId: string): string {
    return accountAuthDocIdOf('agy', accountId);
}

export function agyAuthSigningMessage(envelope: AgyAuthEnvelope): string {
    return accountAuthSigningMessage('agy', envelope);
}

function stringValue(value: unknown): string | undefined {
    return typeof value === 'string' && value.length > 0 ? value : undefined;
}

type AgyTokenClaims = {
    email?: string;
    tier?: string;
};

export function agyTokenClaims(tokenJson: string): AgyTokenClaims {
    try {
        const parsed = JSON.parse(tokenJson) as {
            id_token_email?: unknown;
            email?: unknown;
            tier_display_name?: unknown;
            user_tier?: unknown;
        };
        const email = stringValue(parsed.id_token_email) ?? stringValue(parsed.email);
        const tier = stringValue(parsed.tier_display_name) ?? stringValue(parsed.user_tier);
        return {
            ...(email ? { email } : {}),
            ...(tier ? { tier } : {}),
        };
    } catch {
        return {};
    }
}

export function agyAccountIdOfTokenJson(tokenJson: string): string | undefined {
    const email = agyTokenClaims(tokenJson).email;
    return email && email.trim() ? normalizeAgyAccountId(email) : undefined;
}

/** Access-token expiry in epoch milliseconds (the unified token's `token.expiry`). */
export function agyAuthFreshness(tokenJson: string): number {
    try {
        const parsed = JSON.parse(tokenJson) as { token?: { expiry?: unknown } };
        const expiry = parsed?.token?.expiry;
        if (typeof expiry === 'string') {
            const ms = Date.parse(expiry);
            if (Number.isFinite(ms)) return ms;
        }
        if (typeof expiry === 'number' && Number.isFinite(expiry)) {
            return expiry < 1e12 ? expiry * 1000 : expiry;
        }
    } catch {
        // fall through
    }
    return 0;
}

export function agyAuthAccountDir(happyHomeDir: string, accountId: string): string {
    const safe = normalizeAgyAccountId(accountId)
        .replace(/[^a-z0-9._-]/g, '_')
        .slice(0, 128) || 'account';
    return join(happyHomeDir, 'agy', 'auth', safe);
}

export function agyAuthFilePath(happyHomeDir: string, accountId: string): string {
    return join(agyAuthAccountDir(happyHomeDir, accountId), TOKEN_FILE);
}

function writeCanonicalAgyAuthFile(happyHomeDir: string, accountId: string, tokenJson: string): string {
    const authPath = agyAuthFilePath(happyHomeDir, accountId);
    const dir = dirname(authPath);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${authPath}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, tokenJson, { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, authPath);
    writeFileSync(join(dir, SESSION_FILE), '', { mode: 0o600 });
    return authPath;
}

export function readAgyAuthAccountToken(happyHomeDir: string, accountId: string): string | null {
    const authPath = agyAuthFilePath(happyHomeDir, accountId);
    if (!existsSync(authPath)) return null;
    try {
        const raw = readFileSync(authPath, 'utf8');
        if (!isUsableAgyAuth(raw)) return null;
        const tokenAccount = agyAccountIdOfTokenJson(raw);
        if (tokenAccount && tokenAccount !== normalizeAgyAccountId(accountId)) return null;
        return raw;
    } catch {
        return null;
    }
}

function tokenBelongsToAccount(tokenJson: string, accountId: string): boolean {
    const tokenAccount = agyAccountIdOfTokenJson(tokenJson);
    return !tokenAccount || tokenAccount === normalizeAgyAccountId(accountId);
}

function buildRelayContext(options: AgyAuthRuntimeOptions & { accountId: string }): AccountAuthRelayContext | null {
    return buildAccountAuthRelayContext({
        namespace: 'agy',
        accountId: options.accountId,
        happyHomeDir: options.happyHomeDir,
        relayUrl: options.relayUrl,
        machineKey: options.machineKey,
        accountSigningPublicKey: options.accountSigningPublicKey,
    });
}

function isAgyAuthPayload(value: unknown): value is AgyAuthPayload {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const record = value as Record<string, unknown>;
    return record.schema === 1
        && typeof record.accountId === 'string'
        && typeof record.tokenJson === 'string'
        && isUsableAgyAuth(record.tokenJson);
}

function decryptAgyAuthDocument(
    doc: AgyAuthDocument,
    expectedAccountId: string,
    ctx: AccountAuthRelayContext,
): { dek: Uint8Array; payload: AgyAuthPayload } {
    const opened = decryptAccountAuthDocument<AgyAuthPayload>(
        doc,
        expectedAccountId,
        ctx,
        (value): value is AgyAuthPayload => isAgyAuthPayload(value)
            && tokenBelongsToAccount(value.tokenJson, expectedAccountId),
    );
    return { dek: opened.dek, payload: opened.payload };
}

function payloadForToken(
    accountId: string,
    tokenJson: string,
    previous: AgyAuthPayload | null,
    now: number,
): AgyAuthPayload {
    const claims = agyTokenClaims(tokenJson);
    return {
        schema: 1,
        accountId: normalizeAgyAccountId(accountId),
        tokenJson,
        savedAt: previous?.savedAt ?? now,
        ...(claims.email ?? previous?.email ? { email: claims.email ?? previous?.email } : {}),
        ...(claims.tier ?? previous?.tier ? { tier: claims.tier ?? previous?.tier } : {}),
    };
}

async function pushTokenToDocument(
    ctx: AccountAuthRelayContext,
    fetcher: typeof fetch,
    doc: AgyAuthDocument,
    dek: Uint8Array,
    payload: AgyAuthPayload,
    accountId: string,
    tokenJson: string,
    nowFn: () => number,
): Promise<{ status: 'updated' | 'adopted' | 'unchanged'; tokenJson: string }> {
    if (payload.tokenJson === tokenJson) {
        return { status: 'unchanged', tokenJson };
    }
    const localFresh = agyAuthFreshness(tokenJson);
    let currentDoc = doc;
    let currentDek = dek;
    let currentPayload = payload;
    for (let attempt = 0; attempt < 4; attempt += 1) {
        const docFresh = agyAuthFreshness(currentPayload.tokenJson);
        if (docFresh > localFresh) {
            return { status: 'adopted', tokenJson: currentPayload.tokenJson };
        }
        const now = nowFn();
        const nextPayload = payloadForToken(accountId, tokenJson, currentPayload, now);
        const envelope = sealAccountAuthDocument(currentDoc.envelope, nextPayload, currentDek, now);
        const result = await writeAccountAuthDocument(ctx, fetcher, currentDoc.version, envelope, now);
        if (result.ok) {
            return { status: 'updated', tokenJson };
        }
        if (!result.current) continue;
        const opened = decryptAgyAuthDocument(result.current, accountId, ctx);
        currentDoc = result.current;
        currentDek = opened.dek;
        currentPayload = opened.payload;
        if (agyAuthFreshness(currentPayload.tokenJson) > localFresh) {
            return { status: 'adopted', tokenJson: currentPayload.tokenJson };
        }
    }
    throw new AgyAuthError('conflict', 'Could not update the Antigravity login document after CAS retries');
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withLocalAgyAuthLock<T>(accountDir: string, timeoutMs: number, fn: () => Promise<T>): Promise<T> {
    mkdirSync(accountDir, { recursive: true, mode: 0o700 });
    const lockPath = join(accountDir, 'auth.lock');
    const deadline = Date.now() + timeoutMs;
    let fd: number | null = null;
    while (fd === null) {
        try {
            fd = openSync(lockPath, 'wx', 0o600);
            writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }), 'utf8');
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code !== 'EEXIST') throw error;
            try {
                if (Date.now() - statSync(lockPath).mtimeMs > LOCK_STALE_MS) {
                    unlinkSync(lockPath);
                    continue;
                }
            } catch {
                continue;
            }
            if (Date.now() >= deadline) {
                throw new AgyAuthError('lock-timeout', 'Timed out waiting for the local Antigravity login lock');
            }
            await sleep(150 + Math.floor(Math.random() * 100));
        }
    }
    try {
        return await fn();
    } finally {
        try { closeSync(fd); } catch { /* ignore */ }
        try { unlinkSync(lockPath); } catch { /* ignore */ }
    }
}

/**
 * Reconcile the canonical local token file with the relay document and return the usable token.
 *
 * Agy refreshes tokens on its own; this does not spend a refresh token itself. If the local file
 * is newer it is published with CAS, and if the relay copy is newer it replaces the local file.
 */
export async function ensureFreshAgyAuth(options: EnsureAgyAuthOptions): Promise<EnsureAgyAuthResult> {
    const nowFn = options.now ?? (() => Date.now());
    const fetcher = options.fetcher ?? globalThis.fetch.bind(globalThis);
    const accountId = normalizeAgyAccountId(options.accountId);
    const accountDir = agyAuthAccountDir(options.happyHomeDir, accountId);
    const authPath = agyAuthFilePath(options.happyHomeDir, accountId);
    const ctx = buildRelayContext({ ...options, accountId });

    return await withLocalAgyAuthLock(accountDir, LOCAL_LOCK_TIMEOUT_MS, async () => {
        let localToken = readAgyAuthAccountToken(options.happyHomeDir, accountId);
        if (localToken && !tokenBelongsToAccount(localToken, accountId)) {
            throw new AgyAuthError('bad-local-auth', 'Local Antigravity login is for another account');
        }
        let doc: AgyAuthDocument | null = null;
        let dek: Uint8Array | null = null;
        let payload: AgyAuthPayload | null = null;
        let relayDegraded = !ctx;

        if (ctx) {
            try {
                doc = await fetchAccountAuthDocument(ctx, fetcher, nowFn());
                if (doc) {
                    const opened = decryptAgyAuthDocument(doc, accountId, ctx);
                    dek = opened.dek;
                    payload = opened.payload;
                }
            } catch (error) {
                if (error instanceof AgyAuthError
                    && (error.code === 'no-wrap' || error.code === 'decrypt-failed' || error.code === 'bad-payload' || error.code === 'bad-doc')) {
                    throw error;
                }
                relayDegraded = true;
                logger.debug('[agy-auth] relay document unavailable; continuing with the local file', error);
            }
        }

        if (doc && dek && payload) {
            if (!localToken) {
                localToken = payload.tokenJson;
            } else if (payload.tokenJson !== localToken) {
                const localFresh = agyAuthFreshness(localToken);
                const docFresh = agyAuthFreshness(payload.tokenJson);
                if (docFresh >= localFresh) {
                    localToken = payload.tokenJson;
                } else {
                    try {
                        const pushed = await pushTokenToDocument(
                            ctx!, fetcher, doc, dek, payload, accountId, localToken, nowFn,
                        );
                        localToken = pushed.tokenJson;
                    } catch (error) {
                        relayDegraded = true;
                        logger.debug('[agy-auth] could not publish local Antigravity token; keeping local copy', error);
                    }
                }
            }
            if (localToken) {
                writeCanonicalAgyAuthFile(options.happyHomeDir, accountId, localToken);
            }
        } else if (localToken) {
            writeCanonicalAgyAuthFile(options.happyHomeDir, accountId, localToken);
        }

        if (!localToken) {
            if (relayDegraded) {
                throw new AgyAuthError('relay-unavailable', 'Antigravity login is not cached on this machine and the relay is unreachable');
            }
            throw new AgyAuthError('no-doc', 'Antigravity login document was not found; sign in again in the profile editor');
        }

        return {
            ok: true,
            accountId,
            tokenJson: localToken,
            authPath,
            relayDegraded,
        };
    });
}

/**
 * Copy a token file that Agy refreshed in a session/usage dir back to the canonical local and
 * relay copies. Used by the usage probe and the session token watcher.
 */
export async function syncAgyAuthDocumentFromToken(options: {
    accountId: string;
    tokenJson: string;
    happyHomeDir: string;
    relayUrl?: string | null;
    machineKey?: Uint8Array;
    accountSigningPublicKey?: Uint8Array;
    fetcher?: typeof fetch;
    now?: () => number;
}): Promise<'updated' | 'adopted' | 'unchanged' | 'local-only'> {
    if (!isUsableAgyAuth(options.tokenJson)) return 'unchanged';
    const accountId = normalizeAgyAccountId(options.accountId);
    if (!tokenBelongsToAccount(options.tokenJson, accountId)) {
        throw new AgyAuthError('bad-payload', 'Antigravity token belongs to another account');
    }
    const nowFn = options.now ?? (() => Date.now());
    const fetcher = options.fetcher ?? globalThis.fetch.bind(globalThis);
    const ctx = buildRelayContext({ ...options, accountId });
    if (!ctx) {
        writeCanonicalAgyAuthFile(options.happyHomeDir, accountId, options.tokenJson);
        return 'local-only';
    }
    const accountDir = agyAuthAccountDir(options.happyHomeDir, accountId);

    return await withLocalAgyAuthLock(accountDir, LOCAL_LOCK_TIMEOUT_MS, async () => {
        writeCanonicalAgyAuthFile(options.happyHomeDir, accountId, options.tokenJson);
        const doc = await fetchAccountAuthDocument(ctx, fetcher, nowFn());
        if (!doc) return 'local-only';
        const opened = decryptAgyAuthDocument(doc, accountId, ctx);
        if (opened.payload.tokenJson === options.tokenJson) return 'unchanged';
        const pushed = await pushTokenToDocument(
            ctx,
            fetcher,
            doc,
            opened.dek,
            opened.payload,
            accountId,
            options.tokenJson,
            nowFn,
        );
        if (pushed.status === 'adopted') {
            writeCanonicalAgyAuthFile(options.happyHomeDir, accountId, pushed.tokenJson);
        }
        return pushed.status;
    });
}

export function syncAgyAuthFileToAccount(options: {
    happyHomeDir: string;
    accountId: string;
    geminiDir: string;
    relayUrl?: string | null;
    machineKey?: Uint8Array;
    accountSigningPublicKey?: Uint8Array;
    fetcher?: typeof fetch;
    now?: () => number;
}): Promise<'updated' | 'adopted' | 'unchanged' | 'local-only' | 'no-file'> {
    const tokenJson = readAgyAuthTokenFile(options.geminiDir);
    if (!tokenJson || !isUsableAgyAuth(tokenJson)) return Promise.resolve('no-file');
    if (!tokenBelongsToAccount(tokenJson, options.accountId)) return Promise.resolve('no-file');
    return syncAgyAuthDocumentFromToken({
        accountId: options.accountId,
        tokenJson,
        happyHomeDir: options.happyHomeDir,
        relayUrl: options.relayUrl,
        machineKey: options.machineKey,
        accountSigningPublicKey: options.accountSigningPublicKey,
        fetcher: options.fetcher,
        now: options.now,
    });
}

/**
 * Materialise an account login into a session/usage Gemini dir and keep watching the local token
 * file for Agy-side refreshes, publishing them back to the account document.
 */
export function materializeAgyAuthForSession(options: {
    happyHomeDir: string;
    sessionKey: string;
    accountId: string;
    tokenJson: string;
    relayUrl?: string | null;
    machineKey?: Uint8Array;
    accountSigningPublicKey?: Uint8Array;
    fetcher?: typeof fetch;
    now?: () => number;
}): { geminiDir: string; stop: () => void } {
    const geminiDir = profileAgyGeminiDir(options.happyHomeDir, options.sessionKey);
    const normalizedAccount = normalizeAgyAccountId(options.accountId);
    let chosen = options.tokenJson;
    const existing = readAgyAuthTokenFile(geminiDir);
    if (existing
        && isUsableAgyAuth(existing)
        && agyAccountIdOfTokenJson(existing) === normalizedAccount
        && agyAuthFreshness(existing) > agyAuthFreshness(chosen)) {
        chosen = existing;
        void syncAgyAuthDocumentFromToken({
            accountId: options.accountId,
            tokenJson: chosen,
            happyHomeDir: options.happyHomeDir,
            relayUrl: options.relayUrl,
            machineKey: options.machineKey,
            accountSigningPublicKey: options.accountSigningPublicKey,
            fetcher: options.fetcher,
            now: options.now,
        }).catch((error) => logger.debug('[agy-auth] changed token sync failed:', error));
    } else if (existing !== chosen) {
        writeAgyAuthTokenFile(geminiDir, chosen);
    } else if (!existsSync(join(geminiDir, 'antigravity-cli', SESSION_FILE))) {
        writeAgyAuthTokenFile(geminiDir, chosen);
    }
    let last = chosen;
    let syncing = false;
    const syncCurrent = () => {
        const current = readAgyAuthTokenFile(geminiDir);
        if (!current || current === last || !isUsableAgyAuth(current)) return;
        if (agyAccountIdOfTokenJson(current) !== normalizedAccount) return;
        last = current;
        syncing = true;
        void syncAgyAuthDocumentFromToken({
            accountId: options.accountId,
            tokenJson: current,
            happyHomeDir: options.happyHomeDir,
            relayUrl: options.relayUrl,
            machineKey: options.machineKey,
            accountSigningPublicKey: options.accountSigningPublicKey,
            fetcher: options.fetcher,
            now: options.now,
        }).catch((error) => logger.debug('[agy-auth] refreshed token sync failed:', error))
            .finally(() => { syncing = false; });
    };
    const timer = setInterval(syncCurrent, WATCH_INTERVAL_MS);
    (timer as unknown as { unref?: () => void }).unref?.();
    return {
        geminiDir,
        stop: () => {
            clearInterval(timer);
            if (!syncing) syncCurrent();
        },
    };
}
