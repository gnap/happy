import { Platform } from 'react-native';
import {
    getHappyIosNetworkNativeModule,
    type HappyIosNetworkState,
} from './iosNativeModule';
import { installIosWebSocketGlobal } from './iosWebSocketPolyfill';
import {
    getIosNativeNetworkTimeoutMultiplier,
    isIosNativeNetworkingApplied,
    setIosNativeNetworkAppliedForProcess,
} from './iosNativeNetworkState';

export { getIosNativeNetworkTimeoutMultiplier, isIosNativeNetworkingApplied };

export function isIosNativeNetworkingAvailable(): boolean {
    return getHappyIosNetworkNativeModule() !== null;
}

/**
 * Called once from the JS bootstrap before the sync engine or socket.io loads.
 * The RN HTTP handler reads its NSURLSession configuration lazily; the global
 * WebSocket shim must be installed before engine.io captures the constructor.
 * Changing the setting later requires an app restart.
 *
 * Scope (iOS and macOS): standard HTTP/HTTPS and WebSocket/socket.io only.
 * Tailcat virtual streams and browser CONNECT are intentionally not part of this switch.
 */
export function configureIosNativeNetworkAtStartup(enabled: boolean): boolean {
    if (Platform.OS !== 'ios' && Platform.OS !== 'macos') {
        setIosNativeNetworkAppliedForProcess(false);
        return false;
    }

    const native = getHappyIosNetworkNativeModule();
    if (!native) {
        setIosNativeNetworkAppliedForProcess(false);
        return false;
    }

    let applied = false;
    try {
        const result = native.configure(enabled === true);
        applied = result?.applied === true;
    } catch {
        applied = false;
    }
    setIosNativeNetworkAppliedForProcess(applied);

    if (applied) {
        installIosWebSocketGlobal();
    }
    return applied;
}

export function getIosNativeNetworkDiagnostics(): (HappyIosNetworkState & { available: boolean }) | null {
    const native = getHappyIosNetworkNativeModule();
    if (!native) {
        return null;
    }
    try {
        const state = native.getState();
        return { ...state, available: true };
    } catch {
        return null;
    }
}

/**
 * Restart-to-apply choice: the initial launch reads the persisted setting in
 * iosNativeNetworkBootstrap.ts. This helper reports whether the in-memory UI
 * value differs from what the current process actually started with.
 */
export function doesIosNativeNetworkSettingNeedRestart(value: boolean): boolean {
    return (Platform.OS === 'ios' || Platform.OS === 'macos') && value !== isIosNativeNetworkingApplied();
}
