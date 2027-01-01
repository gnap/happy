import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/encryption/hmac_sha256', () => ({ hmac_sha256: vi.fn(async () => new Uint8Array(32)) }));

const { fetchSessions } = await import('./client');

let nextPort = 55673;
const freshBase = () => `http://10.0.0.2:${nextPort++}`;
const known = {
    'session-1': { metadataVersion: 3, agentStateVersion: 4 },
    'uid-1': { metadataVersion: 3 },
};

afterEach(() => { vi.unstubAllGlobals(); });

function response(status: number, body?: unknown): Response {
    return {
        ok: status >= 200 && status < 300,
        status,
        json: async () => body ?? {},
        text: async () => (body === undefined ? '' : JSON.stringify(body)),
        body: { cancel: async () => {} },
    } as unknown as Response;
}

function stub(answers: Response[]) {
    const calls: Array<{ url: string; init: any }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: any) => {
        calls.push({ url: String(url), init });
        return answers.shift()!;
    }));
    return calls;
}

describe('fetchSessions', () => {
    it('discovers versioned support on the full GET, then posts known versions', async () => {
        const base = freshBase();
        const calls = stub([
            response(200, { sessions: [], knownVersions: true }),
            response(200, {
                sessions: [{ happySessionId: 'session-1', metadataVersion: 3, directory: '/work', agent: 'claude', startedBy: 'daemon', isAlive: true }],
                revision: 7,
                tombstones: [{ sessionId: 'gone', tag: 'tag-gone', at: 123 }],
                knownVersions: true,
            }),
        ]);

        await fetchSessions(base, 't1', known);
        const result = await fetchSessions(base, 't1', known);

        expect(calls).toHaveLength(2);
        expect(calls[0]!.init.method).toBeUndefined();
        expect(calls[1]!.url).toBe(`${base}/lan/sessions`);
        expect(calls[1]!.init.method).toBe('POST');
        expect(calls[1]!.init.headers.authorization).toBe('Bearer t1');
        expect(calls[1]!.init.headers['content-type']).toBe('application/json');
        expect(JSON.parse(calls[1]!.init.body)).toEqual({ known });
        expect(result.revision).toBe(7);
        expect(result.tombstones).toEqual([{ sessionId: 'gone', tag: 'tag-gone', at: 123 }]);
        expect(result.sessions[0]).toMatchObject({ happySessionId: 'session-1', metadataVersion: 3 });
    });

    it('reads the machine capability snapshot when the daemon publishes it', async () => {
        const base = freshBase();
        const capabilities = {
            revision: 3,
            capabilities: [{
                id: 'gui',
                version: 1,
                kind: 'session-runtime',
                state: 'available',
                providers: [{ providerId: 'sidecar:gui:501', providerKind: 'sidecar', state: 'available' }],
            }],
        };
        stub([response(200, { sessions: [], knownVersions: true, capabilities })]);
        const result = await fetchSessions(base, 't1');
        expect(result.capabilities).toEqual(capabilities);
    });

    it('uses the full GET when the caller has no versions to declare', async () => {
        const base = freshBase();
        const calls = stub([response(200, { sessions: [], knownVersions: true })]);
        await fetchSessions(base, 't1');
        expect(calls).toHaveLength(1);
        expect(calls[0]!.init.method).toBeUndefined();
        expect(calls[0]!.init.body).toBeUndefined();
    });

    it('keeps using GET against a daemon that does not advertise versioned rosters', async () => {
        const base = freshBase();
        const calls = stub([response(200, { sessions: [] }), response(200, { sessions: [] })]);
        await fetchSessions(base, 't1', known);
        await fetchSessions(base, 't1', known);
        expect(calls.map((call) => call.init.method ?? 'GET')).toEqual(['GET', 'GET']);
    });

    it('falls back to GET if a previously versioned daemon refuses POST', async () => {
        const base = freshBase();
        const full = { sessions: [{ happySessionId: 's1', metadata: 'M', directory: '/work', agent: 'claude', startedBy: 'daemon', isAlive: true }] };
        const calls = stub([
            response(200, { sessions: [], knownVersions: true }),
            response(404),
            response(200, full),
        ]);

        await fetchSessions(base, 't1', known);
        const result = await fetchSessions(base, 't1', known);

        expect(calls.map((call) => call.init.method ?? 'GET')).toEqual(['GET', 'POST', 'GET']);
        expect(result.sessions).toEqual(full.sessions);
    });

    it('does not fall back on a token refusal', async () => {
        const base = freshBase();
        const calls = stub([
            response(200, { sessions: [], knownVersions: true }),
            response(401, { error: 'unauthorized' }),
        ]);
        await fetchSessions(base, 't1', known);
        await expect(fetchSessions(base, 't1', known)).rejects.toMatchObject({ status: 401 });
        expect(calls).toHaveLength(2);
    });
});
