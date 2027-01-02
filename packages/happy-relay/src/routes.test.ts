import { afterEach, describe, expect, it } from 'bun:test';
import nacl from 'tweetnacl';
import { REGISTER_CONTEXT, startRelay, tagOfPublicKey, type RelayHandle } from './relay';
import { routesReadMessage } from './routes';

const handles: RelayHandle[] = [];
afterEach(() => {
    for (const handle of handles.splice(0)) handle.stop();
});

function startFixture(routes: Record<string, string | null> = {
    'vendor 6': 'socks5://user:pass@127.0.0.1:1080',
    'Relay Direct': null,
    'Luo Yang Anthropic': 'socks5://user:pass@127.0.0.1:1081',
}): RelayHandle {
    const handle = startRelay({ port: 0, routes });
    handles.push(handle);
    return handle;
}

function accountHeaders(account: nacl.SignKeyPair, at = Date.now()): Record<string, string> {
    const sig = nacl.sign.detached(new TextEncoder().encode(routesReadMessage(at)), account.secretKey);
    return {
        'x-happy-account-pub': Buffer.from(account.publicKey).toString('base64'),
        'x-happy-account-at': String(at),
        'x-happy-account-sig': Buffer.from(sig).toString('base64'),
    };
}

async function registerDaemon(port: number): Promise<{ pair: nacl.SignKeyPair; close: () => void }> {
    const pair = nacl.sign.keyPair();
    const ws = new WebSocket(`ws://127.0.0.1:${port}/daemon`);
    await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error('register timeout')), 5_000);
        ws.onopen = () => { /* wait for challenge */ };
        ws.onmessage = (event) => {
            const msg = JSON.parse(String(event.data)) as { t?: string; nonce?: string };
            if (msg.t === 'challenge' && typeof msg.nonce === 'string') {
                const sig = nacl.sign.detached(
                    new TextEncoder().encode(REGISTER_CONTEXT + msg.nonce),
                    pair.secretKey,
                );
                ws.send(JSON.stringify({
                    t: 'register',
                    pub: Buffer.from(pair.publicKey).toString('base64'),
                    sig: Buffer.from(sig).toString('base64'),
                }));
            } else if (msg.t === 'ok') {
                clearTimeout(timer);
                resolve();
            }
        };
        ws.onerror = () => { clearTimeout(timer); reject(new Error('ws error')); };
    });
    return { pair, close: () => ws.close() };
}

describe('GET /routes', () => {
    it('returns the relay route names to any signed-in account', async () => {
        const handle = startFixture();
        const accountA = nacl.sign.keyPair();
        const accountB = nacl.sign.keyPair();
        for (const account of [accountA, accountB]) {
            const res = await fetch(`http://127.0.0.1:${handle.port}/routes`, {
                headers: accountHeaders(account),
            });
            expect(res.status).toBe(200);
            expect(await res.json()).toEqual({
                routes: ['Luo Yang Anthropic', 'Relay Direct', 'vendor 6'],
            });
        }
    });

    it('rejects unsigned, stale and forged account proofs', async () => {
        const handle = startFixture();
        expect((await fetch(`http://127.0.0.1:${handle.port}/routes`)).status).toBe(401);

        const account = nacl.sign.keyPair();
        const staleAt = Date.now() - 120_000;
        expect((await fetch(`http://127.0.0.1:${handle.port}/routes`, {
            headers: accountHeaders(account, staleAt),
        })).status).toBe(401);

        const forged = { ...accountHeaders(account), 'x-happy-account-sig': Buffer.alloc(64).toString('base64') };
        expect((await fetch(`http://127.0.0.1:${handle.port}/routes`, { headers: forged })).status).toBe(401);
    });

    it('accepts a registered daemon proof but not an unregistered one', async () => {
        const handle = startFixture();
        const daemon = await registerDaemon(handle.port);
        try {
            const at = Date.now();
            const sig = nacl.sign.detached(new TextEncoder().encode(routesReadMessage(at)), daemon.pair.secretKey);
            const res = await fetch(`http://127.0.0.1:${handle.port}/routes`, {
                headers: {
                    'x-happy-daemon-pub': Buffer.from(daemon.pair.publicKey).toString('base64'),
                    'x-happy-daemon-at': String(at),
                    'x-happy-daemon-sig': Buffer.from(sig).toString('base64'),
                },
            });
            expect(res.status).toBe(200);
            expect(await res.json()).toEqual({
                routes: ['Luo Yang Anthropic', 'Relay Direct', 'vendor 6'],
            });
        } finally {
            daemon.close();
        }

        const stranger = nacl.sign.keyPair();
        const at = Date.now();
        const sig = nacl.sign.detached(new TextEncoder().encode(routesReadMessage(at)), stranger.secretKey);
        const denied = await fetch(`http://127.0.0.1:${handle.port}/routes`, {
            headers: {
                'x-happy-daemon-pub': Buffer.from(stranger.publicKey).toString('base64'),
                'x-happy-daemon-at': String(at),
                'x-happy-daemon-sig': Buffer.from(sig).toString('base64'),
            },
        });
        expect(denied.status).toBe(401);
        expect(tagOfPublicKey(stranger.publicKey)).toHaveLength(32);
    });
});
