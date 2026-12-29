import { Platform } from 'react-native';
import { getDeviceType } from 'react-native-device-info';

const deviceType = getDeviceType();

export function isRunningOnMac(): boolean {
    if (Platform.OS !== 'ios') {
        return false;
    }
    
    if (deviceType === 'Desktop') {
        return true;
    }
    
    // Check if running on Mac Catalyst
    // @ts-ignore - isPad is not in the type definitions but exists at runtime
    return Platform.isPad && Platform.Version && typeof Platform.Version === 'string' && 
           Platform.Version.includes('Mac');
}

export function isRunningInTauri(): boolean {
    return typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
}

/**
 * Desktop pointer shells select text directly (drag/click + the platform's copy shortcut and
 * context menu). Touch platforms keep the long-press copy/select hold menu.
 */
export function usesMouseTextSelection(): boolean {
    return Platform.OS === 'web' || Platform.OS === 'macos';
}