import { createHash, createHmac } from 'node:crypto';
import nacl from 'tweetnacl';
import { describe, expect, it } from 'vitest';
import type { VaultCrypto } from './profileVault';
import {
    GROK_OAUTH_SCOPE,
    buildGrokAuthDocumentForLogin,
    decryptGrokAuthPayload,
    grokAuthClaimsFromJson,
    grokAuthDocIdOf,
    grokAuthReadMessage,
    grokAuthSigningMessage,
    type GrokAuthEnvelope,
} from './grokAuthDocument';
import {
    getProfileEnvironmentVariables,
    grokAuthReferencePlaceholder,
    isGrokAuthReferencePlaceholder,
} from './settings';

function testCrypto(): VaultCrypto {
    return {
        randomBytes: (length) => nacl.randomBytes(length),
        sha256: async (data) => new Uint8Array(createHash('sha256').update(data).digest()),
        hmacSha256: async (key, data) => new Uint8Array(createHmac('sha256', key).update(data).digest()),
        signKeyPairFromSeed: (seed) => {
            const pair = nacl.sign.keyPair.fromSeed(seed);
            return { publicKey: pair.publicKey, secretKey: pair.secretKey };
        },
        signDetached: (message, secretKey) => nacl.sign.detached(message, secretKey),
        signVerify: (message, signature, publicKey) => nacl.sign.detached.verify(message, signature, publicKey),
        boxEncrypt: (data, recipientPublicKey) => {
            const ephemeral = nacl.box.keyPair();
            const nonce = nacl.randomBytes(nacl.box.nonceLength);
            const ciphertext = nacl.box(data, nonce, recipientPublicKey, ephemeral.secretKey);
            const out = new Uint8Array(32 + 24 + ciphertext.length);
            out.set(ephemeral.publicKey, 0);
            out.set(nonce, 32);
            out.set(ciphertext, 56);
            return out;
        },
        boxDecrypt: (bundle, secretKey) => {
            const opened = nacl.box.open(bundle.slice(56), bundle.slice(32, 56), bundle.slice(0, 32), secretKey);
            return opened ? new Uint8Array(opened) : null;
        },
        secretboxEncrypt: (data, key, nonce) => nacl.secretbox(data, nonce, key),
        secretboxDecrypt: (data, nonce, key) => {
            const opened = nacl.secretbox.open(data, nonce, key);
            return opened ? new Uint8Array(opened) : null;
        },
    };
}

function fakeJwt(payload: Record<string, unknown>): string {
    const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url');
    const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
    return `${header}.${body}.sig`;
}

const authJson = JSON.stringify({
    [GROK_OAUTH_SCOPE]: {
        auth_mode: 'oidc',
        key: fakeJwt({ sub: 'user-123', email: 'grok@example.test' }),
        refresh_token: 'refresh-1',
        expires_at: '2027-01-02T14:00:00Z',
        create_time: '2027-01-02T13:00:00Z',
        oidc_issuer: 'https://auth.x.ai',
        oidc_client_id: 'b1a00492-073a-47ea-816f-4c329264a828',
        user_id: 'user-123',
        email: 'grok@example.test',
    },
    'xai::api_key': { auth_mode: 'api_key', key: 'sk-should-not-sync' },
});

describe('grokAuthClaimsFromJson', () => {
    it('reads the xAI OAuth account and keeps api key scopes out of the payload', async () => {
        const claims = grokAuthClaimsFromJson(authJson);
        expect(claims.accountId).toBe('user-123');
        expect(claims.email).toBe('grok@example.test');
        expect(claims.record?.key).toContain('.');
        expect(JSON.stringify(claims.record)).not.toContain('sk-should-not-sync');
    });

    it('falls back to the JWT subject when user_id is absent', () => {
        const claims = grokAuthClaimsFromJson(JSON.stringify({
            [GROK_OAUTH_SCOPE]: {
                auth_mode: 'oidc',
                key: fakeJwt({ sub: 'jwt-subject' }),
                refresh_token: 'refresh-1',
            },
        }));
        expect(claims.accountId).toBe('jwt-subject');
    });

    it('rejects cursor and API-key-only auth files', () => {
        expect(grokAuthClaimsFromJson(JSON.stringify({
            'cursor::session': { auth_mode: 'oidc', key: fakeJwt({ sub: 'x' }) },
        })).accountId).toBeUndefined();
        expect(grokAuthClaimsFromJson(JSON.stringify({
            'xai::api_key': { auth_mode: 'api_key', key: 'sk-x' },
        })).accountId).toBeUndefined();
        expect(grokAuthClaimsFromJson('not json').parsed).toBeNull();
    });
});

