import nacl from 'tweetnacl';
import { describe, expect, it } from 'vitest';
import { decodeBase64, encodeBase64 } from '@/encryption/base64';
import type { VaultCrypto } from './profileVault';
import { fetchRelayRoutes, routesReadMessage } from './relayRoutes';

const signCrypto = {
    signKeyPairFromSeed: (seed: Uint8Array) => {
        const pair = nacl.sign.keyPair.fromSeed(seed);
        return { publicKey: pair.publicKey, secretKey: pair.secretKey };
    },
    signDetached: (message: Uint8Array, secretKey: Uint8Array) => nacl.sign.detached(message, secretKey),
} as unknown as VaultCrypto;

describe('fetchRelayRoutes', () => {
    it('signs the route read with the account key and parses the names', async () => {
        const seed = nacl.randomBytes(32);
        const pair = nacl.sign.keyPair.fromSeed(seed);
        const now = 1_700_000_000_000;
        let seenUrl = '';
        let seenHeaders: Record<string, string> = {};
        const routes = await fetchRelayRoutes({
            relayUrl: 'https://relay.example/',
            accountSigningSecret: seed,
            crypto: signCrypto,
            now,
            fetch: (async (input: string, init?: RequestInit) => {
                seenUrl = input;
                seenHeaders = init?.headers as Record<string, string>;
                return new Response(JSON.stringify({ routes: [' vendor 6 ', 'Luo Yang Anthropic', '', 'vendor 6'] }), {
                    status: 200,
                });
            }) as unknown as typeof fetch,
        });
        expect(routes).toEqual(['Luo Yang Anthropic', 'vendor 6']);
        expect(seenUrl).toBe('https://relay.example/routes');
        expect(seenHeaders['x-happy-account-pub']).toBe(encodeBase64(pair.publicKey));
        expect(seenHeaders['x-happy-account-at']).toBe(String(now));
        expect(nacl.sign.detached.verify(
            new TextEncoder().encode(routesReadMessage(now)),
            decodeBase64(seenHeaders['x-happy-account-sig']),
            pair.publicKey,
        )).toBe(true);
    });

    it('rejects relay errors and malformed bodies', async () => {
        const seed = nacl.randomBytes(32);
        const deny = (async () => new Response('{}', { status: 401 })) as unknown as typeof fetch;
        await expect(fetchRelayRoutes({
            relayUrl: 'https://relay.example',
            accountSigningSecret: seed,
            crypto: signCrypto,
            fetch: deny,
        })).rejects.toThrow('401');

        const malformed = (async () => new Response(JSON.stringify({ routes: ['ok', 1] }), { status: 200 })) as unknown as typeof fetch;
        await expect(fetchRelayRoutes({
            relayUrl: 'https://relay.example',
            accountSigningSecret: seed,
            crypto: signCrypto,
            fetch: malformed,
        })).rejects.toThrow('malformed');
    });
});
