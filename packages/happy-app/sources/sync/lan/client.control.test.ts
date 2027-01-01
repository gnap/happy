import { afterEach, describe, expect, it, vi } from 'vitest';

// The client under test only touches the network here, so the native HMAC stub is the same one the
// other LAN tests use.
vi.mock('@/encryption/hmac_sha256', () => ({ hmac_sha256: vi.fn(async () => new Uint8Array(32)) }));

const { archiveSessionAt, deleteSessionAt, deleteSessionAtLegacy, fetchSessionSubagents, restartAskBody, restartSessionAt, sessionControlAt, sessionRpcAt, updateSessionRequirementsAt } = await import('./client');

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

describe('sessionControlAt', () => {
    it('hands the call over and says so', async () => {
        const calls = stub({ status: 200 });
        expect(await sessionControlAt(base, 't1', 'sess-1', 'permission', 'cipher')).toBe(true);
        expect(calls[0].url).toBe(`${base}/lan/sessions/sess-1/control`);
    });

    it('says false only for a session this machine does not have', async () => {
        // The one answer that belongs to another channel: who holds the session.
        stub({ status: 404 });
        expect(await sessionControlAt(base, 't1', 'sess-1', 'permission', 'cipher')).toBe(false);
    });

    it('throws a proof refusal with the daemon’s own words, not a collapsed "failed"', async () => {
        // A 403 used to come back as `false` — "nobody here to ask" — which sent the same request
        // to another channel and reported the machine's refusal as its absence.
        stub({ status: 403, body: { error: 'account proof required' } });
        await expect(sessionControlAt(base, 't1', 'sess-1', 'permission', 'cipher'))
            .rejects.toMatchObject({ name: 'LanRequestError', status: 403, body: 'account proof required' });
    });

    it('throws a body-limit answer with its status and the daemon’s explanation', async () => {
        stub({ status: 413, body: { error: 'Payload Too Large' } });
        await expect(sessionControlAt(base, 't1', 'sess-1', 'permission', 'cipher'))
            .rejects.toMatchObject({ name: 'LanRequestError', status: 413, body: 'Payload Too Large' });
    });
});

describe('sessionRpcAt', () => {
    it('posts method and ciphertext to the rpc route and returns the session result', async () => {
        const calls = stub({ status: 200, body: { result: 'ENCRYPTED-ANSWER' } });
        expect(await sessionRpcAt(base, 't1', 'sess-1', 'bash', 'CIPHER', { 'x-happy-proof-signature': 'sig' }))
            .toBe('ENCRYPTED-ANSWER');
        expect(calls[0].url).toBe(`${base}/lan/sessions/sess-1/rpc`);
        expect(calls[0].init.method).toBe('POST');
        expect(JSON.parse(calls[0].init.body)).toEqual({ method: 'bash', params: 'CIPHER' });
        expect(calls[0].init.headers['x-happy-proof-signature']).toBe('sig');
    });

    it('returns null only when the machine has no live session or no route', async () => {
        stub({ status: 404 });
        expect(await sessionRpcAt(base, 't1', 'sess-1', 'bash', 'CIPHER')).toBeNull();
    });

    it('throws a refusal with the daemon answer rather than treating it as absence', async () => {
        stub({ status: 403, body: { error: 'account proof required' } });
        await expect(sessionRpcAt(base, 't1', 'sess-1', 'bash', 'CIPHER'))
            .rejects.toMatchObject({ name: 'LanRequestError', status: 403, body: 'account proof required' });
    });
});

