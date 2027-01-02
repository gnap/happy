import { describe, expect, it, vi } from 'vitest';
import { AgentApiSessionController, AgentApiSessions } from './controller';
import type { AgentApiFetch } from './client';
import { createAgentApiInitialState, type AgentApiPendingMessage, type AgentApiSessionState } from './store';
import type { AgentApiEventStreamOptions } from './stream';
import { clearAllAgentApiCache, loadAgentApiCachedState, saveAgentApiCachedState } from './cache';
import { overrideHotWindowStore, type HotWindowStore } from '../cache/hotWindow';

const mode = {
    providerId: 'happy',
    modelId: 'deepseek-flash',
    effort: 'medium',
    serviceTier: null,
    permissionMode: 'auto' as const,
};

const bootstrap = {
    agent: { id: 'agent-1', workspaceId: '/work/repo', status: 'idle' },
    mode,
    draft: null,
    pending: [],
    subagents: [],
    context: null,
    slashCommands: [],
    cursor: '4',
};

function streamResponse(): {
    response: Response;
    push: (text: string) => void;
    close: () => void;
} {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const encoder = new TextEncoder();
    const body = new ReadableStream<Uint8Array>({
        start(c) {
            controller = c;
        },
    });
    return {
        response: new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } }),
        push: (text) => controller.enqueue(encoder.encode(text)),
        close: () => controller.close(),
    };
}

async function waitFor(predicate: () => boolean, timeoutMs = 1000): Promise<void> {
    const started = Date.now();
    while (!predicate()) {
        if (Date.now() - started > timeoutMs) throw new Error('timed out waiting for condition');
        await new Promise((resolve) => setTimeout(resolve, 2));
    }
}

function target(fetchImpl: AgentApiFetch, agentId?: string) {
    return {
        sessionId: 'agent-1',
        ...(agentId ? { agentId } : {}),
        baseUrl: 'http://10.0.0.2:55673',
        machineKey: new Uint8Array(32),
        fetchImpl,
        getToken: vi.fn(async () => ({ token: 't1' })),
        invalidateToken: vi.fn(),
        clientVersion: '1.0.0-1',
    };
}

