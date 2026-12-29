import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/encryption/hmac_sha256', () => ({ hmac_sha256: vi.fn(async () => new Uint8Array(32)) }));

const { fetchHistory, fetchMachine, machineRpcAt, updateMachineMetadataAt } = await import('./client');

const base = 'http://10.0.0.2:55673';

afterEach(() => { vi.unstubAllGlobals(); });

function stub(answer: { status: number; body?: unknown }) {
    const calls: { url: string; init: any }[] = [];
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

const proof = {
    'x-happy-proof-nonce': 'n1',
    'x-happy-proof-at': '1',
    'x-happy-proof-signature': 'sig',
};

describe('fetchHistory', () => {
    it('serializes the main-thread filter beside the page anchors', async () => {
        const calls = stub({ status: 200, body: { tag: 't', entries: [] } });
        await fetchHistory(base, 't1', 'session 1', { since: '0:42', mainThread: true });
        expect(calls[0].url).toContain('/lan/sessions/session%201/history?');
        expect(calls[0].url).toContain('since=0%3A42');
        expect(calls[0].url).toContain('main_thread=1');
    });
});

describe('fetchMachine', () => {
    it('reads the machine record with the account proof and no bearer token', async () => {
        const calls = stub({
            status: 200,
            body: {
                v: 1,
                machineId: 'machine-1',
                dataEncryptionKey: 'WRAPPED-KEY',
                metadata: 'ENC-METADATA',
                metadataVersion: 2,
            },
        });
        const info = await fetchMachine(base, proof);
        expect(info).toMatchObject({ machineId: 'machine-1', dataEncryptionKey: 'WRAPPED-KEY' });
        expect(calls[0].url).toBe(`${base}/lan/machine`);
        expect(calls[0].init.method ?? 'GET').toBe('GET');
        expect(calls[0].init.headers).toMatchObject(proof);
        expect(calls[0].init.headers.authorization).toBeUndefined();
    });

    it('surfaces a proof refusal as the daemon described it', async () => {
        stub({ status: 403, body: { error: 'account proof required' } });
        await expect(fetchMachine(base, proof)).rejects.toMatchObject({
            name: 'LanRequestError',
            status: 403,
            body: 'account proof required',
        });
    });
});

describe('machineRpcAt', () => {
    it('posts the encrypted params with the token and account proof', async () => {
        const calls = stub({ status: 200, body: { result: 'CIPHER-RESULT' } });
        const result = await machineRpcAt(base, 't1', 'bash', 'CIPHER-PARAMS', proof);
        expect(result).toBe('CIPHER-RESULT');
        expect(calls[0].url).toBe(`${base}/lan/rpc`);
        expect(calls[0].init.method).toBe('POST');
        expect(calls[0].init.headers.authorization).toBe('Bearer t1');
        expect(calls[0].init.headers['x-happy-proof-signature']).toBe('sig');
        expect(JSON.parse(calls[0].init.body)).toEqual({ method: 'bash', params: 'CIPHER-PARAMS' });
    });

    it('reports a proof refusal with the daemon wording', async () => {
        stub({ status: 403, body: { error: 'account proof required' } });
        await expect(machineRpcAt(base, 't1', 'bash', 'C', proof)).rejects.toMatchObject({
            status: 403,
            body: 'account proof required',
        });
    });

    it('requires an encrypted result', async () => {
        stub({ status: 200, body: {} });
        await expect(machineRpcAt(base, 't1', 'bash', 'C', proof)).rejects.toMatchObject({ status: 502 });
    });
});

describe('updateMachineMetadataAt', () => {
    it('posts the ciphertext and expected version and returns the ack shape', async () => {
        const calls = stub({ status: 200, body: { result: 'success', version: 5, metadata: 'CIPHER-METADATA' } });
        const answer = await updateMachineMetadataAt(base, 't1', 'CIPHER-METADATA', 4, proof);
        expect(answer).toEqual({ result: 'success', version: 5, metadata: 'CIPHER-METADATA' });
        expect(calls[0].url).toBe(`${base}/lan/machine/metadata`);
        expect(calls[0].init.method).toBe('POST');
        expect(calls[0].init.headers.authorization).toBe('Bearer t1');
        expect(calls[0].init.headers['x-happy-proof-signature']).toBe('sig');
        expect(JSON.parse(calls[0].init.body)).toEqual({ metadata: 'CIPHER-METADATA', expectedVersion: 4 });
    });

    it('passes through a version mismatch for the caller retry loop', async () => {
        stub({ status: 200, body: { result: 'version-mismatch', version: 6, metadata: 'LATEST' } });
        await expect(updateMachineMetadataAt(base, 't1', 'C', 4, proof)).resolves.toEqual({
            result: 'version-mismatch',
            version: 6,
            metadata: 'LATEST',
        });
    });

    it('maps the daemon error ack and rejects malformed answers', async () => {
        stub({ status: 200, body: { result: 'error', message: 'invalid machine metadata' } });
        await expect(updateMachineMetadataAt(base, 't1', 'C', 4, proof)).resolves.toEqual({
            result: 'error',
            message: 'invalid machine metadata',
        });
        stub({ status: 200, body: { result: 'success', version: '5' } });
        await expect(updateMachineMetadataAt(base, 't1', 'C', 4, proof)).rejects.toMatchObject({ status: 502 });
        stub({ status: 403, body: { error: 'account proof required' } });
        await expect(updateMachineMetadataAt(base, 't1', 'C', 4, proof)).rejects.toMatchObject({ status: 403 });
    });
});
