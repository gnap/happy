/**
 * Shared Codex ChatGPT login documents.
 *
 * A Codex login carries a rotating, single-use OAuth refresh token. Copying its JSON snapshot to
 * several machines makes the first machine to refresh burn every other copy, so the login lives in
 * one account-scoped document on the relay instead:
 *
 * - the document is encrypted with a random DEK wrapped to the account and each daemon's vault key;
 * - every machine keeps the canonical `~/.happy/codex/auth/<account>/auth.json` in sync from it;
 * - only a daemon holding the relay refresh lease may spend the refresh token, then writes the
 *   rotated document back with CAS;
 * - a local lock serializes refreshes across the sessions on one machine, and Codex reloads the
 *   updated file before its own proactive refresh window.
 */
import { createHash, createHmac, randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync, openSync, closeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { request as httpsRequest } from 'node:https';
import { request as httpRequest } from 'node:http';
import nacl from 'tweetnacl';
import { HttpsProxyAgent } from 'https-proxy-agent';
import { logger } from '@/ui/logger';
import { deriveRelayIdentity, type RelayIdentity } from '@/daemon/relay/identity';
import { loadOrCreateVaultKeyPair, type VaultKeyPair } from '@/daemon/profileVault';
import { codexAuthAccountDir } from './profileCodexHome';
export { codexAuthAccountDir };

const CODEX_AUTH_SIGNING_PREFIX = 'happy-codex-auth-v1.put';
const CODEX_AUTH_READ_PREFIX = 'happy-codex-auth-v1.get';
const REFRESH_LEASE_ACQUIRE_PREFIX = 'happy-refresh-lease-v1.acquire';
const REFRESH_LEASE_RELEASE_PREFIX = 'happy-refresh-lease-v1.release';
const REFRESH_ID_CONTEXT = 'happy-codex-refresh-id-v1';
const CODEX_CLIENT_ID = 'app_EMoamEEZ73f0CkXaXp7hrann';
const CODEX_REFRESH_URL = 'https://auth.openai.com/oauth/token';

export const CODEX_AUTH_REFRESH_BEFORE_MS = 24 * 60 * 60 * 1000;
const LEASE_POLL_MS = 400;
const LEASE_WAIT_MS = 25_000;
const LOCK_STALE_MS = 120_000;
const LOCAL_LOCK_TIMEOUT_MS = 45_000;
const OFFLINE_FALLBACK_MIN_VALID_MS = 10 * 60 * 1000;

export class CodexAuthError extends Error {
    constructor(public readonly code: string, message: string) {
        super(message);
        this.name = 'CodexAuthError';
    }
}

type CodexAuthTokenData = {
    id_token?: string;
    access_token?: string;
    refresh_token?: string;
    oauth_provenance?: { issuer?: string; client_id?: string };
    login_owner_id?: string;
    account_id?: string;
    [key: string]: unknown;
};

export type CodexAuthDotJson = {
    auth_mode?: string;
    OPENAI_API_KEY?: string | null;
    tokens?: CodexAuthTokenData;
    last_refresh?: string;
    [key: string]: unknown;
};

export type CodexAuthPayload = {
    schema: 1;
    accountId: string;
    auth: CodexAuthDotJson;
    savedAt: number;
    email?: string;
    planType?: string;
};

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

export type CodexAuthDocument = {
    version: number;
    envelope: CodexAuthEnvelope;
    proof: CodexAuthProof;
};

export type EnsureCodexAuthOptions = {
    accountId: string;
    happyHomeDir: string;
    relayUrl: string | null;
    machineKey: Uint8Array;
    accountSigningPublicKey: Uint8Array;
    fetcher?: typeof fetch;
    now?: () => number;
    refreshBeforeMs?: number;
    leaseWaitMs?: number;
    refreshAuth?: (opts: {
        auth: CodexAuthDotJson;
        now: number;
        proxyUrl?: string;
    }) => Promise<{ auth: CodexAuthDotJson; response: Record<string, unknown> }>;
};

export type EnsureCodexAuthResult = {
    ok: true;
    accountId: string;
    authPath: string;
    refreshed: boolean;
    relayDegraded: boolean;
};

export function codexAuthDocIdOf(accountId: string): string {
    return createHash('sha256').update(`happy-codex-auth-v1\n${accountId}`).digest('hex');
}

export function codexAuthFilePath(happyHomeDir: string, accountId: string): string {
    return join(codexAuthAccountDir(happyHomeDir, accountId), 'auth.json');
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

function codexAuthReadMessage(vaultId: string, docId: string, at: number): string {
    return [CODEX_AUTH_READ_PREFIX, vaultId, docId, String(at)].join('\n');
}

function refreshLeaseAcquireMessage(vaultId: string, refreshId: string, leaseId: string, at: number): string {
    return [REFRESH_LEASE_ACQUIRE_PREFIX, vaultId, 'codex', refreshId, leaseId, String(at)].join('\n');
}

function refreshLeaseReleaseMessage(vaultId: string, refreshId: string, leaseId: string, at: number): string {
    return [REFRESH_LEASE_RELEASE_PREFIX, vaultId, 'codex', refreshId, leaseId, String(at)].join('\n');
}

function b64(bytes: Uint8Array): string {
    return Buffer.from(bytes).toString('base64');
}

function unb64(text: string): Uint8Array {
    return new Uint8Array(Buffer.from(text, 'base64'));
}

function stringValue(value: unknown): string | undefined {
    return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function parseJwtPayload(token: string | undefined): Record<string, unknown> | null {
    if (!token) return null;
    const parts = token.split('.');
    if (parts.length !== 3) return null;
    try {
        const json = Buffer.from(parts[1]!.replace(/-/g, '+').replace(/_/g, '/') + '='.repeat((4 - parts[1]!.length % 4) % 4), 'base64').toString('utf8');
        const parsed = JSON.parse(json) as unknown;
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
            ? parsed as Record<string, unknown>
            : null;
    } catch {
        return null;
    }
}

function jwtAccountId(token: string | undefined): string | undefined {
    const claims = parseJwtPayload(token);
    if (!claims) return undefined;
    const auth = claims['https://api.openai.com/auth'];
    if (auth && typeof auth === 'object' && !Array.isArray(auth)) {
        const account = stringValue((auth as Record<string, unknown>).chatgpt_account_id);
        if (account) return account;
    }
    return stringValue(claims.chatgpt_account_id);
}

/** ChatGPT account id for a Codex auth.json object (or null when it is not a ChatGPT login). */
export function codexAccountIdOfAuth(auth: CodexAuthDotJson): string | undefined {
    const tokens = auth.tokens;
    if (!tokens || typeof tokens !== 'object') return undefined;
    return stringValue(tokens.account_id)
        ?? jwtAccountId(tokens.id_token)
        ?? jwtAccountId(tokens.access_token);
}

export function parseCodexAuthJson(value: string): CodexAuthDotJson | null {
    try {
        const parsed = JSON.parse(value) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
        const auth = parsed as CodexAuthDotJson;
        const tokens = auth.tokens;
        if (!tokens || typeof tokens !== 'object' || Array.isArray(tokens)) return null;
        if (!stringValue(tokens.access_token) && !stringValue(tokens.refresh_token)) return null;
        return auth;
    } catch {
        return null;
    }
}

/** Approximate issue time of an auth snapshot, used to reconcile legacy local files and the doc. */
export function codexAuthFreshness(auth: CodexAuthDotJson): number {
    if (typeof auth.last_refresh === 'string') {
        const parsed = Date.parse(auth.last_refresh);
        if (Number.isFinite(parsed)) return parsed;
    }
    const access = parseJwtPayload(auth.tokens?.access_token);
    if (access && typeof access.iat === 'number' && Number.isFinite(access.iat)) {
        return access.iat * 1000;
    }
    return 0;
}

/** Access-token expiry in epoch milliseconds, from its JWT `exp` claim. */
export function codexAccessTokenExpiresAt(auth: CodexAuthDotJson): number | null {
    const payload = parseJwtPayload(auth.tokens?.access_token);
    if (!payload || typeof payload.exp !== 'number' || !Number.isFinite(payload.exp)) return null;
    return payload.exp * 1000;
}

function authEmailAndPlan(auth: CodexAuthDotJson): { email?: string; planType?: string } {
    const claims = parseJwtPayload(auth.tokens?.id_token) ?? parseJwtPayload(auth.tokens?.access_token);
    if (!claims) return {};
    const profile = claims['https://api.openai.com/profile'];
    const authClaims = claims['https://api.openai.com/auth'];
    const email = stringValue(claims.email)
        ?? (profile && typeof profile === 'object' ? stringValue((profile as Record<string, unknown>).email) : undefined);
    const planType = stringValue((authClaims && typeof authClaims === 'object'
        ? (authClaims as Record<string, unknown>).chatgpt_plan_type
        : undefined)) ?? stringValue(claims.chatgpt_plan_type);
    return {
        ...(email ? { email } : {}),
        ...(planType ? { planType } : {}),
    };
}

function openBox(bundle: Uint8Array, recipientSecretKey: Uint8Array): Uint8Array | null {
    if (bundle.length <= 32 + 24) return null;
    const ephemeralPublicKey = bundle.slice(0, 32);
    const nonce = bundle.slice(32, 32 + 24);
    const ciphertext = bundle.slice(32 + 24);
    const opened = nacl.box.open(ciphertext, nonce, ephemeralPublicKey, recipientSecretKey);
    return opened ? new Uint8Array(opened) : null;
}

type RelayContext = {
    relayUrl: string;
    vaultId: string;
    docId: string;
    machineTag: string;
    relayIdentity: RelayIdentity;
    keyPair: VaultKeyPair;
    accountSigningPublicKey: Uint8Array;
};

function buildRelayContext(options: Pick<EnsureCodexAuthOptions, 'accountId' | 'happyHomeDir' | 'relayUrl' | 'machineKey' | 'accountSigningPublicKey'>): RelayContext | null {
    if (!options.relayUrl || !options.relayUrl.trim()) return null;
    if (options.machineKey.length !== 32 || options.accountSigningPublicKey.length !== 32) return null;
    const relayIdentity = deriveRelayIdentity(options.machineKey);
    return {
        relayUrl: options.relayUrl.trim().replace(/\/+$/, ''),
        vaultId: createHash('sha256').update(options.accountSigningPublicKey).digest('hex'),
        docId: codexAuthDocIdOf(options.accountId),
        machineTag: relayIdentity.tag,
        relayIdentity,
        keyPair: loadOrCreateVaultKeyPair(options.happyHomeDir),
        accountSigningPublicKey: options.accountSigningPublicKey,
    };
}

function decryptCodexAuthDocument(
    doc: CodexAuthDocument,
    expectedAccountId: string,
    ctx: RelayContext,
): { dek: Uint8Array; payload: CodexAuthPayload } {
    if (doc.envelope.vaultId !== ctx.vaultId || doc.envelope.docId !== ctx.docId) {
        throw new CodexAuthError('bad-doc', 'Codex login document belongs to another account');
    }
    const wrap = doc.envelope.wraps.find((candidate) => candidate.kind === 'daemon' && candidate.recipient === ctx.machineTag);
    if (!wrap) {
        throw new CodexAuthError('no-wrap', 'This machine is not a recipient of the Codex login; sign in again or save the profile from the App');
    }
    const dek = openBox(unb64(wrap.box), ctx.keyPair.secretKey);
    if (!dek || dek.length !== 32) {
        throw new CodexAuthError('unwrap-failed', 'Could not unwrap the Codex login key for this machine');
    }
    const nonce = unb64(doc.envelope.nonce);
    if (nonce.length !== nacl.secretbox.nonceLength) {
        throw new CodexAuthError('bad-doc', 'Codex login document has an invalid nonce');
    }
    const opened = nacl.secretbox.open(unb64(doc.envelope.ciphertext), nonce, dek);
    if (!opened) {
        throw new CodexAuthError('decrypt-failed', 'Could not decrypt the Codex login document');
    }
    let payload: CodexAuthPayload;
    try {
        const parsed = JSON.parse(new TextDecoder().decode(opened)) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
        payload = parsed as CodexAuthPayload;
    } catch {
        throw new CodexAuthError('bad-payload', 'Codex login document payload is invalid');
    }
    if (payload.schema !== 1
        || payload.accountId !== expectedAccountId
        || !payload.auth
        || typeof payload.auth !== 'object'
        || !parseCodexAuthJson(JSON.stringify(payload.auth))) {
        throw new CodexAuthError('bad-payload', 'Codex login document does not match this account');
    }
    return { dek, payload };
}

function sealCodexAuthDocument(
    base: CodexAuthEnvelope,
    payload: CodexAuthPayload,
    dek: Uint8Array,
    now: number,
): CodexAuthEnvelope {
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

function daemonReadHeaders(ctx: RelayContext, at: number): Record<string, string> {
    const message = codexAuthReadMessage(ctx.vaultId, ctx.docId, at);
    const signature = nacl.sign.detached(new TextEncoder().encode(message), ctx.relayIdentity.secretKey);
    return {
        accept: 'application/json',
        'x-happy-daemon-pub': b64(ctx.relayIdentity.publicKey),
        'x-happy-daemon-at': String(at),
        'x-happy-daemon-sig': b64(signature),
    };
}

function daemonLeaseHeaders(ctx: RelayContext, message: string, at: number): Record<string, string> {
    const signature = nacl.sign.detached(new TextEncoder().encode(message), ctx.relayIdentity.secretKey);
    return {
        'content-type': 'application/json',
        'x-happy-daemon-pub': b64(ctx.relayIdentity.publicKey),
        'x-happy-daemon-at': String(at),
        'x-happy-daemon-sig': b64(signature),
    };
}

function daemonProof(ctx: RelayContext, envelope: CodexAuthEnvelope): CodexAuthProof {
    const signature = nacl.sign.detached(
        new TextEncoder().encode(codexAuthSigningMessage(envelope)),
        ctx.relayIdentity.secretKey,
    );
    return {
        kind: 'daemon',
        tag: ctx.machineTag,
        publicKey: b64(ctx.relayIdentity.publicKey),
        signature: b64(signature),
    };
}

function isCodexAuthEnvelope(value: unknown): value is CodexAuthEnvelope {
    if (!value || typeof value !== 'object') return false;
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
    if ((p.kind !== 'account' && p.kind !== 'daemon')
        || typeof p.publicKey !== 'string'
        || typeof p.signature !== 'string') return null;
    return {
        version: record.version,
        envelope: record.envelope,
        proof: proof as CodexAuthProof,
    };
}

async function fetchCodexAuthDocument(ctx: RelayContext, fetcher: typeof fetch, now: number): Promise<CodexAuthDocument | null> {
    const response = await fetcher(`${ctx.relayUrl}/codex-auth/${ctx.vaultId}/${ctx.docId}`, {
        headers: daemonReadHeaders(ctx, now),
        signal: AbortSignal.timeout(10_000),
    });
    if (response.status === 404) return null;
    if (response.status === 401 || response.status === 403) {
        throw new CodexAuthError('unauthorized', `Relay refused the Codex login read (${response.status})`);
    }
    if (!response.ok) {
        throw new CodexAuthError('relay-error', `Relay answered ${response.status} reading the Codex login`);
    }
    const doc = parseDocument(await response.json());
    if (!doc) throw new CodexAuthError('bad-doc', 'Relay returned a malformed Codex login document');
    return doc;
}

async function writeCodexAuthDocument(
    ctx: RelayContext,
    fetcher: typeof fetch,
    expectedVersion: number,
    envelope: CodexAuthEnvelope,
    now: number,
): Promise<{ ok: true; version: number } | { ok: false; current: CodexAuthDocument | null }> {
    const response = await fetcher(`${ctx.relayUrl}/codex-auth/${ctx.vaultId}/${ctx.docId}`, {
        method: 'PUT',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({
            expectedVersion,
            envelope,
            proof: daemonProof(ctx, envelope),
        }),
        signal: AbortSignal.timeout(10_000),
    });
    if (response.ok) {
        const body = await response.json().catch(() => ({})) as { version?: unknown };
        return { ok: true, version: typeof body.version === 'number' ? body.version : envelope.version };
    }
    if (response.status === 409) {
        const body = await response.json().catch(() => null) as { version?: unknown; envelope?: unknown; proof?: unknown } | null;
        const current = body
            ? parseDocument({ version: body.version, envelope: body.envelope, proof: body.proof })
            : null;
        return { ok: false, current };
    }
    if (response.status === 401 || response.status === 403) {
        throw new CodexAuthError('unauthorized', `Relay refused the Codex login write (${response.status})`);
    }
    throw new CodexAuthError('relay-error', `Relay answered ${response.status} writing the Codex login`);
}

type LeaseResult =
    | { kind: 'granted' }
    | { kind: 'held' }
    | { kind: 'unsupported' };

async function acquireCodexRefreshLease(
    ctx: RelayContext,
    fetcher: typeof fetch,
    refreshId: string,
    leaseId: string,
    now: number,
): Promise<LeaseResult> {
    const at = now;
    const message = refreshLeaseAcquireMessage(ctx.vaultId, refreshId, leaseId, at);
    const response = await fetcher(`${ctx.relayUrl}/oauth/refresh/lease`, {
        method: 'POST',
        headers: daemonLeaseHeaders(ctx, message, at),
        body: JSON.stringify({ vaultId: ctx.vaultId, provider: 'codex', refreshId, leaseId }),
        signal: AbortSignal.timeout(10_000),
    });
    if (response.status === 200) return { kind: 'granted' };
    if (response.status === 409) return { kind: 'held' };
    if (response.status === 404) return { kind: 'unsupported' };
    if (response.status === 401 || response.status === 403) {
        throw new CodexAuthError('unauthorized', `Relay refused the Codex refresh lease (${response.status})`);
    }
    throw new CodexAuthError('relay-error', `Relay answered ${response.status} acquiring the Codex refresh lease`);
}

async function releaseCodexRefreshLease(
    ctx: RelayContext,
    fetcher: typeof fetch,
    refreshId: string,
    leaseId: string,
    now: number,
): Promise<void> {
    const at = now;
    const message = refreshLeaseReleaseMessage(ctx.vaultId, refreshId, leaseId, at);
    try {
        await fetcher(`${ctx.relayUrl}/oauth/refresh/release`, {
            method: 'POST',
            headers: daemonLeaseHeaders(ctx, message, at),
            body: JSON.stringify({ vaultId: ctx.vaultId, provider: 'codex', refreshId, leaseId }),
            signal: AbortSignal.timeout(5_000),
        });
    } catch (error) {
        logger.debug('[codex-auth] lease release failed', error);
    }
}

function refreshIdForToken(dek: Uint8Array, refreshToken: string): string {
    return createHmac('sha256', Buffer.from(dek))
        .update(`${REFRESH_ID_CONTEXT}\n${refreshToken}`)
        .digest('hex');
}

function writeAuthFileAtomically(path: string, auth: CodexAuthDotJson): void {
    const dir = dirname(path);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(tmp, JSON.stringify(auth), { encoding: 'utf8', mode: 0o600 });
    renameSync(tmp, path);
}

function readLocalAuth(path: string): CodexAuthDotJson | null {
    if (!existsSync(path)) return null;
    try {
        return parseCodexAuthJson(readFileSync(path, 'utf8'));
    } catch {
        return null;
    }
}

function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

async function withLocalAuthLock<T>(path: string, timeoutMs: number, fn: () => Promise<T>): Promise<T> {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const deadline = Date.now() + timeoutMs;
    let fd: number | null = null;
    while (fd === null) {
        try {
            fd = openSync(path, 'wx', 0o600);
            writeFileSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }), 'utf8');
        } catch (error) {
            const code = (error as NodeJS.ErrnoException).code;
            if (code !== 'EEXIST') throw error;
            try {
                if (Date.now() - statSync(path).mtimeMs > LOCK_STALE_MS) {
                    unlinkSync(path);
                    continue;
                }
            } catch {
                continue;
            }
            if (Date.now() >= deadline) {
                throw new CodexAuthError('lock-timeout', 'Timed out waiting for the local Codex login lock');
            }
            await sleep(150 + Math.floor(Math.random() * 100));
        }
    }
    try {
        return await fn();
    } finally {
        try { closeSync(fd); } catch { /* ignore */ }
        try { unlinkSync(path); } catch { /* ignore */ }
    }
}

function extractRefreshErrorCode(bodyText: string): string | undefined {
    try {
        const parsed = JSON.parse(bodyText) as unknown;
        if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            const record = parsed as Record<string, unknown>;
            const nested = record.error && typeof record.error === 'object' && !Array.isArray(record.error)
                ? record.error as Record<string, unknown>
                : null;
            const code = stringValue(nested?.code) ?? stringValue(nested?.type) ?? stringValue(record.error) ?? stringValue(record.code);
            if (code) return code;
        }
    } catch { /* fall through to text search */ }
    for (const code of ['refresh_token_reused', 'refresh_token_expired', 'refresh_token_invalidated']) {
        if (bodyText.includes(code)) return code;
    }
    return undefined;
}

