import { Platform } from 'react-native';

/**
 * Whether the device is on a network where a LAN daemon can be reached.
 *
 * A cellular connection can reach Happy's server and relay, but no machine on the user's local
 * network: an address published by a daemon or left over from an earlier Wi-Fi session is not
 * reachable there, so opening a LAN socket only produces a channel that retries forever. Only a
 * local interface (Wi-Fi or wired Ethernet) may attempt LAN; VPN, cellular, Bluetooth and unknown
 * mobile transports do not.
 */
export type LocalNetworkSnapshot = {
    platform?: string;
    isConnected?: boolean | null;
    type?: string | null;
    nativeInterface?: string | null;
};

function platformOS(): string {
    try {
        return Platform?.OS ?? 'web';
    } catch {
        return 'web';
    }
}

/** Only iOS and Android have a cellular transport that LAN cannot cross. Desktop is always eligible. */
export function initialLocalNetworkAvailable(): boolean {
    const os = platformOS();
    return os !== 'ios' && os !== 'android';
}

export function isLocalNetworkAvailable(input: LocalNetworkSnapshot): boolean {
    const platform = input.platform ?? platformOS();
    if (platform !== 'ios' && platform !== 'android') {
        return true;
    }
    if (input.isConnected === false) {
        return false;
    }
    // The native path monitor names the interface type directly. Prefer it when it is
    // authoritative: it does not depend on the connectivity manager's VPN reporting.
    const native = typeof input.nativeInterface === 'string'
        ? input.nativeInterface.trim().toLowerCase()
        : '';
    if (native === 'wifi' || native === 'wired') {
        return true;
    }
    if (native === 'cellular' || native === 'none' || native === 'loopback') {
        return false;
    }
    const type = input.type == null ? '' : String(input.type).trim().toUpperCase();
    if (type === 'WIFI' || type === 'ETHERNET') {
        return true;
    }
    return false;
}
