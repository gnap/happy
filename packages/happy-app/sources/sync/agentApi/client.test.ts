import { describe, expect, it, vi } from 'vitest';
import {
    AgentApiError,
    HappyAgentApiClient,
    agentApiAgentPath,
    agentApiEventsUrl,
    agentApiUrl,
    isAgentApiUnsupportedStatus,
    type AgentApiFetch,
} from './client';

const mode = {
    providerId: 'happy',
    modelId: 'deepseek-flash',
    effort: 'medium',
    serviceTier: null,
    permissionMode: 'auto' as const,
};

function makeClient(fetchImpl: AgentApiFetch, overrides: Partial<ConstructorParameters<typeof HappyAgentApiClient>[0]> = {}) {
    const invalidateToken = vi.fn();
    const client = new HappyAgentApiClient({
        baseUrl: 'http://10.0.0.2:55673/',
        machineKey: new Uint8Array(32),
        fetchImpl,
        getToken: vi.fn(async () => ({ token: 't1' })),
        invalidateToken,
        clientVersion: '1.0.0-1',
        ...overrides,
    });
    return { client, invalidateToken };
}

describe('Agent API URLs', () => {
    it('builds the v0 paths for direct LAN and relay base URLs', () => {
        expect(agentApiUrl('http://10.0.0.2:55673/', '/v0/health')).toBe('http://10.0.0.2:55673/v0/health');
        expect(agentApiAgentPath('s 1', 'bootstrap')).toBe('/v0/agents/s%201/bootstrap');
        expect(agentApiEventsUrl('https://relay.example/r/' + 'a'.repeat(32)))
            .toBe('https://relay.example/r/' + 'a'.repeat(32) + '/v0/events/stream');
    });

    it('treats old-daemon answers as unsupported capability', () => {
        expect(isAgentApiUnsupportedStatus(404)).toBe(true);
        expect(isAgentApiUnsupportedStatus(501)).toBe(true);
        expect(isAgentApiUnsupportedStatus(500)).toBe(false);
    });
});

