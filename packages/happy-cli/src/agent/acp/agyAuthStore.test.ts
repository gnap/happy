import { randomBytes } from 'node:crypto';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import nacl from 'tweetnacl';
import { describe, expect, it } from 'vitest';
import { deriveRelayIdentity } from '@/daemon/relay/identity';
import { loadOrCreateVaultKeyPair, vaultIdOf } from '@/daemon/profileVault';
import {
    agyAuthAccountDir,
    agyAuthDocIdOf,
    agyAuthFilePath,
    ensureFreshAgyAuth,
    materializeAgyAuthForSession,
    type AgyAuthDocument,
    type AgyAuthEnvelope,
    type AgyAuthPayload,
    syncAgyAuthDocumentFromToken,
} from './agyAuthStore';
import { profileAgyGeminiDir, readProfileAgyAuthAccountId, readAgyAuthTokenFile, writeAgyAuthTokenFile } from './profileAgyAuth';

const accountId = 'me@example.com';

function tokenJson(access: string, expiry: string, email = 'me@example.com'): string {
    return JSON.stringify({
        token: {
            access_token: access,
            token_type: 'Bearer',
            refresh_token: `refresh-${access}`,
            expiry,
        },
        auth_method: 'consumer',
        unified: true,
        id_token_email: email,
        tier_display_name: 'Pro',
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

function sealedDoc(options: {
    vaultId: string;
    tag: string;
    vaultPublicKey: Uint8Array;
    payload: AgyAuthPayload;
    version: number;
}): AgyAuthDocument {
    const dek = new Uint8Array(randomBytes(32));
    const nonce = new Uint8Array(randomBytes(nacl.secretbox.nonceLength));
    const ciphertext = nacl.secretbox(new TextEncoder().encode(JSON.stringify(options.payload)), nonce, dek);
    const envelope: AgyAuthEnvelope = {
        schema: 1,
        vaultId: options.vaultId,
        docId: agyAuthDocIdOf(accountId),
        version: options.version,
        keyEpoch: 'epoch-1',
        nonce: b64(nonce),
        ciphertext: b64(ciphertext),
        wraps: [
            { recipient: 'account', kind: 'account', box: b64(boxEncrypt(dek, nacl.box.keyPair().publicKey)) },
            { recipient: options.tag, kind: 'daemon', box: b64(boxEncrypt(dek, options.vaultPublicKey)) },
        ],
        updatedAt: 1_000,
    };
    return {
        version: options.version,
        envelope,
        proof: { kind: 'daemon', tag: options.tag, publicKey: 'p', signature: 's' },
    };
}

function fixture(root: string) {
    const machineKey = new Uint8Array(randomBytes(32));
    const accountSign = nacl.sign.keyPair();
    const vaultId = vaultIdOf(accountSign.publicKey);
    const keyPair = loadOrCreateVaultKeyPair(root);
    const relay = deriveRelayIdentity(machineKey);
    const state: { doc: AgyAuthDocument | null } = { doc: null };
    const fetch = (async (input: any, init?: RequestInit): Promise<Response> => {
        const url = new URL(String(input));
        if (!url.pathname.includes('/account-auth/agy/')) return new Response(null, { status: 404 });
        if (!init?.method || init.method === 'GET') {
            if (!state.doc) return new Response(JSON.stringify({ error: 'no-doc' }), { status: 404 });
            return new Response(JSON.stringify(state.doc), { status: 200 });
        }
        const body = JSON.parse(String(init.body)) as {
            expectedVersion: number;
            envelope: AgyAuthEnvelope;
            proof: AgyAuthDocument['proof'];
        };
        const current = state.doc?.version ?? 0;
        if (body.expectedVersion !== current) {
            return new Response(JSON.stringify({ error: 'version-mismatch', version: current }), { status: 409 });
        }
        state.doc = { version: body.envelope.version, envelope: body.envelope, proof: body.proof };
        return new Response(JSON.stringify({ version: body.envelope.version }), { status: 200 });
    }) as unknown as typeof globalThis.fetch;
    return {
        machineKey,
        accountSigningPublicKey: accountSign.publicKey,
        vaultId,
        keyPair,
        relay,
        state,
        fetch,
        options: {
            happyHomeDir: root,
            relayUrl: 'https://relay.test',
            machineKey,
            accountSigningPublicKey: accountSign.publicKey,
            fetcher: fetch,
            now: () => 10_000,
        },
    };
}

describe('Agy auth store', () => {
    it('separates account ids and accepts explicit and placeholder profile references', () => {
        expect(readProfileAgyAuthAccountId({ AGY_AUTH_ACCOUNT_ID: ' Me@Example.com ' })).toBe('me@example.com');
        const placeholder = JSON.stringify({ happyAgyAuthReference: { accountId: 'Me@Example.com' } });
        expect(readProfileAgyAuthAccountId({
            AGY_AUTH_JSON: Buffer.from(placeholder).toString('base64'),
        })).toBe('me@example.com');
        expect(readProfileAgyAuthAccountId({
            AGY_AUTH_JSON: Buffer.from(tokenJson('a', '2026-12-22T14:00:00Z')).toString('base64'),
        })).toBeUndefined();
        expect(agyAuthDocIdOf('Me@Example.com')).toBe(agyAuthDocIdOf('me@example.com'));
    });

    it('materialises the relay document into the canonical local file', async () => {
        const root = mkdtempSync(join(tmpdir(), 'happy-agy-store-'));
        const ctx = fixture(root);
        const remoteToken = tokenJson('remote', '2026-12-23T10:00:00Z');
        ctx.state.doc = sealedDoc({
            vaultId: ctx.vaultId,
            tag: ctx.relay.tag,
            vaultPublicKey: ctx.keyPair.publicKey,
            version: 1,
            payload: {
                schema: 1,
                accountId,
                tokenJson: remoteToken,
                savedAt: 1_000,
                email: accountId,
                tier: 'Pro',
            },
        });

        const result = await ensureFreshAgyAuth({ accountId, ...ctx.options });
        expect(result.ok).toBe(true);
        expect(result.tokenJson).toBe(remoteToken);
        expect(readFileSync(agyAuthFilePath(root, accountId), 'utf8')).toBe(remoteToken);
    });

    it('publishes a newer local token back to the document', async () => {
        const root = mkdtempSync(join(tmpdir(), 'happy-agy-store-'));
        const ctx = fixture(root);
        const oldToken = tokenJson('old', '2026-12-22T10:00:00Z');
        const newToken = tokenJson('new', '2026-12-23T10:00:00Z');
        ctx.state.doc = sealedDoc({
            vaultId: ctx.vaultId,
            tag: ctx.relay.tag,
            vaultPublicKey: ctx.keyPair.publicKey,
            version: 1,
            payload: { schema: 1, accountId, tokenJson: oldToken, savedAt: 1_000 },
        });
        mkdirSync(agyAuthAccountDir(root, accountId), { recursive: true });
        writeFileSync(agyAuthFilePath(root, accountId), newToken);

        const result = await ensureFreshAgyAuth({ accountId, ...ctx.options });
        expect(result.tokenJson).toBe(newToken);
        expect(ctx.state.doc?.version).toBe(2);
        expect(readFileSync(agyAuthFilePath(root, accountId), 'utf8')).toBe(newToken);
    });

    it('syncs a token refreshed by Agy back to the relay document', async () => {
        const root = mkdtempSync(join(tmpdir(), 'happy-agy-store-'));
        const ctx = fixture(root);
        const oldToken = tokenJson('old', '2026-12-22T10:00:00Z');
        const refreshed = tokenJson('refreshed', '2026-12-24T10:00:00Z');
        ctx.state.doc = sealedDoc({
            vaultId: ctx.vaultId,
            tag: ctx.relay.tag,
            vaultPublicKey: ctx.keyPair.publicKey,
            version: 1,
            payload: { schema: 1, accountId, tokenJson: oldToken, savedAt: 1_000 },
        });

        const result = await syncAgyAuthDocumentFromToken({
            accountId,
            tokenJson: refreshed,
            ...ctx.options,
        });
        expect(result).toBe('updated');
        expect(ctx.state.doc?.version).toBe(2);
        expect(readFileSync(agyAuthFilePath(root, accountId), 'utf8')).toBe(refreshed);
    });

    it('uses the cached local token when the relay is unavailable', async () => {
        const root = mkdtempSync(join(tmpdir(), 'happy-agy-store-'));
        const localToken = tokenJson('local', '2026-12-23T10:00:00Z');
        mkdirSync(agyAuthAccountDir(root, accountId), { recursive: true });
        writeFileSync(agyAuthFilePath(root, accountId), localToken);

        const result = await ensureFreshAgyAuth({
            accountId,
            happyHomeDir: root,
            relayUrl: null,
        });
        expect(result.tokenJson).toBe(localToken);
        expect(result.relayDegraded).toBe(true);
    });

    it('does not overwrite a newer token Agy refreshed in the session dir', () => {
        const root = mkdtempSync(join(tmpdir(), 'happy-agy-store-'));
        const dir = profileAgyGeminiDir(root, 'session-1');
        const refreshed = tokenJson('refreshed', '2026-12-25T10:00:00Z');
        writeAgyAuthTokenFile(dir, refreshed);
        const older = tokenJson('older', '2026-12-22T10:00:00Z');
        const materialized = materializeAgyAuthForSession({
            happyHomeDir: root,
            sessionKey: 'session-1',
            accountId,
            tokenJson: older,
            relayUrl: null,
        });
        materialized.stop();
        expect(materialized.geminiDir).toBe(dir);
        expect(readAgyAuthTokenFile(dir)).toBe(refreshed);
    });
});