describe('deleteSessionAt', () => {
    it('tells the machine which client version is calling', async () => {
        // Plaintext observation, so a machine can say whether a legacy route is still in use.
        const calls = stub({ status: 200 });
        await deleteSessionAt(base, 't1', 'sess-1');
        const version = calls[0].init.headers['x-happy-client-version'];
        expect(typeof version).toBe('string');
        expect(version.length).toBeGreaterThan(0);
    });

    it('posts the deletion to the canonical route, with the account proof it was given', async () => {
        const calls = stub({ status: 200 });
        expect(await deleteSessionAt(base, 't1', 'sess-1', { 'x-happy-proof-signature': 'sig' })).toBe(true);
        expect(calls[0].url).toBe(`${base}/lan/v2/sessions/sess-1/delete`);
        expect(calls[0].init.method).toBe('POST');
        expect(calls[0].init.headers['x-happy-proof-signature']).toBe('sig');
    });

    it('says false only for a session this machine has nothing to delete', async () => {
        // A build without the route, or no session by that id: the server may still hold it, so
        // this is the one answer that belongs to another channel.
        stub({ status: 404 });
        expect(await deleteSessionAt(base, 't1', 'sess-1')).toBe(false);
    });

    it('throws a proof refusal rather than sending the same delete to the server', async () => {
        stub({ status: 403, body: { error: 'account proof required' } });
        await expect(deleteSessionAt(base, 't1', 'sess-1'))
            .rejects.toMatchObject({ name: 'LanRequestError', status: 403, body: 'account proof required' });
    });
});

describe('deleteSessionAtLegacy', () => {
    it('asks the path a build from before the v2 routes answers', async () => {
        const calls = stub({ status: 200 });
        expect(await deleteSessionAtLegacy(base, 't1', 'sess-1')).toBe(true);
        expect(calls[0].url).toBe(`${base}/lan/sessions/sess-1/archive`);
    });
});

describe('archiveSessionAt', () => {
    it('posts the archive to the v2 route, keeping the row', async () => {
        const calls = stub({ status: 200 });
        expect(await archiveSessionAt(base, 't1', 'sess-1', { 'x-happy-proof-signature': 'sig' })).toBe(true);
        expect(calls[0].url).toBe(`${base}/lan/v2/sessions/sess-1/archive`);
        expect(calls[0].init.headers['x-happy-proof-signature']).toBe('sig');
    });

    it('says false when the machine has no archive route at all', async () => {
        // An older build. The caller must not read this as "delete instead".
        stub({ status: 404 });
        expect(await archiveSessionAt(base, 't1', 'sess-1')).toBe(false);
    });

    it('throws the daemon\'s reason when the row has no lineage to archive', async () => {
        stub({ status: 409, body: { error: 'the machine could not archive this session' } });
        await expect(archiveSessionAt(base, 't1', 'sess-1'))
            .rejects.toMatchObject({ name: 'LanRequestError', status: 409 });
    });
});

describe('restartAskBody', () => {
    it('says nothing when there is nothing to ask', () => {
        // No body at all: a POST declaring JSON with an empty one is rejected before the route.
        expect(restartAskBody(undefined)).toBeNull();
        expect(restartAskBody({})).toBeNull();
    });

    it('carries the observed generation without asking for acceptance', () => {
        // Older behavior: the machine still waits for the outcome. The generation alone is enough
        // for it to tell a repeat from a new restart.
        expect(restartAskBody({ generation: 7 })).toEqual({ generation: 7 });
    });

    it('never sends a provider choice; the machine places the session by its requirements', () => {
        expect(restartAskBody({ generation: 4, expectAccepted: true }))
            .toEqual({ generation: 4, expect: 'accepted' });
    });

    it('carries a Smart Profile group and tier alongside the concrete profile projection', () => {
        expect(restartAskBody({
            profileId: 'profile-1',
            smartProfileId: 'group-1',
            smartProfileTier: 'opus',
        })).toEqual({
            profileId: 'profile-1',
            smartProfileId: 'group-1',
            smartProfileTier: 'opus',
        });
        expect(restartAskBody({ smartProfileId: null })).toEqual({ smartProfileId: null });
    });

    it('prefers a profileId and only carries env with the fallback flag', () => {
        expect(restartAskBody({ profileId: 'profile-1' })).toEqual({ profileId: 'profile-1' });
        expect(restartAskBody({
            profileId: 'profile-1',
            profileEnvFallback: true,
            environmentVariables: { ANTHROPIC_AUTH_TOKEN: 'fallback' },
        })).toEqual({
            profileId: 'profile-1',
            profileEnvFallback: true,
            environmentVariables: { ANTHROPIC_AUTH_TOKEN: 'fallback' },
        });
    });
});

