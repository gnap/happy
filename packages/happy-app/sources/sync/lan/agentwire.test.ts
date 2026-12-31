import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    AGENTWIRE_SSE_PROTOCOL,
    AgentWireStream,
    SseParser,
    agentWireEventsUrl,
    daemonPayloadSessionId,
    parseAgentWireReady,
    resetAgentWireRelayCapabilityCacheForTests,
    type AgentWireFetch,
    type AgentWireStreamOptions,
    type AgentWireStreamState,
} from './agentwire';

const encoder = new TextEncoder();

function streamResponse(status = 200): {
    response: Response;
    push: (text: string) => void;
    close: () => void;
    error: (error: Error) => void;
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
        error: (error) => controller.error(error),
    };
}

function readyFrame(overrides: Partial<{
    v: number;
    protocol: string;
    sessionId: string;
    cursor: number;
    resumed: boolean;
    reason: string;
}> = {}): string {
    const ready = {
        v: 1,
        protocol: AGENTWIRE_SSE_PROTOCOL,
        sessionId: 's1',
        cursor: 0,
        resumed: false,
        ...overrides,
    };
    return `event: ready\ndata: ${JSON.stringify(ready)}\n\n`;
}

function streamOptions(overrides: Partial<AgentWireStreamOptions> = {}): AgentWireStreamOptions {
    return {
        baseUrl: 'http://10.0.0.2:55673',
        sessionId: 's1',
        machineKey: new Uint8Array(32),
        fetchImpl: vi.fn() as unknown as AgentWireFetch,
        getToken: vi.fn(async () => ({ token: 't1' })),
        invalidateToken: vi.fn(),
        clientVersion: '1.0.0-1',
        reconnectMinMs: 5,
        reconnectMaxMs: 10,
        readyTimeoutMs: 200,
        idleTimeoutMs: 200,
        ...overrides,
    };
}

async function waitFor(predicate: () => boolean, timeoutMs = 500): Promise<void> {
    const started = Date.now();
    while (!predicate()) {
        if (Date.now() - started > timeoutMs) {
            throw new Error('timed out waiting for condition');
        }
        await new Promise((resolve) => setTimeout(resolve, 2));
    }
}

afterEach(() => {
    vi.clearAllMocks();
    resetAgentWireRelayCapabilityCacheForTests();
});

describe('SseParser', () => {
    it('parses frames across arbitrary chunk boundaries, including CRLF split between chunks', () => {
        const parser = new SseParser();
        const wire = 'retry: 2000\r\n\r\nevent: ready\r\ndata: {"a":1}\r\n\r\n: keepalive\n\nevent: update\r\nid: 7\r\ndata: first\r\ndata: second\r\n\r\n';
        const frames = [
            ...parser.feed(wire.slice(0, 13)),
            ...parser.feed(wire.slice(13, 15)), // split in the middle of the CRLF
            ...parser.feed(wire.slice(15)),
        ];
        expect(parser.suggestedRetryMs).toBe(2000);
        expect(frames).toEqual([
            { event: 'ready', data: '{"a":1}' },
            { event: 'update', data: 'first\nsecond', id: '7' },
        ]);
    });

    it('ignores comments and fields it does not know', () => {
        const parser = new SseParser();
        expect(parser.feed(': keepalive\n\n')).toEqual([]);
        expect(parser.feed('foo: bar\n\n')).toEqual([]);
        expect(parser.feed('event: close\n\n')).toEqual([{ event: 'close', data: '' }]);
    });
});

