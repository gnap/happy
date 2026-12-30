import { Platform } from 'react-native';
import { requireOptionalNativeModule } from 'expo';

export type HappyIosNetworkState = {
    configured: boolean;
    enabled: boolean;
    sockets: number;
    path: {
        satisfied: boolean;
        interface: string;
        expensive: boolean;
        constrained: boolean;
        moves: number;
        /** The active interface name (`en0`, `pdp_ip0`, …); absent on older native builds. */
        route?: string;
    };
};

export type HappyIosNetworkConfigureResult = {
    enabled: boolean;
    applied: boolean;
    requiresRestart: boolean;
};

export type HappyIosNetworkNativeModule = {
    configure(enabled: boolean): HappyIosNetworkConfigureResult;
    getState(): HappyIosNetworkState;
    getPathState(): HappyIosNetworkState['path'];
    connectWebSocket(
        id: string,
        url: string,
        headers: Record<string, string>,
        protocols: string[],
    ): Promise<boolean>;
    sendWebSocketText(id: string, text: string): boolean;
    sendWebSocketBinary(id: string, base64: string): boolean;
    closeWebSocket(id: string, code: number, reason: string): boolean;
    pingWebSocket(id: string): boolean;
    addListener(
        eventName: string,
        listener: (event: any) => void,
    ): { remove(): void };
};

let cached: HappyIosNetworkNativeModule | null | undefined;

/**
 * The native module is iOS/macOS-only and may not be linked in every build (e.g.
 * web, Android, or an older binary). Never throw at module load time.
 */
export function getHappyIosNetworkNativeModule(): HappyIosNetworkNativeModule | null {
    if (Platform.OS !== 'ios' && Platform.OS !== 'macos') {
        return null;
    }
    if (cached !== undefined) {
        return cached;
    }
    try {
        // The macOS host exposes the same NSURLSession + URLSessionWebSocketTask bridge
        // on HappyMacOSNative, so shared JS can use one transport implementation.
        const moduleName = Platform.OS === 'macos' ? 'HappyMacOSNative' : 'HappyIosNetwork';
        const native = requireOptionalNativeModule<HappyIosNetworkNativeModule>(moduleName);
        cached = native && typeof native.configure === 'function' ? native : null;
    } catch {
        cached = null;
    }
    return cached;
}
