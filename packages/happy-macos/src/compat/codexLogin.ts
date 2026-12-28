/**
 * HappyMac's native Codex sign-in bridge.
 *
 * The Swift module owns the whole exchange: it resolves the profile's route to the loopback proxy
 * the daemon serves, runs `codex login --device-auth` in an isolated `CODEX_HOME` with that proxy in
 * its environment, opens Chrome with the same proxy, and reads the resulting `auth.json`. This file
 * carries the same typed contract the Tauri desktop app exposes to the shared profile editor.
 */
import { getHappyMacOSNativeModule } from '../../modules/happy-macos-native';

export type CodexLoginPreflight = {
    ok: boolean;
    proxyUrl?: string;
    error?: string;
};

export type CodexLoginStarted = {
    /** The provider's verification page. */
    url: string;
    /** The code the page asks for, when the CLI printed one. */
    code?: string;
    /** The loopback route proxy both the CLI and the page must use. */
    proxyUrl?: string;
};

export type CodexLoginResult = {
    /** The `auth.json` body. Never log it. */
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

export async function codexLoginPreflight(route: string): Promise<CodexLoginPreflight> {
    const result = await invoke(nativeModule().codexLoginPreflight(route));
    const preflight: CodexLoginPreflight = { ok: result.ok };
    if (result.proxyUrl) {
        preflight.proxyUrl = result.proxyUrl;
    }
    if (result.error) {
        preflight.error = result.error;
    }
    return preflight;
}

export async function codexLoginStart(route: string): Promise<CodexLoginStarted> {
    const result = await invoke(nativeModule().codexLoginStart(route));
    const started: CodexLoginStarted = { url: result.url };
    if (result.code) {
        started.code = result.code;
    }
    if (result.proxyUrl) {
        started.proxyUrl = result.proxyUrl;
    }
    return started;
}

/** Resolves when the CLI has the tokens; rejects on denial, expiry or process failure. */
export async function codexLoginFinish(): Promise<CodexLoginResult> {
    const result = await invoke(nativeModule().codexLoginFinish());
    return {
        authJson: result.authJson,
        savedAt: result.savedAt,
    };
}

export async function codexLoginCancel(): Promise<void> {
    await invoke(nativeModule().codexLoginCancel());
}

export async function codexLoginOpenWindow(url: string, proxyUrl?: string, code?: string): Promise<void> {
    await invoke(nativeModule().codexLoginOpenWindow(url, proxyUrl ?? '', code ?? ''));
}

export async function codexLoginCloseWindow(): Promise<void> {
    await invoke(nativeModule().codexLoginCloseWindow());
}
