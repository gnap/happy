import tweetnacl from 'tweetnacl';
import { describe, expect, it } from 'vitest';

import { decodeBase64, decryptWithDataKey } from '@/api/encryption';
import { createHappyHarnessArtifactBridge } from './artifactTools';

describe('Happy Harness artifact bridge', () => {
    it('wraps a fresh artifact key to the account and posts encrypted header/body', async () => {
        const accountKeys = tweetnacl.box.keyPair();
        let capturedUrl = '';
        let capturedInit: RequestInit | undefined;
        const fetchImpl = (async (url: any, init?: RequestInit) => {
            capturedUrl = String(url);
            capturedInit = init;
            return new Response(JSON.stringify({
                id: 'ignored-server-id',
                headerVersion: 1,
                bodyVersion: 2,
                seq: 7,
                createdAt: 111,
                updatedAt: 222,
            }), { status: 201, headers: { 'content-type': 'application/json' } });
        }) as typeof fetch;
        const bridge = createHappyHarnessArtifactBridge({
            credentials: {
                token: 'artifact-token',
                encryption: {
                    type: 'dataKey',
                    publicKey: accountKeys.publicKey,
                    machineKey: new Uint8Array(32).fill(1),
                },
            },
            serverUrl: 'https://happy.example.test/',
            sessionId: 'session-1',
            fetchImpl,
        });
        const created = await bridge.create({ title: 'Review notes', body: '# Notes\nhello' });
        expect(created).toMatchObject({ title: 'Review notes', version: 2, createdAt: 111 });
        expect(created.id).toMatch(/^[0-9a-f-]{36}$/);
        expect(capturedUrl).toBe('https://happy.example.test/v1/artifacts');
        expect(capturedInit?.method).toBe('POST');
        expect(capturedInit?.headers).toMatchObject({
            authorization: 'Bearer artifact-token',
            'content-type': 'application/json',
        });
        const request = JSON.parse(String(capturedInit?.body)) as {
            id: string;
            header: string;
            body: string;
            dataEncryptionKey: string;
        };
        expect(request.id).toBe(created.id);

        const wrapped = decodeBase64(request.dataEncryptionKey);
        expect(wrapped[0]).toBe(0);
        const bundle = wrapped.slice(1);
        const ephemeralPublicKey = bundle.slice(0, 32);
        const nonce = bundle.slice(32, 56);
        const ciphertext = bundle.slice(56);
        const dataKey = tweetnacl.box.open(ciphertext, nonce, ephemeralPublicKey, accountKeys.secretKey);
        expect(dataKey).not.toBeNull();
        expect(decryptWithDataKey(decodeBase64(request.header), dataKey!)).toEqual({
            title: 'Review notes',
            sessions: ['session-1'],
            draft: false,
        });
        expect(decryptWithDataKey(decodeBase64(request.body), dataKey!)).toEqual({
            body: '# Notes\nhello',
        });
    });

    it('refuses without a data-key account and surfaces server errors', async () => {
        const legacy = createHappyHarnessArtifactBridge({
            credentials: { token: 't', encryption: { type: 'legacy', secret: new Uint8Array(32) } },
            serverUrl: 'https://happy.example.test',
        });
        await expect(legacy.create({ body: 'x' })).rejects.toThrow('data-key');

        const accountKeys = tweetnacl.box.keyPair();
        const failing = createHappyHarnessArtifactBridge({
            credentials: {
                token: 't',
                encryption: { type: 'dataKey', publicKey: accountKeys.publicKey, machineKey: new Uint8Array(32) },
            },
            serverUrl: 'https://happy.example.test',
            fetchImpl: (async () => new Response('nope', { status: 403 })) as typeof fetch,
        });
        await expect(failing.create({ body: 'x' })).rejects.toThrow('HTTP 403: nope');
    });
});
