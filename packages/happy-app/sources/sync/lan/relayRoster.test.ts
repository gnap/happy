import { describe, expect, it } from 'vitest';
import { selectRelayRosterEndpoints } from './relayRoster';

const endpoint = (machineId: string, baseUrl: string) => ({ machineId, baseUrl });

describe('selectRelayRosterEndpoints', () => {
    it('asks only machines the relay is holding when the directory knows any', () => {
        const endpoints = [
            endpoint('live-a', 'https://relay/r/a'),
            endpoint('stale-a', 'https://relay/r/stale-a'),
            endpoint('live-b', 'https://relay/r/b'),
        ];
        expect(selectRelayRosterEndpoints(endpoints, new Set(['live-a', 'live-b'])).map((item) => item.machineId))
            .toEqual(['live-a', 'live-b']);
    });

    it('falls back to every stored route when the directory is empty', () => {
        const endpoints = [
            endpoint('a', 'https://relay/r/a'),
            endpoint('b', 'https://relay/r/b'),
        ];
        expect(selectRelayRosterEndpoints(endpoints, new Set()).map((item) => item.machineId))
            .toEqual(['a', 'b']);
    });

    it('asks a shared relay tag only once', () => {
        const endpoints = [
            endpoint('old-machine-id', 'https://relay/r/shared'),
            endpoint('other', 'https://relay/r/other'),
            endpoint('new-machine-id', 'https://relay/r/shared'),
        ];
        expect(selectRelayRosterEndpoints(endpoints, new Set()).map((item) => item.machineId))
            .toEqual(['old-machine-id', 'other']);
    });
});
