import { describe, expect, it } from 'vitest';
import { channelDrivers, type ChannelState } from './measure';
import { channelAvailability, resolveSessionReach } from './resolve';
import { pickChannel } from '@/sync/lan/channelOrder';
import type { ChannelOperation } from './types';
import { channelsFor, operationSupported } from './resolve';
import type { ChannelDriver } from './types';
import type { DaemonConnectionState } from '@/sync/lan/daemonConnections';
import { candidateKey } from './health';
import { RESTART_GRACE_MS } from '@/utils/sessionRestart';

/** A store slice with nothing in it, so each test states only what it is about. */
const state = (over: Partial<ChannelState> = {}): ChannelState => ({
    socketStatus: 'connected',
    sessions: {},
    machines: {},
    daemonSockets: {},
    daemonSessionList: {},
    lanSightings: {},
    lanNetworkAvailable: true,
    lanEndpoints: {},
    candidateHealth: {},
    relayEndpoints: {},
    relayDirectory: {},
    // The hub being up is the normal case; the case that matters is the one that sets it false.
    relayHubConnected: true,
    ...over,
});

const socket = (route: 'lan' | 'relay', phase: DaemonConnectionState['phase']): DaemonConnectionState =>
    ({ route, phase } as DaemonConnectionState);

const byChannel = (drivers: ChannelDriver[]) => drivers.map((d) => d.channel);
const LAN = 'http://192.168.5.87:55673';
const RELAY = 'https://relay.example.com/r/' + 'a'.repeat(32);

describe('channelDrivers', () => {
    it('builds the channels that are on, in the order the priority gives', () => {
        const drivers = channelDrivers(state(), ['relay', 'lan', 'server']);
        expect(byChannel(drivers)).toEqual(['relay', 'lan', 'server']);
    });

    it('leaves out a channel that is switched off', () => {
        // Omitting a channel from the list is how it is turned off, so the answer is one list —
        // and this is the one place that list is read.
        expect(byChannel(channelDrivers(state(), ['server', 'lan']))).toEqual(['server', 'lan']);
        expect(byChannel(channelDrivers(state(), ['lan']))).toEqual(['lan']);
    });

    it('falls back to the default set rather than building no channels at all', () => {
        // A device whose setting was blanked or unreadable must not end up with no channels: the
        // header would say nothing, which reads as "this App has no channels".
        expect(byChannel(channelDrivers(state(), []))).toEqual(['lan', 'relay', 'server']);
        expect(byChannel(channelDrivers(state(), ['nonsense'] as never))).toEqual(['lan', 'relay', 'server']);
    });

    it('treats the pre-relay list as never having decided about the relay', () => {
        // `['lan','server']` is the old default, not a decision about a channel that did not exist
        // when it was saved — same migration the resolver applies.
        expect(byChannel(channelDrivers(state(), ['lan', 'server']))).toEqual(['lan', 'relay', 'server']);
    });
});

