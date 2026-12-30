import { describe, expect, it, vi } from 'vitest';
import { DaemonConnections, type DaemonTarget } from './daemonConnections';
import type { LanSocketHandle } from './socket';

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

const target = (over: Partial<DaemonTarget> = {}): DaemonTarget => ({
    route: 'lan',
    baseUrl: 'http://10.0.0.2:55673',
    machineId: 'm1',
    machineKey: new Uint8Array(32),
    ...over,
});

const fakeHandle = (baseUrl: string): LanSocketHandle => ({
    baseUrl,
    send: vi.fn(() => true),
    ping: vi.fn(() => true),
    close: vi.fn(),
} as unknown as LanSocketHandle);

/** A manager wired to a fake opener that records what it was asked for. */
function makeManager(overrides: { resumeProbeMs?: number | null; openTimeoutMs?: number; heartbeat?: { intervalMs: number; timeoutMs: number }; retryDelayMs?: number } = {}) {
    const opens: { target: DaemonTarget; handlers: any; handle: LanSocketHandle }[] = [];
    const state: [string, unknown][] = [];
    const dropped: string[] = [];
    const unusable: { machineId: string; route: string; baseUrl: string; reason: string }[] = [];
    const manager = new DaemonConnections({
        open: async (t, handlers) => {
            const handle = { baseUrl: t.baseUrl, send: vi.fn(() => true), ping: vi.fn(() => true), close: vi.fn() } as unknown as LanSocketHandle;
            opens.push({ target: t, handlers, handle });
            return handle;
        },
        onUpdate: () => {},
        onDelivered: () => {},
        onDropped: (t) => { dropped.push(t.machineId); },
        onAddressUnusable: (t, reason) => { unusable.push({ machineId: t.machineId, route: t.route, baseUrl: t.baseUrl, reason }); },
        onStateChange: (route, s) => { state.push([route, s]); },
        log: () => {},
        retryDelayMs: () => overrides.retryDelayMs ?? 0,
        heartbeat: overrides.heartbeat ?? { intervalMs: 1, timeoutMs: 4 },
        // `null` means "let the manager choose", which is what the per-route deadlines need.
        resumeProbeMs: overrides.resumeProbeMs === null ? undefined : overrides.resumeProbeMs ?? 60_000,
        openTimeoutMs: overrides.openTimeoutMs,
    });
    return { manager, opens, state, dropped, unusable };
}

