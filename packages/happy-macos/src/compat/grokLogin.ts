/**
 * HappyMac's native Grok device-code sign-in bridge.
 *
 * The Swift module resolves the profile's route to the loopback proxy, runs `grok login
 * --device-auth` in an isolated GROK_HOME with that proxy, opens the verification page in Chrome
 * with the same proxy, and reads the resulting auth.json. This file mirrors the Tauri desktop
 * contract used by the shared profile editor.
 */
import { getHappyMacOSNativeModule } from '../../modules/happy-macos-native';

export type GrokLoginPreflight = {
    ok: boolean;
    proxyUrl?: string;
    error?: string;
};

export type GrokLoginStarted = {
    url: string;
    code?: string;
    proxyUrl?: string;
};

export type GrokLoginResult = {
    authJson: string;
    savedAt: number;
};

function nativeModule() {
    const module = getHappyMacOSNativeModule();
    if (!module) {
        throw new Error('HappyMac native OAuth module is unavailable');
    }
    return module;
}

async function invoke<T>(promise: Promise<T>): Promise<T> {
    try {
        return await promise;
    } catch (error) {
        throw new Error(error instanceof Error ? error.message : String(error));
    }
}

export async function grokLoginPreflight(route: string): Promise<GrokLoginPreflight> {
    const result = await invoke(nativeModule().grokLoginPreflight(route));
    const preflight: GrokLoginPreflight = { ok: result.ok };
    if (result.proxyUrl) preflight.proxyUrl = result.proxyUrl;
    if (result.error) preflight.error = result.error;
    return preflight;
}

export async function grokLoginStart(route: string): Promise<GrokLoginStarted> {
    const result = await invoke(nativeModule().grokLoginStart(route));
    const started: GrokLoginStarted = { url: result.url };
    if (result.code) started.code = result.code;
    if (result.proxyUrl) started.proxyUrl = result.proxyUrl;
    return started;
}

export async function grokLoginFinish(): Promise<GrokLoginResult> {
    const result = await invoke(nativeModule().grokLoginFinish());
    return { authJson: result.authJson, savedAt: result.savedAt };
}

export async function grokLoginCancel(): Promise<void> {
    await invoke(nativeModule().grokLoginCancel());
}

export async function grokLoginOpenWindow(url: string, proxyUrl?: string, code?: string): Promise<void> {
    await invoke(nativeModule().grokLoginOpenWindow(url, proxyUrl ?? '', code ?? ''));
}

export async function grokLoginCloseWindow(): Promise<void> {
    await invoke(nativeModule().grokLoginCloseWindow());
}
