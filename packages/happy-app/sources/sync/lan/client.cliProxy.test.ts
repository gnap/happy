import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/encryption/hmac_sha256', () => ({ hmac_sha256: vi.fn(async () => new Uint8Array(32)) }));

const { fetchCliProxyServiceAt } = await import('./client');

const base = 'http://10.0.0.2:55673';

afterEach(() => { vi.unstubAllGlobals(); });

function stub(answer: { status: number; body?: unknown }) {
    const calls: Array<{ url: string; init: any }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: any) => {
        calls.push({ url: String(url), init });
        return {
            ok: answer.status >= 200 && answer.status < 300,
            status: answer.status,
            json: async () => answer.body ?? {},
            text: async () => (answer.body === undefined ? '' : JSON.stringify(answer.body)),
        } as unknown as Response;
    }));
    return calls;
}

const snapshot = {
    id: 'cli-proxy',
    kind: 'machine-service',
    state: 'ready',
    enabled: true,
    baseUrl: 'http://127.0.0.1:8317',
    listen: { host: '127.0.0.1', port: 8317 },
    endpoints: [
        { id: 'anthropic', baseUrl: 'http://127.0.0.1:8317' },
        { id: 'openai', baseUrl: 'http://127.0.0.1:8317/v1' },
    ],
    apiKeys: [{ id: 'key_1', label: 'Claude Code', key: 'hpy_key_1', createdAt: 1 }],
    updatedAt: 1,
};

describe('CLI proxy LAN client', () => {
    it('reads the service status with the account proof and treats a missing route as null', async () => {
        let calls = stub({ status: 200, body: { service: snapshot } });
        expect(await fetchCliProxyServiceAt(base, 't1', { 'x-happy-proof-signature': 'sig' })).toEqual(snapshot);
        expect(calls[0].url).toBe(`${base}/lan/services/cli-proxy`);
        expect(calls[0].init.headers['x-happy-proof-signature']).toBe('sig');

        calls = stub({ status: 404 });
        expect(await fetchCliProxyServiceAt(base, 't1')).toBeNull();
    });
});
