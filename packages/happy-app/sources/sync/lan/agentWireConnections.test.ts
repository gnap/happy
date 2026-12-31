import { afterEach, describe, expect, it, vi } from 'vitest';
import { AgentWireConnections, type AgentWireTarget, type AgentWireStreamLike } from './agentWireConnections';
import type { AgentWireStreamOptions } from './agentwire';

const target = (overrides: Partial<AgentWireTarget> = {}): AgentWireTarget => ({
    sessionId: 's1',
    machineId: 'm1',
    route: 'lan',
    baseUrl: 'http://10.0.0.2:55673',
    machineKey: new Uint8Array(32),
    ...overrides,
});

type FakeStream = AgentWireStreamLike & {
    options: AgentWireStreamOptions;
    emitState: (state: 'connecting' | 'live' | 'retrying' | 'unsupported' | 'closed') => void;
    emitReady: (resumed?: boolean) => void;
    emitUnsupported: (reason?: string) => void;
    emitUpdate: (payload: unknown) => void;
};

function harness(options: { cooldownMs?: number } = {}) {
    const created: FakeStream[] = [];
    const onUpdate = vi.fn();
    const onEphemeral = vi.fn();
    const onReady = vi.fn();
    const onLiveChange = vi.fn();
    const onUnsupported = vi.fn();
    const onRetryWanted = vi.fn();
    const connections = new AgentWireConnections({
        fetchImpl: vi.fn() as unknown as AgentWireStreamOptions['fetchImpl'],
        getToken: vi.fn(async () => ({ token: 't' })),
        invalidateToken: vi.fn(),
        onUpdate,
        onEphemeral,
        onReady,
        onLiveChange,
        onUnsupported,
        onRetryWanted,
        cooldownMs: options.cooldownMs ?? 10,
        createStream: (streamOptions) => {
            const fake: FakeStream = {
                options: streamOptions,
                start: vi.fn(),
                close: vi.fn(),
                reconnectNow: vi.fn(),
                maintainConnection: vi.fn(() => false),
                getDiagnostics: vi.fn(() => ({ state: 'live' })),
                emitState: (state) => streamOptions.onState?.(state),
                emitReady: (resumed = false) => streamOptions.onReady?.({
                    v: 1,
                    protocol: 'agentwire-sse-v1',
                    sessionId: 's1',
                    cursor: 0,
                    resumed,
                }, false),
                emitUnsupported: (reason = 'status 501') => streamOptions.onUnsupported?.(reason),
                emitUpdate: (payload) => streamOptions.onEvent?.({ event: 'update', payload }),
            };
            created.push(fake);
            return fake;
        },
    });
    return { connections, created, onUpdate, onEphemeral, onReady, onLiveChange, onUnsupported, onRetryWanted };
}

afterEach(() => {
    vi.clearAllMocks();
});

describe('AgentWireConnections', () => {
    it('starts one stream per desired session and ignores repeated same targets', () => {
        const h = harness();
        h.connections.wantOnly([target()]);
        h.connections.wantOnly([target()]);
        expect(h.created).toHaveLength(1);
        expect(h.created[0]!.start).toHaveBeenCalledTimes(1);

        h.created[0]!.emitUpdate({ body: { t: 'log-grew', id: 's1' } });
        expect(h.onUpdate).toHaveBeenCalledWith(target(), { body: { t: 'log-grew', id: 's1' } });
    });

    it('passes the watchdog clock through to every held stream', () => {
        const h = harness();
        h.connections.wantOnly([target({ sessionId: 's1' }), target({ sessionId: 's2' })]);
        h.connections.maintainConnection(999);
        expect(h.created[0]!.maintainConnection).toHaveBeenCalledWith(999);
        expect(h.created[1]!.maintainConnection).toHaveBeenCalledWith(999);
        const diagnostics = h.connections.getDiagnostics();
        expect(diagnostics).toHaveLength(2);
        expect(diagnostics[0]!.stream).toEqual({ state: 'live' });
    });

    it('reports live only on transition and starts no stream while an unsupported endpoint cools down', async () => {
        const h = harness({ cooldownMs: 10 });
        h.connections.wantOnly([target()]);
        const stream = h.created[0]!;
        stream.emitState('live');
        stream.emitState('live');
        expect(h.connections.isLive('s1')).toBe(true);
        expect(h.onLiveChange).toHaveBeenCalledTimes(1);
        expect(h.onLiveChange).toHaveBeenLastCalledWith('s1', true, target());

        stream.emitUnsupported();
        expect(h.connections.isLive('s1')).toBe(false);
        expect(h.onLiveChange).toHaveBeenLastCalledWith('s1', false, target());
        expect(h.onUnsupported).toHaveBeenCalledWith(target(), 'status 501');

        h.connections.wantOnly([target()]);
        expect(h.created).toHaveLength(1);

        await new Promise((resolve) => setTimeout(resolve, 25));
        expect(h.onRetryWanted).toHaveBeenCalledWith('s1');
        h.connections.wantOnly([target()]);
        expect(h.created).toHaveLength(2);
    });

    it('closes the old stream when the route or address moves', () => {
        const h = harness();
        h.connections.wantOnly([target()]);
        h.connections.wantOnly([target({ route: 'relay', baseUrl: 'https://relay.example/r/' + 'a'.repeat(32) })]);
        expect(h.created).toHaveLength(2);
        expect(h.created[0]!.close).toHaveBeenCalledTimes(1);
    });

    it('drops streams for sessions that are no longer visible and reconnects active ones', () => {
        const h = harness();
        h.connections.wantOnly([target()]);
        const stream = h.created[0]!;
        h.connections.reconnectNow();
        expect(stream.reconnectNow).toHaveBeenCalledTimes(1);

        h.connections.wantOnly([]);
        expect(stream.close).toHaveBeenCalledTimes(1);
        expect(h.connections.liveSessionIds()).toEqual([]);
    });

    it('tells the caller when a live stream loses liveness and closes all on teardown', () => {
        const h = harness();
        h.connections.wantOnly([target()]);
        const stream = h.created[0]!;
        stream.emitState('live');
        stream.emitState('retrying');
        expect(h.connections.isLive('s1')).toBe(false);
        expect(h.onLiveChange).toHaveBeenLastCalledWith('s1', false, target());

        stream.emitState('live');
        h.connections.closeAll('stopped');
        expect(stream.close).toHaveBeenCalledTimes(1);
        expect(h.onLiveChange).toHaveBeenLastCalledWith('s1', false, target());
        expect(h.connections.liveSessionIds()).toEqual([]);
    });
});