describe('HappyAgentApiClient', () => {
    it('authenticates and validates health, bootstrap and paginated messages', async () => {
        const calls: Array<{ url: string; init?: RequestInit }> = [];
        const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
            calls.push({ url, init });
            if (url.endsWith('/v0/health')) {
                return new Response(JSON.stringify({ ready: true, capabilities: {} }), { status: 200 });
            }
            if (url.endsWith('/bootstrap')) {
                return new Response(JSON.stringify({
                    agent: { id: 'agent-1', workspaceId: '/work/repo', status: 'idle', title: 'Fix cache' },
                    mode,
                    draft: null,
                    pending: [],
                    subagents: [],
                    context: null,
                    slashCommands: [],
                }), { status: 200 });
            }
            return new Response(JSON.stringify({ runs: [], hasMore: false, cursor: 'cursor-1' }), { status: 200 });
        }) as unknown as AgentApiFetch;
        const { client } = makeClient(fetchImpl);

        expect(await client.health()).toMatchObject({ ready: true });
        const bootstrap = await client.bootstrap('agent-1');
        expect(bootstrap.agent.title).toBe('Fix cache');
        expect(bootstrap.mode).toEqual(mode);
        const messages = await client.messages('agent-1', { limit: 10, omitToolData: true });
        expect(messages).toMatchObject({ runs: [], hasMore: false, cursor: 'cursor-1' });

        expect(calls.map((call) => call.url)).toEqual([
            'http://10.0.0.2:55673/v0/health',
            'http://10.0.0.2:55673/v0/agents/agent-1/bootstrap',
            'http://10.0.0.2:55673/v0/agents/agent-1/messages?limit=10&omitToolData=true',
        ]);
        const headers = new Headers(calls[0]!.init?.headers);
        expect(headers.get('authorization')).toBe('Bearer t1');
        expect(headers.get('x-happy-client-version')).toBe('1.0.0-1');
    });

    it('refreshes a rejected token once and retries the call', async () => {
        let attempts = 0;
        const getToken = vi.fn(async () => ({ token: attempts === 0 ? 'stale' : 'fresh' }));
        const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
            attempts += 1;
            const header = new Headers(init?.headers).get('authorization');
            if (header === 'Bearer stale') {
                return new Response(JSON.stringify({ error: 'unauthorized' }), { status: 401 });
            }
            return new Response(JSON.stringify({ ready: true, capabilities: {} }), { status: 200 });
        }) as unknown as AgentApiFetch;
        const { client, invalidateToken } = makeClient(fetchImpl, { getToken });
        await expect(client.health()).resolves.toMatchObject({ ready: true });
        expect(invalidateToken).toHaveBeenCalledTimes(1);
        expect(getToken).toHaveBeenCalledTimes(2);
        expect(fetchImpl).toHaveBeenCalledTimes(2);
    });

    it('surfaces unsupported and malformed responses with distinct errors', async () => {
        const unsupported = makeClient(vi.fn(async () => new Response(JSON.stringify({ error: 'no such route' }), { status: 404 })) as unknown as AgentApiFetch);
        await expect(unsupported.client.bootstrap('agent-1')).rejects.toMatchObject({
            code: 'unsupported',
            status: 404,
            message: 'no such route (HTTP 404)',
        });

        const malformed = makeClient(vi.fn(async () => new Response(JSON.stringify({ ready: 'yes' }), { status: 200 })) as unknown as AgentApiFetch);
        await expect(malformed.client.health()).rejects.toBeInstanceOf(AgentApiError);
        await expect(malformed.client.health()).rejects.toMatchObject({ code: 'invalid' });
    });

    it('adds HTTP status, route and request context to failure messages', async () => {
        const refused = makeClient(
            vi.fn(async () => new Response(JSON.stringify({ error: 'upstream failed' }), { status: 502 })) as unknown as AgentApiFetch,
            { route: 'relay' },
        );
        await expect(refused.client.send('agent-1', { text: 'hello' })).rejects.toMatchObject({
            code: 'http',
            status: 502,
            message: 'upstream failed (HTTP 502)',
        });

        const offline = makeClient(
            vi.fn(async () => { throw new Error('relay hub is not connected'); }) as unknown as AgentApiFetch,
            { route: 'relay' },
        );
        await expect(offline.client.send('agent-1', { text: 'hello' })).rejects.toMatchObject({
            code: 'network',
            message: 'network: relay hub is not connected (POST /v0/agents/agent-1/send, route=relay)',
        });

        const authFailure = makeClient(
            vi.fn(async () => new Response('{}')) as unknown as AgentApiFetch,
            {
                route: 'lan',
                getToken: vi.fn(async () => { throw new Error('challenge failed'); }),
            },
        );
        await expect(authFailure.client.send('agent-1', { text: 'hello' })).rejects.toMatchObject({
            code: 'network',
            message: 'auth: challenge failed (POST /v0/agents/agent-1/send, route=lan)',
        });
    });

    it('reads a child agent snapshot with the subagent query parameter', async () => {
        const calls: string[] = [];
        const fetchImpl = vi.fn(async (url: string) => {
            calls.push(url);
            if (url.includes('/bootstrap')) {
                return new Response(JSON.stringify({
                    agent: { id: 'child-1', workspaceId: '/work/repo', parentAgentId: 'agent-1', status: 'working' },
                    mode,
                    draft: null,
                    pending: [],
                    subagents: [],
                    context: null,
                    slashCommands: [],
                    questions: [],
                }), { status: 200 });
            }
            return new Response(JSON.stringify({ runs: [], hasMore: false }), { status: 200 });
        }) as unknown as AgentApiFetch;
        const { client } = makeClient(fetchImpl, { subagentId: 'child-1' });
        const bootstrap = await client.bootstrap('agent-1');
        expect(bootstrap.agent.id).toBe('child-1');
        await client.messages('agent-1', { limit: 20 });
        expect(calls).toEqual([
            'http://10.0.0.2:55673/v0/agents/agent-1/bootstrap?subagent=child-1',
            'http://10.0.0.2:55673/v0/agents/agent-1/messages?limit=20&subagent=child-1',
        ]);
    });

    it('answers a pending question with questionId and answers', async () => {
        const calls: Array<{ url: string; init?: RequestInit }> = [];
        const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
            calls.push({ url, init });
            return new Response(JSON.stringify({
                question: {
                    id: 'q1',
                    status: 'answered',
                    questions: [{ id: 'q0', question: 'Proceed?', options: [] }],
                    answers: { q0: ['Yes'] },
                },
            }), { status: 200 });
        }) as unknown as AgentApiFetch;
        const { client } = makeClient(fetchImpl);
        const answer = await client.answerQuestion('agent-1', 'q1', { q0: ['Yes'] });
        expect(answer.question).toMatchObject({ id: 'q1', status: 'answered', answers: { q0: ['Yes'] } });
        expect(calls[0]!.url).toBe('http://10.0.0.2:55673/v0/agents/agent-1/question/q1/answer');
        expect(JSON.parse(String(calls[0]!.init?.body))).toEqual({ answers: { q0: ['Yes'] } });
    });

    it('falls back to the flat question route for daemons without the nested answer path', async () => {
        const calls: string[] = [];
        const fetchImpl = vi.fn(async (url: string) => {
            calls.push(url);
            if (url.includes('/question/q1/answer')) return new Response('{}', { status: 404 });
            return new Response(JSON.stringify({ question: { id: 'q1', status: 'answered', questions: [], answers: { q0: ['Yes'] } } }), { status: 200 });
        }) as unknown as AgentApiFetch;
        const { client } = makeClient(fetchImpl);
        const answer = await client.answerQuestion('agent-1', 'q1', { q0: ['Yes'] });
        expect(answer.question?.status).toBe('answered');
        expect(calls).toEqual([
            'http://10.0.0.2:55673/v0/agents/agent-1/question/q1/answer',
            'http://10.0.0.2:55673/v0/agents/agent-1/question',
        ]);
    });

    it('builds draft, mode, retry, switch and sub-agent mutation paths', async () => {
        const calls: Array<{ url: string; method: string; body?: unknown }> = [];
        const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
            calls.push({ url, method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : undefined });
            if (url.includes('/draft') && init?.method === 'PUT') {
                const body = JSON.parse(String(init.body));
                return new Response(JSON.stringify({ draft: { value: body.draft, updatedAt: body.updatedAt } }), { status: 200 });
            }
            if (url.includes('/draft')) return new Response(JSON.stringify({ draft: null }), { status: 200 });
            if (url.includes('/mode')) return new Response(JSON.stringify({ mode }), { status: 200 });
            if (url.includes('/question')) return new Response(JSON.stringify({ question: null }), { status: 200 });
            return new Response('{}', { status: 200 });
        }) as unknown as AgentApiFetch;
        const { client } = makeClient(fetchImpl, { subagentId: 'child-1' });
        await client.saveDraft('agent-1', { text: 'draft', ...mode }, 77);
        await client.getDraft('agent-1');
        await client.getMode('agent-1');
        await client.getPendingQuestion('agent-1');
        await client.retryFailedTurn('agent-1', 'msg-1');
        await client.switchAndContinue('agent-1', 'msg-2', { providerId: 'happy', modelId: 'opus' });
        await client.compact('agent-1');
        await client.invokeSlashCommand('agent-1', 'compact', { mode });
        expect(calls.map((call) => call.url)).toEqual([
            'http://10.0.0.2:55673/v0/agents/agent-1/draft?subagent=child-1',
            'http://10.0.0.2:55673/v0/agents/agent-1/draft?subagent=child-1',
            'http://10.0.0.2:55673/v0/agents/agent-1/mode?subagent=child-1',
            'http://10.0.0.2:55673/v0/agents/agent-1/question?subagent=child-1',
            'http://10.0.0.2:55673/v0/agents/agent-1/messages/msg-1/retry?subagent=child-1',
            'http://10.0.0.2:55673/v0/agents/agent-1/messages/msg-2/switch?subagent=child-1',
            'http://10.0.0.2:55673/v0/agents/agent-1/compact?subagent=child-1',
            'http://10.0.0.2:55673/v0/agents/agent-1/slash-commands/compact?subagent=child-1',
        ]);
        expect(calls[0]).toMatchObject({ method: 'PUT', body: { draft: { text: 'draft', ...mode }, updatedAt: 77 } });
        expect(calls[5]).toMatchObject({ method: 'POST', body: { providerId: 'happy', modelId: 'opus' } });
        expect(calls[7]).toMatchObject({ method: 'POST', body: { mode } });
    });

    it('reads the provider config for one session and sends switch mutation ids', async () => {
        const calls: Array<{ url: string; method: string; body?: unknown }> = [];
        const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
            calls.push({ url, method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : undefined });
            if (url.includes('/v0/config')) {
                return new Response(JSON.stringify({
                    config: {
                        capabilities: ['route-switch'],
                        providers: {
                            'happy-profile:p1': {
                                name: 'Work', type: 'claude', profileId: 'p1', kind: 'profile',
                                compatibility: 'claude', availability: { available: true },
                                models: [{ enabled: true, id: 'claude-sonnet-5', name: 'Sonnet' }],
                            },
                        },
                    },
                }), { status: 200 });
            }
            return new Response('{}', { status: 200 });
        }) as unknown as AgentApiFetch;
        const { client } = makeClient(fetchImpl);
        const response = await client.config('agent-1');
        expect(calls[0]).toEqual({
            url: 'http://10.0.0.2:55673/v0/config?agentId=agent-1',
            method: 'GET',
            body: undefined,
        });
        expect(response.config.providers?.['happy-profile:p1']).toMatchObject({ name: 'Work' });
        await client.switchAndContinue('agent-1', 'msg-2', {
            providerId: 'happy-profile:p1',
            modelId: 'claude-sonnet-5',
            model: 'Sonnet',
            mutationId: 'mutation-1',
        });
        expect(calls[1]).toMatchObject({
            method: 'POST',
            body: {
                providerId: 'happy-profile:p1',
                modelId: 'claude-sonnet-5',
                model: 'Sonnet',
                mutationId: 'mutation-1',
            },
        });
    });

    it('sends messages and aborts through POST with the agent id', async () => {
        const calls: Array<{ url: string; init?: RequestInit }> = [];
        const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
            calls.push({ url, init });
            return new Response(JSON.stringify({}), { status: 200 });
        }) as unknown as AgentApiFetch;
        const { client } = makeClient(fetchImpl);
        await client.send('agent-1', { id: 'local-1', text: 'hello', delivery: 'steer', mode });
        await client.abort('agent-1');
        expect(calls.map((call) => [call.url, call.init?.method])).toEqual([
            ['http://10.0.0.2:55673/v0/agents/agent-1/send', 'POST'],
            ['http://10.0.0.2:55673/v0/agents/agent-1/abort', 'POST'],
        ]);
        expect(JSON.parse(String(calls[0]!.init?.body))).toMatchObject({
            id: 'local-1',
            text: 'hello',
            delivery: 'steer',
            mode,
        });
    });
});

