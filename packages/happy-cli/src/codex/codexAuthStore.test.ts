import { describe, expect, it } from 'vitest';
import { createCipheriv, createHash, randomBytes } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import nacl from 'tweetnacl';
import {
    codexAuthAccountDir,
    codexAuthDocIdOf,
    codexAuthFilePath,
    codexAuthFreshness,
    codexAuthSigningMessage,
    ensureFreshCodexAuth,
    type CodexAuthDotJson,
    type CodexAuthEnvelope,
    type CodexAuthPayload,
} from './codexAuthStore';
import { deriveRelayIdentity } from '@/daemon/relay/identity';
import { vaultKeyPairFromSeed } from '@/daemon/profileVault';

const accountId = 'd9131035-5b91-4baa-9bb8-de0b72e6b630';
const hours = (n: number) => n * 60 * 60 * 1000;

function b64(bytes: Uint8Array): string {
    return Buffer.from(bytes).toString('base64');
}

function fakeJwt(payload: Record<string, unknown>): string {
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    return `${header}.${body}.sig`;
}

function authFor(account: string, tokenId: string, expiresAt: number, lastRefresh: number): CodexAuthDotJson {
    const access = fakeJwt({
        exp: Math.floor(expiresAt / 1000),
        iat: Math.floor(lastRefresh / 1000),
        'https://api.openai.com/auth': { chatgpt_account_id: account },
    });
    const id = fakeJwt({
        iat: Math.floor(lastRefresh / 1000),
        exp: Math.floor(lastRefresh / 1000) + 3600,
        'https://api.openai.com/auth': { chatgpt_account_id: account, chatgpt_plan_type: 'pro' },
    });
    return {
        auth_mode: 'chatgpt',
        tokens: {
            id_token: id,
            access_token: access,
            refresh_token: `refresh-${tokenId}`,
            account_id: account,
            oauth_provenance: { issuer: 'https://auth.openai.com', client_id: 'app_EMoamEEZ73f0CkXaXp7hrann' },
        },
        last_refresh: new Date(lastRefresh).toISOString(),
    };
}

function boxEncrypt(data: Uint8Array, recipientPublicKey: Uint8Array): Uint8Array {
    const ephemeral = nacl.box.keyPair();
    const nonce = new Uint8Array(randomBytes(nacl.box.nonceLength));
    const ciphertext = nacl.box(data, nonce, recipientPublicKey, ephemeral.secretKey);
    const out = new Uint8Array(32 + 24 + ciphertext.length);
    out.set(ephemeral.publicKey, 0);
    out.set(nonce, 32);
    out.set(ciphertext, 32 + 24);
    return out;
}

function encryptPayload(payload: CodexAuthPayload, dek: Uint8Array): { nonce: string; ciphertext: string } {
    const nonce = new Uint8Array(randomBytes(nacl.secretbox.nonceLength));
    const ciphertext = nacl.secretbox(new TextEncoder().encode(JSON.stringify(payload)), nonce, dek);
    return { nonce: b64(nonce), ciphertext: b64(ciphertext) };
}

function makeEnvelope(
    vaultId: string,
    version: number,
    wraps: CodexAuthEnvelope['wraps'],
    payload: CodexAuthPayload,
    dek: Uint8Array,
): CodexAuthEnvelope {
    const sealed = encryptPayload(payload, dek);
    return {
        schema: 1,
        vaultId,
        docId: codexAuthDocIdOf(accountId),
        version,
        keyEpoch: 'epoch-1',
        nonce: sealed.nonce,
        ciphertext: sealed.ciphertext,
        wraps,
        updatedAt: Date.now(),
    };
}

type RelayFixture = {
    doc: { version: number; envelope: CodexAuthEnvelope; proof: unknown } | null;
    leases: Map<string, string>;
    refreshCalls: number;
    fetch: typeof fetch;
};

