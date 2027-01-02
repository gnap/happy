import { afterEach, describe, expect, it } from 'bun:test';
import nacl from 'tweetnacl';
import { startRelay, type RelayHandle } from './relay';
import {
    RefreshLeaseStore,
    refreshLeaseAcquireMessage,
    refreshLeaseReleaseMessage,
    type RefreshLeaseProvider,
} from './refreshLease';
import { vaultIdOf } from './vault';

const handles: RelayHandle[] = [];
afterEach(() => {
    for (const handle of handles.splice(0)) handle.stop();
});

function relay(ttlMs?: number): RelayHandle {
    const handle = startRelay({ port: 0, ...(ttlMs !== undefined ? { refreshLeaseTtlMs: ttlMs } : {}) });
    handles.push(handle);
    return handle;
}

function headers(
    account: nacl.SignKeyPair,
    message: string,
    at = Date.now(),
): Record<string, string> {
    const signature = nacl.sign.detached(new TextEncoder().encode(message), account.secretKey);
    return {
        'content-type': 'application/json',
        'x-happy-account-pub': Buffer.from(account.publicKey).toString('base64'),
        'x-happy-account-at': String(at),
        'x-happy-account-sig': Buffer.from(signature).toString('base64'),
    };
}

function acquireMessage(vaultId: string, provider: RefreshLeaseProvider, refreshId: string, leaseId: string, at: number): string {
    return refreshLeaseAcquireMessage({ vaultId, provider, refreshId, leaseId, at });
}

describe('refresh lease store', () => {
    it('grants one holder per refresh id and releases only that holder', () => {
        const store = new RefreshLeaseStore(50);
        const base = { vaultId: 'v', provider: 'github' as const, refreshId: 'refresh-1234567890' };
        const first = store.acquire({ ...base, leaseId: 'lease-aaaaaaaaaaaa' }, 1000);
        expect(first.granted).toBe(true);
        expect(first.expiresAt).toBe(1050);

        const second = store.acquire({ ...base, leaseId: 'lease-bbbbbbbbbbbb' }, 1010);
        expect(second).toEqual({ granted: false, expiresAt: 1050 });

        expect(store.release({ ...base, leaseId: 'lease-bbbbbbbbbbbb' }, 1010)).toBe(false);
        expect(store.release({ ...base, leaseId: 'lease-aaaaaaaaaaaa' }, 1010)).toBe(true);
        expect(store.size(1010)).toBe(0);

        const afterExpiry = store.acquire({ ...base, leaseId: 'lease-cccccccccccc' }, 1060);
        expect(afterExpiry.granted).toBe(true);
    });

    it('allows an explicit ttl override for long usage probes', () => {
        const store = new RefreshLeaseStore(50);
        const base = { vaultId: 'v', provider: 'usage' as const, refreshId: 'refresh-1234567890' };
        expect(store.acquire({ ...base, leaseId: 'lease-aaaaaaaaaaaa' }, 1000, 500).expiresAt).toBe(1500);
        expect(store.acquire({ ...base, leaseId: 'lease-bbbbbbbbbbbb' }, 1499).granted).toBe(false);
    });
});