describe('ready parsing', () => {
    it('accepts only the versioned protocol handshake', () => {
        expect(parseAgentWireReady(JSON.stringify({
            v: 1,
            protocol: AGENTWIRE_SSE_PROTOCOL,
            sessionId: 's1',
            cursor: 4,
            resumed: true,
        }))).toMatchObject({ sessionId: 's1', cursor: 4, resumed: true });
        expect(parseAgentWireReady(JSON.stringify({ v: 2, protocol: AGENTWIRE_SSE_PROTOCOL }))).toBeNull();
        expect(parseAgentWireReady('not-json')).toBeNull();
    });

    it('builds the session-scoped path for both LAN and relay base URLs', () => {
        expect(agentWireEventsUrl('http://10.0.0.2:55673/', 's 1'))
            .toBe('http://10.0.0.2:55673/agentwire/v1/sessions/s%201/events');
        expect(agentWireEventsUrl('https://relay.example/r/' + 'a'.repeat(32), 's1'))
            .toBe('https://relay.example/r/' + 'a'.repeat(32) + '/agentwire/v1/sessions/s1/events');
    });
});

describe('daemonPayloadSessionId', () => {
    it('extracts the session from update, ephemeral and delivery frames', () => {
        expect(daemonPayloadSessionId({ id: 'lan-3', body: { t: 'log-entry', id: 's1' } })).toBe('s1');
        expect(daemonPayloadSessionId({ id: 'lan-4', body: { t: 'new-message', sid: 's2' } })).toBe('s2');
        expect(daemonPayloadSessionId({ type: 'activity', id: 's3', active: true })).toBe('s3');
        expect(daemonPayloadSessionId({ sessionId: 's4', localId: 'l1', delivered: true })).toBe('s4');
    });

    it('does not mistake the outer update frame counter for a session id', () => {
        expect(daemonPayloadSessionId({ id: 'lan-9', body: { t: 'lifecycle', revision: 2 } })).toBeNull();
        expect(daemonPayloadSessionId({ id: 'lan-9', body: { t: 'memory.changed' } })).toBeNull();
        expect(daemonPayloadSessionId(null)).toBeNull();
    });
});