function fixture(opts: { doc?: CodexAuthEnvelope; leaseHeldOnce?: boolean } = {}): RelayFixture {
    const state: RelayFixture = {
        doc: opts.doc ? { version: opts.doc.version, envelope: opts.doc, proof: { kind: 'daemon', tag: 'x', publicKey: 'x', signature: 'x' } } : null,
        leases: new Map(),
        refreshCalls: 0,
        fetch: null as unknown as typeof fetch,
    };
    let heldOnce = false;
    state.fetch = (async (input: any, init?: RequestInit) => {
        const url = new URL(String(input));
        const body = init?.body ? JSON.parse(String(init.body)) : null;
        if (url.pathname.endsWith('/oauth/refresh/lease')) {
            if (opts.leaseHeldOnce && !heldOnce) {
                heldOnce = true;
                state.leases.set(body.refreshId, 'other-lease-id');
                return new Response(JSON.stringify({ error: 'lease-held' }), { status: 409 });
            }
            const current = state.leases.get(body.refreshId);
            if (current && current !== body.leaseId) {
                return new Response(JSON.stringify({ error: 'lease-held' }), { status: 409 });
            }
            state.leases.set(body.refreshId, body.leaseId);
            return new Response(JSON.stringify({ leaseId: body.leaseId, expiresAt: Date.now() + 30000 }), { status: 200 });
        }
        if (url.pathname.endsWith('/oauth/refresh/release')) {
            state.leases.delete(body.refreshId);
            return new Response(JSON.stringify({ released: true }), { status: 200 });
        }
        if (url.pathname.includes('/account-auth/codex/')) {
            if (!init?.method || init.method === 'GET') {
                if (!state.doc) return new Response(JSON.stringify({ error: 'no-doc' }), { status: 404 });
                return new Response(JSON.stringify(state.doc), { status: 200 });
            }
            if (init.method === 'PUT') {
                if (!state.doc) {
                    if (body.expectedVersion !== 0) return new Response(JSON.stringify({ error: 'version-mismatch', version: 0 }), { status: 409 });
                } else if (body.expectedVersion !== state.doc.version) {
                    return new Response(JSON.stringify({
                        error: 'version-mismatch',
                        version: state.doc.version,
                        envelope: state.doc.envelope,
                        proof: state.doc.proof,
                    }), { status: 409 });
                }
                state.doc = { version: body.envelope.version, envelope: body.envelope, proof: body.proof };
                return new Response(JSON.stringify({ version: body.envelope.version }), { status: 200 });
            }
        }
        return new Response(JSON.stringify({ error: 'not-found' }), { status: 404 });
    }) as typeof fetch;
    return state;
}

function setup(opts: { doc?: CodexAuthEnvelope; leaseHeldOnce?: boolean } = {}) {
    const root = mkdtempSync(join(tmpdir(), 'happy-codex-store-'));
    const seed = new Uint8Array(randomBytes(32));
    writeFileSync(join(root, 'vault-key'), Buffer.from(seed).toString('base64'), { mode: 0o600 });
    const keyPair = vaultKeyPairFromSeed(seed);
    const account = nacl.sign.keyPair();
    const vaultId = createHash('sha256').update(account.publicKey).digest('hex');
    const machineKey = new Uint8Array(randomBytes(32));
    const relayIdentity = deriveRelayIdentity(machineKey);
    const dek = new Uint8Array(randomBytes(32));
    return {
        root,
        keyPair,
        vaultId,
        machineKey,
        relayIdentity,
        dek,
        accountSigningPublicKey: new Uint8Array(account.publicKey),
        makeDoc(version: number, auth: CodexAuthDotJson): CodexAuthEnvelope {
            const payload: CodexAuthPayload = {
                schema: 1,
                accountId,
                auth,
                savedAt: Date.now(),
                planType: 'pro',
            };
            const wraps = [
                { recipient: 'account', kind: 'account' as const, box: b64(boxEncrypt(dek, new Uint8Array(32).fill(7))) },
                { recipient: relayIdentity.tag, kind: 'daemon' as const, box: b64(boxEncrypt(dek, keyPair.publicKey)) },
            ];
            return makeEnvelope(vaultId, version, wraps, payload, dek);
        },
        relay: fixture(opts),
    };
}