describe('HappyAgentApiClient read endpoints', () => {
    const LAN = 'http://10.0.0.2:55673';
    const RELAY = 'https://relay.example/r/' + 'a'.repeat(32);

    it('walks a snapshot read to the next address, records both verdicts, and keeps the working address for the stream', async () => {
        const calls: string[] = [];
        const fetchImpl = vi.fn(async (url: string) => {
            calls.push(url);
            if (url.startsWith(LAN)) throw new Error('connection refused');
            return new Response(JSON.stringify({
                agent: { id: 'agent-1', workspaceId: '/work/repo', status: 'idle', title: 'Fix cache' },
                mode,
                draft: null,
                pending: [],
                subagents: [],
                context: null,
                slashCommands: [],
            }), { status: 200 });
        }) as unknown as AgentApiFetch;
        const results: Array<{ baseUrl: string; ok: boolean }> = [];
        const endpoints = [
            { baseUrl: LAN, route: 'lan', onResult: (ok: boolean) => results.push({ baseUrl: LAN, ok }) },
            { baseUrl: RELAY, route: 'relay', onResult: (ok: boolean) => results.push({ baseUrl: RELAY, ok }) },
        ];
        const { client } = makeClient(fetchImpl, { baseUrl: LAN, route: 'lan', sendEndpoints: endpoints });
        const bootstrap = await client.bootstrap('agent-1');
        expect(bootstrap.agent.title).toBe('Fix cache');
        expect(calls).toEqual([
            `${LAN}/v0/agents/agent-1/bootstrap`,
            `${RELAY}/v0/agents/agent-1/bootstrap`,
        ]);
        expect(results).toEqual([{ baseUrl: LAN, ok: false }, { baseUrl: RELAY, ok: true }]);
        expect(client.getPreferredBaseUrl()).toBe(RELAY);
    });

    it('does not walk past an HTTP answer on a snapshot read', async () => {
        const calls: string[] = [];
        const fetchImpl = vi.fn(async (url: string) => {
            calls.push(url);
            return new Response(JSON.stringify({ error: 'no route' }), { status: 404 });
        }) as unknown as AgentApiFetch;
        const { client } = makeClient(fetchImpl, {
            baseUrl: LAN,
            route: 'lan',
            sendEndpoints: [
                { baseUrl: LAN, route: 'lan' },
                { baseUrl: RELAY, route: 'relay' },
            ],
        });
        await expect(client.bootstrap('agent-1')).rejects.toMatchObject({ code: 'unsupported', status: 404 });
        expect(calls).toEqual([`${LAN}/v0/agents/agent-1/bootstrap`]);
    });
});

