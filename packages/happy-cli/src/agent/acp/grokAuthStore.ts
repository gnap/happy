/**
 * Shared Grok OAuth login documents.
 *
 * The official Grok CLI refreshes `$GROK_HOME/auth.json` itself, and its refresh tokens can rotate
 * as single-use families. The canonical login therefore lives in an account-scoped relay document
 * (namespace `grok`), wrapped to the account and each daemon vault key:
 *
 * - each machine keeps `~/.happy/grok/auth/<account>/auth.json` in sync with it;
 * - a daemon holds the relay refresh lease before spending a refresh token and writes the result
 *   back with CAS;
 * - sessions materialise a per-session `GROK_HOME` copy (never a symlink: the CLI rewrites the
 *   file with an atomic rename) and a watcher publishes refreshes made inside the session back.
 */
import { createHmac, randomBytes } from 'node:crypto';
import {
    closeSync,
    mkdirSync,
    openSync,
    statSync,
    unlinkSync,
    writeFileSync,
} from 'node:fs';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { join } from 'node:path';
import nacl from 'tweetnacl';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { logger } from '@/ui/logger';
import {
    AccountAuthError as GrokAuthError,
    accountAuthDaemonProof,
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
import { loadLocalRoutes } from '@/daemon/proxy/routes';
import {
    GROK_DEFAULT_OIDC_CLIENT_ID,
    GROK_DEFAULT_OIDC_ISSUER,
    GROK_OAUTH_SCOPE,
    grokAuthClaimsFromRecord,
    grokAuthExpiresAt,
    grokAuthFilePath,
    grokAuthFreshness,
    isUsableGrokAuthRecord,
    normalizeGrokAccountId,
    profileGrokAuthAccountDir,
    profileGrokHomeDir,
    readGrokAuthRecordFile,
    readGrokAuthStoreFile,
    sessionGrokAuthPath,
    writeGrokAuthRecordFile,
    type GrokAuthRecord,
} from './profileGrokAuth';

export { GrokAuthError };
export {
    GROK_DEFAULT_OIDC_CLIENT_ID,
    GROK_DEFAULT_OIDC_ISSUER,
    GROK_OAUTH_SCOPE,
    grokAuthFilePath,
    profileGrokHomeDir,
    sessionGrokAuthPath,
    type GrokAuthRecord,
};

export type GrokAuthEnvelope = AccountAuthEnvelope;
export type GrokAuthProof = AccountAuthProof;
export type GrokAuthDocument = AccountAuthDocument;

export type GrokAuthPayload = {
    schema: 1;
    accountId: string;
    record: GrokAuthRecord;
    savedAt: number;
    email?: string;
};

export type GrokAuthRuntimeOptions = {
    happyHomeDir: string;
    relayUrl?: string | null;
    machineKey?: Uint8Array;
    accountSigningPublicKey?: Uint8Array;
    fetcher?: typeof fetch;
    now?: () => number;
};

export type EnsureGrokAuthOptions = GrokAuthRuntimeOptions & {
    accountId: string;
    refreshBeforeMs?: number;
    leaseWaitMs?: number;
    /** Explicit profile route proxy; null bypasses environment proxies (direct). */
    proxyUrl?: string | null;
    /** Profile route name, used to fail closed when no explicit proxyUrl was resolved. */
    routeName?: string;
    refreshAuth?: (options: {
        record: GrokAuthRecord;
        now: number;
        proxyUrl: string | null;
    }) => Promise<{ record: GrokAuthRecord; response: Record<string, unknown> }>;
};

export type EnsureGrokAuthResult = {
    ok: true;
    accountId: string;
    record: GrokAuthRecord;
    authJson: string;
    authPath: string;
    refreshed: boolean;
    relayDegraded: boolean;
};

const EARLY_REFRESH_MS = 5 * 60 * 1000;
const LOCAL_LOCK_TIMEOUT_MS = 30_000;
const LOCK_STALE_MS = 120_000;
const LEASE_POLL_MS = 400;
const LEASE_WAIT_MS = 25_000;
const OFFLINE_FALLBACK_MIN_VALID_MS = 10 * 60 * 1000;
const WATCH_INTERVAL_MS = 2_000;
const REQUEST_TIMEOUT_MS = 45_000;
const REFRESH_LEASE_ACQUIRE_PREFIX = 'happy-refresh-lease-v1.acquire';
const REFRESH_LEASE_RELEASE_PREFIX = 'happy-refresh-lease-v1.release';
const GROK_REFRESH_ID_CONTEXT = 'happy-grok-refresh-id-v1';

export function grokAuthDocIdOf(accountId: string): string {
    return accountAuthDocIdOf('grok', normalizeGrokAccountId(accountId));
}

export function grokAuthSigningMessage(envelope: GrokAuthEnvelope): string {
    return accountAuthSigningMessage('grok', envelope);
}

export function grokAuthJsonForRecord(record: GrokAuthRecord): string {
    return JSON.stringify({ [GROK_OAUTH_SCOPE]: record }, null, 2);
}

function b64(bytes: Uint8Array): string {
    return Buffer.from(bytes).toString('base64');
}

function stringValue(value: unknown): string | undefined {
    return typeof value === 'string' && value.trim().length > 0 ? value.trim() : undefined;
}

function sameRecord(a: GrokAuthRecord | null | undefined, b: GrokAuthRecord | null | undefined): boolean {
    if (!a || !b) return a === b;
    return JSON.stringify(a) === JSON.stringify(b);
}

function payloadForRecord(
    accountId: string,
    record: GrokAuthRecord,
    now: number,
): GrokAuthPayload {
    const claims = grokAuthClaimsFromRecord(record);
    const email = claims.email;
    return {
        schema: 1,
        accountId,
        record,
        savedAt: now,
        ...(email ? { email } : {}),
    };
}

function isGrokAuthPayload(value: unknown): value is GrokAuthPayload {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const record = value as Record<string, unknown>;
    if (record.schema !== 1 || typeof record.accountId !== 'string' || !isUsableGrokAuthRecord(record.record)) {
        return false;
    }
    if (typeof record.savedAt !== 'number' || !Number.isFinite(record.savedAt)) return false;
    const claims = grokAuthClaimsFromRecord(record.record as GrokAuthRecord);
    return !claims.accountId || normalizeGrokAccountId(claims.accountId) === normalizeGrokAccountId(record.accountId);
}

function buildRelayContext(
    options: Pick<GrokAuthRuntimeOptions, 'relayUrl' | 'machineKey' | 'accountSigningPublicKey'> & {
        accountId: string;
        happyHomeDir: string;
    },
): AccountAuthRelayContext | null {
    return buildAccountAuthRelayContext({
        namespace: 'grok',
        accountId: normalizeGrokAccountId(options.accountId),
        happyHomeDir: options.happyHomeDir,
        relayUrl: options.relayUrl,
        machineKey: options.machineKey,
        accountSigningPublicKey: options.accountSigningPublicKey,
    });
}

function decryptGrokAuthDocument(
    doc: GrokAuthDocument,
    expectedAccountId: string,
    ctx: AccountAuthRelayContext,
): { dek: Uint8Array; payload: GrokAuthPayload } {
    try {
        return decryptAccountAuthDocument<GrokAuthPayload>(doc, expectedAccountId, ctx, isGrokAuthPayload);
    } catch (error) {
        if (error instanceof GrokAuthError) throw error;
        if (error instanceof Error && 'code' in error) {
            throw new GrokAuthError(String((error as { code: unknown }).code), error.message);
        }
        throw error;
    }
}

function daemonLeaseHeaders(ctx: AccountAuthRelayContext, message: string, at: number): Record<string, string> {
    const signature = nacl.sign.detached(new TextEncoder().encode(message), ctx.relayIdentity.secretKey);
    return {
        'content-type': 'application/json',
        'x-happy-daemon-pub': b64(ctx.relayIdentity.publicKey),
        'x-happy-daemon-at': String(at),
        'x-happy-daemon-sig': b64(signature),
    };
}

function daemonProof(ctx: AccountAuthRelayContext, envelope: GrokAuthEnvelope): GrokAuthProof {
    return accountAuthDaemonProof(ctx, envelope);
}

async function fetchGrokAuthDocument(
    ctx: AccountAuthRelayContext,
    fetcher: typeof fetch,
    now: number,
): Promise<GrokAuthDocument | null> {
    try {
        return await fetchAccountAuthDocument(ctx, fetcher, now);
    } catch (error) {
        if (error instanceof GrokAuthError) throw error;
        if (error instanceof Error && 'code' in error) {
            throw new GrokAuthError(String((error as { code: unknown }).code), error.message);
        }
        throw error;
    }
}

async function writeGrokAuthDocument(
    ctx: AccountAuthRelayContext,
    fetcher: typeof fetch,
    expectedVersion: number,
    envelope: GrokAuthEnvelope,
    now: number,
): Promise<{ ok: true; version: number } | { ok: false; current: GrokAuthDocument | null }> {
    try {
        return await writeAccountAuthDocument(ctx, fetcher, expectedVersion, envelope, now);
    } catch (error) {
        if (error instanceof GrokAuthError) throw error;
        if (error instanceof Error && 'code' in error) {
            throw new GrokAuthError(String((error as { code: unknown }).code), error.message);
        }
        throw error;
    }
}

function leaseAcquireMessage(vaultId: string, refreshId: string, leaseId: string, at: number): string {
    return [REFRESH_LEASE_ACQUIRE_PREFIX, vaultId, 'grok', refreshId, leaseId, String(at)].join('\n');
}

function leaseReleaseMessage(vaultId: string, refreshId: string, leaseId: string, at: number): string {
    return [REFRESH_LEASE_RELEASE_PREFIX, vaultId, 'grok', refreshId, leaseId, String(at)].join('\n');
}

async function acquireGrokRefreshLease(
    ctx: AccountAuthRelayContext,
    fetcher: typeof fetch,
    refreshId: string,
    leaseId: string,
    now: number,
): Promise<'granted' | 'held' | 'unsupported'> {
    const message = leaseAcquireMessage(ctx.vaultId, refreshId, leaseId, now);
    const response = await fetcher(`${ctx.relayUrl}/oauth/refresh/lease`, {
        method: 'POST',
        headers: daemonLeaseHeaders(ctx, message, now),
        body: JSON.stringify({ vaultId: ctx.vaultId, provider: 'grok', refreshId, leaseId }),
        signal: AbortSignal.timeout(10_000),
    });
    if (response.status === 200) return 'granted';
    if (response.status === 409) return 'held';
    if (response.status === 404) return 'unsupported';
    if (response.status === 401 || response.status === 403) {
        throw new GrokAuthError('unauthorized', `Relay refused the Grok refresh lease (${response.status})`);
    }
    throw new GrokAuthError('relay-error', `Relay answered ${response.status} acquiring the Grok refresh lease`);
}

async function releaseGrokRefreshLease(
    ctx: AccountAuthRelayContext,
    fetcher: typeof fetch,
    refreshId: string,
    leaseId: string,
    now: number,
): Promise<void> {
    const message = leaseReleaseMessage(ctx.vaultId, refreshId, leaseId, now);
    try {
        await fetcher(`${ctx.relayUrl}/oauth/refresh/release`, {
            method: 'POST',
            headers: daemonLeaseHeaders(ctx, message, now),
            body: JSON.stringify({ vaultId: ctx.vaultId, provider: 'grok', refreshId, leaseId }),
            signal: AbortSignal.timeout(5_000),
        });
    } catch (error) {
        logger.debug('[grok-auth] lease release failed', error);
    }
}

function refreshIdForToken(dek: Uint8Array, refreshToken: string): string {
    return createHmac('sha256', Buffer.from(dek))
        .update(`${GROK_REFRESH_ID_CONTEXT}\n${refreshToken}`)
        .digest('hex');
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withLocalGrokAuthLock<T>(accountDir: string, timeoutMs: number, fn: () => Promise<T>): Promise<T> {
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
                throw new GrokAuthError('lock-timeout', 'Timed out waiting for the local Grok login lock');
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

export type GrokRouteProxyResolution =
    | { kind: 'none' | 'direct'; proxyUrl: null }
    | { kind: 'proxy'; proxyUrl: string }
    | { kind: 'unavailable'; routeName: string };

/** Resolve a profile's named route to its loopback proxy, failing closed when it is not served. */
export function resolveGrokRouteProxy(routeName: string | undefined, happyHomeDir: string): GrokRouteProxyResolution {
    const name = routeName?.trim();
    if (!name) return { kind: 'none', proxyUrl: null };
    if (name === 'direct') return { kind: 'direct', proxyUrl: null };
    const route = loadLocalRoutes(join(happyHomeDir, 'proxy-routes.json')).find((entry) => entry.name === name);
    if (!route) return { kind: 'unavailable', routeName: name };
    return { kind: 'proxy', proxyUrl: `http://127.0.0.1:${route.port}` };
}

function proxyFromEnvironment(): string | null {
    const candidates = [
        process.env.HTTPS_PROXY,
        process.env.https_proxy,
        process.env.HTTP_PROXY,
        process.env.http_proxy,
        process.env.ALL_PROXY,
        process.env.all_proxy,
    ].map((value) => value?.trim()).filter((value): value is string => !!value && (value.startsWith('http://') || value.startsWith('https://')));
    const proxy = candidates[0];
    if (!proxy) return null;
    const noProxy = (process.env.NO_PROXY ?? process.env.no_proxy ?? '')
        .split(',')
        .map((entry) => entry.trim().toLowerCase())
        .filter(Boolean);
    if (noProxy.some((entry) => entry === '*' || entry === 'auth.x.ai' || entry === '.x.ai' || entry === 'x.ai' || entry === 'accounts.x.ai')) {
        return null;
    }
    return proxy;
}

function resolveRefreshProxy(options: {
    proxyUrl?: string | null;
    routeName?: string;
    happyHomeDir: string;
}): string | null {
    if (options.proxyUrl !== undefined) {
        if (options.proxyUrl === null) return null;
        const trimmed = options.proxyUrl.trim();
        return trimmed.length > 0 ? trimmed : null;
    }
    const routeName = options.routeName ?? process.env.HAPPY_PROXY_ROUTE;
    if (routeName && routeName.trim().length > 0) {
        const resolved = resolveGrokRouteProxy(routeName, options.happyHomeDir);
        if (resolved.kind === 'unavailable') {
            throw new GrokAuthError('route-unavailable', `route "${resolved.routeName}" is not served by this machine`);
        }
        return resolved.proxyUrl;
    }
    return proxyFromEnvironment();
}

async function httpRequestText(options: {
    method: 'GET' | 'POST';
    url: string;
    headers?: Record<string, string>;
    body?: string;
    proxyUrl: string | null;
    timeoutMs?: number;
}): Promise<{ status: number; text: string }> {
    const target = new URL(options.url);
    const transport = target.protocol === 'http:' ? httpRequest : httpsRequest;
    const agent = options.proxyUrl ? new HttpsProxyAgent(options.proxyUrl) : undefined;
    const payload = options.body ?? '';
    const headers: Record<string, string> = {
        ...(options.headers ?? {}),
        ...(payload.length > 0 ? { 'content-length': String(Buffer.byteLength(payload)) } : {}),
    };
    return await new Promise((resolve, reject) => {
        const req = transport({
            hostname: target.hostname,
            port: target.port || (target.protocol === 'http:' ? 80 : 443),
            path: `${target.pathname}${target.search}`,
            method: options.method,
            ...(agent ? { agent } : {}),
            headers,
            timeout: options.timeoutMs ?? REQUEST_TIMEOUT_MS,
        }, (res) => {
            const chunks: Buffer[] = [];
            res.on('data', (chunk: Buffer) => chunks.push(chunk));
            res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }));
        });
        req.on('timeout', () => req.destroy(new Error('Grok OAuth request timed out')));
        req.on('error', reject);
        if (payload.length > 0) req.write(payload);
        req.end();
    });
}