describe('the channel links the header draws', () => {
    const linkOf = (over: Partial<ChannelState>, channel: ChannelDriver['channel']) =>
        channelDrivers(state(over), ['lan', 'relay', 'server'])
            .find((driver) => driver.channel === channel)!
            .link();

    it('draws the server by whether the App is connected to it', () => {
        expect(linkOf({ socketStatus: 'connected' }, 'server')).toBe('connected');
        expect(linkOf({ socketStatus: 'connecting' }, 'server')).toBe('connecting');
        // Never absent: unlike the LAN there is nothing conditional about the server existing.
        expect(linkOf({ socketStatus: 'error' }, 'server')).toBe('off');
    });

    it('draws the LAN only once something has been seen on this network', () => {
        expect(linkOf({}, 'lan')).toBeNull();
        expect(linkOf({ lanSightings: { 'machine-1': {} } }, 'lan')).toBe('connecting');
        expect(linkOf({ daemonSockets: { 'machine-1:lan': socket('lan', 'live') } }, 'lan')).toBe('connected');
    });

    it('keeps drawing the LAN as connecting while a socket is rebuilt after a move', () => {
        // Clearing the old sightings is part of handling a network move; the fresh sockets are
        // still opening, and the channel should read as connecting rather than vanish.
        expect(linkOf({ daemonSockets: { 'machine-1:lan': socket('lan', 'opening') } }, 'lan')).toBe('connecting');
        expect(linkOf({ daemonSockets: { 'machine-1:lan': socket('lan', 'retrying') } }, 'lan')).toBe('connecting');
    });

    it('hides and disables LAN when the device is not on a local network', () => {
        const overlay: Partial<ChannelState> = {
            lanNetworkAvailable: false,
            lanSightings: { 'machine-1': { baseUrl: LAN } },
            lanEndpoints: { 'machine-1': { baseUrls: [LAN] } },
            daemonSockets: { 'machine-1:lan': socket('lan', 'retrying') },
        };
        const lan = channelDrivers(state(overlay), ['lan', 'relay', 'server']).find((d) => d.channel === 'lan')!;
        expect(lan.link()).toBeNull();
        expect(lan.machineLink?.('machine-1') ?? null).toBeNull();
        expect(lan.machine('machine-1', 0)).toBeNull();
        expect(lan.capable('machine-1')).toBe(false);
        expect(lan.endpoints('machine-1', 0)).toEqual([]);
        expect(lan.socketTarget('machine-1', 0)).toBeNull();
        expect(lan.accepts('read', 'machine-1', 0)).toBe(false);
        expect(lan.session('sess-1', 'machine-1', 0)).toBeNull();
        expect(channelAvailability({ drivers: channelDrivers(state(overlay), ['lan', 'relay', 'server']), machineId: 'machine-1', now: 0 }).lan).toBe(false);
    });

    it('draws the relay by the hub, not by the machines it carries', () => {
        // While it is switched on and not yet reached, the App is trying, which is the blue.
        expect(linkOf({ relayHubConnected: false }, 'relay')).toBe('connecting');
        expect(linkOf({ relayHubConnected: true }, 'relay')).toBe('connected');
    });

    it('is not turned blue by one machine\'s stream reconnecting inside a healthy hub', () => {
        // A per-machine stream can be opening or retrying while the hub is up and every other
        // machine is being served. The channel's link is the hub, so that stream must not paint it.
        expect(linkOf({ daemonSockets: { 'machine-1:relay': socket('relay', 'retrying') } }, 'relay')).toBe('connected');
        expect(linkOf({ daemonSockets: { 'machine-1:relay': socket('relay', 'opening') } }, 'relay')).toBe('connected');
    });
});

describe('the one connection a channel needs', () => {
    const hubOf = (over: Partial<ChannelState>, channel: ChannelDriver['channel']) =>
        channelDrivers(state(over), ['lan', 'relay', 'server'])
            .find((driver) => driver.channel === channel)!
            .hubTarget?.();

    it('answers for the relay with the origin its machines published', () => {
        // The address travels with the machines; the App is not told it by a person.
        expect(hubOf({ relayEndpoints: { 'machine-1': { baseUrl: RELAY, source: 'published' } } }, 'relay'))
            .toBe('https://relay.example.com');
    });

    it('seeds the relay origin until a machine publishes one', () => {
        expect(hubOf({}, 'relay')).toBe('https://47.80.241.214');
    });

    it('leaves the hub to the channels that have one', () => {
        // The server is the App's own socket, and the LAN is opened per machine — neither has a
        // single channel-wide connection to ask about.
        expect(hubOf({}, 'lan')).toBeUndefined();
        expect(hubOf({}, 'server')).toBeUndefined();
    });
});

