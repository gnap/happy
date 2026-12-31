import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentApiEventStream, agentApiStreamUrl, type AgentApiEventStreamOptions } from './stream';
import type { AgentApiFetch } from './client';

const encoder = new TextEncoder();

function streamResponse(status = 200): {
    response: Response;
    push: (text: string) => void;
    close: () => void;
} {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({
        start(c) {
            controller = c;
        },
    });
    return {
        response: new Response(body, {
            status,
            headers: { 'content-type': 'text/event-stream' },
        }),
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

function options(overrides: Partial<AgentApiEventStreamOptions> = {}): AgentApiEventStreamOptions {
    return {
        baseUrl: 'http://10.0.0.2:55673',
        agentId: 'agent-1',
        machineKey: new Uint8Array(32),
        fetchImpl: vi.fn() as unknown as AgentApiFetch,
        getToken: vi.fn(async () => ({ token: 't1' })),
        invalidateToken: vi.fn(),
        clientVersion: '1.0.0-1',
        reconnectMinMs: 5,
        reconnectMaxMs: 10,
        connectTimeoutMs: 200,
        idleTimeoutMs: 200,
        ...overrides,
    };
}

afterEach(() => {
    vi.clearAllMocks();
});

describe('AgentApiEventStream', () => {
    it('builds a session-filtered stream URL', () => {
        expect(agentApiStreamUrl('http://10.0.0.2:55673/', 's 1'))
            .toBe('http://10.0.0.2:55673/v0/events/stream?agentId=s%201');
        expect(agentApiStreamUrl('https://relay.example/r/' + 'a'.repeat(32), 'a1'))
            .toBe('https://relay.example/r/' + 'a'.repeat(32) + '/v0/events/stream?agentId=a1');
    });

    it('parses event envelopes, tracks cursors and reconnects with Last-Event-ID', async () => {
        const sockets: Array<ReturnType<typeof streamResponse>> = [];
        const fetchImpl = vi.fn(async () => {
            const socket = streamResponse();
            sockets.push(socket);
            return socket.response;
        }) as unknown as AgentApiFetch;
        const events: unknown[] = [];
        const states: string[] = [];
        const lives: boolean[] = [];
        const stream = new AgentApiEventStream(options({
            fetchImpl,
            onEvent: (event) => events.push(event),
            onState: (state) => states.push(state),
            onLive: (reconnected) => lives.push(reconnected),
        }));
        stream.start();
        await waitFor(() => sockets.length === 1);
        await waitFor(() => lives.length === 1);
        expect(lives).toEqual([false]);
        sockets[0]!.push(
            'id: 7\n' +
            'event: message.delta\n' +
            'data: {"type":"message.delta","cursor":"7","payload":{"agentId":"agent-1","runId":"turn:t1","messageId":"a1","blockIndex":0,"offset":0,"append":"hi"}}\n\n',
        );
        await waitFor(() => events.length === 1);
        expect(events[0]).toMatchObject({
            type: 'message.delta',
            cursor: '7',
            payload: { append: 'hi' },
        });

        sockets[0]!.close();
        await waitFor(() => sockets.length === 2);
        const headers = new Headers((fetchImpl as unknown as { mock: { calls: Array<[string, RequestInit]> } }).mock.calls[1]![1].headers);
        expect(headers.get('last-event-id')).toBe('7');
        expect(headers.get('authorization')).toBe('Bearer t1');
        expect((fetchImpl as unknown as { mock: { calls: Array<[string]> } }).mock.calls[1]![0])
            .toBe('http://10.0.0.2:55673/v0/events/stream?agentId=agent-1');
        await waitFor(() => lives.length === 2);
        expect(lives[1]).toBe(true);
        expect(states).toContain('live');
        stream.close();
        expect(states[states.length - 1]).toBe('closed');
    });

    it('refreshes a 401 once and reports old daemons as unsupported', async () => {
        let calls = 0;
        const fetchImpl = vi.fn(async () => {
            calls += 1;
            if (calls === 1) return new Response('{"error":"unauthorized"}', { status: 401 });
            return streamResponse().response;
        }) as unknown as AgentApiFetch;
        const invalidateToken = vi.fn();
        const stream = new AgentApiEventStream(options({ fetchImpl, invalidateToken }));
        stream.start();
        await waitFor(() => calls >= 2);
        stream.close();
        expect(invalidateToken).toHaveBeenCalledTimes(1);

        const unsupportedReasons: string[] = [];
        const unsupportedStates: string[] = [];
        const old = new AgentApiEventStream(options({
            fetchImpl: vi.fn(async () => new Response('{"error":"no route"}', { status: 404 })) as unknown as AgentApiFetch,
            onUnsupported: (reason) => unsupportedReasons.push(reason),
            onState: (state) => unsupportedStates.push(state),
        }));
        old.start();
        await waitFor(() => unsupportedReasons.length === 1);
        expect(unsupportedStates[unsupportedStates.length - 1]).toBe('unsupported');
        old.close();
    });

    it('ignores malformed frames and still delivers the next valid event', async () => {
        const socket = streamResponse();
        const events: unknown[] = [];
        const stream = new AgentApiEventStream(options({
            fetchImpl: vi.fn(async () => socket.response) as unknown as AgentApiFetch,
            onEvent: (event) => events.push(event),
        }));
        stream.start();
        await waitFor(() => true);
        socket.push('data: not-json\n\n');
        socket.push('data: {"type":"unknown.future","cursor":"2","payload":{}}\n\n');
        socket.push('data: {"type":"run.finished","cursor":"3","payload":{"agentId":"agent-1","run":{"id":"turn:t1","status":"completed"}}}\n\n');
        await waitFor(() => events.length === 2);
        expect(events[1]).toMatchObject({ type: 'run.finished', cursor: '3' });
        stream.close();
    });

    it('closes a live stream without leaving an unhandled AbortError from reader.cancel()', async () => {
        const abortError = new DOMException('The operation was aborted.', 'AbortError');
        let onLive!: () => void;
        const live = new Promise<void>((resolve) => { onLive = resolve; });
        const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
            let closed = false;
            const body = new ReadableStream<Uint8Array>({
                start(controller) {
                    init?.signal?.addEventListener('abort', () => {
                        if (closed) return;
                        closed = true;
                        try { controller.error(abortError); } catch { /* already closed */ }
                    }, { once: true });
                },
                cancel() {
                    closed = true;
                },
            });
            return new Response(body, {
                status: 200,
                headers: { 'content-type': 'text/event-stream' },
            });
        }) as unknown as AgentApiFetch;
        const rejections: unknown[] = [];
        const onUnhandled = (reason: unknown) => { rejections.push(reason); };
        process.on('unhandledRejection', onUnhandled);
        try {
            const stream = new AgentApiEventStream(options({
                fetchImpl,
                onLive: () => onLive(),
            }));
            stream.start();
            await live;
            stream.close();
            await new Promise((resolve) => setTimeout(resolve, 30));
            expect(rejections).toEqual([]);
        } finally {
            process.off('unhandledRejection', onUnhandled);
        }
    });

    it('does not let an aborted attempt retry over a fresh reconnect', async () => {
        let calls = 0;
        const sockets: Array<ReturnType<typeof streamResponse>> = [];
        const fetchImpl = vi.fn(async (_url: string, init?: RequestInit) => {
            calls += 1;
            if (calls === 1) {
                return await new Promise<Response>((_resolve, reject) => {
                    init?.signal?.addEventListener('abort', () => reject(new Error('Fetch request has been canceled')), { once: true });
                });
            }
            const socket = streamResponse();
            sockets.push(socket);
            return socket.response;
        }) as unknown as AgentApiFetch;
        const states: string[] = [];
        const stream = new AgentApiEventStream(options({
            fetchImpl,
            onState: (state) => states.push(state),
            reconnectMaxMs: 100,
        }));
        stream.start();
        await waitFor(() => calls === 1);
        stream.reconnectNow();
        await waitFor(() => sockets.length === 1);
        await waitFor(() => stream['state'] === 'live');
        // The first attempt's abort rejection must not schedule another retry after the fresh
        // attempt already went live.
        await new Promise((resolve) => setTimeout(resolve, 150));
        expect(calls).toBe(2);
        expect(states).not.toContain('retrying');
        stream.close();
    });

    it('forces a fresh stream when a live connection stops producing bytes', async () => {
        const sockets: Array<ReturnType<typeof streamResponse>> = [];
        const fetchImpl = vi.fn(async () => {
            const socket = streamResponse();
            sockets.push(socket);
            return socket.response;
        }) as unknown as AgentApiFetch;
        const live: boolean[] = [];
        const stream = new AgentApiEventStream(options({
            fetchImpl,
            staleTimeoutMs: 50,
            idleTimeoutMs: 10_000,
            connectTimeoutMs: 10_000,
            onLive: (reconnected) => live.push(reconnected),
        }));
        stream.start();
        await waitFor(() => sockets.length === 1);
        await waitFor(() => stream.getDiagnostics().state === 'live');
        expect(stream.getDiagnostics().lastByteAt).not.toBeNull();

        // A black-holed TCP flow can leave the old abort unsettled. The watchdog must replace the
        // stream by generation anyway.
        expect(stream.maintainConnection(Date.now() + 60)).toBe(true);
        await waitFor(() => sockets.length === 2);
        await waitFor(() => live.length === 2);
        expect(live).toEqual([false, true]);
        expect(stream.getDiagnostics().maintenanceResets).toBe(1);
        expect(stream.getDiagnostics().lastMaintenanceResetAt).not.toBeNull();
        stream.close();
    });

    it('forces a fresh stream when connecting is stuck past the timeout', async () => {
        let calls = 0;
        const sockets: Array<ReturnType<typeof streamResponse>> = [];
        const fetchImpl = vi.fn(async () => {
            calls += 1;
            if (calls === 1) {
                return await new Promise<Response>(() => undefined);
            }
            const socket = streamResponse();
            sockets.push(socket);
            return socket.response;
        }) as unknown as AgentApiFetch;
        const stream = new AgentApiEventStream(options({
            fetchImpl,
            connectTimeoutMs: 50,
            staleTimeoutMs: 10_000,
        }));
        stream.start();
        await waitFor(() => calls === 1);
        expect(stream.maintainConnection(Date.now() + 60_000)).toBe(true);
        await waitFor(() => calls === 2);
        await waitFor(() => stream.getDiagnostics().state === 'live');
        stream.close();
    });
});