describe('AgentApiSessionController', () => {
    it('loads bootstrap/messages and opens SSE from the snapshot cursor', async () => {
        const stream = streamResponse();
        const calls: Array<{ url: string; headers: Headers }> = [];
        const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
            if (String(url).includes('/v0/config')) return Promise.resolve(new Response(JSON.stringify({ config: {} }), { status: 200 }));
            calls.push({ url, headers: new Headers(init?.headers) });
            if (url.endsWith('/v0/health')) return new Response(JSON.stringify({ ready: true, capabilities: {} }), { status: 200 });
            if (url.endsWith('/bootstrap')) return new Response(JSON.stringify(bootstrap), { status: 200 });
            if (url.includes('/messages')) return new Response(JSON.stringify({ runs: [], hasMore: false }), { status: 200 });
            return stream.response;
        }) as unknown as AgentApiFetch;
        const controller = new AgentApiSessionController(target(fetchImpl), {
            streamOptions: { reconnectMinMs: 5, reconnectMaxMs: 10, connectTimeoutMs: 200, idleTimeoutMs: 200 },
        });
        try {
            expect(await controller.start()).toBe('available');
            await waitFor(() => calls.some((call) => call.url.includes('/v0/events/stream')));
            const streamCall = calls.find((call) => call.url.includes('/v0/events/stream'))!;
            expect(streamCall.url).toBe('http://10.0.0.2:55673/v0/events/stream?agentId=agent-1');
            expect(streamCall.headers.get('last-event-id')).toBe('4');
            expect(controller.store.getState().lastCursor).toBe('4');

            stream.push(
                'id: 5\n' +
                'event: run.started\n' +
                'data: {"type":"run.started","cursor":"5","payload":{"agentId":"agent-1","run":{"id":"turn:t1","status":"running","startedAt":1},"acceptedMessageIds":null}}\n\n',
            );
            await waitFor(() => controller.store.getState().runs.length === 1);
            expect(controller.store.getState().runs[0]!.id).toBe('turn:t1');
            expect(controller.store.getState().lastCursor).toBe('5');
            await waitFor(() => controller.getStreamState() === 'live');
        } finally {
            controller.stop();
        }
    });

    it('reconciles pending sends from a snapshot when the SSE stream delivers no acceptance event', async () => {
        let latestRuns: AgentApiSessionState['runs'] = [];
        const stream = streamResponse();
        const calls: string[] = [];
        const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
            if (String(url).includes('/v0/config')) return Promise.resolve(new Response(JSON.stringify({ config: {} }), { status: 200 }));
            calls.push(url);
            const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
            if (url.endsWith('/v0/health')) return new Response(JSON.stringify({ ready: true, capabilities: {} }), { status: 200 });
            if (url.includes('/bootstrap')) return new Response(JSON.stringify(bootstrap), { status: 200 });
            if (url.includes('/messages')) {
                return new Response(JSON.stringify({ runs: latestRuns, hasMore: false, cursor: '5' }), { status: 200 });
            }
            if (url.endsWith('/send')) {
                return new Response(JSON.stringify({
                    message: {
                        id: body?.id,
                        role: 'user',
                        createdAt: 100,
                        metadata: {},
                        content: [{ type: 'text', text: 'hello' }],
                        status: 'pending',
                        delivery: 'queue',
                        mode,
                        runId: null,
                    },
                }), { status: 200 });
            }
            return stream.response;
        }) as unknown as AgentApiFetch;
        const controller = new AgentApiSessionController(target(fetchImpl), {
            streamOptions: {
                connectTimeoutMs: 200,
                idleTimeoutMs: 10_000,
                staleTimeoutMs: 10_000,
                reconnectMinMs: 5,
                reconnectMaxMs: 10,
            },
        });
        try {
            expect(await controller.start()).toBe('available');
            await waitFor(() => calls.some((call) => call.includes('/v0/events/stream')));
            await waitFor(() => controller.getStreamState() === 'live');
            await controller.send({ id: 'local-pending', text: 'hello', delivery: 'queue', mode });
            expect(controller.store.getState().pending.map((message) => message.id)).toEqual(['local-pending']);

            // The send reached the daemon and appears in the run snapshot; the SSE stream never
            // delivered run.started, so only the watchdog reconciliation can clear pending.
            latestRuns = [{
                id: 'turn:t1',
                status: 'completed',
                startedAt: 100,
                endedAt: 101,
                messages: [{
                    id: 'local-pending',
                    role: 'user',
                    createdAt: 100,
                    metadata: {},
                    content: [{ type: 'text', text: 'hello' }],
                    status: 'accepted',
                    delivery: 'queue',
                    mode,
                    runId: 'turn:t1',
                }],
            }];
            const before = calls.filter((call) => call.includes('/messages')).length;
            controller.maintainConnection(Date.now() + 20_000);
            await waitFor(() => controller.store.getState().pending.length === 0);
            expect(calls.filter((call) => call.includes('/messages')).length).toBeGreaterThan(before);
            expect(controller.store.getState().runs[0]?.messages?.[0]?.id).toBe('local-pending');
        } finally {
            controller.stop();
        }
    });

    it('addresses the daemon by its agent alias while keeping the App row key for state', async () => {
        const stream = streamResponse();
        const calls: string[] = [];
        const fetchImpl = vi.fn(async (url: string) => {
            if (String(url).includes('/v0/config')) return Promise.resolve(new Response(JSON.stringify({ config: {} }), { status: 200 }));
            calls.push(url);
            if (url.endsWith('/v0/health')) return new Response(JSON.stringify({ ready: true, capabilities: {} }), { status: 200 });
            if (url.includes('/bootstrap')) return new Response(JSON.stringify(bootstrap), { status: 200 });
            if (url.includes('/messages')) return new Response(JSON.stringify({ runs: [], hasMore: false }), { status: 200 });
            return stream.response;
        }) as unknown as AgentApiFetch;
        const controller = new AgentApiSessionController(target(fetchImpl, 'daemon-session-tag'), {
            streamOptions: { reconnectMinMs: 5, reconnectMaxMs: 10, connectTimeoutMs: 200, idleTimeoutMs: 200 },
        });
        try {
            expect(await controller.start()).toBe('available');
            await waitFor(() => calls.some((call) => call.includes('/v0/events/stream')));
            expect(controller.getSessionId()).toBe('agent-1');
            expect(controller.store.getState().sessionId).toBe('agent-1');
            expect(calls).toContain('http://10.0.0.2:55673/v0/agents/daemon-session-tag/bootstrap');
            expect(calls.some((call) => call.includes('/v0/agents/daemon-session-tag/messages'))).toBe(true);
            expect(calls.some((call) => call.includes('/v0/agents/agent-1/'))).toBe(false);
            expect(calls.find((call) => call.includes('/v0/events/stream')))
                .toContain('agentId=daemon-session-tag');
        } finally {
            controller.stop();
        }
    });

    it('does not open SSE when the daemon does not support the Agent API', async () => {
        const calls: string[] = [];
        const fetchImpl = vi.fn(async (url: string) => {
            if (String(url).includes('/v0/config')) return Promise.resolve(new Response(JSON.stringify({ config: {} }), { status: 200 }));
            calls.push(url);
            return new Response(JSON.stringify({ error: 'no route' }), { status: 404 });
        }) as unknown as AgentApiFetch;
        const controller = new AgentApiSessionController(target(fetchImpl));
        expect(await controller.start()).toBe('unsupported');
        await new Promise((resolve) => setTimeout(resolve, 30));
        expect(calls.some((url) => url.includes('/v0/events/stream'))).toBe(false);
        controller.stop();
    });
});

