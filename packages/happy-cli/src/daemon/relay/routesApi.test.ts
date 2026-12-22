import nacl from 'tweetnacl';
import { describe, expect, it } from 'vitest';
import { deriveRelayIdentity } from './identity';
import { fetchRelayRoutes, relayHttpOrigin, routesReadMessage } from './routesApi';

describe('fetchRelayRoutes', () => {
    const machineKey = new Uint8Array(32).fill(7);

    it('signs the route read with the relay identity and parses the names', async () => {
        let seenUrl = '';
        let seenHeaders: Record<string, string> = {};
        const now = 1_700_000_000_000;
        const routes = await fetchRelayRoutes({
            relayUrl: 'wss://relay.example/',
            machineKey,
            now,
            fetch: (async (input: string | URL, init?: RequestInit) => {
                seenUrl = String(input);
                seenHeaders = init?.headers as Record<string, string>;
                return new Response(JSON.stringify({ routes: [' vendor 6 ', 'Luo Yang Anthropic', '', 'vendor 6'] }), {
                    status: 200,
                });
            }) as unknown as typeof fetch,
        });
        expect(routes).toEqual(['Luo Yang Anthropic', 'vendor 6']);
        expect(seenUrl).toBe('https://relay.example/routes');
        const identity = deriveRelayIdentity(machineKey);
        expect(seenHeaders['x-happy-daemon-pub']).toBe(Buffer.from(identity.publicKey).toString('base64'));
        expect(seenHeaders['x-happy-daemon-at']).toBe(String(now));
        expect(nacl.sign.detached.verify(
            new TextEncoder().encode(routesReadMessage(now)),
            Buffer.from(seenHeaders['x-happy-daemon-sig'], 'base64'),
            identity.publicKey,
        )).toBe(true);
    });

    it('rejects relay errors and malformed bodies', async () => {
        const deny = (async () => new Response('{}', { status: 401 })) as unknown as typeof fetch;
        await expect(fetchRelayRoutes({ relayUrl: 'https://relay.example', machineKey, fetch: deny }))
            .rejects.toThrow('401');

        const malformed = (async () => new Response(JSON.stringify({ routes: ['ok', 1] }), { status: 200 })) as unknown as typeof fetch;
        await expect(fetchRelayRoutes({ relayUrl: 'https://relay.example', machineKey, fetch: malformed }))
            .rejects.toThrow('malformed');
    });

    it('maps relay websocket schemes to their HTTP origin', () => {
        expect(relayHttpOrigin('wss://relay.example:8443')).toBe('https://relay.example:8443');
        expect(relayHttpOrigin('ws://relay.example')).toBe('http://relay.example');
    });
});