describe('AgentWireStream', () => {
    it('opens the session stream with bearer auth and delivers ready/update frames', async () => {
        const response = streamResponse();
        const fetchImpl = vi.fn(async () => response.response) as unknown as AgentWireFetch;
        const states: AgentWireStreamState[] = [];
        const events: unknown[] = [];
        const ready = vi.fn();
        const stream = new AgentWireStream(streamOptions({
            fetchImpl,
            onState: (state) => states.push(state),
            onEvent: (event) => events.push(event),
            onReady: ready,
        }));

        stream.start();
        await waitFor(() => (fetchImpl as unknown as { mock: { calls: unknown[] } }).mock.calls.length === 1);
        const init = (fetchImpl as unknown as { mock: { calls: [string, RequestInit][] } }).mock.calls[0]![1];
        expect((fetchImpl as unknown as { mock: { calls: [string][] } }).mock.calls[0]![0])
            .toBe('http://10.0.0.2:55673/agentwire/v1/sessions/s1/events');
        expect((init.headers as Record<string, string>).accept).toBe('text/event-stream');
        expect((init.headers as Record<string, string>).authorization).toBe('Bearer t1');
        expect((init.headers as Record<string, string>)['x-happy-client-version']).toBe('1.0.0-1');
        expect((init.headers as Record<string, string>)['cache-control']).toBeUndefined();

        response.push('retry: 2000\n\n');
        response.push(readyFrame());
        response.push('event: update\ndata: {"body":{"t":"log-grew","id":"s1"}}\n\n');
        await waitFor(() => events.length === 1);
        expect(ready).toHaveBeenCalledWith(expect.objectContaining({ resumed: false }), false);
        expect(events[0]).toEqual({
            event: 'update',
            payload: { body: { t: 'log-grew', id: 's1' } },
        });
        expect(states).toContain('live');

        stream.close();
        expect(states[states.length - 1]).toBe('closed');
    });

    it('reconnects with Last-Event-ID and reports the resumed handshake', async () => {
        const first = streamResponse();
        const second = streamResponse();
        let call = 0;
        const fetchImpl = vi.fn(async () => (++call === 1 ? first.response : second.response)) as unknown as AgentWireFetch;
        const ready = vi.fn();
        const stream = new AgentWireStream(streamOptions({ fetchImpl, onReady: ready }));

        stream.start();
        await waitFor(() => call === 1);
        first.push(readyFrame({ cursor: 6 }));
        first.push('event: update\nid: 7\ndata: {"body":{"t":"log-entry","id":"s1"}}\n\n');
        await waitFor(() => ready.mock.calls.length === 1);
        first.error(new Error('network dropped'));

        await waitFor(() => call === 2);
        const secondInit = (fetchImpl as unknown as { mock: { calls: [string, RequestInit][] } }).mock.calls[1]![1];
        expect((secondInit.headers as Record<string, string>)['last-event-id']).toBe('7');
        second.push(readyFrame({ cursor: 7, resumed: true }));
        await waitFor(() => ready.mock.calls.length === 2);
        expect(ready.mock.calls[1]).toEqual([expect.objectContaining({ resumed: true }), true]);
        stream.close();
    });

    it('replaces a 401 token once before opening the stream', async () => {
        const second = streamResponse();
        let call = 0;
        const fetchImpl = vi.fn(async () => {
            call += 1;
            return call === 1
                ? new Response('unauthorized', { status: 401 })
                : second.response;
        }) as unknown as AgentWireFetch;
        const tokens = ['t1', 't2'];
        const getToken = vi.fn(async () => ({ token: tokens.shift() ?? 't2' }));
        const invalidateToken = vi.fn();
        const ready = vi.fn();
        const stream = new AgentWireStream(streamOptions({ fetchImpl, getToken, invalidateToken, onReady: ready }));

        stream.start();
        await waitFor(() => call === 2);
        expect(invalidateToken).toHaveBeenCalledWith('http://10.0.0.2:55673');
        const secondInit = (fetchImpl as unknown as { mock: { calls: [string, RequestInit][] } }).mock.calls[1]![1];
        expect((secondInit.headers as Record<string, string>).authorization).toBe('Bearer t2');
        second.push(readyFrame());
        await waitFor(() => ready.mock.calls.length === 1);
        stream.close();
    });

    it('reports an old daemon or relay as unsupported and stops retrying', async () => {
        const fetchImpl = vi.fn(async () => new Response('{"error":"agentwire-sse-unsupported"}', { status: 501 })) as unknown as AgentWireFetch;
        const onUnsupported = vi.fn();
        const stream = new AgentWireStream(streamOptions({ fetchImpl, onUnsupported }));

        stream.start();
        await waitFor(() => onUnsupported.mock.calls.length === 1);
        expect(onUnsupported.mock.calls[0]![0]).toContain('501');
        await new Promise((resolve) => setTimeout(resolve, 30));
        expect(fetchImpl).toHaveBeenCalledTimes(1);
    });

    it('rejects an unrecognized ready protocol as unsupported', async () => {
        const response = streamResponse();
        const fetchImpl = vi.fn(async () => response.response) as unknown as AgentWireFetch;
        const onUnsupported = vi.fn();
        const stream = new AgentWireStream(streamOptions({ fetchImpl, onUnsupported }));
        stream.start();
        await waitFor(() => (fetchImpl as unknown as { mock: { calls: unknown[] } }).mock.calls.length === 1);
        response.push(readyFrame({ protocol: 'some-future-protocol' }));
        await waitFor(() => onUnsupported.mock.calls.length === 1);
        expect(onUnsupported.mock.calls[0]![0]).toContain('ready');
    });

    it('falls back before opening SSE when an old relay does not advertise agentwire-sse', async () => {
        const relayBase = `https://relay.example/r/${'a'.repeat(32)}`;
        const fetchImpl = vi.fn(async () => new Response(
            JSON.stringify({ ok: true, daemons: 18 }),
            { status: 200, headers: { 'content-type': 'application/json' } },
        )) as unknown as AgentWireFetch;
        const getToken = vi.fn(async () => ({ token: 't1' }));
        const onUnsupported = vi.fn();
        const stream = new AgentWireStream(streamOptions({
            baseUrl: relayBase,
            fetchImpl,
            getToken,
            onUnsupported,
        }));

        stream.start();
        await waitFor(() => onUnsupported.mock.calls.length === 1);
        expect(onUnsupported.mock.calls[0]![0]).toContain('advertise');
        expect(getToken).not.toHaveBeenCalled();
        expect(fetchImpl).toHaveBeenCalledTimes(1);
        const call = (fetchImpl as unknown as { mock: { calls: [string, RequestInit][] } }).mock.calls[0]!;
        expect(call[0]).toBe('https://relay.example/health');
    });

    it('opens the relay AgentWire path after /health advertises the feature', async () => {
        const relayBase = `https://relay.example/r/${'b'.repeat(32)}`;
        const response = streamResponse();
        let call = 0;
        const fetchImpl = vi.fn(async () => {
            call += 1;
            if (call === 1) {
                return new Response(
                    JSON.stringify({ ok: true, daemons: 1, features: ['agentwire-sse'] }),
                    { status: 200, headers: { 'content-type': 'application/json' } },
                );
            }
            return response.response;
        }) as unknown as AgentWireFetch;
        const ready = vi.fn();
        const stream = new AgentWireStream(streamOptions({
            baseUrl: relayBase,
            fetchImpl,
            onReady: ready,
        }));

        stream.start();
        await waitFor(() => call === 2);
        const callArgs = (fetchImpl as unknown as { mock: { calls: [string, RequestInit][] } }).mock.calls[1]!;
        expect(callArgs[0]).toBe(`https://relay.example/r/${'b'.repeat(32)}/agentwire/v1/sessions/s1/events`);
        expect((callArgs[1].headers as Record<string, string>).authorization).toBe('Bearer t1');
        response.push(readyFrame());
        await waitFor(() => ready.mock.calls.length === 1);
        stream.close();
    });

    it('retries instead of treating a failing relay health endpoint as unsupported', async () => {
        const relayBase = `https://relay.example/r/${'c'.repeat(32)}`;
        const fetchImpl = vi.fn(async () => new Response('unavailable', { status: 503 })) as unknown as AgentWireFetch;
        const onUnsupported = vi.fn();
        const stream = new AgentWireStream(streamOptions({
            baseUrl: relayBase,
            fetchImpl,
            onUnsupported,
        }));

        stream.start();
        await waitFor(() => (fetchImpl as unknown as { mock: { calls: unknown[] } }).mock.calls.length >= 2);
        expect(onUnsupported).not.toHaveBeenCalled();
        stream.close();
    });

    it('reconnects after the daemon closes the stream and stops cleanly when closed', async () => {
        const first = streamResponse();
        const second = streamResponse();
        let call = 0;
        const fetchImpl = vi.fn(async () => (++call === 1 ? first.response : second.response)) as unknown as AgentWireFetch;
        const stream = new AgentWireStream(streamOptions({ fetchImpl }));

        stream.start();
        await waitFor(() => call === 1);
        first.push(readyFrame());
        first.push('event: close\ndata: {}\n\n');
        await waitFor(() => call === 2);
        stream.close();
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(call).toBe(2);
    });

    it('forces a fresh stream when a live connection stops producing bytes', async () => {
        const first = streamResponse();
        const second = streamResponse();
        let call = 0;
        const ready = vi.fn();
        const fetchImpl = vi.fn(async () => (++call === 1 ? first.response : second.response)) as unknown as AgentWireFetch;
        const stream = new AgentWireStream(streamOptions({
            fetchImpl,
            onReady: ready,
            staleTimeoutMs: 50,
            idleTimeoutMs: 10_000,
            connectTimeoutMs: 10_000,
        }));
        stream.start();
        await waitFor(() => call === 1);
        first.push(readyFrame({ cursor: 3 }));
        await waitFor(() => ready.mock.calls.length === 1);
        expect(stream.getDiagnostics().state).toBe('live');

        expect(stream.maintainConnection(Date.now() + 60)).toBe(true);
        await waitFor(() => call === 2);
        second.push(readyFrame({ cursor: 3, resumed: true }));
        await waitFor(() => ready.mock.calls.length === 2);
        expect(stream.getDiagnostics().maintenanceResets).toBe(1);
        stream.close();
    });
});
