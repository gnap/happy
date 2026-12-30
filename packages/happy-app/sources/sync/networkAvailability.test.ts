import { describe, expect, it } from 'vitest';
import { initialLocalNetworkAvailable, isLocalNetworkAvailable } from './networkAvailability';

describe('isLocalNetworkAvailable', () => {
    it('allows LAN on Wi-Fi and wired Ethernet', () => {
        expect(isLocalNetworkAvailable({ platform: 'ios', isConnected: true, type: 'WIFI' })).toBe(true);
        expect(isLocalNetworkAvailable({ platform: 'android', isConnected: true, type: 'ETHERNET' })).toBe(true);
        expect(isLocalNetworkAvailable({ platform: 'ios', isConnected: true, type: 'UNKNOWN', nativeInterface: 'wifi' })).toBe(true);
    });

    it('does not allow LAN on cellular or VPN', () => {
        expect(isLocalNetworkAvailable({ platform: 'ios', isConnected: true, type: 'CELLULAR' })).toBe(false);
        expect(isLocalNetworkAvailable({ platform: 'android', isConnected: true, type: 'VPN' })).toBe(false);
        expect(isLocalNetworkAvailable({ platform: 'ios', isConnected: true, type: 'CELLULAR', nativeInterface: 'cellular' })).toBe(false);
        expect(isLocalNetworkAvailable({ platform: 'ios', isConnected: false, type: 'WIFI' })).toBe(false);
    });

    it('stays conservative on mobile when the transport is not known yet', () => {
        expect(isLocalNetworkAvailable({ platform: 'ios', isConnected: true, type: 'UNKNOWN' })).toBe(false);
        expect(isLocalNetworkAvailable({ platform: 'android', isConnected: null, type: null })).toBe(false);
    });

    it('keeps desktop and web eligible for LAN', () => {
        expect(isLocalNetworkAvailable({ platform: 'web', isConnected: true, type: 'CELLULAR' })).toBe(true);
        expect(isLocalNetworkAvailable({ platform: 'macos', isConnected: true, type: 'CELLULAR' })).toBe(true);
        expect(initialLocalNetworkAvailable()).toBe(true);
    });
});
