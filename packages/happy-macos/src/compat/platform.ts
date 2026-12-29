import { Platform } from 'react-native';

export function isRunningOnMac(): boolean {
    return Platform.OS === 'macos' || Platform.OS === 'ios';
}

export function isRunningInTauri(): boolean {
    return false;
}

/**
 * macOS is a pointer shell: shared message components select with drag/click and the native
 * context menu instead of the iOS long-press hold card.
 */
export function usesMouseTextSelection(): boolean {
    return true;
}