function refreshEndpointFor(auth: CodexAuthDotJson): { url: string; clientId: string } {
    const provenance = auth.tokens?.oauth_provenance;
    const issuer = stringValue(provenance?.issuer);
    return {
        url: issuer ? `${issuer.replace(/\/+$/, '')}/oauth/token` : CODEX_REFRESH_URL,
        clientId: stringValue(provenance?.client_id) ?? CODEX_CLIENT_ID,
    };
}

function proxyForOpenAI(): string | undefined {
    const candidates = [
        process.env.HTTPS_PROXY,
        process.env.https_proxy,
        process.env.HTTP_PROXY,
        process.env.http_proxy,
        process.env.ALL_PROXY,
        process.env.all_proxy,
    ];
    const proxy = candidates.map((v) => v?.trim()).find((v) => v && (v.startsWith('http://') || v.startsWith('https://')));
    if (!proxy) return undefined;
    const noProxy = (process.env.NO_PROXY ?? process.env.no_proxy ?? '').split(',').map((v) => v.trim().toLowerCase()).filter(Boolean);
    if (noProxy.some((entry) => entry === '*' || entry === 'auth.openai.com' || entry === '.openai.com' || entry === 'openai.com')) {
        return undefined;
    }
    return proxy;
}

/** POST JSON through an HTTP(S) proxy, or directly when no proxy applies. */
async function postJson(
    url: string,
    body: Record<string, unknown>,
    proxyUrl: string | undefined,
    timeoutMs = 45_000,
): Promise<{ status: number; text: string }> {
    const payload = JSON.stringify(body);
    if (proxyUrl) {
        const target = new URL(url);
        const agent = new HttpsProxyAgent(proxyUrl);
        return await new Promise((resolve, reject) => {
            const req = (target.protocol === 'http:' ? httpRequest : httpsRequest)({
                hostname: target.hostname,
                port: target.port || (target.protocol === 'http:' ? 80 : 443),
                path: `${target.pathname}${target.search}`,
                method: 'POST',
                agent,
                headers: {
                    'content-type': 'application/json',
                    'content-length': Buffer.byteLength(payload),
                    accept: 'application/json',
                },
                timeout: timeoutMs,
            }, (res) => {
                const chunks: Buffer[] = [];
                res.on('data', (chunk: Buffer) => chunks.push(chunk));
                res.on('end', () => resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString('utf8') }));
            });
            req.on('timeout', () => req.destroy(new Error('Codex token refresh timed out')));
            req.on('error', reject);
            req.write(payload);
            req.end();
        });
    }
    const response = await fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json' },
        body: payload,
        signal: AbortSignal.timeout(timeoutMs),
    });
    return { status: response.status, text: await response.text() };
}