describe('DaemonConnections', () => {
    it('opens one connection per route, however many times it is asked', async () => {
        const { manager, opens } = makeManager();
        manager.want(target());
        manager.want(target());
        await tick();
        manager.want(target());
        await tick();
        expect(opens).toHaveLength(1);
        expect(manager.has('m1', 'lan')).toBe(true);
        expect(manager.connectedCount).toBe(1);
    });

    it('keeps one open to one route even when the asks arrive before it resolves', async () => {
        // The failure this replaces: several sessions read at once after a resume, each passed the
        // "is there one already?" check while the first was still opening, and each opened its own.
        const { manager, opens } = makeManager();
        manager.want(target());
        manager.want(target());
        manager.want(target());
        await tick();
        expect(opens).toHaveLength(1);
    });

    it('closes the old connection when the route moves to another address', async () => {
        const { manager, opens, state } = makeManager();
        manager.want(target());
        await tick();
        manager.want(target({ baseUrl: 'http://10.0.0.9:55673' }));
        await tick();
        expect(opens).toHaveLength(2);
        expect(opens[0].handle.close).toHaveBeenCalled();
        expect(manager.current('m1', 'lan')?.baseUrl).toBe('http://10.0.0.9:55673');
        // Every transition is published with what the route is doing, so a reader can tell a channel
        // being replaced from one that is idle or stuck: live at the old address, opening at the new
        // one, then live there.
        expect(state.map(([, s]) => [(s as { phase: string }).phase, (s as { baseUrl?: string }).baseUrl ?? null])).toEqual([
            ['opening', 'http://10.0.0.2:55673'],
            ['live', 'http://10.0.0.2:55673'],
            ['opening', 'http://10.0.0.9:55673'],
            ['live', 'http://10.0.0.9:55673'],
        ]);
    });

    it('keeps retrying a route whose open never produced a socket', async () => {
        // `want` is idempotent, so a failed open used to be the end of it: the route stayed wanted
        // and idle until something unrelated moved its address.
        const failures: number[] = [];
        let attempt = 0;
        const manager = new DaemonConnections({
            open: async () => {
                attempt += 1;
                failures.push(attempt);
                return attempt <= 2 ? null : ({ baseUrl: 'x', send: () => true, ping: () => true, close: () => {} } as unknown as LanSocketHandle);
            },
            onUpdate: () => {},
            onDelivered: () => {},
            onStateChange: () => {},
            log: () => {},
            retryDelayMs: () => 1,
        });
        manager.want(target());
        await new Promise((resolve) => setTimeout(resolve, 40));
        expect(failures.length).toBeGreaterThanOrEqual(3);
        expect(manager.current('m1', 'lan')).not.toBeNull();
    });

    it('retries a route whose open throws, instead of leaving it opening forever', async () => {
        // `opening` is published before the attempt is awaited, so an attempt that ends by throwing
        // used to end as the last word: no retry, no new state, and an icon that reads the phase
        // stayed "connecting" for as long as the App ran.
        const phases: string[] = [];
        let attempts = 0;
        const manager = new DaemonConnections({
            open: async () => {
                attempts += 1;
                if (attempts === 1) {
                    throw new Error('boom');
                }
                return fakeHandle('http://10.0.0.2:55673');
            },
            onUpdate: () => {},
            onDelivered: () => {},
            onStateChange: (_id, state) => { phases.push((state as { phase: string }).phase); },
            log: () => {},
            retryDelayMs: () => 1,
        });
        manager.want(target());
        await new Promise((resolve) => setTimeout(resolve, 40));
        expect(attempts).toBeGreaterThanOrEqual(2);
        expect(manager.current('m1', 'lan')?.baseUrl).toBe('http://10.0.0.2:55673');
        // The last thing published is the connection that came up, not the attempt that failed.
        expect(phases[phases.length - 1]).toBe('live');
    });

    it('abandons an open that never settles and tries again', async () => {
        let attempts = 0;
        const manager = new DaemonConnections({
            open: () => {
                attempts += 1;
                return new Promise<LanSocketHandle | null>(() => {});
            },
            onUpdate: () => {},
            onDelivered: () => {},
            onStateChange: () => {},
            log: () => {},
            retryDelayMs: () => 1,
            openTimeoutMs: 10,
        });
        manager.want(target());
        await new Promise((resolve) => setTimeout(resolve, 80));
        expect(attempts).toBeGreaterThanOrEqual(2);
    });

    it('opens the address a route moved to while an earlier open was still in flight', async () => {
        // Moving an address does not cancel an open already in flight, and `want` is idempotent on
        // the address it now wants. Without the attempt's own cleanup, the old socket arrived and
        // was closed, and the new address was never opened at all.
        const opened: string[] = [];
        const resolvers: ((handle: LanSocketHandle | null) => void)[] = [];
        const manager = new DaemonConnections({
            open: (t) => {
                opened.push(t.baseUrl);
                return new Promise<LanSocketHandle | null>((resolve) => resolvers.push(resolve));
            },
            onUpdate: () => {},
            onDelivered: () => {},
            onStateChange: () => {},
            log: () => {},
            retryDelayMs: () => 1,
        });
        manager.want(target());
        manager.want(target({ baseUrl: 'http://10.0.0.9:55673' }));
        expect(opened).toEqual(['http://10.0.0.2:55673']);
        resolvers[0](fakeHandle('http://10.0.0.2:55673'));
        await tick();
        expect(opened).toEqual(['http://10.0.0.2:55673', 'http://10.0.0.9:55673']);
        resolvers[1](fakeHandle('http://10.0.0.9:55673'));
        await tick();
        expect(manager.current('m1', 'lan')?.baseUrl).toBe('http://10.0.0.9:55673');
    });

    it('ignores a failed open for a target dropped while opening', async () => {
        const unusable: string[] = [];
        const logs: string[] = [];
        const resolvers: ((handle: LanSocketHandle | null) => void)[] = [];
        const manager = new DaemonConnections({
            open: () => new Promise<LanSocketHandle | null>((resolve) => resolvers.push(resolve)),
            onUpdate: () => {},
            onDelivered: () => {},
            onAddressUnusable: (t) => { unusable.push(t.baseUrl); },
            onStateChange: () => {},
            log: (message) => { logs.push(message); },
            retryDelayMs: () => 1,
        });
        manager.want(target());
        manager.unwant('m1:lan', 'machine went offline');
        resolvers[0](null);
        await tick();
        expect(unusable).toEqual([]);
        expect(logs).toEqual([]);
        expect(manager.current('m1', 'lan')).toBeNull();
    });

    it('closes a connection that arrives after the route stopped being wanted', async () => {
        const { manager, opens } = makeManager();
        manager.want(target());
        manager.unwant('m1:lan', 'test');
        await tick();
        expect(opens[0].handle.close).toHaveBeenCalled();
        expect(manager.current('m1', 'lan')).toBeNull();
    });

    it('reconnects by itself after a drop, and stops when nothing wants it', async () => {
        const { manager, opens } = makeManager();
        manager.want(target());
        await tick();
        opens[0].handlers.onClosed({ deliberate: false, code: 1006 });
        expect(manager.current('m1', 'lan')).toBeNull();
        await tick();
        expect(opens).toHaveLength(2);

        manager.unwant('m1:lan', 'test');
        opens[1].handlers.onClosed({ deliberate: false, code: 1006 });
        await tick();
        expect(opens).toHaveLength(2);
    });

    it('ignores the close event of a connection it deliberately replaced', async () => {
        const { manager, opens } = makeManager();
        manager.want(target());
        await tick();
        manager.want(target({ baseUrl: 'http://10.0.0.9:55673' }));
        await tick();
        expect(opens).toHaveLength(2);
        // The old handle reports a deliberate close, which must not disturb the live one.
        opens[0].handlers.onClosed({ deliberate: true });
        await tick();
        expect(manager.current('m1', 'lan')?.baseUrl).toBe('http://10.0.0.9:55673');
        expect(opens).toHaveLength(2);
    });

    it('keeps a connection whose daemon never answers a heartbeat, and says so', async () => {
        // A daemon whose CLI predates the heartbeat cannot answer one, and that is indistinguishable
        // from a dead socket except by trying. Tearing it down on every timeout left a working
        // connection flapping forever — the answer was never going to come — so it is learned once:
        // the socket is kept, the caller is told, and the daemon is not asked again.
        const unsupported: string[] = [];
        const opens: any[] = [];
        const manager = new DaemonConnections({
            open: async (t) => {
                const handle = { baseUrl: t.baseUrl, send: vi.fn(() => true), ping: vi.fn(() => true), close: vi.fn() } as unknown as LanSocketHandle;
                opens.push(handle);
                return handle;
            },
            onUpdate: () => {},
            onDelivered: () => {},
            onStateChange: () => {},
            onHeartbeatUnsupported: (target) => unsupported.push(target.machineId),
            log: () => {},
            retryDelayMs: () => 0,
            heartbeat: { intervalMs: 1, timeoutMs: 4 },
        });
        manager.want(target());
        await tick();
        await new Promise((resolve) => setTimeout(resolve, 30));

        expect(unsupported).toEqual(['m1']);
        // Kept, not replaced: one connection, still live, and no longer pinged.
        expect(opens).toHaveLength(1);
        expect(opens[0].close).not.toHaveBeenCalled();
        expect(manager.current('m1', 'lan')).not.toBeNull();
        expect(manager.trusted('m1', 'lan')).not.toBeNull();
        expect(opens[0].ping).toHaveBeenCalledTimes(1);
    });

    it('still ends a connection whose socket will not take the heartbeat at all', async () => {
        // The other half of the same question: a socket that cannot even be written to is not one to
        // keep, and that is what the reconnect path is for.
        let attempt = 0;
        const manager = new DaemonConnections({
            open: async (t) => {
                attempt += 1;
                return {
                    baseUrl: t.baseUrl,
                    send: () => true,
                    ping: () => attempt > 1,
                    close: vi.fn(),
                } as unknown as LanSocketHandle;
            },
            onUpdate: () => {},
            onDelivered: () => {},
            onStateChange: () => {},
            log: () => {},
            retryDelayMs: () => 1,
            heartbeat: { intervalMs: 1, timeoutMs: 4 },
        });
        manager.want(target());
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(attempt).toBeGreaterThan(1);
    });

    it('treats an answered heartbeat as the connection being alive', async () => {
        const { manager, opens } = makeManager();
        manager.want(target());
        await tick();
        const answered = setInterval(() => opens[opens.length - 1]?.handlers.onBeat(), 1);
        await new Promise((resolve) => setTimeout(resolve, 30));
        clearInterval(answered);
        expect(manager.current('m1', 'lan')).not.toBeNull();
        expect(opens).toHaveLength(1);
    });

    it('stops offering a connection to write on once a heartbeat goes unanswered', async () => {
        // `current` still names it — it is open, and only the beat loop decides it is gone — but a
        // send into a socket whose peer has vanished is accepted locally and goes nowhere, which is
        // exactly how a message gets lost with the App believing it sent.
        const { manager, opens } = makeManager();
        manager.want(target());
        await tick();
        expect(manager.trusted('m1', 'lan')?.handle).toBe(opens[0].handle);

        // A whole beat interval passes with no answer.
        await new Promise((resolve) => setTimeout(resolve, 3));
        expect(manager.trusted('m1', 'lan')).toBeNull();
        expect(manager.current('m1', 'lan')).not.toBeNull();

        // A late answer restores it: a slow pong must not cost a reconnect.
        opens[0].handlers.onBeat();
        expect(manager.trusted('m1', 'lan')?.handle).toBe(opens[0].handle);
    });

    describe('resume probe', () => {
        const quiet = { intervalMs: 60_000, timeoutMs: 60_000 };

        it('refuses to write on a socket until it answers the probe sent after resume', async () => {
            const { manager, opens } = makeManager({ heartbeat: quiet, resumeProbeMs: 50 });
            manager.want(target());
            await tick();
            expect(manager.trusted('m1', 'lan')).not.toBeNull();

            manager.probeAfterResume();

            // The socket still reads as open, but that is a guess until the daemon answers it.
            expect(manager.current('m1', 'lan')).not.toBeNull();
            expect(manager.trusted('m1', 'lan')).toBeNull();

            opens[0].handlers.onBeat();
            expect(manager.trusted('m1', 'lan')?.handle).toBe(opens[0].handle);
        });

        it('reconnects a socket that never answers the resume probe', async () => {
            const { manager, opens, dropped } = makeManager({ heartbeat: quiet, resumeProbeMs: 5 });
            manager.want(target());
            await tick();

            manager.probeAfterResume();
            await new Promise((resolve) => setTimeout(resolve, 20));

            expect(dropped).toEqual(['m1']);
            expect(opens[0].handle.close).toHaveBeenCalled();
            expect(opens).toHaveLength(2);
            expect(manager.trusted('m1', 'lan')?.handle).toBe(opens[1].handle);
        });

        it('does not wait for a heartbeat that was in flight when the App was suspended', async () => {
            // Its pong died with the suspension. Waiting the heartbeat timeout is waiting for an
            // answer that cannot come, so the connection is written off as soon as the App returns.
            const { manager, opens, dropped } = makeManager({
                heartbeat: { intervalMs: 1, timeoutMs: 60_000 },
                resumeProbeMs: 50,
            });
            manager.want(target());
            await new Promise((resolve) => setTimeout(resolve, 10));

            manager.probeAfterResume();
            await tick();

            expect(dropped).toEqual(['m1']);
            expect(opens).toHaveLength(2);
        });

        it('gives a relay probe a longer deadline than a LAN one', async () => {
            // The probe over the relay is a round trip through the hub and back, and the phone's
            // radio may still be waking up. Both budgets are asserted here so a change to one
            // cannot silently become a change to the other.
            const { manager } = makeManager({ resumeProbeMs: null, heartbeat: quiet });
            manager.want(target());
            manager.want(target({ route: 'relay', baseUrl: 'https://relay.example/m1' }));
            await tick();

            const delays: number[] = [];
            const realSetTimeout = globalThis.setTimeout;
            const spy = vi.spyOn(globalThis, 'setTimeout').mockImplementation(((fn: () => void, ms?: number) => {
                if (ms === 2_000 || ms === 5_000) {
                    delays.push(ms);
                }
                return realSetTimeout(fn, ms);
            }) as typeof setTimeout);

            manager.probeAfterResume();
            spy.mockRestore();

            expect(delays.sort()).toEqual([2_000, 5_000]);
        });
    });

    describe('network move', () => {
        const quiet = { intervalMs: 60_000, timeoutMs: 60_000 };

        it('closes and reopens live sockets immediately without charging the address', async () => {
            const { manager, opens, unusable, dropped } = makeManager({ heartbeat: quiet });
            manager.want(target());
            await tick();
            expect(opens).toHaveLength(1);

            manager.reconnectAllNow('network moved');
            await tick();

            expect(opens[0].handle.close).toHaveBeenCalled();
            expect(opens).toHaveLength(2);
            expect(manager.current('m1', 'lan')?.handle).toBe(opens[1].handle);
            // The path changed, not the address: the candidate must stay eligible for reads.
            expect(unusable).toEqual([]);
            expect(dropped).toEqual([]);
        });

        it('cancels a long retry backoff and starts a fresh attempt now', async () => {
            const { manager, opens } = makeManager({ heartbeat: quiet, retryDelayMs: 60_000 });
            manager.want(target());
            await tick();
            opens[0].handlers.onClosed({ deliberate: false, code: 1006 });
            await tick();
            expect(opens).toHaveLength(1);

            manager.reconnectAllNow('network moved');
            await tick();

            expect(opens).toHaveLength(2);
            expect(manager.current('m1', 'lan')?.handle).toBe(opens[1].handle);
        });

        it('discards an open that was in flight when the network moved', async () => {
            let resolveFirst: ((handle: LanSocketHandle | null) => void) | null = null;
            let attempts = 0;
            const handles: LanSocketHandle[] = [];
            const manager = new DaemonConnections({
                open: (t) => {
                    attempts += 1;
                    if (attempts === 1) {
                        return new Promise((resolve) => { resolveFirst = resolve; });
                    }
                    const handle = fakeHandle(t.baseUrl);
                    handles.push(handle);
                    return Promise.resolve(handle);
                },
                onUpdate: () => {},
                onDelivered: () => {},
                onStateChange: () => {},
                log: () => {},
                heartbeat: quiet,
            });
            manager.want(target());
            await tick();
            expect(attempts).toBe(1);

            manager.reconnectAllNow('network moved');
            // The old attempt is still settling, so no second one can start yet.
            expect(attempts).toBe(1);

            const stale = fakeHandle(target().baseUrl);
            resolveFirst!(stale);
            await tick();
            await tick();

            expect(stale.close).toHaveBeenCalled();
            expect(attempts).toBe(2);
            expect(manager.current('m1', 'lan')?.handle).toBe(handles[0]);
        });
    });

    it('reports the address when a live socket drops, so the next reconcile can move off it', async () => {
        const { manager, opens, unusable } = makeManager();
        manager.want(target());
        await tick();

        opens[0].handlers.onClosed({ deliberate: false, code: 1006 });

        expect(unusable).toHaveLength(1);
        expect(unusable[0]).toMatchObject({ machineId: 'm1', route: 'lan', baseUrl: 'http://10.0.0.2:55673' });
    });

    it('reports an address whose open produced no socket', async () => {
        const unusable: string[] = [];
        let attempt = 0;
        const manager = new DaemonConnections({
            open: async (t) => {
                attempt += 1;
                if (attempt > 1) {
                    return { baseUrl: t.baseUrl, send: () => true, ping: () => true, close: () => {} } as unknown as LanSocketHandle;
                }
                return null;
            },
            onUpdate: () => {},
            onDelivered: () => {},
            onAddressUnusable: (t) => { unusable.push(t.baseUrl); },
            onStateChange: () => {},
            log: () => {},
            retryDelayMs: () => 1,
        });
        manager.want(target());
        await new Promise((resolve) => setTimeout(resolve, 20));
        expect(unusable).toContain('http://10.0.0.2:55673');
        expect(manager.current('m1', 'lan')).not.toBeNull();
    });

    it('drops every daemon not listed when asked for a set', async () => {
        const { manager, opens } = makeManager();
        manager.want(target());
        manager.want(target({ route: 'relay', baseUrl: 'https://relay.example/r/tag' }));
        await tick();
        manager.wantOnly([target({ route: 'relay', baseUrl: 'https://relay.example/r/tag' })]);
        expect(manager.has('m1', 'lan')).toBe(false);
        expect(manager.has('m1', 'relay')).toBe(true);
        expect(opens[0].handle.close).toHaveBeenCalled();
    });
});
