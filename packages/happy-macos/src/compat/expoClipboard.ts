import { getHappyMacOSNativeModule } from '../../modules/happy-macos-native';

const native = getHappyMacOSNativeModule();

export async function setStringAsync(text: string): Promise<boolean> {
    return native?.clipboardSetString(text) ?? false;
}

export async function getStringAsync(): Promise<string> {
    return native?.clipboardGetString() ?? '';
}

export function setString(text: string): boolean {
    return native?.clipboardSetString(text) ?? false;
}

export function getString(): string {
    return native?.clipboardGetString() ?? '';
}

export async function hasStringAsync(): Promise<boolean> {
    return (native?.clipboardGetString() ?? '').length > 0;
}

export async function clearAsync(): Promise<void> {
    native?.clipboardClear();
}

export function clear(): void {
    native?.clipboardClear();
}
