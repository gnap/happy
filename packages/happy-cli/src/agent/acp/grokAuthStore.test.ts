import { describe, expect, it } from 'vitest';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { mkdtempSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import nacl from 'tweetnacl';
import {
    GROK_OAUTH_SCOPE,
    grokAuthClaimsFromJson,
    grokAuthFilePath,
    grokAuthReferencePlaceholder,
    readGrokAuthRecordFile,
    readProfileGrokAuthAccountId,
    writeGrokAuthRecordFile,
    type GrokAuthRecord,
} from './profileGrokAuth';
import {
    ensureFreshGrokAuth,
    grokAuthDocIdOf,
    materializeGrokAuthForSession,
    refreshGrokAuth,
    syncGrokAuthDocumentFromRecord,
    type GrokAuthEnvelope,
    type GrokAuthPayload,
} from './grokAuthStore';
import { deriveRelayIdentity } from '@/daemon/relay/identity';
import { vaultKeyPairFromSeed } from '@/daemon/profileVault';

const accountId = 'user-123';
const now = Date.parse('2027-01-02T12:00:00Z');

function fakeJwt(payload: Record<string, unknown>): string {
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    return `${header}.${body}.sig`;
}

function record(overrides: Partial<GrokAuthRecord> = {}): GrokAuthRecord {
    return {
        auth_mode: 'oidc',
        key: fakeJwt({ sub: accountId, email: 'grok@example.test' }),
        refresh_token: 'refresh-1',
        expires_at: new Date(now + 60 * 60 * 1000).toISOString(),
        create_time: new Date(now).toISOString(),
        oidc_issuer: 'https://auth.x.ai',
        oidc_client_id: 'b1a00492-073a-47ea-816f-4c329264a828',
        user_id: accountId,
        email: 'grok@example.test',
        principal_type: 'team',
        principal_id: 'team-1',
        ...overrides,
    };
}

function authJson(rec: GrokAuthRecord = record()): string {
    return JSON.stringify({
        [GROK_OAUTH_SCOPE]: rec,
        'xai::api_key': { auth_mode: 'api_key', key: 'sk-not-synced' },
    });
}

function b64(bytes: Uint8Array): string {
    return Buffer.from(bytes).toString('base64');
}

function boxEncrypt(data: Uint8Array, recipientPublicKey: Uint8Array): Uint8Array {
    const ephemeral = nacl.box.keyPair();
    const nonce = new Uint8Array(randomBytes(nacl.box.nonceLength));
    const ciphertext = nacl.box(data, nonce, recipientPublicKey, ephemeral.secretKey);
    const out = new Uint8Array(32 + 24 + ciphertext.length);
    out.set(ephemeral.publicKey, 0);
    out.set(nonce, 32);
    out.set(ciphertext, 56);
    return out;
}

function makeEnvelope(vaultId: string, version: number, rec: GrokAuthRecord, dek: Uint8Array, daemonTag: string, daemonPublic: Uint8Array): GrokAuthEnvelope {
    const payload: GrokAuthPayload = {
        schema: 1,
        accountId,
        record: rec,
        savedAt: Date.now(),
        email: 'grok@example.test',
    };
    const nonce = new Uint8Array(randomBytes(nacl.secretbox.nonceLength));
    const ciphertext = nacl.secretbox(new TextEncoder().encode(JSON.stringify(payload)), nonce, dek);
    return {
        schema: 1,
        vaultId,
        docId: grokAuthDocIdOf(accountId),
        version,
        keyEpoch: 'epoch-1',
        nonce: b64(nonce),
        ciphertext: b64(ciphertext),
        wraps: [
            { recipient: daemonTag, kind: 'daemon', box: b64(boxEncrypt(dek, daemonPublic)) },
            { recipient: 'account', kind: 'account', box: b64(new Uint8Array(80)) },
        ],
        updatedAt: Date.now(),
    };
}

describe('profileGrokAuth', () => {
    it('parses only the xAI OAuth scope and derives a stable account id', () => {
        const claims = grokAuthClaimsFromJson(authJson());
        expect(claims.accountId).toBe(accountId);
        expect(claims.email).toBe('grok@example.test');
        expect(JSON.stringify(claims.record)).not.toContain('sk-not-synced');
        expect(grokAuthClaimsFromJson(JSON.stringify({
            'cursor::session': { auth_mode: 'oidc', key: fakeJwt({ sub: 'cursor-user' }) },
        })).accountId).toBeUndefined();
    });

    it('reads account ids from references and decodes legacy placeholder base64', () => {
        const placeholder = Buffer.from(grokAuthReferencePlaceholder(accountId), 'utf8').toString('base64');
        expect(readProfileGrokAuthAccountId({ GROK_AUTH_ACCOUNT_ID: ` ${accountId} ` })).toBe(accountId);
        expect(readProfileGrokAuthAccountId({ GROK_AUTH_JSON: placeholder })).toBe(accountId);
    });

    it('writes and reads the OAuth scope while preserving unrelated scopes', () => {
        const root = mkdtempSync(join(tmpdir(), 'happy-grok-profile-'));
        const path = grokAuthFilePath(root, accountId);
        writeGrokAuthRecordFile(path, record());
        expect(readGrokAuthRecordFile(path)?.refresh_token).toBe('refresh-1');
        expect(statSync(path).mode & 0o777).toBe(0o600);
        expect(readFileSync(path, 'utf8')).toContain(GROK_OAUTH_SCOPE);
    });
});

describe('refreshGrokAuth', () => {
    it('sends one form refresh with client/principal fields and rotates the token', async () => {
        let seenBody = '';
        const server = createServer((req, res) => {
            if (req.url === '/.well-known/openid-configuration') {
                res.writeHead(200, { 'content-type': 'application/json' });
                res.end(JSON.stringify({ token_endpoint: `http://127.0.0.1:${(server.address() as any).port}/oauth2/token` }));
                return;
            }
            if (req.url === '/oauth2/token' && req.method === 'POST') {
                const chunks: Buffer[] = [];
                req.on('data', (chunk) => chunks.push(chunk));
                req.on('end', () => {
                    seenBody = Buffer.concat(chunks).toString('utf8');
                    res.writeHead(200, { 'content-type': 'application/json' });
                    res.end(JSON.stringify({
                        access_token: fakeJwt({ sub: accountId }),
                        refresh_token: 'refresh-2',
                        expires_in: 7200,
                    }));
                });
                return;
            }
            res.writeHead(404);
            res.end();
        });
        await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
        try {
            const port = (server.address() as any).port;
            const result = await refreshGrokAuth({
                record: record({ oidc_issuer: `http://127.0.0.1:${port}`, oidc_client_id: 'client-1' }),
                now,
                proxyUrl: null,
            });
            const form = new URLSearchParams(seenBody);
            expect(form.get('grant_type')).toBe('refresh_token');
            expect(form.get('refresh_token')).toBe('refresh-1');
            expect(form.get('client_id')).toBe('client-1');
            expect(form.get('principal_type')).toBe('team');
            expect(form.get('principal_id')).toBe('team-1');
            expect(result.record.refresh_token).toBe('refresh-2');
            expect(result.record.expires_at).toBe(new Date(now + 7200 * 1000).toISOString());
            expect(result.record.user_id).toBe(accountId);
        } finally {
            await new Promise<void>((resolve) => server.close(() => resolve()));
        }
    });
});

describe('grokAuthStore', () => {
    it('uses a fresh local cache offline and fails closed when an expired login cannot refresh', async () => {
        const root = mkdtempSync(join(tmpdir(), 'happy-grok-store-offline-'));
        writeGrokAuthRecordFile(grokAuthFilePath(root, accountId), record());
        const fresh = await ensureFreshGrokAuth({ accountId, happyHomeDir: root, now: () => now });
        expect(fresh.refreshed).toBe(false);
        expect(fresh.relayDegraded).toBe(true);

        writeGrokAuthRecordFile(grokAuthFilePath(root, accountId), record({
            expires_at: new Date(now + 20 * 60 * 1000).toISOString(),
        }));
        const stillValid = await ensureFreshGrokAuth({
            accountId,
            happyHomeDir: root,
            now: () => now,
            refreshBeforeMs: 30 * 60 * 1000,
        });
        expect(stillValid.refreshed).toBe(false);
        expect(stillValid.relayDegraded).toBe(true);

        writeGrokAuthRecordFile(grokAuthFilePath(root, accountId), record({
            expires_at: new Date(now - 60 * 1000).toISOString(),
        }));
        await expect(ensureFreshGrokAuth({ accountId, happyHomeDir: root, now: () => now }))
            .rejects.toMatchObject({ code: 'relay-unavailable' });
    });

    it('refreshes under a relay lease, writes the document with CAS, and updates the local cache', async () => {
        const root = mkdtempSync(join(tmpdir(), 'happy-grok-store-relay-'));
        const seed = new Uint8Array(randomBytes(32));
        writeFileSync(join(root, 'vault-key'), Buffer.from(seed).toString('base64'), { mode: 0o600 });
        const keyPair = vaultKeyPairFromSeed(seed);
        const account = nacl.sign.keyPair();
        const vaultId = createHash('sha256').update(account.publicKey).digest('hex');
        const machineKey = new Uint8Array(randomBytes(32));
        const relayIdentity = deriveRelayIdentity(machineKey);
        const dek = new Uint8Array(randomBytes(32));
        const expired = record({ expires_at: new Date(now - 60 * 1000).toISOString() });
        let doc = {
            version: 1,
            envelope: makeEnvelope(vaultId, 1, expired, dek, relayIdentity.tag, keyPair.publicKey),
            proof: { kind: 'daemon', tag: 'x', publicKey: 'x', signature: 'x' },
        };
        const leases = new Map<string, string>();
        const fetchImpl = (async (input: any, init?: RequestInit) => {
            const url = new URL(String(input));
            const body = init?.body ? JSON.parse(String(init.body)) : null;
            if (url.pathname.endsWith('/oauth/refresh/lease')) {
                const current = leases.get(body.refreshId);
                if (current && current !== body.leaseId) return new Response('{}', { status: 409 });
                leases.set(body.refreshId, body.leaseId);
                return new Response(JSON.stringify({ leaseId: body.leaseId, expiresAt: now + 30_000 }), { status: 200 });
            }
            if (url.pathname.endsWith('/oauth/refresh/release')) {
                leases.delete(body.refreshId);
                return new Response(JSON.stringify({ released: true }), { status: 200 });
            }
            if (url.pathname.includes('/account-auth/grok/')) {
                if (!init?.method || init.method === 'GET') {
                    return new Response(JSON.stringify(doc), { status: 200 });
                }
                if (init.method === 'PUT') {
                    if (body.expectedVersion !== doc.version) {
                        return new Response(JSON.stringify({ error: 'version-mismatch', version: doc.version }), { status: 409 });
                    }
                    doc = { version: body.envelope.version, envelope: body.envelope, proof: body.proof };
                    return new Response(JSON.stringify({ version: doc.version }), { status: 200 });
                }
            }
            return new Response('{}', { status: 404 });
        }) as typeof fetch;

        let refreshed = 0;
        const result = await ensureFreshGrokAuth({
            accountId,
            happyHomeDir: root,
            relayUrl: 'https://relay.test',
            machineKey,
            accountSigningPublicKey: new Uint8Array(account.publicKey),
            fetcher: fetchImpl,
            now: () => now,
            refreshAuth: async ({ record }) => {
                refreshed += 1;
                return {
                    record: {
                        ...record,
                        key: fakeJwt({ sub: accountId }),
                        refresh_token: 'refresh-2',
                        expires_at: new Date(now + 60 * 60 * 1000).toISOString(),
                        create_time: new Date(now).toISOString(),
                    },
                    response: {},
                };
            },
        });
        expect(refreshed).toBe(1);
        expect(result.refreshed).toBe(true);
        expect(doc.version).toBe(2);
        expect((doc.envelope as any).ciphertext).not.toContain('refresh-2');
        expect(leases.size).toBe(0);
        expect(readGrokAuthRecordFile(grokAuthFilePath(root, accountId))?.refresh_token).toBe('refresh-2');
    });

    it('materialises a session GROK_HOME and syncs a refreshed session token back locally', async () => {
        const root = mkdtempSync(join(tmpdir(), 'happy-grok-session-'));
        const materialized = materializeGrokAuthForSession({
            accountId,
            happyHomeDir: root,
            sessionKey: 'session-1',
            record: record(),
        });
        expect(materialized.authPath).toBe(join(root, 'grok', 'session-1', 'auth.json'));
        expect(readGrokAuthRecordFile(materialized.authPath)?.refresh_token).toBe('refresh-1');
        const newer = record({
            refresh_token: 'refresh-session-2',
            expires_at: new Date(now + 2 * 60 * 60 * 1000).toISOString(),
        });
        writeGrokAuthRecordFile(materialized.authPath, newer);
        materialized.stop();
        await new Promise((resolve) => setTimeout(resolve, 100));
        expect(readGrokAuthRecordFile(grokAuthFilePath(root, accountId))?.refresh_token).toBe('refresh-session-2');
    });

    it('syncs a local-only record into the canonical account file', async () => {
        const root = mkdtempSync(join(tmpdir(), 'happy-grok-sync-'));
        const result = await syncGrokAuthDocumentFromRecord({
            accountId,
            record: record(),
            happyHomeDir: root,
            now: () => now,
        });
        expect(result.status).toBe('local-only');
        expect(readGrokAuthRecordFile(grokAuthFilePath(root, accountId))?.refresh_token).toBe('refresh-1');
    });
});