describe('HappyAgentApiClient send endpoints', () => {
    const LAN = 'http://10.0.0.2:55673';
    const RELAY = 'https://relay.example/r/' + 'a'.repeat(32);

    it('walks to the next address on silence with the same body and id, and records the verdicts', async () => {
        const calls: Array<{ url: string; body: unknown }> = [];
        const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
            calls.push({ url, body: init?.body ? JSON.parse(String(init.body)) : undefined });
            if (url.startsWith(LAN)) throw new Error('connection refused');
            return new Response(JSON.stringify({}), { status: 200 });
        }) as unknown as AgentApiFetch;
        const { client } = makeClient(fetchImpl);
        const results: Array<{ baseUrl: string; ok: boolean }> = [];
        await client.send('agent-1', { id: 'local-1', text: 'hello', delivery: 'steer', mode }, [
            { baseUrl: LAN, route: 'lan', onResult: (ok) => results.push({ baseUrl: LAN, ok }) },
            { baseUrl: RELAY, route: 'relay', onResult: (ok) => results.push({ baseUrl: RELAY, ok }) },
        ]);
        expect(calls.map((call) => call.url)).toEqual([
            `${LAN}/v0/agents/agent-1/send`,
            `${RELAY}/v0/agents/agent-1/send`,
        ]);
        expect(calls[1]!.body).toMatchObject({ id: 'local-1', text: 'hello' });
        expect(results).toEqual([{ baseUrl: LAN, ok: false }, { baseUrl: RELAY, ok: true }]);
    });

    it('does not walk past an HTTP answer: a 404 or a 400 is the daemon answering, not silence', async () => {
        for (const status of [400, 403, 404, 501]) {
            const calls: string[] = [];
            const fetchImpl = vi.fn(async (url: string) => {
                calls.push(url);
                return new Response(JSON.stringify({ error: 'nope' }), { status });
            }) as unknown as AgentApiFetch;
            const { client } = makeClient(fetchImpl);
            const results: boolean[] = [];
            const endpoints = [
                { baseUrl: LAN, route: 'lan', onResult: (ok: boolean) => results.push(ok) },
                { baseUrl: RELAY, route: 'relay', onResult: (ok: boolean) => results.push(ok) },
            ];
            await expect(client.send('agent-1', { id: 'local-1', text: 'hello' }, endpoints)).rejects.toBeInstanceOf(AgentApiError);
            expect(calls).toEqual([`${LAN}/v0/agents/agent-1/send`]);
            expect(results).toEqual([]);
        }
    });

    it('keeps the 401 re-auth on the same address instead of moving to another one', async () => {
        const calls: Array<{ url: string; auth: string | null }> = [];
        const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
            const auth = new Headers(init?.headers).get('authorization');
            calls.push({ url, auth });
            if (calls.length === 1) return new Response('{}', { status: 401 });
            return new Response(JSON.stringify({}), { status: 200 });
        }) as unknown as AgentApiFetch;
        const invalidateToken = vi.fn();
        const { client } = makeClient(fetchImpl, { invalidateToken });
        const results: boolean[] = [];
        await client.send('agent-1', { id: 'local-1', text: 'hello' }, [
            { baseUrl: LAN, route: 'lan', onResult: (ok) => results.push(ok) },
            { baseUrl: RELAY, route: 'relay', onResult: (ok) => results.push(ok) },
        ]);
        expect(calls.map((call) => call.url)).toEqual([`${LAN}/v0/agents/agent-1/send`, `${LAN}/v0/agents/agent-1/send`]);
        expect(invalidateToken).toHaveBeenCalledWith(LAN);
        expect(results).toEqual([true]);
    });

    it('throws the last silence when every address was unreachable, marking each one', async () => {
        const fetchImpl = vi.fn(async () => { throw new Error('timed out'); }) as unknown as AgentApiFetch;
        const { client } = makeClient(fetchImpl);
        const results: boolean[] = [];
        await expect(client.send('agent-1', { id: 'local-1', text: 'hello' }, [
            { baseUrl: LAN, route: 'lan', onResult: (ok) => results.push(ok) },
            { baseUrl: RELAY, route: 'relay', onResult: (ok) => results.push(ok) },
        ])).rejects.toMatchObject({ code: 'network' });
        expect(results).toEqual([false, false]);
    });
});