async function resolveGrokTokenEndpoint(
    issuer: string,
    proxyUrl: string | null,
): Promise<string> {
    const base = issuer.replace(/\/+$/, '');
    try {
        const discovery = await httpRequestText({
            method: 'GET',
            url: `${base}/.well-known/openid-configuration`,
            headers: { accept: 'application/json' },
            proxyUrl,
        });
        if (discovery.status >= 200 && discovery.status < 300) {
            const parsed = JSON.parse(discovery.text) as { token_endpoint?: unknown };
            const endpoint = stringValue(parsed.token_endpoint);
            if (endpoint) return endpoint;
        }
    } catch (error) {
        logger.debug('[grok-auth] OIDC discovery failed; trying the default token endpoint', error);
    }
    if (base === GROK_DEFAULT_OIDC_ISSUER) return `${base}/oauth2/token`;
    throw new GrokAuthError('refresh-discovery', `Grok OIDC discovery failed for ${base}`);
}

/** Spend one refresh token; never retries automatically because refresh tokens can be single-use. */
export async function refreshGrokAuth(options: {
    record: GrokAuthRecord;
    now: number;
    proxyUrl?: string | null;
}): Promise<{ record: GrokAuthRecord; response: Record<string, unknown> }> {
    const refreshToken = stringValue(options.record.refresh_token);
    if (!refreshToken) {
        throw new GrokAuthError('login-required', 'Grok login has no refresh token; sign in again');
    }
    const issuer = stringValue(options.record.oidc_issuer) ?? GROK_DEFAULT_OIDC_ISSUER;
    const clientId = stringValue(options.record.oidc_client_id) ?? GROK_DEFAULT_OIDC_CLIENT_ID;
    const proxyUrl = options.proxyUrl === undefined ? proxyFromEnvironment() : options.proxyUrl;
    const endpoint = await resolveGrokTokenEndpoint(issuer, proxyUrl);
    const form = new URLSearchParams({
        grant_type: 'refresh_token',
        refresh_token: refreshToken,
        client_id: clientId,
    });
    const principalType = stringValue(options.record.principal_type);
    const principalId = stringValue(options.record.principal_id);
    if (principalType) form.set('principal_type', principalType);
    if (principalId) form.set('principal_id', principalId);

    let result: { status: number; text: string };
    try {
        result = await httpRequestText({
            method: 'POST',
            url: endpoint,
            headers: {
                'content-type': 'application/x-www-form-urlencoded',
                accept: 'application/json',
            },
            body: form.toString(),
            proxyUrl,
        });
    } catch (error) {
        throw new GrokAuthError('refresh-network', `Could not reach the Grok token endpoint: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (result.status < 200 || result.status >= 300) {
        if (result.status === 400 || result.status === 401 || result.status === 403) {
            throw new GrokAuthError('login-required', `Grok token refresh was rejected (${result.status}); sign in again`);
        }
        throw new GrokAuthError('refresh-rejected', `Grok token refresh failed with status ${result.status}`);
    }
    let response: Record<string, unknown>;
    try {
        const parsed = JSON.parse(result.text) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
        response = parsed as Record<string, unknown>;
    } catch {
        throw new GrokAuthError('refresh-invalid', 'Grok token endpoint returned an invalid response');
    }
    const accessToken = stringValue(response.access_token);
    if (!accessToken) {
        throw new GrokAuthError('refresh-invalid', 'Grok token endpoint did not return an access token');
    }
    const nextRefreshToken = stringValue(response.refresh_token) ?? refreshToken;
    const expiresIn = typeof response.expires_in === 'number' && Number.isFinite(response.expires_in) && response.expires_in >= 0
        ? response.expires_in
        : undefined;
    const next: GrokAuthRecord = {
        ...options.record,
        key: accessToken,
        refresh_token: nextRefreshToken,
        auth_mode: 'oidc',
        oidc_issuer: issuer,
        oidc_client_id: clientId,
        create_time: new Date(options.now).toISOString(),
    };
    if (expiresIn !== undefined) {
        next.expires_at = new Date(options.now + expiresIn * 1000).toISOString();
    } else {
        delete next.expires_at;
    }
    const expectedAccount = grokAuthClaimsFromRecord(options.record).accountId;
    const updatedAccount = grokAuthClaimsFromRecord(next).accountId;
    if (expectedAccount && updatedAccount && normalizeGrokAccountId(expectedAccount) !== normalizeGrokAccountId(updatedAccount)) {
        throw new GrokAuthError('account-mismatch', 'Grok token refresh returned credentials for another account');
    }
    return { record: next, response };
}

async function pushRecordToDocument(
    ctx: AccountAuthRelayContext,
    fetcher: typeof fetch,
    doc: GrokAuthDocument,
    dek: Uint8Array,
    payload: GrokAuthPayload,
    accountId: string,
    record: GrokAuthRecord,
    nowFn: () => number,
): Promise<{ status: 'updated' | 'adopted'; record: GrokAuthRecord; doc: GrokAuthDocument; dek: Uint8Array; payload: GrokAuthPayload }> {
    let currentDoc = doc;
    let currentDek = dek;
    let currentPayload = payload;
    const localFreshness = grokAuthFreshness(record);
    for (let attempt = 0; attempt < 4; attempt += 1) {
        if (grokAuthFreshness(currentPayload.record) > localFreshness) {
            return { status: 'adopted', record: currentPayload.record, doc: currentDoc, dek: currentDek, payload: currentPayload };
        }
        const now = nowFn();
        const nextPayload = payloadForRecord(accountId, record, now);
        const envelope = sealAccountAuthDocument(currentDoc.envelope, nextPayload, currentDek, now);
        const result = await writeGrokAuthDocument(ctx, fetcher, currentDoc.version, envelope, now);
        if (result.ok) {
            const nextDoc: GrokAuthDocument = { version: result.version, envelope, proof: daemonProof(ctx, envelope) };
            return { status: 'updated', record, doc: nextDoc, dek: currentDek, payload: nextPayload };
        }
        if (!result.current) continue;
        const opened = decryptGrokAuthDocument(result.current, accountId, ctx);
        currentDoc = result.current;
        currentDek = opened.dek;
        currentPayload = opened.payload;
        if (grokAuthFreshness(currentPayload.record) > localFreshness) {
            return { status: 'adopted', record: currentPayload.record, doc: currentDoc, dek: currentDek, payload: currentPayload };
        }
    }
    throw new GrokAuthError('conflict', 'Could not update the Grok login document after CAS retries');
}

export async function ensureFreshGrokAuth(options: EnsureGrokAuthOptions): Promise<EnsureGrokAuthResult> {
    const nowFn = options.now ?? (() => Date.now());
    const fetcher = options.fetcher ?? globalThis.fetch.bind(globalThis);
    const refreshBeforeMs = options.refreshBeforeMs ?? EARLY_REFRESH_MS;
    const leaseWaitMs = options.leaseWaitMs ?? LEASE_WAIT_MS;
    const accountId = normalizeGrokAccountId(options.accountId);
    const accountDir = profileGrokAuthAccountDir(options.happyHomeDir, accountId);
    const authPath = grokAuthFilePath(options.happyHomeDir, accountId);
    const ctx = buildRelayContext({ ...options, accountId });

    return await withLocalGrokAuthLock(accountDir, LOCAL_LOCK_TIMEOUT_MS, async () => {
        const now = nowFn();
        let localRecord = readGrokAuthRecordFile(authPath);
        if (localRecord) {
            const localAccount = grokAuthClaimsFromRecord(localRecord).accountId;
            if (localAccount && normalizeGrokAccountId(localAccount) !== accountId) {
                throw new GrokAuthError('bad-local-auth', `Local Grok login is for another account (${localAccount})`);
            }
        }

        let doc: GrokAuthDocument | null = null;
        let dek: Uint8Array | null = null;
        let payload: GrokAuthPayload | null = null;
        let relayDegraded = !ctx;

        if (ctx) {
            try {
                doc = await fetchGrokAuthDocument(ctx, fetcher, now);
                if (doc) {
                    const opened = decryptGrokAuthDocument(doc, accountId, ctx);
                    dek = opened.dek;
                    payload = opened.payload;
                }
            } catch (error) {
                if (error instanceof GrokAuthError
                    && (error.code === 'no-wrap' || error.code === 'decrypt-failed' || error.code === 'bad-payload' || error.code === 'bad-doc')) {
                    throw error;
                }
                relayDegraded = true;
                logger.debug('[grok-auth] relay document unavailable; continuing with the local file', error);
            }
        }

        if (ctx && doc && dek && payload) {
            if (!localRecord) {
                localRecord = payload.record;
                writeGrokAuthRecordFile(authPath, localRecord);
            } else if (!sameRecord(localRecord, payload.record)) {
                const localFresh = grokAuthFreshness(localRecord);
                const docFresh = grokAuthFreshness(payload.record);
                if (docFresh >= localFresh) {
                    localRecord = payload.record;
                    writeGrokAuthRecordFile(authPath, localRecord);
                } else {
                    try {
                        const pushed = await pushRecordToDocument(
                            ctx, fetcher, doc, dek, payload, accountId, localRecord, nowFn,
                        );
                        localRecord = pushed.record;
                        doc = pushed.doc;
                        dek = pushed.dek;
                        payload = pushed.payload;
                        writeGrokAuthRecordFile(authPath, localRecord);
                    } catch (error) {
                        relayDegraded = true;
                        logger.debug('[grok-auth] could not publish newer local Grok login; keeping local copy', error);
                    }
                }
            }
        } else if (localRecord) {
            writeGrokAuthRecordFile(authPath, localRecord);
        }

        if (!localRecord) {
            if (relayDegraded) {
                throw new GrokAuthError('relay-unavailable', 'Grok login is not cached on this machine and the relay is unreachable');
            }
            throw new GrokAuthError('no-doc', 'Grok login document was not found; sign in again in the profile editor');
        }

        const expiresAt = grokAuthExpiresAt(localRecord);
        const remaining = expiresAt === null ? 0 : expiresAt - nowFn();
        const needsRefresh = expiresAt === null || remaining <= refreshBeforeMs;
        if (!needsRefresh) {
            return {
                ok: true,
                accountId,
                record: localRecord,
                authJson: grokAuthJsonForRecord(localRecord),
                authPath,
                refreshed: false,
                relayDegraded,
            };
        }

        if (!ctx) {
            if (remaining > OFFLINE_FALLBACK_MIN_VALID_MS) {
                return {
                    ok: true,
                    accountId,
                    record: localRecord,
                    authJson: grokAuthJsonForRecord(localRecord),
                    authPath,
                    refreshed: false,
                    relayDegraded: true,
                };
            }
            throw new GrokAuthError('relay-unavailable', 'Grok login needs a refresh but no relay is configured');
        }
        if (!doc || !dek || !payload) {
            if (relayDegraded && remaining > OFFLINE_FALLBACK_MIN_VALID_MS) {
                return {
                    ok: true,
                    accountId,
                    record: localRecord,
                    authJson: grokAuthJsonForRecord(localRecord),
                    authPath,
                    refreshed: false,
                    relayDegraded: true,
                };
            }
            if (relayDegraded) {
                throw new GrokAuthError('relay-unavailable', 'Grok login needs a refresh but the relay is unreachable');
            }
            throw new GrokAuthError('no-doc', 'Grok login document was not found; sign in again in the profile editor');
        }

        const refreshToken = stringValue(localRecord.refresh_token);
        if (!refreshToken) {
            throw new GrokAuthError('login-required', 'Grok login has no refresh token; sign in again');
        }
        const refreshId = refreshIdForToken(dek, refreshToken);
        const leaseId = randomBytes(16).toString('hex');
        let leaseAcquired = false;
        const deadline = nowFn() + leaseWaitMs;
        try {
            while (true) {
                const lease = await acquireGrokRefreshLease(ctx, fetcher, refreshId, leaseId, nowFn());
                if (lease === 'granted') {
                    leaseAcquired = true;
                    break;
                }
                if (lease === 'unsupported') {
                    const stillValid = grokAuthExpiresAt(localRecord);
                    const left = stillValid === null ? 0 : stillValid - nowFn();
                    if (left > OFFLINE_FALLBACK_MIN_VALID_MS) {
                        return {
                            ok: true,
                            accountId,
                            record: localRecord,
                            authJson: grokAuthJsonForRecord(localRecord),
                            authPath,
                            refreshed: false,
                            relayDegraded: true,
                        };
                    }
                    throw new GrokAuthError('relay-upgrade-required', 'The relay does not support Grok refresh leases; update the relay');
                }
                if (nowFn() >= deadline) {
                    throw new GrokAuthError('lease-busy', 'Another machine is refreshing the Grok login; try again shortly');
                }
                await sleep(LEASE_POLL_MS);
                const latest = await fetchGrokAuthDocument(ctx, fetcher, nowFn());
                if (latest && latest.version > doc.version) {
                    const opened = decryptGrokAuthDocument(latest, accountId, ctx);
                    doc = latest;
                    dek = opened.dek;
                    payload = opened.payload;
                    localRecord = opened.payload.record;
                    writeGrokAuthRecordFile(authPath, localRecord);
                    const latestExpires = grokAuthExpiresAt(localRecord);
                    if (latestExpires === null || latestExpires - nowFn() > refreshBeforeMs) {
                        return {
                            ok: true,
                            accountId,
                            record: localRecord,
                            authJson: grokAuthJsonForRecord(localRecord),
                            authPath,
                            refreshed: false,
                            relayDegraded,
                        };
                    }
                }
            }

            const latest = await fetchGrokAuthDocument(ctx, fetcher, nowFn());
            if (latest && latest.version > doc.version) {
                const opened = decryptGrokAuthDocument(latest, accountId, ctx);
                doc = latest;
                dek = opened.dek;
                payload = opened.payload;
                if (stringValue(opened.payload.record.refresh_token) !== stringValue(localRecord.refresh_token)) {
                    localRecord = opened.payload.record;
                    writeGrokAuthRecordFile(authPath, localRecord);
                    return {
                        ok: true,
                        accountId,
                        record: localRecord,
                        authJson: grokAuthJsonForRecord(localRecord),
                        authPath,
                        refreshed: false,
                        relayDegraded,
                    };
                }
            }

            const proxyUrl = resolveRefreshProxy({
                proxyUrl: options.proxyUrl,
                routeName: options.routeName,
                happyHomeDir: options.happyHomeDir,
            });
            const refreshed = await (options.refreshAuth ?? refreshGrokAuth)({
                record: localRecord,
                now: nowFn(),
                proxyUrl,
            });
            const nextPayload = payloadForRecord(accountId, refreshed.record, nowFn());
            let written = false;
            for (let attempt = 0; attempt < 3 && !written; attempt += 1) {
                const envelope = sealAccountAuthDocument(doc.envelope, nextPayload, dek, nowFn());
                const result = await writeGrokAuthDocument(ctx, fetcher, doc.version, envelope, nowFn());
                if (result.ok) {
                    doc = { version: result.version, envelope, proof: daemonProof(ctx, envelope) };
                    payload = nextPayload;
                    written = true;
                    break;
                }
                if (!result.current) continue;
                const opened = decryptGrokAuthDocument(result.current, accountId, ctx);
                doc = result.current;
                dek = opened.dek;
                payload = opened.payload;
                if (stringValue(opened.payload.record.refresh_token) !== stringValue(localRecord.refresh_token)) {
                    localRecord = opened.payload.record;
                    writeGrokAuthRecordFile(authPath, localRecord);
                    return {
                        ok: true,
                        accountId,
                        record: localRecord,
                        authJson: grokAuthJsonForRecord(localRecord),
                        authPath,
                        refreshed: false,
                        relayDegraded,
                    };
                }
            }
            localRecord = refreshed.record;
            writeGrokAuthRecordFile(authPath, localRecord);
            if (!written) {
                logger.warn('[grok-auth] refreshed token locally but could not publish the document after CAS retries');
                return {
                    ok: true,
                    accountId,
                    record: localRecord,
                    authJson: grokAuthJsonForRecord(localRecord),
                    authPath,
                    refreshed: true,
                    relayDegraded: true,
                };
            }
            return {
                ok: true,
                accountId,
                record: localRecord,
                authJson: grokAuthJsonForRecord(localRecord),
                authPath,
                refreshed: true,
                relayDegraded,
            };
        } finally {
            if (leaseAcquired) {
                await releaseGrokRefreshLease(ctx, fetcher, refreshId, leaseId, nowFn());
            }
        }
    });
}

export async function syncGrokAuthDocumentFromRecord(options: {
    accountId: string;
    record: GrokAuthRecord;
    happyHomeDir: string;
    relayUrl?: string | null;
    machineKey?: Uint8Array;
    accountSigningPublicKey?: Uint8Array;
    fetcher?: typeof fetch;
    now?: () => number;
}): Promise<{ status: 'updated' | 'adopted' | 'unchanged' | 'local-only'; record: GrokAuthRecord }> {
    const accountId = normalizeGrokAccountId(options.accountId);
    const claims = grokAuthClaimsFromRecord(options.record);
    if (!isUsableGrokAuthRecord(options.record) || !claims.accountId
        || normalizeGrokAccountId(claims.accountId) !== accountId) {
        return { status: 'unchanged', record: options.record };
    }
    const nowFn = options.now ?? (() => Date.now());
    const fetcher = options.fetcher ?? globalThis.fetch.bind(globalThis);
    const ctx = buildRelayContext({ ...options, accountId });
    const authPath = grokAuthFilePath(options.happyHomeDir, accountId);
    const accountDir = profileGrokAuthAccountDir(options.happyHomeDir, accountId);
    if (!ctx) {
        writeGrokAuthRecordFile(authPath, options.record);
        return { status: 'local-only', record: options.record };
    }
    return await withLocalGrokAuthLock(accountDir, LOCAL_LOCK_TIMEOUT_MS, async () => {
        writeGrokAuthRecordFile(authPath, options.record);
        const doc = await fetchGrokAuthDocument(ctx, fetcher, nowFn());
        if (!doc) return { status: 'local-only', record: options.record };
        const opened = decryptGrokAuthDocument(doc, accountId, ctx);
        if (sameRecord(opened.payload.record, options.record)) {
            return { status: 'unchanged', record: options.record };
        }
        const pushed = await pushRecordToDocument(
            ctx, fetcher, doc, opened.dek, opened.payload, accountId, options.record, nowFn,
        );
        writeGrokAuthRecordFile(authPath, pushed.record);
        return { status: pushed.status, record: pushed.record };
    });
}

export async function syncGrokAuthDocumentFromAuth(options: {
    accountId: string;
    authJson: string;
    happyHomeDir: string;
    relayUrl?: string | null;
    machineKey?: Uint8Array;
    accountSigningPublicKey?: Uint8Array;
    fetcher?: typeof fetch;
    now?: () => number;
}): Promise<{ status: 'updated' | 'adopted' | 'unchanged' | 'local-only'; record: GrokAuthRecord } | null> {
    let parsed: unknown;
    try {
        parsed = JSON.parse(options.authJson);
    } catch {
        return null;
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const record = (parsed as Record<string, unknown>)[GROK_OAUTH_SCOPE];
    if (!isUsableGrokAuthRecord(record)) return null;
    return syncGrokAuthDocumentFromRecord({
        ...options,
        record,
    });
}

export async function syncGrokAuthFileToAccount(options: {
    happyHomeDir: string;
    sessionKey: string;
    accountId: string;
    relayUrl?: string | null;
    machineKey?: Uint8Array;
    accountSigningPublicKey?: Uint8Array;
    fetcher?: typeof fetch;
    now?: () => number;
}): Promise<{ status: 'updated' | 'adopted' | 'unchanged' | 'local-only' | 'no-file'; record?: GrokAuthRecord }> {
    const authPath = sessionGrokAuthPath(options.happyHomeDir, options.sessionKey);
    const record = readGrokAuthRecordFile(authPath);
    if (!record) return { status: 'no-file' };
    const result = await syncGrokAuthDocumentFromRecord({ ...options, record });
    return { status: result.status, record: result.record };
}

/**
 * Materialise an account login into a per-session GROK_HOME and watch CLI/provider refreshes.
 *
 * The CLI writes auth.json with a sibling temp file + rename, so a symlink to the canonical
 * account file would be replaced on the first refresh. A copy plus watcher keeps the account
 * document authoritative and converges either side to the newer token.
 */
export function materializeGrokAuthForSession(options: {
    happyHomeDir: string;
    sessionKey: string;
    accountId: string;
    record: GrokAuthRecord;
    relayUrl?: string | null;
    machineKey?: Uint8Array;
    accountSigningPublicKey?: Uint8Array;
    fetcher?: typeof fetch;
    now?: () => number;
}): { grokHome: string; authPath: string; stop: () => void } {
    const accountId = normalizeGrokAccountId(options.accountId);
    const grokHome = profileGrokHomeDir(options.happyHomeDir, options.sessionKey);
    const authPath = sessionGrokAuthPath(options.happyHomeDir, options.sessionKey);
    mkdirSync(grokHome, { recursive: true, mode: 0o700 });
    let chosen = options.record;
    const existing = readGrokAuthRecordFile(authPath);
    if (existing) {
        const existingClaims = grokAuthClaimsFromRecord(existing);
        const sameAccount = !existingClaims.accountId
            || normalizeGrokAccountId(existingClaims.accountId) === accountId;
        if (sameAccount && grokAuthFreshness(existing) > grokAuthFreshness(chosen)) {
            chosen = existing;
            void syncGrokAuthDocumentFromRecord({
                accountId,
                record: chosen,
                happyHomeDir: options.happyHomeDir,
                relayUrl: options.relayUrl,
                machineKey: options.machineKey,
                accountSigningPublicKey: options.accountSigningPublicKey,
                fetcher: options.fetcher,
                now: options.now,
            }).catch((error) => logger.debug('[grok-auth] changed token sync failed:', error));
        } else if (!sameRecord(existing, chosen)) {
            writeGrokAuthRecordFile(authPath, chosen);
        }
    } else {
        writeGrokAuthRecordFile(authPath, chosen);
    }
    let last = JSON.stringify(chosen);
    let syncing = false;
    const syncCurrent = () => {
        const current = readGrokAuthRecordFile(authPath);
        if (!current) return;
        const serialized = JSON.stringify(current);
        if (serialized === last) return;
        const claims = grokAuthClaimsFromRecord(current);
        if (!claims.accountId || normalizeGrokAccountId(claims.accountId) !== accountId) return;
        last = serialized;
        syncing = true;
        void syncGrokAuthDocumentFromRecord({
            accountId,
            record: current,
            happyHomeDir: options.happyHomeDir,
            relayUrl: options.relayUrl,
            machineKey: options.machineKey,
            accountSigningPublicKey: options.accountSigningPublicKey,
            fetcher: options.fetcher,
            now: options.now,
        }).then((result) => {
            if (result.status === 'adopted' && !sameRecord(result.record, current)) {
                writeGrokAuthRecordFile(authPath, result.record);
                last = JSON.stringify(result.record);
            }
        }).catch((error) => {
            logger.debug('[grok-auth] refreshed token sync failed:', error);
            last = serialized;
        }).finally(() => {
            syncing = false;
        });
    };
    const timer = setInterval(syncCurrent, WATCH_INTERVAL_MS);
    (timer as unknown as { unref?: () => void }).unref?.();
    return {
        grokHome,
        authPath,
        stop: () => {
            clearInterval(timer);
            if (!syncing) syncCurrent();
        },
    };
}

/** Export for tests: read only the OAuth scope from a store without throwing. */
export function readGrokAuthStoreOAuth(path: string): GrokAuthRecord | null {
    const store = readGrokAuthStoreFile(path);
    const record = store?.[GROK_OAUTH_SCOPE];
    return isUsableGrokAuthRecord(record) ? record : null;
}
