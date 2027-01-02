import { requireOptionalNativeModule } from 'expo';

export type NotificationPermission = {
    status: 'notDetermined' | 'denied' | 'authorized' | 'provisional' | 'unknown';
    authorized: boolean;
    soundEnabled: boolean;
    alertEnabled: boolean;
    badgeEnabled: boolean;
};

export type PendingNotification = {
    identifier: string;
    title: string;
    body: string;
};

export type AudioPermission = 'undetermined' | 'denied' | 'restricted' | 'granted' | 'unknown';

export type WindowChromeMetrics = {
    titlebarHeight: number;
    trafficLightRight: number;
    fullScreen: boolean;
};

export type PickedNativeImageAsset = {
    uri: string;
    base64?: string;
    mimeType?: string;
    width: number;
    height: number;
    fileName?: string;
    fileSize?: number;
};

export type PickedNativeDocumentAsset = {
    uri: string;
    base64?: string;
    mimeType?: string;
    name: string;
    size: number;
};

export type NativePickerResult<T> = {
    canceled: boolean;
    assets: T[] | null;
    error?: string;
};

export type NativeCodexLoginPreflight = {
    ok: boolean;
    proxyUrl: string | null;
    error: string | null;
};

export type NativeCodexLoginStarted = {
    url: string;
    code: string | null;
    proxyUrl: string | null;
};

export type NativeCodexLoginResult = {
    authJson: string;
    savedAt: number;
};

export type NativeAgyLoginPreflight = {
    ok: boolean;
    proxyUrl: string | null;
    error: string | null;
};

export type NativeAgyLoginStarted = {
    url: string;
    proxyUrl: string | null;
};

export type NativeAgyLoginResult = {
    tokenJson: string;
    savedAt: number;
    email: string | null;
    tier: string | null;
};

export type NativeGrokLoginPreflight = {
    ok: boolean;
    proxyUrl: string | null;
    error: string | null;
};

export type NativeGrokLoginStarted = {
    url: string;
    code: string | null;
    proxyUrl: string | null;
};

export type NativeGrokLoginResult = {
    authJson: string;
    savedAt: number;
};

export type HappyMacOSNativeModule = {
    // NSPasteboard
    clipboardGetString(): string | null;
    clipboardSetString(text: string): boolean;
    clipboardClear(): boolean;
    clipboardGetChangeCount(): number;

    // UNUserNotificationCenter + AppKit dock badge
    getNotificationPermission(): Promise<NotificationPermission>;
    requestNotificationPermission(): Promise<NotificationPermission>;
    scheduleNotification(
        title: string,
        body: string,
        timeInterval: number,
        sound: boolean,
        badge: number,
    ): Promise<string>;
    getPendingNotifications(): Promise<PendingNotification[]>;
    cancelNotification(identifier: string): void;
    cancelAllNotifications(): void;
    setDockBadge(count: number): boolean;

    // AVFoundation microphone permission; AVAudioSession does not exist on macOS
    getAudioPermission(): AudioPermission;
    requestAudioPermission(): Promise<AudioPermission>;
    setAudioMode(mode: Record<string, unknown>): boolean;

    // Window shell geometry
    getWindowChrome(): WindowChromeMetrics;
    /** JSON array of {x,y,width,height} in window top-left coordinates that should not start a drag. */
    setTitlebarInteractiveRects(json: string): void;

    // Native NSOpenPanel pickers for expo-image-picker / expo-document-picker
    pickImage(options: Record<string, unknown>): Promise<NativePickerResult<PickedNativeImageAsset>>;
    pickFile(options: Record<string, unknown>): Promise<NativePickerResult<PickedNativeDocumentAsset>>;

    // Profile OAuth sign-in (Codex device auth + Antigravity Google login)
    codexLoginPreflight(route: string): Promise<NativeCodexLoginPreflight>;
    codexLoginStart(route: string): Promise<NativeCodexLoginStarted>;
    codexLoginFinish(): Promise<NativeCodexLoginResult>;
    codexLoginCancel(): Promise<void>;
    codexLoginOpenWindow(url: string, proxyUrl: string, code: string): Promise<void>;
    codexLoginCloseWindow(): Promise<void>;
    agyLoginPreflight(route: string): Promise<NativeAgyLoginPreflight>;
    agyLoginStart(route: string): Promise<NativeAgyLoginStarted>;
    agyLoginFinish(): Promise<NativeAgyLoginResult>;
    agyLoginCancel(): Promise<void>;
    agyLoginSubmitCode(code: string): Promise<void>;
    agyLoginOpenWindow(url: string, proxyUrl: string): Promise<void>;
    agyLoginCloseWindow(): Promise<void>;
    grokLoginPreflight(route: string): Promise<NativeGrokLoginPreflight>;
    grokLoginStart(route: string): Promise<NativeGrokLoginStarted>;
    grokLoginFinish(): Promise<NativeGrokLoginResult>;
    grokLoginCancel(): Promise<void>;
    grokLoginOpenWindow(url: string, proxyUrl: string, code: string): Promise<void>;
    grokLoginCloseWindow(): Promise<void>;

    // Network path monitor (also consumed by expo-network compatibility)
    getPathState(): {
        satisfied: boolean;
        interface: string;
        expensive: boolean;
        constrained: boolean;
        moves: number;
    };

    // Keychain-backed secure storage
    secureStoreGet(key: string): Promise<string | null>;
    secureStoreSet(value: string, key: string): Promise<boolean>;
    secureStoreDelete(key: string): Promise<boolean>;

    addListener(
        eventName: 'onNotificationResponse',
        listener: (event: { identifier: string; actionIdentifier: string }) => void,
    ): { remove(): void };
};

let cached: HappyMacOSNativeModule | null | undefined;

export function getHappyMacOSNativeModule(): HappyMacOSNativeModule | null {
    if (cached !== undefined) {
        return cached;
    }
    try {
        cached = requireOptionalNativeModule<HappyMacOSNativeModule>('HappyMacOSNative');
    } catch {
        cached = null;
    }
    return cached;
}
