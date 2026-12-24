import { Platform } from 'react-native';

export function isRunningOnMac(): boolean {
    return Platform.OS === 'macos' || Platform.OS === 'ios';
}

export function isRunningInTauri(): boolean {
    return false;
}
