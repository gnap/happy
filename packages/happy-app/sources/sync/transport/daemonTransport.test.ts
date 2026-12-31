import { afterEach, describe, expect, it, vi } from 'vitest';
import {
    createTransportFetch,
    fetchThroughDaemonTransport,
    parseRelayRouteUrl,
    resetActiveRelayTransportForTests,
    setActiveRelayTransport,
    type RelayTransportHub,
} from './daemonTransport';

const TAG = 'a'.repeat(32);
const RELAY = `https://relay.example/r/${TAG}`;

function fakeHub(overrides: Partial<RelayTransportHub> = {}): RelayTransportHub & {
    fetchHttp: ReturnType<typeof vi.fn>;
    openHttpStream: ReturnType<typeof vi.fn>;
} {
    const fetchHttp = vi.fn(async () => new Response('ok', { status: 200 }));
    const openHttpStream = vi.fn(async () => new Response('stream', { status: 200 }));
    return {
        getOrigin: () => 'https://relay.example',
        matchesOrigin: (origin: string) => origin === 'https://relay.example',
        supportsHttp: () => true,
        supportsHttpStream: () => true,
        isConnected: () => true,
        fetchHttp,
        openHttpStream,
        ...overrides,
    } as RelayTransportHub & {
        fetchHttp: ReturnType<typeof vi.fn>;
        openHttpStream: ReturnType<typeof vi.fn>;
    };
}

afterEach(() => {
    resetActiveRelayTransportForTests();
    vi.clearAllMocks();
});

describe('daemonTransport', () => {
    it('parses relay route URLs into tag and daemon path', () => {
        expect(parseRelayRouteUrl(`${RELAY}/lan/sessions?x=1`)).toEqual({
            origin: 'https://relay.example',
            tag: TAG,
            path: '/lan/sessions?x=1',
        });
        expect(parseRelayRouteUrl('http://10.0.0.2:55673/lan/sessions')).toBeNull();
    });

    it('falls back to direct fetch when no hub or capability is active', async () => {
        const direct = vi.fn(async () => new Response('direct', { status: 200 }));
        const response = await fetchThroughDaemonTransport(`${RELAY}/lan/sessions`, {}, direct);
        expect(await response.text()).toBe('direct');
        expect(direct).toHaveBeenCalledTimes(1);

        const hub = fakeHub({ supportsHttp: () => false });
        setActiveRelayTransport(hub);
        await fetchThroughDaemonTransport(`${RELAY}/lan/sessions`, {}, direct);
        expect(direct).toHaveBeenCalledTimes(2);
        expect(hub.fetchHttp).not.toHaveBeenCalled();
    });

    it('routes unary relay requests through the hub once negotiated', async () => {
        const hub = fakeHub();
        setActiveRelayTransport(hub);
        const direct = vi.fn(async () => new Response('direct'));
        const init = { method: 'POST', headers: { authorization: 'Bearer t' }, body: '{"x":1}' };
        const response = await fetchThroughDaemonTransport(`${RELAY}/lan/sessions?x=1`, init, direct);
        expect(await response.text()).toBe('ok');
        expect(direct).not.toHaveBeenCalled();
        expect(hub.fetchHttp).toHaveBeenCalledWith(TAG, '/lan/sessions?x=1', init);
    });

    it('routes event-stream requests over a hub stream', async () => {
        const hub = fakeHub();
        setActiveRelayTransport(hub);
        const direct = vi.fn(async () => new Response('direct'));
        const init = { headers: { accept: 'text/event-stream' }, signal: new AbortController().signal };
        const response = await fetchThroughDaemonTransport(`${RELAY}/agentwire/v1/sessions/s1/events`, init, direct);
        expect(await response.text()).toBe('stream');
        expect(direct).not.toHaveBeenCalled();
        expect(hub.openHttpStream).toHaveBeenCalledWith(TAG, '/agentwire/v1/sessions/s1/events', init);
        expect(hub.fetchHttp).not.toHaveBeenCalled();
    });

    it('does not fall back direct once the hub advertised support but is disconnected', async () => {
        const hub = fakeHub({
            isConnected: () => false,
            fetchHttp: vi.fn(async () => { throw new Error('relay hub is not connected'); }),
        });
        setActiveRelayTransport(hub);
        const direct = vi.fn(async () => new Response('direct'));
        await expect(fetchThroughDaemonTransport(`${RELAY}/lan/sessions`, {}, direct)).rejects.toThrow('not connected');
        expect(direct).not.toHaveBeenCalled();
    });

    it('falls back for unsupported body shapes and direct LAN URLs', async () => {
        const hub = fakeHub();
        setActiveRelayTransport(hub);
        const direct = vi.fn(async () => new Response('direct'));
        const form = new FormData();
        await fetchThroughDaemonTransport(`${RELAY}/lan/spawn`, { method: 'POST', body: form }, direct);
        await fetchThroughDaemonTransport('http://10.0.0.2:55673/lan/sessions', {}, direct);
        expect(direct).toHaveBeenCalledTimes(2);
        expect(hub.fetchHttp).not.toHaveBeenCalled();
    });

    it('createTransportFetch keeps the supplied direct fetch as its fallback', async () => {
        const direct = vi.fn(async () => new Response('fallback'));
        const wrapped = createTransportFetch(direct);
        const response = await wrapped('http://10.0.0.2:55673/lan/sessions');
        expect(await response.text()).toBe('fallback');
        expect(direct).toHaveBeenCalledTimes(1);
    });
});