describe('what the drivers say about a machine', () => {
    const capableOf = (over: Partial<ChannelState>, channel: ChannelDriver['channel'], machineId = 'machine-1') =>
        channelDrivers(state(over), ['lan', 'relay', 'server'])
            .find((driver) => driver.channel === channel)!
            .capable(machineId);
    const machineOf = (over: Partial<ChannelState>, channel: ChannelDriver['channel'], now = 0, machineId = 'machine-1') =>
        channelDrivers(state(over), ['lan', 'relay', 'server'])
            .find((driver) => driver.channel === channel)!
            .machine(machineId, now);

    it('reaches a machine the LAN has seen, or is holding a socket to', () => {
        // Reachable and alive are different questions now. An address nothing has tried yet is worth
        // trying, which is what makes the channel usable at all; only something that answered makes
        // the machine alive, which is what the badge claims.
        expect(machineOf({}, 'lan')).toBeNull();
        // A browse that resolved it here: mDNS reaches this segment only, so this is an observation.
        expect(machineOf({ lanSightings: { 'machine-1': { baseUrl: LAN } } }, 'lan'))
            .toEqual({ reachable: true, alive: true });
        expect(machineOf({ daemonSockets: { 'machine-1:lan': socket('lan', 'opening') } }, 'lan')).toBeNull();
        expect(machineOf({ daemonSockets: { 'machine-1:lan': socket('lan', 'live') } }, 'lan'))
            .toBeNull(); // a socket with no address is not an address

        const proven = {
            lanSightings: { 'machine-1': { baseUrl: LAN } },
            candidateHealth: { [candidateKey('machine-1', 'lan', LAN)]: { phase: 'live' as const, failures: 0, since: 0 } },
        };
        expect(machineOf(proven, 'lan')).toEqual({ reachable: true, alive: true });
        // A successful LAN read proves the address even while its push socket is between
        // reconnects and mDNS has not refreshed a sighting: the HTTP route just answered.
        const readProven = {
            lanEndpoints: { 'machine-1': { baseUrls: [LAN], at: 0 } },
            candidateHealth: { [candidateKey('machine-1', 'lan', LAN)]: { phase: 'live' as const, failures: 0, since: 0 } },
        };
        expect(machineOf(readProven, 'lan')).toEqual({ reachable: true, alive: true });
        expect(capableOf(readProven, 'lan')).toBe(true);
    });

    it('does not earn the channel glyph from an address the machine published', () => {
        // The glyph is what the list draws beside a machine, so this is the wifi icon on a machine
        // that is not on this network: publishing an address is a claim, and a claim is not having
        // observed the channel.
        const claimed = { lanEndpoints: { 'machine-1': { baseUrls: [LAN], at: 0 } } };
        expect(capableOf(claimed, 'lan')).toBe(false);
        // Seen by a browse, or answered at: then it is this device's channel for that machine.
        expect(capableOf({ lanSightings: { 'machine-1': { baseUrl: LAN } } }, 'lan')).toBe(true);
        expect(capableOf({ ...claimed, daemonSockets: { 'machine-1:lan': { ...socket('lan', 'live'), baseUrl: LAN } } }, 'lan'))
            .toBe(true);
        // And a relay route derived from the key earns nothing either: every machine has one.
        expect(capableOf({ relayEndpoints: { 'machine-1': { baseUrl: RELAY, source: 'derived' } } }, 'relay')).toBe(false);
        expect(capableOf({ relayEndpoints: { 'machine-1': { baseUrl: RELAY, source: 'published' } } }, 'relay')).toBe(true);
    });

    it('does not call a machine reachable here on the strength of an address it published', () => {
        // The machine saying where it is, on a machine that is on *its own* network, is an address
        // this device cannot use at all. Treating that as reachability is what made the App label
        // sessions on other people's LANs as LAN — and it makes discovery and the address probes
        // pointless, since their whole job is to tell those cases apart.
        const claimed = { lanEndpoints: { 'machine-1': { baseUrls: [LAN], at: 0 } } };
        expect(machineOf(claimed, 'lan')).toEqual({ reachable: false, alive: false });
        // But it is still a thing worth *trying*: a socket is opened at it, and that socket coming
        // up is the observation that makes it reachability.
        expect(machineOf({ ...claimed, daemonSockets: { 'machine-1:lan': { ...socket('lan', 'live'), baseUrl: LAN } } }, 'lan'))
            .toEqual({ reachable: true, alive: true });
    });

    it('a demoted address stops making the channel reachable, and a proven one does not', () => {
        // The rule that ends the sawtooth: an address that has been failing is out until its backoff
        // expires, instead of becoming eligible again ninety seconds later with nothing new to say.
        const down = { phase: 'down' as const, failures: 3, since: 0, retryAt: 5_000 };
        const demoted = {
            lanEndpoints: { 'machine-1': { baseUrls: [LAN], at: 0 } },
            candidateHealth: { [candidateKey('machine-1', 'lan', LAN)]: down },
        };
        expect(machineOf(demoted, 'lan', 1_000)).toBeNull();
        // Past its backoff it is offered again — as something to try, since nothing has answered.
        expect(machineOf(demoted, 'lan', 5_000)).toEqual({ reachable: false, alive: false });
    });

    it('tells a relay that is carrying the machine apart from one that merely has an address for it', () => {
        // Every machine key on this device derives a relay address whether or not that machine's
        // daemon ever dialled the hub. That address is worth *trying* — it is a route — but it is
        // not evidence that anything is there, so it routes without making the machine alive.
        // Derived from the key: every machine has one, whether or not its daemon ever dialled in, so
        // it is a route to try and not evidence that anything is there.
        expect(machineOf({ relayEndpoints: { 'machine-1': { baseUrl: RELAY, source: 'derived' } } }, 'relay'))
            .toEqual({ reachable: false, alive: false });
        // A *published* relay route is the machine saying it runs a relay client, and the relay only
        // holds a machine that dialled in — so unlike a published LAN address, this one is evidence.
        // The asymmetry is deliberate: a machine knows which addresses it has, not which of them a
        // given client can route to.
        expect(machineOf({ relayEndpoints: { 'machine-1': { baseUrl: RELAY, source: 'published' } } }, 'relay'))
            .toEqual({ reachable: true, alive: true });
        expect(machineOf({ relayDirectory: { 'machine-1': { at: 0, sessions: [] } } }, 'relay'))
            .toEqual({ reachable: true, alive: true });
        expect(machineOf({}, 'relay')).toBeNull();
    });

    it('keeps a carried machine reachable while its relay stream retries', () => {
        // A retrying per-machine stream is a push/send transport problem, not a read outage: the
        // relay still holds the machine and its HTTP route is still there. Demoting the whole
        // channel here flipped a relay session onto the stale server copy during a transient
        // reconnect; sends fall back to the server in the send path instead.
        const carried = {
            relayDirectory: { 'machine-1': { at: 0, sessions: [] } },
            relayEndpoints: { 'machine-1': { baseUrl: RELAY, source: 'published' } },
            relayHubConnected: true,
        };
        expect(machineOf(carried, 'relay')).toEqual({ reachable: true, alive: true });
        expect(machineOf({ ...carried, daemonSockets: { 'machine-1:relay': socket('relay', 'opening') } }, 'relay'))
            .toEqual({ reachable: true, alive: true });
        expect(machineOf({ ...carried, daemonSockets: { 'machine-1:relay': socket('relay', 'retrying') } }, 'relay'))
            .toEqual({ reachable: true, alive: true });
    });

    it('keeps a machine with a retrying relay stream on the relay instead of the server', () => {
        // The relay directory is the read route's reachability; the resolver should not hand the
        // session to the server just because the live stream is in reconnect backoff.
        const carried = {
            relayDirectory: { 'machine-1': { at: 0, sessions: [] } },
            relayEndpoints: { 'machine-1': { baseUrl: RELAY, source: 'published' } },
            relayHubConnected: true,
        };
        const relayAvailable = (over: Partial<ChannelState>) =>
            channelAvailability({
                drivers: channelDrivers(state({ ...carried, ...over }), ['relay', 'server']),
                machineId: 'machine-1',
                now: 0,
            }).relay;
        expect(relayAvailable({})).toBe(true);
        expect(relayAvailable({ daemonSockets: { 'machine-1:relay': socket('relay', 'retrying') } })).toBe(true);
        expect(pickChannel(['relay', 'server'], {
            relay: relayAvailable({ daemonSockets: { 'machine-1:relay': socket('relay', 'retrying') } }),
            server: true,
        })).toEqual({ channel: 'relay', reachable: true });
    });

    it('separates what the server can route from what it knows about the machine', () => {
        // Reachable is the App's own connection being usable: the server holds every session it has
        // been told about, so a machine it has never heard of is still routable through it. Alive
        // is the server's record of the machine, which is what a spawn needs and a dot means.
        expect(machineOf({ machines: { 'machine-1': { active: true } } }, 'server'))
            .toEqual({ reachable: true, alive: true });
        expect(machineOf({ machines: { 'machine-1': { active: false } } }, 'server'))
            .toEqual({ reachable: true, alive: false });
        expect(machineOf({}, 'server')).toEqual({ reachable: true, alive: false });
        // "Connecting" is on its way and an auth failure is a credential the App still holds, so
        // neither is the server being down.
        expect(machineOf({ socketStatus: 'connecting' }, 'server')?.reachable).toBe(true);
        expect(machineOf({ socketStatus: 'auth_error' }, 'server')?.reachable).toBe(true);
        expect(machineOf({ socketStatus: 'disconnected' }, 'server')?.reachable).toBe(false);
        expect(machineOf({ socketStatus: 'error' }, 'server')?.reachable).toBe(false);
    });
});