describe('Grok auth documents', () => {
    it('builds a wrapped account document and a non-secret profile reference', async () => {
        const crypto = testCrypto();
        const secret = nacl.randomBytes(32);
        const accountSign = nacl.sign.keyPair.fromSeed(secret);
        const vaultId = createHash('sha256').update(Buffer.from(accountSign.publicKey)).digest('hex');
        const accountBox = nacl.box.keyPair();
        const daemonBox = nacl.box.keyPair();
        const machineKey = nacl.randomBytes(32);
        const daemonTag = 'daemon-tag';
        const proof = Buffer.from(await crypto.hmacSha256(
            machineKey,
            new TextEncoder().encode(`happy-vault-key-v1\n${Buffer.from(daemonBox.publicKey).toString('base64')}`),
        )).toString('base64');

        const built = await buildGrokAuthDocumentForLogin({
            authJson,
            savedAt: 1234,
            vaultId,
            expectedVersion: 0,
            accountSigningSecret: secret,
            accountBoxPublicKey: accountBox.publicKey,
            machines: [{
                tag: daemonTag,
                machineKey,
                vaultPublicKey: Buffer.from(daemonBox.publicKey).toString('base64'),
                proof,
            }],
            crypto,
            now: 5000,
        });

        expect(built.document.envelope.docId).toBe(await grokAuthDocIdOf('user-123', crypto));
        expect(built.document.envelope.version).toBe(1);
        expect(built.document.envelope.wraps.map((wrap) => `${wrap.kind}:${wrap.recipient}`).sort())
            .toEqual(['account:account', `daemon:${daemonTag}`].sort());
        expect(built.reference).toMatchObject({
            accountId: 'user-123',
            savedAt: 1234,
            userId: 'user-123',
            email: 'grok@example.test',
        });
        expect(isGrokAuthReferencePlaceholder(built.reference.authJson)).toBe(true);
        expect(JSON.stringify(built.reference)).not.toContain('refresh-1');
        expect(JSON.stringify(built.reference)).not.toContain('sk-should-not-sync');

        const opened = await decryptGrokAuthPayload({
            document: built.document,
            openAccountBox: (bundle) => crypto.boxDecrypt(bundle, accountBox.secretKey),
            crypto,
        });
        expect(opened?.accountId).toBe('user-123');
        expect(opened?.record.refresh_token).toBe('refresh-1');
        expect(JSON.stringify(opened)).not.toContain('sk-should-not-sync');
    });

    it('signs envelopes independently of wrap order and uses the grok read prefix', () => {
        const envelope: GrokAuthEnvelope = {
            schema: 1,
            vaultId: 'a'.repeat(64),
            docId: 'b'.repeat(64),
            version: 2,
            keyEpoch: 'epoch',
            nonce: 'nonce',
            ciphertext: 'cipher',
            wraps: [
                { recipient: 'b-tag', kind: 'daemon', box: 'b-box' },
                { recipient: 'account', kind: 'account', box: 'account-box' },
            ],
            updatedAt: 1000,
        };
        const reordered = { ...envelope, wraps: [...envelope.wraps].reverse() };
        expect(grokAuthSigningMessage(reordered)).toBe(grokAuthSigningMessage(envelope));
        expect(grokAuthReadMessage(envelope.vaultId, envelope.docId, 7))
            .toBe(`happy-grok-auth-v1.get\n${envelope.vaultId}\n${envelope.docId}\n7`);
    });
});

describe('Grok profile environment', () => {
    it('emits only the account id for a reference and clears API keys/endpoints', () => {
        const base = {
            id: '00000000-0000-4000-8000-000000000001',
            name: 'Grok',
            compatibility: { claude: false, codex: false, cursor: false, gemini: false, grok: true },
            isBuiltIn: false,
            environmentVariables: [
                { name: 'XAI_API_KEY', value: 'sk-stale' },
                { name: 'GROK_BASE_URL', value: 'https://stale.example' },
            ],
            grokConfig: {
                auth: {
                    accountId: 'user-123',
                    savedAt: 1234,
                    userId: 'user-123',
                    authJson: grokAuthReferencePlaceholder('user-123'),
                },
            },
        } as any;
        const env = getProfileEnvironmentVariables(base);
        expect(env.GROK_AUTH_ACCOUNT_ID).toBe('user-123');
        expect(env.XAI_API_KEY).toBeUndefined();
        expect(env.GROK_BASE_URL).toBeUndefined();
        expect(env.GROK_AUTH_JSON).toBeUndefined();
    });

    it('maps an API-key profile onto the variables the CLI/Harness read', () => {
        const env = getProfileEnvironmentVariables({
            id: '00000000-0000-4000-8000-000000000002',
            name: 'Grok key',
            compatibility: { claude: false, codex: false, cursor: false, gemini: false, grok: true },
            isBuiltIn: false,
            environmentVariables: [],
            grokConfig: { apiKey: 'sk-live', baseUrl: 'https://xai.example/v1', model: 'grok-4.6' },
        } as any);
        expect(env.XAI_API_KEY).toBe('sk-live');
        expect(env.GROK_BASE_URL).toBe('https://xai.example/v1');
        expect(env.GROK_MODEL).toBe('grok-4.6');
        expect(env.GROK_AUTH_ACCOUNT_ID).toBeUndefined();
    });
});