describe('relay refresh lease routes', () => {
    it('coordinates acquisition and release with account proof', async () => {
        const server = relay();
        const account = nacl.sign.keyPair();
        const vaultId = vaultIdOf(account.publicKey);
        const baseUrl = `http://127.0.0.1:${server.port}`;
        const refreshId = 'refresh-1234567890';
        const leaseA = 'lease-aaaaaaaaaaaa';
        const leaseB = 'lease-bbbbbbbbbbbb';

        const atA = Date.now();
        const acquireA = await fetch(`${baseUrl}/oauth/refresh/lease`, {
            method: 'POST',
            headers: headers(account, acquireMessage(vaultId, 'github', refreshId, leaseA, atA), atA),
            body: JSON.stringify({ vaultId, provider: 'github', refreshId, leaseId: leaseA }),
        });
        expect(acquireA.status).toBe(200);
        const bodyA = await acquireA.json() as { leaseId: string; expiresAt: number };
        expect(bodyA.leaseId).toBe(leaseA);
        expect(bodyA.expiresAt).toBeGreaterThan(atA);

        const atB = Date.now();
        const acquireB = await fetch(`${baseUrl}/oauth/refresh/lease`, {
            method: 'POST',
            headers: headers(account, acquireMessage(vaultId, 'github', refreshId, leaseB, atB), atB),
            body: JSON.stringify({ vaultId, provider: 'github', refreshId, leaseId: leaseB }),
        });
        expect(acquireB.status).toBe(409);
        expect(await acquireB.json()).toMatchObject({ error: 'lease-held' });

        const badSig = await fetch(`${baseUrl}/oauth/refresh/lease`, {
            method: 'POST',
            headers: {
                ...headers(account, acquireMessage(vaultId, 'github', refreshId, leaseB, atB), atB),
                'x-happy-account-sig': Buffer.from(new Uint8Array(64).fill(1)).toString('base64'),
            },
            body: JSON.stringify({ vaultId, provider: 'github', refreshId, leaseId: leaseB }),
        });
        expect(badSig.status).toBe(401);

        const atRelease = Date.now();
        const release = await fetch(`${baseUrl}/oauth/refresh/release`, {
            method: 'POST',
            headers: headers(account, refreshLeaseReleaseMessage({
                vaultId, provider: 'github', refreshId, leaseId: leaseA, at: atRelease,
            }), atRelease),
            body: JSON.stringify({ vaultId, provider: 'github', refreshId, leaseId: leaseA }),
        });
        expect(release.status).toBe(200);
        expect(await release.json()).toEqual({ released: true });

        const atTakeover = Date.now();
        const takeover = await fetch(`${baseUrl}/oauth/refresh/lease`, {
            method: 'POST',
            headers: headers(account, acquireMessage(vaultId, 'github', refreshId, leaseB, atTakeover), atTakeover),
            body: JSON.stringify({ vaultId, provider: 'github', refreshId, leaseId: leaseB }),
        });
        expect(takeover.status).toBe(200);
    });

    it('lets a lease expire and rejects malformed requests', async () => {
        const server = relay(40);
        const account = nacl.sign.keyPair();
        const vaultId = vaultIdOf(account.publicKey);
        const baseUrl = `http://127.0.0.1:${server.port}`;
        const refreshId = 'refresh-1234567890';
        const leaseA = 'lease-aaaaaaaaaaaa';
        const leaseB = 'lease-bbbbbbbbbbbb';
        const atA = Date.now();
        expect((await fetch(`${baseUrl}/oauth/refresh/lease`, {
            method: 'POST',
            headers: headers(account, acquireMessage(vaultId, 'github', refreshId, leaseA, atA), atA),
            body: JSON.stringify({ vaultId, provider: 'github', refreshId, leaseId: leaseA }),
        })).status).toBe(200);
        await new Promise((resolve) => setTimeout(resolve, 60));
        const atB = Date.now();
        expect((await fetch(`${baseUrl}/oauth/refresh/lease`, {
            method: 'POST',
            headers: headers(account, acquireMessage(vaultId, 'github', refreshId, leaseB, atB), atB),
            body: JSON.stringify({ vaultId, provider: 'github', refreshId, leaseId: leaseB }),
        })).status).toBe(200);

        expect((await fetch(`${baseUrl}/oauth/refresh/lease`, {
            method: 'POST',
            headers: { 'content-type': 'application/json' },
            body: JSON.stringify({ vaultId: 'bad', provider: 'github', refreshId, leaseId: leaseB }),
        })).status).toBe(400);
        expect((await fetch(`${baseUrl}/oauth/refresh/lease`)).status).toBe(405);
    });

    it('accepts the grok provider for account-proof leases', async () => {
        const server = relay();
        const account = nacl.sign.keyPair();
        const vaultId = vaultIdOf(account.publicKey);
        const baseUrl = `http://127.0.0.1:${server.port}`;
        const refreshId = 'grok-12345678901';
        const leaseId = 'lease-aaaaaaaaaaaa';
        const at = Date.now();
        const response = await fetch(`${baseUrl}/oauth/refresh/lease`, {
            method: 'POST',
            headers: headers(account, acquireMessage(vaultId, 'grok', refreshId, leaseId, at), at),
            body: JSON.stringify({ vaultId, provider: 'grok', refreshId, leaseId }),
        });
        expect(response.status).toBe(200);
        expect(await response.json()).toMatchObject({ leaseId });
    });

    it('grants a longer usage lease than the default provider ttl', async () => {
        const server = relay(40);
        const account = nacl.sign.keyPair();
        const vaultId = vaultIdOf(account.publicKey);
        const baseUrl = `http://127.0.0.1:${server.port}`;
        const refreshId = 'usage-1234567890';
        const leaseA = 'lease-aaaaaaaaaaaa';
        const leaseB = 'lease-bbbbbbbbbbbb';
        const atA = Date.now();
        const first = await fetch(`${baseUrl}/oauth/refresh/lease`, {
            method: 'POST',
            headers: headers(account, acquireMessage(vaultId, 'usage', refreshId, leaseA, atA), atA),
            body: JSON.stringify({ vaultId, provider: 'usage', refreshId, leaseId: leaseA }),
        });
        expect(first.status).toBe(200);
        const firstBody = await first.json() as { expiresAt: number };
        expect(firstBody.expiresAt).toBeGreaterThanOrEqual(atA + 75_000);
        await new Promise((resolve) => setTimeout(resolve, 60));
        const atB = Date.now();
        const second = await fetch(`${baseUrl}/oauth/refresh/lease`, {
            method: 'POST',
            headers: headers(account, acquireMessage(vaultId, 'usage', refreshId, leaseB, atB), atB),
            body: JSON.stringify({ vaultId, provider: 'usage', refreshId, leaseId: leaseB }),
        });
        expect(second.status).toBe(409);
    });
});
