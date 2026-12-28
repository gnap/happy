/**
 * HappyMac's native Antigravity Google sign-in bridge.
 *
 * The Swift module owns the whole exchange: it resolves the profile's route to the loopback proxy
 * the daemon serves, runs `agy login --no-browser` in an isolated HOME with that proxy in its
 * environment, opens Google Chrome with the same proxy, forwards the pasted authorization code to
 * the CLI, and reads its isolated token file. This file mirrors the Tauri desktop contract used by
 * the shared profile editor.
 */
import { getHappyMacOSNativeModule } from '../../modules/happy-macos-native';

export type AgyLoginPreflight = {
    ok: boolean;
    proxyUrl?: string;
    error?: string;
};

export type AgyLoginStarted = {
    /** The Google authorization page printed by the CLI. */
    url: string;
    /** The loopback route proxy both the CLI and the page must use. */
    proxyUrl?: string;
};

export type AgyLoginResult = {
    /** The unified token file body. Never log it. */
    tokenJson: string;
    savedAt: number;
    email?: string;
    tier?: string;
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

export async function agyLoginPreflight(route: string): Promise<AgyLoginPreflight> {
    const result = await invoke(nativeModule().agyLoginPreflight(route));
    const preflight: AgyLoginPreflight = { ok: result.ok };
    if (result.proxyUrl) {
        preflight.proxyUrl = result.proxyUrl;
    }
    if (result.error) {
        preflight.error = result.error;
    }
    return preflight;
}

export async function agyLoginStart(route: string): Promise<AgyLoginStarted> {
    const result = await invoke(nativeModule().agyLoginStart(route));
    const started: AgyLoginStarted = { url: result.url };
    if (result.proxyUrl) {
        started.proxyUrl = result.proxyUrl;
    }
    return started;
}

/** Resolves when the CLI has the tokens; rejects on denial, expiry or process failure. */
export async function agyLoginFinish(): Promise<AgyLoginResult> {
    const result = await invoke(nativeModule().agyLoginFinish());
    const finished: AgyLoginResult = {
        tokenJson: result.tokenJson,
        savedAt: result.savedAt,
    };
    if (result.email) {
        finished.email = result.email;
    }
    if (result.tier) {
        finished.tier = result.tier;
    }
    return finished;
}

export async function agyLoginCancel(): Promise<void> {
    await invoke(nativeModule().agyLoginCancel());
}

export async function agyLoginSubmitCode(code: string): Promise<void> {
    await invoke(nativeModule().agyLoginSubmitCode(code));
}

export async function agyLoginOpenWindow(url: string, proxyUrl?: string): Promise<void> {
    await invoke(nativeModule().agyLoginOpenWindow(url, proxyUrl ?? ''));
}

export async function agyLoginCloseWindow(): Promise<void> {
    await invoke(nativeModule().agyLoginCloseWindow());
}