export async function refreshCodexAuth(
    options: { auth: CodexAuthDotJson; now: number; proxyUrl?: string },
): Promise<{ auth: CodexAuthDotJson; response: Record<string, unknown> }> {
    const refreshToken = stringValue(options.auth.tokens?.refresh_token);
    if (!refreshToken) {
        throw new CodexAuthError('login-required', 'Codex login has no refresh token; sign in again');
    }
    const endpoint = refreshEndpointFor(options.auth);
    let result: { status: number; text: string };
    try {
        result = await postJson(endpoint.url, {
            grant_type: 'refresh_token',
            client_id: endpoint.clientId,
            refresh_token: refreshToken,
            refresh_reason: 'proactive_expiry',
        }, options.proxyUrl ?? proxyForOpenAI());
    } catch (error) {
        throw new CodexAuthError('refresh-network', `Could not reach the Codex token endpoint: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (result.status < 200 || result.status >= 300) {
        const code = extractRefreshErrorCode(result.text);
        if (code === 'refresh_token_reused') {
            throw new CodexAuthError('refresh-token-reused', 'Codex refresh token was already used; sign in again');
        }
        if (code === 'refresh_token_expired') {
            throw new CodexAuthError('refresh-token-expired', 'Codex refresh token expired; sign in again');
        }
        if (code === 'refresh_token_invalidated') {
            throw new CodexAuthError('refresh-token-revoked', 'Codex refresh token was revoked; sign in again');
        }
        if (result.status === 400 || result.status === 401 || result.status === 403) {
            throw new CodexAuthError('login-required', `Codex token refresh was rejected (${result.status}); sign in again`);
        }
        throw new CodexAuthError('refresh-rejected', `Codex token refresh failed with status ${result.status}`);
    }
    let response: Record<string, unknown>;
    try {
        const parsed = JSON.parse(result.text) as unknown;
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object');
        response = parsed as Record<string, unknown>;
    } catch {
        throw new CodexAuthError('refresh-invalid', 'Codex token endpoint returned an invalid response');
    }
    const accessToken = stringValue(response.access_token) ?? options.auth.tokens?.access_token;
    const idToken = stringValue(response.id_token) ?? options.auth.tokens?.id_token;
    const nextRefreshToken = stringValue(response.refresh_token) ?? refreshToken;
    if (!accessToken) {
        throw new CodexAuthError('refresh-invalid', 'Codex token endpoint did not return an access token');
    }
    const expectedAccount = codexAccountIdOfAuth(options.auth);
    const updatedAccount = jwtAccountId(idToken) ?? jwtAccountId(accessToken);
    if (expectedAccount && updatedAccount && expectedAccount !== updatedAccount) {
        throw new CodexAuthError('account-mismatch', 'Codex token refresh returned credentials for another account');
    }
    const next: CodexAuthDotJson = {
        ...options.auth,
        tokens: {
            ...options.auth.tokens,
            ...(idToken ? { id_token: idToken } : {}),
            access_token: accessToken,
            refresh_token: nextRefreshToken,
            ...(options.auth.tokens?.account_id || updatedAccount
                ? { account_id: options.auth.tokens?.account_id ?? updatedAccount }
                : {}),
        },
        last_refresh: new Date(options.now).toISOString(),
    };
    return { auth: next, response };
}

function payloadForAuth(
    accountId: string,
    auth: CodexAuthDotJson,
    previous: CodexAuthPayload | null,
    now: number,
): CodexAuthPayload {
    const info = authEmailAndPlan(auth);
    return {
        schema: 1,
        accountId,
        auth,
        savedAt: previous?.savedAt ?? now,
        ...(info.email ?? previous?.email ? { email: info.email ?? previous?.email } : {}),
        ...(info.planType ?? previous?.planType ? { planType: info.planType ?? previous?.planType } : {}),
    };
}

export async function ensureFreshCodexAuth(options: EnsureCodexAuthOptions): Promise<EnsureCodexAuthResult> {
    const nowFn = options.now ?? (() => Date.now());
    const fetcher = options.fetcher ?? globalThis.fetch.bind(globalThis);
    const refreshBeforeMs = options.refreshBeforeMs ?? CODEX_AUTH_REFRESH_BEFORE_MS;
    const leaseWaitMs = options.leaseWaitMs ?? LEASE_WAIT_MS;
    const authPath = codexAuthFilePath(options.happyHomeDir, options.accountId);
    const lockPath = join(codexAuthAccountDir(options.happyHomeDir, options.accountId), 'refresh.lock');
    const ctx = buildRelayContext(options);

    return await withLocalAuthLock(lockPath, LOCAL_LOCK_TIMEOUT_MS, async () => {
        const now = nowFn();
        let localAuth = readLocalAuth(authPath);
        if (localAuth) {
            const localAccount = codexAccountIdOfAuth(localAuth);
            if (localAccount && localAccount !== options.accountId) {
                throw new CodexAuthError('bad-local-auth', `Local Codex login is for another account (${localAccount})`);
            }
        }

        let doc: CodexAuthDocument | null = null;
        let dek: Uint8Array | null = null;
        let payload: CodexAuthPayload | null = null;
        let relayDegraded = false;

        if (!ctx) {
            relayDegraded = true;
        } else {
            try {
                doc = await fetchCodexAuthDocument(ctx, fetcher, now);
                if (doc) {
                    const opened = decryptCodexAuthDocument(doc, options.accountId, ctx);
                    dek = opened.dek;
                    payload = opened.payload;
                }
            } catch (error) {
                if (error instanceof CodexAuthError && (error.code === 'no-wrap' || error.code === 'decrypt-failed' || error.code === 'bad-payload')) {
                    throw error;
                }
                relayDegraded = true;
                logger.debug('[codex-auth] relay document unavailable; continuing with the local file', error);
            }
        }

        if (ctx && doc && dek && payload) {
            const docAuth = payload.auth;
            const localFreshness = localAuth ? codexAuthFreshness(localAuth) : -1;
            const docFreshness = codexAuthFreshness(docAuth);
            if (!localAuth || docFreshness >= localFreshness) {
                if (!localAuth
                    || localAuth.tokens?.refresh_token !== docAuth.tokens?.refresh_token
                    || localAuth.tokens?.access_token !== docAuth.tokens?.access_token) {
                    writeAuthFileAtomically(authPath, docAuth);
                    localAuth = docAuth;
                }
            } else if (localAuth && localFreshness > docFreshness) {
                // A legacy machine refreshed locally before the shared document existed (or Codex
                // refreshed on its own). Its newer credential becomes the document.
                let attempt = 0;
                let candidateAuth = localAuth;
                let candidatePayload = payloadForAuth(options.accountId, candidateAuth, payload, now);
                while (attempt < 3) {
                    attempt += 1;
                    const envelope = sealCodexAuthDocument(doc.envelope, candidatePayload, dek, nowFn());
                    const result = await writeCodexAuthDocument(ctx, fetcher, doc.version, envelope, nowFn());
                    if (result.ok) {
                        payload = candidatePayload;
                        doc = { version: result.version, envelope, proof: daemonProof(ctx, envelope) };
                        break;
                    }
                    if (!result.current) {
                        relayDegraded = true;
                        break;
                    }
                    const currentOpened = decryptCodexAuthDocument(result.current, options.accountId, ctx);
                    doc = result.current;
                    dek = currentOpened.dek;
                    payload = currentOpened.payload;
                    if (codexAuthFreshness(currentOpened.payload.auth) >= codexAuthFreshness(candidateAuth)) {
                        writeAuthFileAtomically(authPath, currentOpened.payload.auth);
                        localAuth = currentOpened.payload.auth;
                        break;
                    }
                    candidatePayload = payloadForAuth(options.accountId, candidateAuth, currentOpened.payload, now);
                }
            }
        }

        if (!localAuth) {
            if (relayDegraded) {
                throw new CodexAuthError('relay-unavailable', 'Codex login is not cached on this machine and the relay is unreachable');
            }
            throw new CodexAuthError('no-doc', 'Codex login document was not found; sign in again in the profile editor');
        }

        const expiresAt = codexAccessTokenExpiresAt(localAuth);
        const needsRefresh = expiresAt === null
            ? false
            : expiresAt - nowFn() <= refreshBeforeMs;
        if (!needsRefresh) {
            return { ok: true, accountId: options.accountId, authPath, refreshed: false, relayDegraded };
        }

        if (!ctx) {
            const remaining = expiresAt === null ? Infinity : expiresAt - nowFn();
            if (remaining > OFFLINE_FALLBACK_MIN_VALID_MS) {
                return { ok: true, accountId: options.accountId, authPath, refreshed: false, relayDegraded: true };
            }
            throw new CodexAuthError('relay-unavailable', 'Codex login needs a refresh but no relay is configured');
        }
        if (!doc || !dek || !payload) {
            const remaining = expiresAt === null ? Infinity : expiresAt - nowFn();
            if (relayDegraded && remaining > OFFLINE_FALLBACK_MIN_VALID_MS) {
                return { ok: true, accountId: options.accountId, authPath, refreshed: false, relayDegraded: true };
            }
            if (relayDegraded) {
                throw new CodexAuthError('relay-unavailable', 'Codex login needs a refresh but the relay is unreachable');
            }
            throw new CodexAuthError('no-doc', 'Codex login document was not found; sign in again in the profile editor');
        }

        const refreshToken = stringValue(localAuth.tokens?.refresh_token);
        if (!refreshToken) {
            throw new CodexAuthError('login-required', 'Codex login has no refresh token; sign in again');
        }
        const refreshId = refreshIdForToken(dek, refreshToken);
        const leaseId = randomBytes(16).toString('hex');
        let leaseAcquired = false;
        const deadline = nowFn() + leaseWaitMs;
        try {
            while (true) {
                const lease = await acquireCodexRefreshLease(ctx, fetcher, refreshId, leaseId, nowFn());
                if (lease.kind === 'granted') {
                    leaseAcquired = true;
                    break;
                }
                if (lease.kind === 'unsupported') {
                    const remaining = expiresAt === null ? Infinity : expiresAt - nowFn();
                    if (remaining > OFFLINE_FALLBACK_MIN_VALID_MS) {
                        return { ok: true, accountId: options.accountId, authPath, refreshed: false, relayDegraded: true };
                    }
                    throw new CodexAuthError('relay-upgrade-required', 'The relay does not support Codex refresh leases; update the relay');
                }
                // Another writer holds the lease. Its rotated document is the answer; wait for it.
                if (nowFn() >= deadline) {
                    throw new CodexAuthError('lease-busy', 'Another machine is refreshing the Codex login; try again shortly');
                }
                await sleep(LEASE_POLL_MS);
                const latest = await fetchCodexAuthDocument(ctx, fetcher, nowFn());
                if (latest && latest.version > doc.version) {
                    const opened = decryptCodexAuthDocument(latest, options.accountId, ctx);
                    doc = latest;
                    dek = opened.dek;
                    payload = opened.payload;
                    const latestAuth = opened.payload.auth;
                    writeAuthFileAtomically(authPath, latestAuth);
                    localAuth = latestAuth;
                    const latestExpires = codexAccessTokenExpiresAt(latestAuth);
                    if (latestExpires === null || latestExpires - nowFn() > refreshBeforeMs) {
                        return { ok: true, accountId: options.accountId, authPath, refreshed: false, relayDegraded };
                    }
                }
            }

            // We hold the lease: re-read the document once more before spending the refresh token.
            const latest = await fetchCodexAuthDocument(ctx, fetcher, nowFn());
            if (latest && latest.version > doc.version) {
                const opened = decryptCodexAuthDocument(latest, options.accountId, ctx);
                doc = latest;
                dek = opened.dek;
                payload = opened.payload;
                if (opened.payload.auth.tokens?.refresh_token !== localAuth.tokens?.refresh_token) {
                    writeAuthFileAtomically(authPath, opened.payload.auth);
                    return { ok: true, accountId: options.accountId, authPath, refreshed: false, relayDegraded };
                }
            }

            const refreshed = await (options.refreshAuth ?? refreshCodexAuth)({
                auth: localAuth,
                now: nowFn(),
                proxyUrl: proxyForOpenAI(),
            });
            const nextPayload = payloadForAuth(options.accountId, refreshed.auth, payload, nowFn());

            let written = false;
            let attempt = 0;
            while (attempt < 3 && !written) {
                attempt += 1;
                const envelope = sealCodexAuthDocument(doc.envelope, nextPayload, dek, nowFn());
                const result = await writeCodexAuthDocument(ctx, fetcher, doc.version, envelope, nowFn());
                if (result.ok) {
                    doc = { version: result.version, envelope, proof: daemonProof(ctx, envelope) };
                    payload = nextPayload;
                    written = true;
                    break;
                }
                if (!result.current) continue;
                const opened = decryptCodexAuthDocument(result.current, options.accountId, ctx);
                doc = result.current;
                dek = opened.dek;
                payload = opened.payload;
                if (opened.payload.auth.tokens?.refresh_token !== localAuth.tokens?.refresh_token) {
                    // Someone else rotated while we were exchanging; adopt their document.
                    writeAuthFileAtomically(authPath, opened.payload.auth);
                    localAuth = opened.payload.auth;
                    return { ok: true, accountId: options.accountId, authPath, refreshed: false, relayDegraded };
                }
            }
            if (!written) {
                // The refresh succeeded but the document could not be updated; still persist the
                // fresh token locally so the current turn can run, and let the next ensure retry.
                writeAuthFileAtomically(authPath, refreshed.auth);
                logger.warn('[codex-auth] refreshed token locally but could not publish the document after CAS retries');
                return { ok: true, accountId: options.accountId, authPath, refreshed: true, relayDegraded: true };
            }
            writeAuthFileAtomically(authPath, refreshed.auth);
            return { ok: true, accountId: options.accountId, authPath, refreshed: true, relayDegraded };
        } finally {
            if (leaseAcquired) {
                await releaseCodexRefreshLease(ctx, fetcher, refreshId, leaseId, nowFn());
            }
        }
    });
}