describe('AgentApiSessions', () => {
    it('reconciles targets and stops replaced sessions', async () => {
        const started: string[] = [];
        const stopped: string[] = [];
        const availability: Array<[string, string]> = [];
        const sessions = new AgentApiSessions({
            fetchImpl: vi.fn() as unknown as AgentApiFetch,
            getToken: vi.fn(async () => ({ token: 't1' })),
            invalidateToken: vi.fn(),
            onAvailability: (sessionId, state) => availability.push([sessionId, state]),
            createController: ((input: { sessionId: string }) => ({
                store: { subscribe: vi.fn(() => () => {}) },
                start: vi.fn(async () => {
                    started.push(input.sessionId);
                    return 'available' as const;
                }),
                stop: vi.fn(() => { stopped.push(input.sessionId); }),
            })) as never,
        });
        const baseTarget = {
            sessionId: 'agent-1',
            machineId: 'machine-1',
            route: 'lan',
            baseUrl: 'http://10.0.0.2:55673',
            machineKey: new Uint8Array(32),
        };
        sessions.wantOnly([baseTarget]);
        await waitFor(() => availability.length === 1);
        expect(started).toEqual(['agent-1']);
        expect(availability[0]).toEqual(['agent-1', 'available']);

        // Same target is idempotent.
        sessions.wantOnly([baseTarget]);
        expect(started).toEqual(['agent-1']);

        // Address change closes the old controller and starts a new one.
        sessions.wantOnly([{ ...baseTarget, baseUrl: 'http://10.0.0.3:55673' }]);
        expect(stopped).toEqual(['agent-1']);
        await waitFor(() => started.length === 2);
        expect(sessions.activeSessionIds()).toEqual(['agent-1']);

        sessions.closeAll('done');
        expect(stopped).toEqual(['agent-1', 'agent-1']);
        expect(sessions.activeSessionIds()).toEqual([]);
    });

    it('passes all daemon endpoints into the controller target', async () => {
        const captured: Array<{ sendEndpoints?: readonly unknown[] }> = [];
        const availability: Array<[string, string]> = [];
        const sessions = new AgentApiSessions({
            fetchImpl: vi.fn() as unknown as AgentApiFetch,
            getToken: vi.fn(async () => ({ token: 't1' })),
            invalidateToken: vi.fn(),
            onAvailability: (sessionId, state) => availability.push([sessionId, state]),
            createController: ((input: { sendEndpoints?: readonly unknown[] }) => {
                captured.push(input);
                return {
                    store: { subscribe: vi.fn(() => () => {}) },
                    start: vi.fn(async () => 'available' as const),
                    stop: vi.fn(),
                };
            }) as never,
        });
        const endpoints = [
            { baseUrl: 'http://10.0.0.2:55673', route: 'lan' as const },
            { baseUrl: 'https://relay.example/r/' + 'a'.repeat(32), route: 'relay' as const },
        ];
        try {
            sessions.wantOnly([{
                sessionId: 'agent-1',
                machineId: 'machine-1',
                route: 'lan',
                baseUrl: 'http://10.0.0.2:55673',
                sendEndpoints: endpoints,
                machineKey: new Uint8Array(32),
            }]);
            await waitFor(() => availability.length === 1);
            expect(captured[0]?.sendEndpoints).toBe(endpoints);
        } finally {
            sessions.closeAll('done');
            clearAllAgentApiCache();
            overrideHotWindowStore(null);
        }
    });

    it('passes the watchdog clock through to every active controller', async () => {
        const maintainConnection = vi.fn();
        const sessions = new AgentApiSessions({
            fetchImpl: vi.fn() as unknown as AgentApiFetch,
            getToken: vi.fn(async () => ({ token: 't1' })),
            invalidateToken: vi.fn(),
            createController: (() => ({
                store: { subscribe: vi.fn(() => () => {}), getState: () => createAgentApiInitialState('agent-1') },
                start: vi.fn(async () => 'available' as const),
                stop: vi.fn(),
                maintainConnection,
            })) as never,
        });
        sessions.wantOnly([{
            sessionId: 'agent-1',
            machineId: 'machine-1',
            route: 'relay',
            baseUrl: 'https://relay.example/r/' + 'a'.repeat(32),
            machineKey: new Uint8Array(32),
        }]);
        await waitFor(() => sessions.activeSessionIds().length === 1);
        sessions.maintainConnection(123456);
        expect(maintainConnection).toHaveBeenCalledWith(123456);
        sessions.closeAll('done');
    });

    it('cools down an unsupported target and lets reconciliation retry', async () => {
        let attempt = 0;
        let retryWanted = 0;
        const sessions = new AgentApiSessions({
            fetchImpl: vi.fn() as unknown as AgentApiFetch,
            getToken: vi.fn(async () => ({ token: 't1' })),
            invalidateToken: vi.fn(),
            cooldownMs: 10,
            onRetryWanted: () => {
                retryWanted += 1;
                sessions.wantOnly([target]);
            },
            createController: (() => ({
                store: { subscribe: vi.fn(() => () => {}) },
                start: vi.fn(async () => (++attempt === 1 ? 'unsupported' as const : 'available' as const)),
                stop: vi.fn(),
            })) as never,
        });
        const target = {
            sessionId: 'agent-1',
            machineId: 'machine-1',
            route: 'lan',
            baseUrl: 'http://10.0.0.2:55673',
            machineKey: new Uint8Array(32),
        };
        sessions.wantOnly([target]);
        await waitFor(() => attempt === 1 && sessions.activeSessionIds().length === 0);
        await waitFor(() => attempt === 2);
        expect(retryWanted).toBe(1);
        await waitFor(() => sessions.activeSessionIds().length === 1);
        sessions.closeAll('done');
    });

    it('seeds a cold-start controller from the persisted snapshot without waiting for a fetch', async () => {
        class MemoryStore implements HotWindowStore {
            readonly data = new Map<string, string>();
            getString(key: string): string | undefined { return this.data.get(key); }
            set(key: string, value: string): void { this.data.set(key, value); }
            delete(key: string): void { this.data.delete(key); }
            getAllKeys(): string[] { return [...this.data.keys()]; }
        }
        overrideHotWindowStore(new MemoryStore());
        const persisted: AgentApiSessionState = {
            ...createAgentApiInitialState('agent-1'),
            availability: 'available',
            bootstrap: bootstrap as AgentApiSessionState['bootstrap'],
            runs: [{ id: 'turn:p1', status: 'completed', startedAt: 1, endedAt: 2, messages: [] }],
        };
        saveAgentApiCachedState('agent-1', persisted);
        const initialStates: Array<AgentApiSessionState | undefined> = [];
        const sessions = new AgentApiSessions({
            fetchImpl: vi.fn() as unknown as AgentApiFetch,
            getToken: vi.fn(async () => ({ token: 't1' })),
            invalidateToken: vi.fn(),
            createController: ((_input: unknown, options?: { initialState?: AgentApiSessionState }) => {
                initialStates.push(options?.initialState);
                const state = options?.initialState ?? createAgentApiInitialState('agent-1');
                return {
                    store: {
                        getState: () => state,
                        subscribe: vi.fn(() => () => {}),
                    },
                    start: vi.fn(async () => 'available' as const),
                    stop: vi.fn(),
                };
            }) as never,
        });
        const sessionTarget = {
            sessionId: 'agent-1',
            machineId: 'machine-1',
            route: 'lan',
            baseUrl: 'http://10.0.0.2:55673',
            machineKey: new Uint8Array(32),
        };
        // Reading before the target starts is the first frame of a cold session open.
        expect(sessions.getState('agent-1')?.runs.map((run) => run.id)).toEqual(['turn:p1']);
        sessions.wantOnly([sessionTarget]);
        await waitFor(() => sessions.activeSessionIds().length === 1);
        expect(initialStates[0]?.runs.map((run) => run.id)).toEqual(['turn:p1']);
        sessions.closeAll('done');
        clearAllAgentApiCache();
        overrideHotWindowStore(null);
    });

    it('retains the last snapshot across a visibility switch and seeds the next controller', async () => {
        const cached: AgentApiSessionState = {
            ...createAgentApiInitialState('agent-1'),
            availability: 'available',
            bootstrap: bootstrap as AgentApiSessionState['bootstrap'],
            runs: [],
        };
        const initialStates: Array<AgentApiSessionState | undefined> = [];
        const sessions = new AgentApiSessions({
            fetchImpl: vi.fn() as unknown as AgentApiFetch,
            getToken: vi.fn(async () => ({ token: 't1' })),
            invalidateToken: vi.fn(),
            createController: ((_input: unknown, options?: { initialState?: AgentApiSessionState }) => {
                initialStates.push(options?.initialState);
                const state = options?.initialState ?? cached;
                return {
                    store: {
                        getState: () => state,
                        subscribe: vi.fn(() => () => {}),
                    },
                    start: vi.fn(async () => 'available' as const),
                    stop: vi.fn(),
                };
            }) as never,
        });
        const sessionTarget = {
            sessionId: 'agent-1',
            machineId: 'machine-1',
            route: 'lan',
            baseUrl: 'http://10.0.0.2:55673',
            machineKey: new Uint8Array(32),
        };
        sessions.wantOnly([sessionTarget]);
        await waitFor(() => sessions.activeSessionIds().length === 1);
        expect(sessions.getState('agent-1')).toBe(cached);

        sessions.wantOnly([]);
        expect(sessions.activeSessionIds()).toEqual([]);
        expect(sessions.getState('agent-1')).toBe(cached);

        sessions.wantOnly([sessionTarget]);
        expect(initialStates[1]).toBe(cached);
        sessions.closeAll('done');
    });

    it('flushes the newest active snapshot when the manager stops', async () => {
        class MemoryStore implements HotWindowStore {
            readonly data = new Map<string, string>();
            getString(key: string): string | undefined { return this.data.get(key); }
            set(key: string, value: string): void { this.data.set(key, value); }
            delete(key: string): void { this.data.delete(key); }
            getAllKeys(): string[] { return [...this.data.keys()]; }
        }
        overrideHotWindowStore(new MemoryStore());
        let current: AgentApiSessionState = {
            ...createAgentApiInitialState('agent-1'),
            availability: 'available',
            bootstrap: bootstrap as AgentApiSessionState['bootstrap'],
            runs: [{ id: 'turn:old', status: 'completed', startedAt: 1, endedAt: 2, messages: [] }],
        };
        const sessions = new AgentApiSessions({
            fetchImpl: vi.fn() as unknown as AgentApiFetch,
            getToken: vi.fn(async () => ({ token: 't1' })),
            invalidateToken: vi.fn(),
            createController: (() => ({
                store: {
                    getState: () => current,
                    subscribe: vi.fn(() => () => {}),
                },
                start: vi.fn(async () => 'available' as const),
                stop: vi.fn(),
            })) as never,
        });
        const sessionTarget = {
            sessionId: 'agent-1',
            machineId: 'machine-1',
            route: 'lan',
            baseUrl: 'http://10.0.0.2:55673',
            machineKey: new Uint8Array(32),
        };
        sessions.wantOnly([sessionTarget]);
        await waitFor(() => sessions.activeSessionIds().length === 1);
        current = {
            ...current,
            runs: [{ id: 'turn:new', status: 'completed', startedAt: 10, endedAt: 20, messages: [] }],
        };
        sessions.flushPendingPersists();
        expect(loadAgentApiCachedState('agent-1')?.runs.map((run) => run.id)).toEqual(['turn:new']);
        sessions.closeAll('done');
        clearAllAgentApiCache();
        overrideHotWindowStore(null);
    });

    it('persists at the max-wait cap while updates never go quiet', async () => {
        class MemoryStore implements HotWindowStore {
            readonly data = new Map<string, string>();
            getString(key: string): string | undefined { return this.data.get(key); }
            set(key: string, value: string): void { this.data.set(key, value); }
            delete(key: string): void { this.data.delete(key); }
            getAllKeys(): string[] { return [...this.data.keys()]; }
        }
        overrideHotWindowStore(new MemoryStore());
        vi.useFakeTimers();
        try {
            let current: AgentApiSessionState = {
                ...createAgentApiInitialState('agent-1'),
                availability: 'available',
                bootstrap: bootstrap as AgentApiSessionState['bootstrap'],
                runs: [{ id: 'turn:old', status: 'completed', startedAt: 1, endedAt: 2, messages: [] }],
            };
            let onChange: () => void = () => {};
            const sessions = new AgentApiSessions({
                fetchImpl: vi.fn() as unknown as AgentApiFetch,
                getToken: vi.fn(async () => ({ token: 't1' })),
                invalidateToken: vi.fn(),
                createController: (() => ({
                    store: {
                        getState: () => current,
                        subscribe: (listener: () => void) => {
                            onChange = listener;
                            return () => {};
                        },
                    },
                    start: vi.fn(async () => 'available' as const),
                    stop: vi.fn(),
                })) as never,
            });
            const sessionTarget = {
                sessionId: 'agent-1',
                machineId: 'machine-1',
                route: 'lan',
                baseUrl: 'http://10.0.0.2:55673',
                machineKey: new Uint8Array(32),
            };
            sessions.wantOnly([sessionTarget]);
            await vi.advanceTimersByTimeAsync(0);
            current = {
                ...current,
                runs: [{ id: 'turn:new', status: 'running', startedAt: 10, messages: [] }],
            };
            onChange();
            // Each event resets the quiet debounce; the cap must still write the snapshot.
            for (let second = 1; second <= 15; second += 1) {
                await vi.advanceTimersByTimeAsync(1_000);
                onChange();
            }
            expect(loadAgentApiCachedState('agent-1')?.runs.map((run) => run.id)).toEqual(['turn:new']);
            sessions.closeAll('done');
        } finally {
            vi.useRealTimers();
            clearAllAgentApiCache();
            overrideHotWindowStore(null);
        }
    });

    it('records a failed send in the retained snapshot when offline and retries with the same id', async () => {
        class MemoryStore implements HotWindowStore {
            readonly data = new Map<string, string>();
            getString(key: string): string | undefined { return this.data.get(key); }
            set(key: string, value: string): void { this.data.set(key, value); }
            delete(key: string): void { this.data.delete(key); }
            getAllKeys(): string[] { return [...this.data.keys()]; }
        }
        overrideHotWindowStore(new MemoryStore());
        const cached: AgentApiSessionState = {
            ...createAgentApiInitialState('agent-1'),
            availability: 'unavailable',
            bootstrap: bootstrap as AgentApiSessionState['bootstrap'],
            runs: [],
        };
        saveAgentApiCachedState('agent-1', cached);
        const sends: Array<Record<string, unknown>> = [];
        const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
            if (String(url).includes('/v0/config')) return Promise.resolve(new Response(JSON.stringify({ config: {} }), { status: 200 }));
            const body = init?.body ? JSON.parse(String(init.body)) as Record<string, unknown> : undefined;
            if (url.endsWith('/send')) {
                sends.push(body!);
                if (sends.length === 1) return new Response(JSON.stringify({ error: 'offline' }), { status: 503 });
                return new Response(JSON.stringify({
                    message: {
                        id: body!.id,
                        role: 'user',
                        createdAt: 10,
                        metadata: {},
                        content: [{ type: 'text', text: 'hello' }],
                        status: 'pending',
                        delivery: 'steer',
                        mode,
                        runId: null,
                    },
                    cursor: '2',
                }), { status: 200 });
            }
            return new Response('{}', { status: 404 });
        }) as unknown as AgentApiFetch;
        const sessions = new AgentApiSessions({
            fetchImpl,
            getToken: vi.fn(async () => ({ token: 't1' })),
            invalidateToken: vi.fn(),
        });
        const sessionTarget = {
            sessionId: 'agent-1',
            machineId: 'machine-1',
            route: 'lan',
            baseUrl: 'http://10.0.0.2:55673',
            machineKey: new Uint8Array(32),
        };
        const body = {
            id: 'local-offline',
            text: 'hello',
            delivery: 'steer' as const,
            mode,
            profile: 'profile-1',
            clientMetadata: { sentFrom: 'web' },
        };
        try {
            await expect(sessions.send('agent-1', body, null)).rejects.toBeTruthy();
            expect(sends).toHaveLength(0);
            expect((sessions.getState('agent-1')?.pending[0] as AgentApiPendingMessage | undefined)?.localSend).toMatchObject({
                status: 'failed',
                error: 'No connection to the session',
            });

            await expect(sessions.retrySend('agent-1', 'local-offline', sessionTarget)).rejects.toBeTruthy();
            expect(sends).toHaveLength(1);
            expect(sends[0]).toMatchObject(body);
            expect((sessions.getState('agent-1')?.pending[0] as AgentApiPendingMessage | undefined)?.localSend?.status).toBe('failed');

            await sessions.retrySend('agent-1', 'local-offline', sessionTarget);
            expect(sends).toHaveLength(2);
            expect(sends[1]).toMatchObject(body);
            expect(sessions.getState('agent-1')?.pending[0]?.localSend).toBeUndefined();
            expect(loadAgentApiCachedState('agent-1')?.pending[0]?.localSend).toBeUndefined();
        } finally {
            sessions.closeAll('done');
            clearAllAgentApiCache();
            overrideHotWindowStore(null);
        }
    });

    it('sends through a target before any snapshot exists and walks its ordered addresses', async () => {
        class MemoryStore implements HotWindowStore {
            readonly data = new Map<string, string>();
            getString(key: string): string | undefined { return this.data.get(key); }
            set(key: string, value: string): void { this.data.set(key, value); }
            delete(key: string): void { this.data.delete(key); }
            getAllKeys(): string[] { return [...this.data.keys()]; }
        }
        overrideHotWindowStore(new MemoryStore());
        clearAllAgentApiCache();
        const LAN = 'http://10.0.0.2:55673';
        const RELAY = 'https://relay.example/r/' + 'a'.repeat(32);
        const calls: string[] = [];
        const fetchImpl = vi.fn(async (url: string, init?: RequestInit) => {
            calls.push(String(url));
            if (String(url).startsWith(LAN)) throw new Error('connection refused');
            if (String(url).endsWith('/send')) {
                const body = JSON.parse(String(init?.body)) as { id: string };
                return new Response(JSON.stringify({
                    message: {
                        id: body.id,
                        role: 'user',
                        createdAt: 10,
                        metadata: {},
                        content: [{ type: 'text', text: 'hello' }],
                        status: 'accepted',
                        delivery: 'steer',
                        mode,
                        runId: 'run-1',
                    },
                    cursor: '2',
                }), { status: 200 });
            }
            return new Response('{}', { status: 404 });
        }) as unknown as AgentApiFetch;
        const sessions = new AgentApiSessions({
            fetchImpl,
            getToken: vi.fn(async () => ({ token: 't1' })),
            invalidateToken: vi.fn(),
        });
        const results: Array<{ baseUrl: string; ok: boolean }> = [];
        const targetWithEndpoints = {
            sessionId: 'agent-1',
            machineId: 'machine-1',
            route: 'lan',
            baseUrl: LAN,
            sendEndpoints: [
                { baseUrl: LAN, route: 'lan', onResult: (ok: boolean) => results.push({ baseUrl: LAN, ok }) },
                { baseUrl: RELAY, route: 'relay', onResult: (ok: boolean) => results.push({ baseUrl: RELAY, ok }) },
            ],
            machineKey: new Uint8Array(32),
        };
        try {
            expect(sessions.getState('agent-1')).toBeUndefined();
            await sessions.send('agent-1', { id: 'local-1', text: 'hello', delivery: 'steer', mode }, targetWithEndpoints);
            expect(calls).toEqual([`${LAN}/v0/agents/agent-1/send`, `${RELAY}/v0/agents/agent-1/send`]);
            expect(results).toEqual([{ baseUrl: LAN, ok: false }, { baseUrl: RELAY, ok: true }]);
            expect(sessions.getState('agent-1')?.pending[0]?.localSend).toBeUndefined();
        } finally {
            sessions.closeAll('done');
            clearAllAgentApiCache();
            overrideHotWindowStore(null);
        }
    });

    it('records a failed pending bubble without a stored snapshot when no daemon address exists', async () => {
        class MemoryStore implements HotWindowStore {
            readonly data = new Map<string, string>();
            getString(key: string): string | undefined { return this.data.get(key); }
            set(key: string, value: string): void { this.data.set(key, value); }
            delete(key: string): void { this.data.delete(key); }
            getAllKeys(): string[] { return [...this.data.keys()]; }
        }
        overrideHotWindowStore(new MemoryStore());
        clearAllAgentApiCache();
        const sessions = new AgentApiSessions({
            fetchImpl: vi.fn(async () => new Response('{}', { status: 404 })) as unknown as AgentApiFetch,
            getToken: vi.fn(async () => ({ token: 't1' })),
            invalidateToken: vi.fn(),
        });
        try {
            await expect(sessions.send('agent-2', { id: 'local-2', text: 'hello' }, null, 'No daemon address for the Happy Harness Agent API (channel=server)'))
                .rejects.toMatchObject({ code: 'network' });
            expect((sessions.getState('agent-2')?.pending[0] as AgentApiPendingMessage | undefined)?.localSend).toMatchObject({
                status: 'failed',
                error: 'No daemon address for the Happy Harness Agent API (channel=server)',
            });
        } finally {
            sessions.closeAll('done');
            clearAllAgentApiCache();
            overrideHotWindowStore(null);
        }
    });
});