describe('ensureFreshCodexAuth', () => {
    it('adopts a fresh document into the local canonical auth file without refreshing', async () => {
        const now = Date.now();
        const auth = authFor(accountId, 'doc-1', now + hours(72), now - hours(1));
        const ctx = setup();
        const doc = ctx.makeDoc(1, auth);
        ctx.relay.doc = { version: 1, envelope: doc, proof: { kind: 'daemon', tag: ctx.relayIdentity.tag, publicKey: b64(ctx.relayIdentity.publicKey), signature: 'sig' } };
        const refreshAuth = async () => { ctx.relay.refreshCalls += 1; throw new Error('should not refresh'); };

        const result = await ensureFreshCodexAuth({
            accountId,
            happyHomeDir: ctx.root,
            relayUrl: 'https://relay.test',
            machineKey: ctx.machineKey,
            accountSigningPublicKey: ctx.accountSigningPublicKey,
            fetcher: ctx.relay.fetch,
            now: () => now,
            refreshAuth,
        });

        expect(result.ok).toBe(true);
        expect(result.refreshed).toBe(false);
        expect(ctx.relay.refreshCalls).toBe(0);
        const local = JSON.parse(readFileSync(codexAuthFilePath(ctx.root, accountId), 'utf8')) as CodexAuthDotJson;
        expect(local.tokens?.refresh_token).toBe('refresh-doc-1');
    });

    it('refreshes under the lease, updates the document with CAS, and writes the new local auth', async () => {
        const now = Date.now();
        const oldAuth = authFor(accountId, 'old', now + hours(2), now - hours(10));
        const newAuth = authFor(accountId, 'new', now + hours(240), now);
        const ctx = setup();
        ctx.relay.doc = { version: 1, envelope: ctx.makeDoc(1, oldAuth), proof: { kind: 'daemon', tag: ctx.relayIdentity.tag, publicKey: b64(ctx.relayIdentity.publicKey), signature: 'sig' } };
        mkdirSync(codexAuthAccountDir(ctx.root, accountId), { recursive: true });
        writeFileSync(codexAuthFilePath(ctx.root, accountId), JSON.stringify(oldAuth), { mode: 0o600 });

        const result = await ensureFreshCodexAuth({
            accountId,
            happyHomeDir: ctx.root,
            relayUrl: 'https://relay.test',
            machineKey: ctx.machineKey,
            accountSigningPublicKey: ctx.accountSigningPublicKey,
            fetcher: ctx.relay.fetch,
            now: () => now,
            refreshAuth: async () => {
                ctx.relay.refreshCalls += 1;
                return { auth: newAuth, response: { access_token: newAuth.tokens?.access_token } };
            },
        });

        expect(result.refreshed).toBe(true);
        expect(ctx.relay.refreshCalls).toBe(1);
        expect(ctx.relay.doc?.version).toBe(2);
        expect(ctx.relay.leases.size).toBe(0);
        const local = JSON.parse(readFileSync(codexAuthFilePath(ctx.root, accountId), 'utf8')) as CodexAuthDotJson;
        expect(local.tokens?.refresh_token).toBe('refresh-new');
    });

    it('publishes a locally newer legacy auth over an older document', async () => {
        const now = Date.now();
        const docAuth = authFor(accountId, 'doc-old', now + hours(100), now - hours(48));
        const localAuth = authFor(accountId, 'local-new', now + hours(200), now - hours(1));
        const ctx = setup();
        ctx.relay.doc = { version: 1, envelope: ctx.makeDoc(1, docAuth), proof: { kind: 'daemon', tag: ctx.relayIdentity.tag, publicKey: b64(ctx.relayIdentity.publicKey), signature: 'sig' } };
        mkdirSync(codexAuthAccountDir(ctx.root, accountId), { recursive: true });
        writeFileSync(codexAuthFilePath(ctx.root, accountId), JSON.stringify(localAuth), { mode: 0o600 });

        const result = await ensureFreshCodexAuth({
            accountId,
            happyHomeDir: ctx.root,
            relayUrl: 'https://relay.test',
            machineKey: ctx.machineKey,
            accountSigningPublicKey: ctx.accountSigningPublicKey,
            fetcher: ctx.relay.fetch,
            now: () => now,
            refreshAuth: async () => { throw new Error('should not refresh'); },
        });
        expect(result.refreshed).toBe(false);
        expect(ctx.relay.doc?.version).toBe(2);
        expect(codexAuthFreshness(localAuth)).toBeGreaterThan(codexAuthFreshness(docAuth));
    });

    it('waits while another machine holds the lease and adopts the document it publishes', async () => {
        const now = Date.now();
        const oldAuth = authFor(accountId, 'old', now + hours(2), now - hours(10));
        const newAuth = authFor(accountId, 'other', now + hours(240), now);
        const ctx = setup({ leaseHeldOnce: true });
        const firstEnv = ctx.makeDoc(1, oldAuth);
        const nextEnv = ctx.makeDoc(2, newAuth);
        ctx.relay.doc = { version: 1, envelope: firstEnv, proof: { kind: 'daemon', tag: ctx.relayIdentity.tag, publicKey: b64(ctx.relayIdentity.publicKey), signature: 'sig' } };
        mkdirSync(codexAuthAccountDir(ctx.root, accountId), { recursive: true });
        writeFileSync(codexAuthFilePath(ctx.root, accountId), JSON.stringify(oldAuth), { mode: 0o600 });

        const baseFetch = ctx.relay.fetch;
        let leaseRejected = false;
        ctx.relay.fetch = (async (input: any, init?: RequestInit) => {
            const url = new URL(String(input));
            const response = await baseFetch(input, init);
            if (url.pathname.endsWith('/oauth/refresh/lease') && response.status === 409) {
                leaseRejected = true;
                return response;
            }
            if (leaseRejected && (!init?.method || init.method === 'GET') && url.pathname.includes('/account-auth/codex/')) {
                ctx.relay.doc = { version: 2, envelope: nextEnv, proof: { kind: 'daemon', tag: 'other', publicKey: 'x', signature: 'sig' } };
                return baseFetch(input, init);
            }
            return response;
        }) as typeof fetch;

        const result = await ensureFreshCodexAuth({
            accountId,
            happyHomeDir: ctx.root,
            relayUrl: 'https://relay.test',
            machineKey: ctx.machineKey,
            accountSigningPublicKey: ctx.accountSigningPublicKey,
            fetcher: ctx.relay.fetch,
            now: () => now,
            refreshAuth: async () => { ctx.relay.refreshCalls += 1; throw new Error('should not refresh'); },
        });
        expect(result.ok).toBe(true);
        expect(ctx.relay.refreshCalls).toBe(0);
        const local = JSON.parse(readFileSync(codexAuthFilePath(ctx.root, accountId), 'utf8')) as CodexAuthDotJson;
        expect(local.tokens?.refresh_token).toBe('refresh-other');
    });
});
