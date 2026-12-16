/**
 * The desktop app's Antigravity Google sign-in, as a few typed calls into the Tauri side.
 *
 * The Rust side owns the exchange: it resolves the profile's route to the loopback proxy the
 * daemon serves, runs `agy login --no-browser` in an isolated HOME with that proxy in its
 * environment, opens the Google sign-in page in a webview configured with the same proxy, and
 * forwards the authorization code from the callback URL to the waiting CLI. This module only
 * carries the values between that flow and the profile editor.
 */
import { invoke } from '@tauri-apps/api/core';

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

export async function agyLoginPreflight(route: string): Promise<AgyLoginPreflight> {
    return invoke<AgyLoginPreflight>('agy_login_preflight', { route });
}

export async function agyLoginStart(route: string): Promise<AgyLoginStarted> {
    return invoke<AgyLoginStarted>('agy_login_start', { route });
}

/** Resolves when the CLI has the tokens; rejects on denial, expiry or process failure. */
export async function agyLoginFinish(): Promise<AgyLoginResult> {
    return invoke<AgyLoginResult>('agy_login_finish');
}

export async function agyLoginCancel(): Promise<void> {
    await invoke('agy_login_cancel');
}

export async function agyLoginSubmitCode(code: string): Promise<void> {
    await invoke('agy_login_submit_code', { code });
}

export async function agyLoginOpenWindow(url: string, proxyUrl?: string): Promise<void> {
    await invoke('agy_login_open_window', { url, proxyUrl });
}

export async function agyLoginCloseWindow(): Promise<void> {
    await invoke('agy_login_window_close');
}