describe('what the drivers say about a session', () => {
    const sessionOf = (over: Partial<ChannelState>, channel: ChannelDriver['channel'], now = 0) =>
        channelDrivers(state(over), ['lan', 'relay', 'server'])
            .find((driver) => driver.channel === channel)!
            .session('sess-1', 'machine-1', now);

    it('takes the owning machine\'s listing as the answer', () => {
        const listed = { isAlive: true, via: 'lan', at: 10 };
        expect(sessionOf({ daemonSessionList: { 'sess-1': listed } }, 'lan', 20))
            .toEqual({ reaching: true, fromOwner: true, seenAt: 10 });
    });

    it('does not call a restarting session offline', () => {
        // The daemon lists a session it is replacing with no process and the timestamp of the
        // swap. Read as an owner's negative, that is what demoted the row mid-restart.
        const restarting = { isAlive: false, via: 'lan', at: 10, restartingSince: 1_000 };
        expect(sessionOf({ daemonSessionList: { 'sess-1': restarting } }, 'lan', 1_500)?.reaching).toBe(true);
    });

    it('believes the owner\'s negative once the restart is past its grace', () => {
        const restarting = { isAlive: false, via: 'lan', at: 10, restartingSince: 1_000 };
        expect(sessionOf({ daemonSessionList: { 'sess-1': restarting } }, 'lan', 1_000 + RESTART_GRACE_MS))
            .toEqual({ reaching: false, fromOwner: true, seenAt: 10 });
    });

    it('reads the relay directory the same way, so two routes cannot disagree', () => {
        const entry = { at: 10, sessions: [{ happySessionId: 'sess-1', isAlive: false, restartingSince: 1_000 }] };
        expect(sessionOf({ relayDirectory: { 'machine-1': entry } }, 'relay', 1_500)?.reaching).toBe(true);
        expect(sessionOf({ relayDirectory: { 'machine-1': entry } }, 'relay', 1_000 + RESTART_GRACE_MS)?.reaching)
            .toBe(false);
    });

    it('uses an explicit expected status instead of the server presence timeout', () => {
        // The server's `active` expires after ten idle minutes even though the owner still has
        // the session open. The owner's expected status is the fact, not that timeout.
        const online = {
            sessions: { 'sess-1': {
                active: false,
                activeAt: 10,
                metadata: { expectedStatus: 'online', expectedStatusSince: 20 },
            } },
        };
        expect(sessionOf(online, 'server')).toEqual({ reaching: true, seenAt: 20 });

        const offline = {
            sessions: { 'sess-1': {
                active: true,
                activeAt: 10,
                metadata: { expectedStatus: 'offline', expectedStatusSince: 30 },
            } },
        };
        expect(sessionOf(offline, 'server')).toEqual({ reaching: false, fromOwner: true, seenAt: 30 });
    });

    it("lets the owning machine's observed stop override an expected online status", () => {
        // The owner states the intent (`online`), the daemon observes the process is gone. The
        // observation settles the session offline until the owner reconciles the expectation.
        const drivers = channelDrivers(state({
            sessions: { 'sess-1': {
                active: true,
                activeAt: 10,
                metadata: { expectedStatus: 'online' },
            } },
            daemonSessionList: { 'sess-1': { isAlive: false, via: 'lan', at: 20 } },
        }), ['lan', 'relay', 'server']);
        expect(resolveSessionReach('sess-1', 'machine-1', drivers).online).toBe(false);
    });
});

