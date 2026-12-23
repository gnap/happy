import { getHappyMacOSNativeModule } from '../../modules/happy-macos-native';

const native = getHappyMacOSNativeModule();

export enum NetworkStateType {
    NONE = 'NONE',
    UNKNOWN = 'UNKNOWN',
    CELLULAR = 'CELLULAR',
    WIFI = 'WIFI',
    BLUETOOTH = 'BLUETOOTH',
    ETHERNET = 'ETHERNET',
    WIMAX = 'WIMAX',
    VPN = 'VPN',
    OTHER = 'OTHER',
}

export type NetworkState = {
    type?: NetworkStateType;
    isConnected?: boolean;
    isInternetReachable?: boolean;
};

function currentNetworkState(): NetworkState {
    const path = native?.getPathState?.();
    if (!path) {
        return { type: NetworkStateType.UNKNOWN, isConnected: true, isInternetReachable: true };
    }
    if (!path.satisfied) {
        return { type: NetworkStateType.NONE, isConnected: false, isInternetReachable: false };
    }
    const type =
        path.interface === 'wifi'
            ? NetworkStateType.WIFI
            : path.interface === 'cellular'
                ? NetworkStateType.CELLULAR
                : path.interface === 'wired'
                    ? NetworkStateType.ETHERNET
                    : NetworkStateType.OTHER;
    return { type, isConnected: true, isInternetReachable: true };
}

export async function getNetworkStateAsync(): Promise<NetworkState> {
    return currentNetworkState();
}

export async function getIpAddressAsync(): Promise<string> {
    return '0.0.0.0';
}

export function addNetworkStateListener(listener: (event: NetworkState) => void): { remove(): void } {
    let previous = JSON.stringify(currentNetworkState());
    const timer = setInterval(() => {
        const state = currentNetworkState();
        const serialized = JSON.stringify(state);
        if (serialized !== previous) {
            previous = serialized;
            listener(state);
        }
    }, 1000);
    return {
        remove() {
            clearInterval(timer);
        },
    };
}

export default {
    NetworkStateType,
    getNetworkStateAsync,
    getIpAddressAsync,
    addNetworkStateListener,
};