describe('updateSessionRequirementsAt', () => {
    it('posts the requirement list with the proof and returns the updated view', async () => {
        const calls = stub({
            status: 200,
            body: {
                success: true,
                requirements: [{ capability: 'gui', version: 1 }],
                capability: { requirements: [{ capability: 'gui', version: 1 }], activations: [], status: 'needs_restart', missing: [] },
            },
        });
        const result = await updateSessionRequirementsAt(
            base,
            't1',
            'sess-1',
            [{ capability: 'gui', version: 1 }],
            { 'x-happy-proof-signature': 'sig' },
        );
        expect(calls[0].url).toBe(`${base}/lan/sessions/sess-1/requirements`);
        expect(calls[0].init.method).toBe('POST');
        expect(calls[0].init.headers['x-happy-proof-signature']).toBe('sig');
        expect(JSON.parse(calls[0].init.body)).toEqual({ requirements: [{ capability: 'gui', version: 1 }] });
        expect(result?.capability?.status).toBe('needs_restart');
    });

    it('returns null for a daemon without the requirements route', async () => {
        stub({ status: 404 });
        expect(await updateSessionRequirementsAt(base, 't1', 'sess-1', [])).toBeNull();
    });
});

describe('restartSessionAt', () => {
    it('returns null only for the 404 of nothing to restart', async () => {
        stub({ status: 404 });
        expect(await restartSessionAt(base, 't1', 'sess-1')).toBeNull();
    });

    it('throws a proof refusal rather than reading it as "cannot be asked"', async () => {
        stub({ status: 403, body: { error: 'account proof required' } });
        await expect(restartSessionAt(base, 't1', 'sess-1'))
            .rejects.toMatchObject({ name: 'LanRequestError', status: 403, body: 'account proof required' });
    });

    it('returns the verdict the daemon gave, including when the answer is no', async () => {
        stub({ status: 200, body: { success: false, error: 'no desktop to move it to' } });
        expect(await restartSessionAt(base, 't1', 'sess-1')).toEqual({ success: false, error: 'no desktop to move it to' });
    });

    it('asks with the generation and the acceptance, and reads the structured answer back', async () => {
        // The two fields travel together and the answer's whole shape survives: the caller needs
        // the accepted generation to know which ask a later repeat is a repeat of.
        const calls = stub({ status: 200, body: { success: true, accepted: true, stage: 'scheduled', generation: 8, phase: 'Restarting' } });
        expect(await restartSessionAt(base, 't1', 'sess-1', undefined, { generation: 7, expectAccepted: true }))
            .toEqual({ success: true, accepted: true, stage: 'scheduled', generation: 8, phase: 'Restarting' });
        expect(calls[0].init.headers['content-type']).toBe('application/json');
        expect(JSON.parse(calls[0].init.body)).toEqual({ generation: 7, expect: 'accepted' });
    });

    it('sends no body and no JSON content type when it has nothing to say', async () => {
        // The common legacy ask must stay byte-for-byte what older daemons already accept.
        const calls = stub({ status: 200, body: { success: true } });
        await restartSessionAt(base, 't1', 'sess-1');
        expect(calls[0].init.body).toBeUndefined();
        expect(calls[0].init.headers['content-type']).toBeUndefined();
    });
});

describe('fetchSessionSubagents', () => {
    it('reads the listing and keeps only rows it understands', async () => {
        const calls = stub({
            status: 200,
            body: {
                subagents: [
                    { subagent: 'sub-1', taskCall: 'call-1', entries: 2, firstAt: 10, lastAt: 20,
                        description: 'Probe env', agentType: 'Claude Code', status: 'completed', model: 'opus' },
                    { subagent: 42 },
                ],
            },
        });

        expect(await fetchSessionSubagents(base, 't1', 'sess-1')).toEqual([
            { subagent: 'sub-1', taskCall: 'call-1', entries: 2, firstAt: 10, lastAt: 20,
                description: 'Probe env', agentType: 'Claude Code', status: 'completed', model: 'opus' },
        ]);
        expect(calls[0].url).toBe(`${base}/lan/sessions/sess-1/subagents`);
    });

    it('says null for a machine with no listing for the session', async () => {
        // An older build, or no log: both mean "this machine cannot answer", not an error.
        stub({ status: 404 });
        expect(await fetchSessionSubagents(base, 't1', 'sess-1')).toBeNull();
    });
});