describe('what each channel can do', () => {
    const channels = (priority: ('lan' | 'relay' | 'server')[]) => channelDrivers(state(), priority);

    it('lets a machine serve its own sessions', () => {
        // The daemon's API reads a session, takes a message for one, restarts its process and says
        // what it is running. Those are the four things the LAN and the relay can do.
        const drivers = channels(['lan', 'relay']);
        for (const operation of ['read', 'send', 'restart', 'identity', 'listSessions'] as const) {
            expect(operationSupported(drivers, operation), operation).toBe(true);
        }
    });

    it('starts a session on the machine, and leaves stop/exec to the server', () => {
        // Spawn belongs to the machine: it owns the directory, the process and the lifecycle log,
        // and the server only names the session afterwards. A new session therefore does not need
        // the server channel to exist — the case that used to fail with "no session id" after the
        // daemon had already started the process. Stopping the daemon and running things inside a
        // session stay server-only.
        const withoutServer = channels(['lan', 'relay']);
        expect(operationSupported(withoutServer, 'spawn')).toBe(true);
        expect(operationSupported(withoutServer, 'stop')).toBe(false);
        expect(operationSupported(withoutServer, 'exec')).toBe(false);
        expect(channelsFor(withoutServer, 'spawn')).toEqual(['lan', 'relay']);
        // With the server in the list, every channel can carry it; the order is the driver order.
        expect(channelsFor(channels(['lan', 'server']), 'spawn')).toEqual(['lan', 'relay', 'server']);
    });

    it('offers a restart over both kinds of channel, which is what makes it survivable', () => {
        // The action this whole layer was first built for: a session is restarted because its
        // machine has been rebuilt, and the machine's own channel is the one that is up then.
        expect(channelsFor(channels(['lan', 'relay', 'server']), 'restart')).toEqual(['lan', 'relay', 'server']);
    });
});

