import { describe, expect, it } from 'vitest';
import { describeAgentApiNoTarget, orderedAgentApiEndpoints } from './targets';
import { channelAvailability, channelsFor } from '../channels/resolve';
import { channelDrivers, type ChannelState } from '../channels/measure';
import { pickChannel } from '@/sync/lan/channelOrder';
import { candidateKey } from '../channels/health';
import type { DaemonConnectionState } from '@/sync/lan/daemonConnections';
import type { ChannelDriver } from '../channels/types';
import type { SessionChannel } from '../lan/types';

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
    relayHubConnected: true,
    ...over,
});

const socket = (route: 'lan' | 'relay', phase: DaemonConnectionState['phase']): DaemonConnectionState =>
    ({ route, phase } as DaemonConnectionState);

const LAN = 'http://192.168.5.87:55673';
const RELAY = 'https://relay.example.com/r/' + 'a'.repeat(32);
const MACHINE = 'machine-1';

describe('orderedAgentApiEndpoints', () => {
    it('keeps the relay endpoint reachable while the session-reach resolver falls back to the server', () => {
        // The relay is known only from the machine key (derived), its live per-machine stream is
        // reconnecting, and nothing on the LAN has answered: the session-reach resolver picks the
        // server, which is what used to drop the Agent API target entirely.
        const view = state({
            daemonSockets: { [`${MACHINE}:relay`]: socket('relay', 'retrying') },
            relayEndpoints: { [MACHINE]: { baseUrl: RELAY, source: 'derived' } },
        });
        const drivers = channelDrivers(view, ['lan', 'relay', 'server']);
        const available = channelAvailability({ drivers, machineId: MACHINE, now: 1_000 });
        expect(pickChannel(['lan', 'relay', 'server'], available)).toEqual({ channel: 'server', reachable: true });

        expect(orderedAgentApiEndpoints({ drivers, machineId: MACHINE, now: 1_000 })).toEqual([
            { channel: 'relay', route: 'relay', baseUrl: RELAY },
        ]);
    });

    it('lists daemon channels in the device priority order and never the server', () => {
        const view = state({
            lanSightings: { [MACHINE]: { baseUrl: LAN } },
            relayEndpoints: { [MACHINE]: { baseUrl: RELAY, source: 'published' } },
        });
        expect(orderedAgentApiEndpoints({ drivers: channelDrivers(view, ['lan', 'relay', 'server']), machineId: MACHINE, now: 1_000 }))
            .toEqual([
                { channel: 'lan', route: 'lan', baseUrl: LAN },
                { channel: 'relay', route: 'relay', baseUrl: RELAY },
            ]);
        expect(orderedAgentApiEndpoints({ drivers: channelDrivers(view, ['relay', 'lan', 'server']), machineId: MACHINE, now: 1_000 }))
            .toEqual([
                { channel: 'relay', route: 'relay', baseUrl: RELAY },
                { channel: 'lan', route: 'lan', baseUrl: LAN },
            ]);
        expect(orderedAgentApiEndpoints({ drivers: channelDrivers(view, ['server']), machineId: MACHINE, now: 1_000 }))
            .toEqual([]);
    });

    it('prefers a channel carrying the machine over an unproven published LAN address', () => {
        const view = state({
            lanEndpoints: { [MACHINE]: { baseUrls: [LAN] } },
            relayEndpoints: { [MACHINE]: { baseUrl: RELAY, source: 'published' } },
        });
        expect(orderedAgentApiEndpoints({
            drivers: channelDrivers(view, ['lan', 'relay', 'server']),
            machineId: MACHINE,
            now: 1_000,
        })).toEqual([
            { channel: 'relay', route: 'relay', baseUrl: RELAY },
            { channel: 'lan', route: 'lan', baseUrl: LAN },
        ]);
    });

    it('leaves out an address whose failures demoted it, and offers it again after the backoff', () => {
        const now = 100_000;
        const demoted = state({
            relayEndpoints: { [MACHINE]: { baseUrl: RELAY, source: 'published' } },
            candidateHealth: {
                [candidateKey(MACHINE, 'relay', RELAY)]: {
                    phase: 'down',
                    failures: 3,
                    since: now - 1_000,
                    retryAt: now + 30_000,
                },
            },
        });
        expect(orderedAgentApiEndpoints({ drivers: channelDrivers(demoted, ['lan', 'relay', 'server']), machineId: MACHINE, now }))
            .toEqual([]);
        expect(orderedAgentApiEndpoints({ drivers: channelDrivers(demoted, ['lan', 'relay', 'server']), machineId: MACHINE, now: now + 31_000 }))
            .toEqual([{ channel: 'relay', route: 'relay', baseUrl: RELAY }]);
    });

    it('offers an address twice through two claims only once', () => {
        const driverWithSameAddressTwice: ChannelDriver = {
            ...channelDrivers(state({ relayEndpoints: { [MACHINE]: { baseUrl: RELAY, source: 'published' } } }), ['lan', 'relay', 'server'])
                .find((driver) => driver.channel === 'relay')!,
        };
        const relay = channelDrivers(state({ relayEndpoints: { [MACHINE]: { baseUrl: RELAY, source: 'published' } } }), ['lan', 'relay', 'server'])
            .find((driver) => driver.channel === 'relay')!;
        const duplicated: ChannelDriver = {
            ...driverWithSameAddressTwice,
            channel: 'lan',
            endpoints: () => relay.endpoints(MACHINE, 1_000),
        };
        expect(orderedAgentApiEndpoints({ drivers: [duplicated, relay], machineId: MACHINE, now: 1_000 }))
            .toEqual([{ channel: 'lan', route: 'relay', baseUrl: RELAY }]);
    });

    it('asks only the daemon channels for an operation the layer supports', () => {
        const drivers = channelDrivers(state({ relayEndpoints: { [MACHINE]: { baseUrl: RELAY, source: 'published' } } }), ['lan', 'relay', 'server']);
        expect(channelsFor(drivers, 'send')).toEqual(['lan', 'relay', 'server']);
        expect(orderedAgentApiEndpoints({ drivers, machineId: MACHINE, now: 1_000 }))
            .toEqual([{ channel: 'relay', route: 'relay', baseUrl: RELAY }]);
    });
});

