import { getHappyMacOSNativeModule } from '../../modules/happy-macos-native';

function nativeModule() {
    const native = getHappyMacOSNativeModule();
    if (!native) {
        throw new Error('HappyMacOSNative secure store is unavailable');
    }
    return native;
}

export async function getItemAsync(key: string): Promise<string | null> {
    return nativeModule().secureStoreGet(key);
}

export async function setItemAsync(key: string, value: string): Promise<void> {
    await nativeModule().secureStoreSet(value, key);
}

export async function deleteItemAsync(key: string): Promise<void> {
    await nativeModule().secureStoreDelete(key);
}

export async function isAvailableAsync(): Promise<boolean> {
    return getHappyMacOSNativeModule() != null;
}

export const WHEN_UNLOCKED = 0;
export const WHEN_UNLOCKED_THIS_DEVICE_ONLY = 1;
export const AFTER_FIRST_UNLOCK = 2;
export const AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY = 3;
export const WHEN_PASSCODE_SET_THIS_DEVICE_ONLY = 4;
export const ALWAYS = 5;
export const ALWAYS_THIS_DEVICE_ONLY = 6;

export function getItem(): null {
    throw new Error('Synchronous secure store access is not available on macOS');
}

export function setItem(): void {
    throw new Error('Synchronous secure store access is not available on macOS');
}

export function canUseBiometricAuthentication(): boolean {
    return false;
}