describe('what a driver offers to send to', () => {
    const endpointsOf = (over: Partial<ChannelState>, channel: ChannelDriver['channel'], now = 0) =>
        channelDrivers(state(over), ['lan', 'relay', 'server'])
            .find((driver) => driver.channel === channel)!
            .endpoints('machine-1', now);
    const socketOf = (over: Partial<ChannelState>, channel: ChannelDriver['channel'], now = 0) =>
        channelDrivers(state(over), ['lan', 'relay', 'server'])
            .find((driver) => driver.channel === channel)!
            .socketTarget('machine-1', now);
    const accepts = (over: Partial<ChannelState>, channel: ChannelDriver['channel'], operation: ChannelOperation) =>
        channelDrivers(state(over), ['lan', 'relay', 'server'])
            .find((driver) => driver.channel === channel)!
            .accepts(operation, 'machine-1', 0);

    it('offers the addresses the machine published, in the order it published them', () => {
        // The half the channel layer was missing: a driver says *whether* it can carry something and
        // now also *where*, so no call site has to build an address list of its own.
        const list = endpointsOf({ lanEndpoints: { 'machine-1': { baseUrls: [LAN, 'http://192.168.5.88:55673'], at: 0 } } }, 'lan');
        expect(list).toEqual([
            { kind: 'address', route: 'lan', baseUrl: LAN, source: 'published' },
            { kind: 'address', route: 'lan', baseUrl: 'http://192.168.5.88:55673', source: 'published' },
        ]);
    });

    it('leaves a demoted address out, and offers the sibling instead', () => {
        const other = 'http://10.99.0.1:55673';
        const down = { phase: 'down' as const, failures: 3, since: 0, retryAt: 5_000 };
        const list = endpointsOf({
            lanEndpoints: { 'machine-1': { baseUrls: [other, LAN], at: 0 } },
            candidateHealth: { [candidateKey('machine-1', 'lan', other)]: down },
        }, 'lan', 1_000);
        expect(list.map((endpoint) => (endpoint.kind === 'address' ? endpoint.baseUrl : 'server'))).toEqual([LAN]);
    });

    it('holds a socket at the best address even before anything has answered there', () => {
        // That is the point of opening it: a socket coming up is what turns a claimed address into a
        // proven one, which is the strongest evidence the channel has.
        expect(socketOf({ lanEndpoints: { 'machine-1': { baseUrls: [LAN], at: 0 } } }, 'lan'))
            .toEqual({ kind: 'address', route: 'lan', baseUrl: LAN, source: 'published' });
        expect(socketOf({}, 'lan')).toBeNull();
        // The server is one connection, not a set of addresses: there is nothing to hold.
        expect(socketOf({}, 'server')).toBeNull();
    });

    it('holds a relay socket only for a machine the relay is carrying', () => {
        // Every machine with a key has a derived relay address, and holding a stream open for each of
        // those would be a connection to a machine that never dialled in.
        const derived = { relayEndpoints: { 'machine-1': { baseUrl: RELAY, source: 'derived' } } };
        expect(socketOf(derived, 'relay')).toBeNull();
        expect(endpointsOf(derived, 'relay')).toHaveLength(1); // still worth trying, not worth holding

        const carried = { ...derived, relayHubConnected: true, relayDirectory: { 'machine-1': { at: 0, sessions: [] } } };
        expect(socketOf(carried, 'relay')).toMatchObject({ kind: 'address', route: 'relay', baseUrl: RELAY });
    });

    it('keeps the relay reachable while the hub is reconnecting, and only the socket gated by it', () => {
        // The hub is one transport: the stream a machine's live socket rides. A machine's HTTP
        // route through the relay does not pass through it, and the relay holding the machine is the
        // relay's own connection to it — our socket going away says nothing about either. Gating the
        // whole channel on it sent sessions to the server whenever this side's hub blipped.
        const carried = {
            relayHubConnected: false,
            relayDirectory: { 'machine-1': { at: 0, sessions: [] } },
            // Every machine with a key has a derived relay address; the directory says the relay
            // is holding this one, which is what makes the route usable.
            relayEndpoints: { 'machine-1': { baseUrl: RELAY, source: 'derived' } },
        };
        expect(endpointsOf(carried, 'relay')).toHaveLength(1);
        expect(channelAvailability({ drivers: channelDrivers(state(carried), ['lan', 'server', 'relay']), machineId: 'machine-1', now: 0 }).relay)
            .toBe(true);
        // The live socket, though, is a stream inside the hub: opening a per-machine connection to
        // the same relay is the shape the hub replaced.
        expect(socketOf(carried, 'relay')).toBeNull();

        // A route derived from the machine key is only a route: with no answer and the relay not
        // saying it holds the machine, the channel is not reachable.
        const derived = { relayHubConnected: false, relayEndpoints: { 'machine-1': { baseUrl: RELAY, source: 'derived' } } };
        expect(channelAvailability({ drivers: channelDrivers(state(derived), ['lan', 'server', 'relay']), machineId: 'machine-1', now: 0 }).relay)
            .toBe(false);
    });

    it('offers the server itself only while its connection is usable', () => {
        expect(endpointsOf({ socketStatus: 'connected' }, 'server')).toEqual([{ kind: 'server' }]);
        expect(endpointsOf({ socketStatus: 'disconnected' }, 'server')).toEqual([]);
        expect(endpointsOf({ socketStatus: 'error' }, 'server')).toEqual([]);
    });

    it('accepts an operation only when it can both carry it and send it somewhere', () => {
        const withAddress = { lanEndpoints: { 'machine-1': { baseUrls: [LAN], at: 0 } } };
        expect(accepts(withAddress, 'lan', 'read')).toBe(true);
        expect(accepts(withAddress, 'lan', 'relay' as ChannelOperation)).toBe(false);
        // Nowhere to send it: no address, so nothing is accepted however capable the channel is.
        expect(accepts({}, 'lan', 'read')).toBe(false);
        // Starting a session is the machine's own work; the server can carry it too, for a
        // machine this device holds no address for.
        expect(accepts(withAddress, 'lan', 'spawn')).toBe(true);
        expect(accepts(withAddress, 'server', 'spawn')).toBe(true);
    });
});