describe('orderedAgentApiEndpoints with a channel pin', () => {
    const view = () => state({
        lanSightings: { [MACHINE]: { baseUrl: LAN } },
        relayEndpoints: { [MACHINE]: { baseUrl: RELAY, source: 'published' } },
    });

    it('limits the Agent API to the pinned daemon channel and leaves the other channel out', () => {
        const drivers = channelDrivers(view(), ['lan', 'relay', 'server']);
        expect(orderedAgentApiEndpoints({ drivers, machineId: MACHINE, now: 1_000, pinnedChannel: 'lan' }))
            .toEqual([{ channel: 'lan', route: 'lan', baseUrl: LAN }]);
        expect(orderedAgentApiEndpoints({ drivers, machineId: MACHINE, now: 1_000, pinnedChannel: 'relay' }))
            .toEqual([{ channel: 'relay', route: 'relay', baseUrl: RELAY }]);
    });

    it('resolves nothing when the server is pinned — the Agent API has no server route', () => {
        const drivers = channelDrivers(view(), ['lan', 'relay', 'server']);
        expect(orderedAgentApiEndpoints({ drivers, machineId: MACHINE, now: 1_000, pinnedChannel: 'server' })).toEqual([]);
    });

    it('does not fall back to another channel when the pinned channel has no address', () => {
        const relayOnly = state({ relayEndpoints: { [MACHINE]: { baseUrl: RELAY, source: 'published' } } });
        const drivers = channelDrivers(relayOnly, ['lan', 'relay', 'server']);
        expect(orderedAgentApiEndpoints({ drivers, machineId: MACHINE, now: 1_000, pinnedChannel: 'lan' })).toEqual([]);

        const lanOnly = state({ lanSightings: { [MACHINE]: { baseUrl: LAN } } });
        const lanDrivers = channelDrivers(lanOnly, ['lan', 'relay', 'server']);
        expect(orderedAgentApiEndpoints({ drivers: lanDrivers, machineId: MACHINE, now: 1_000, pinnedChannel: 'relay' })).toEqual([]);
    });

    it('treats no pin and the legacy auto value the same as before', () => {
        const drivers = channelDrivers(view(), ['lan', 'relay', 'server']);
        for (const pinnedChannel of [undefined, null] as Array<SessionChannel | null | undefined>) {
            expect(orderedAgentApiEndpoints({ drivers, machineId: MACHINE, now: 1_000, pinnedChannel }))
                .toEqual([
                    { channel: 'lan', route: 'lan', baseUrl: LAN },
                    { channel: 'relay', route: 'relay', baseUrl: RELAY },
                ]);
        }
    });
});

describe('describeAgentApiNoTarget', () => {
    const facts = {
        channel: 'lan' as const,
        reason: 'pinned',
        machineId: '12345678-abcd',
        hasKey: true,
        lanSocket: true,
        endpointCount: 0,
    };

    it('says plainly when the session is pinned to the server, which the Agent API cannot use', () => {
        expect(describeAgentApiNoTarget({ ...facts, channel: 'server', pinned: 'server' }))
            .toBe('Pinned to server, which the Agent API cannot use (channel=server, reason=pinned, machine=12345678, key=yes, lanSocket=yes, endpoints=0, pinned=server)');
    });

    it('describes a missing daemon address in the unpinned and daemon-pinned cases', () => {
        expect(describeAgentApiNoTarget({ ...facts, pinned: null }))
            .toBe('No daemon address for the Happy Harness Agent API (channel=lan, reason=pinned, machine=12345678, key=yes, lanSocket=yes, endpoints=0, pinned=no)');
        expect(describeAgentApiNoTarget({ ...facts, pinned: 'lan' }))
            .toBe('No daemon address for the Happy Harness Agent API (channel=lan, reason=pinned, machine=12345678, key=yes, lanSocket=yes, endpoints=0, pinned=lan)');
    });
});