describe('a machine that only published an address (the macmini case)', () => {
    // Everything the App can say about a machine, for a machine it has never observed: no browse
    // resolved it here, nothing has answered at its address, no socket is held. Every one of these
    // used to say "LAN" on the strength of the address alone, which is how a machine on its own
    // network got a wifi icon in the list.
    const publishedOnly = {
        lanEndpoints: { 'machine-1': { baseUrls: ['http://192.168.5.87:55673'], at: 0 } },
    };
    const drivers = () => channelDrivers(state(publishedOnly), ['lan', 'server', 'relay']);

    it('is not reachable, not alive, and earns no glyph', () => {
        const lan = drivers().find((driver) => driver.channel === 'lan')!;
        expect(lan.machine('machine-1', 0)).toEqual({ reachable: false, alive: false });
        expect(lan.capable('machine-1')).toBe(false);
    });

    it('is not the channel the App would choose, so nothing labels it LAN', () => {
        // The two functions `resolveChannel` is made of, so this is the decision itself rather than a
        // driver's opinion of it.
        const available = channelAvailability({ drivers: drivers(), machineId: 'machine-1', now: 0 });
        expect(available.lan).toBe(false);
        expect(pickChannel(['lan', 'server', 'relay'], available)).toEqual({ channel: 'server', reachable: true });
    });

    it('is offered as something to try, which is how it can become reachable', () => {
        // Not reachable is not the same as not worth trying: the socket opened at it is what turns
        // an address into an observation.
        const lan = drivers().find((driver) => driver.channel === 'lan')!;
        expect(lan.endpoints('machine-1', 0).map((endpoint) => (endpoint.kind === 'address' ? endpoint.baseUrl : 'server')))
            .toEqual(['http://192.168.5.87:55673']);
        expect(lan.socketTarget('machine-1', 0)).toMatchObject({ baseUrl: 'http://192.168.5.87:55673' });
    });

    it('stops opening sockets at a demoted published address until fresh evidence', () => {
        const lan = drivers().find((driver) => driver.channel === 'lan')!;
        const down = { phase: 'down' as const, failures: 3, since: 0, retryAt: 1 };
        const key = candidateKey('machine-1', 'lan', 'http://192.168.5.87:55673');
        // Even after the backoff expires, a published address that has been demoted is not a
        // socket target again: silence from a stale endpoint is not a reason to keep asking.
        const stale = channelDrivers(state({ ...publishedOnly, candidateHealth: { [key]: down } }), ['lan', 'server', 'relay'])
            .find((driver) => driver.channel === 'lan')!;
        expect(stale.socketTarget('machine-1', 10_000)).toBeNull();
        // An mDNS sighting is fresh evidence that the machine is here right now.
        const sighted = channelDrivers(state({
            ...publishedOnly,
            lanSightings: { 'machine-1': { machineId: 'machine-1', baseUrl: 'http://192.168.5.87:55673' } },
            candidateHealth: { [key]: down },
        }), ['lan', 'server', 'relay']).find((driver) => driver.channel === 'lan')!;
        expect(sighted.socketTarget('machine-1', 10_000)).toMatchObject({ baseUrl: 'http://192.168.5.87:55673' });
    });
});
