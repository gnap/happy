/**
 * The desktop app's Grok device-code sign-in, as typed calls into the Tauri side.
 *
 * The Rust side owns the exchange: it resolves the profile's route to the loopback proxy the
 * daemon serves, runs `grok login --device-auth` in an isolated GROK_HOME with that proxy in its
 * environment, opens the verification page in a webview configured with the same proxy, and reads
 * the resulting auth.json once the CLI exits. HappyMac provides the same contract through its
 * native compat module.
 */
import { invoke } from '@tauri-apps/api/core';

export type GrokLoginPreflight = {
    ok: boolean;
    proxyUrl?: string;
    error?: string;
};

export type GrokLoginStarted = {
    /** The provider's verification page, including user_code when available. */
    url: string;
    /** The one-time code the page asks for, when the CLI printed one. */
    code?: string;
    /** The loopback route proxy both the CLI and the page must use. */
    proxyUrl?: string;
};

export type GrokLoginResult = {
    /** The `auth.json` body. Never log it. */
    authJson: string;
    savedAt: number;
};

export async function grokLoginPreflight(route: string): Promise<GrokLoginPreflight> {
    return invoke<GrokLoginPreflight>('grok_login_preflight', { route });
}

export async function grokLoginStart(route: string): Promise<GrokLoginStarted> {
    return invoke<GrokLoginStarted>('grok_login_start', { route });
}

/** Resolves when the CLI has the tokens; rejects on denial, expiry or process failure. */
export async function grokLoginFinish(): Promise<GrokLoginResult> {
    return invoke<GrokLoginResult>('grok_login_finish');
}

export async function grokLoginCancel(): Promise<void> {
    await invoke('grok_login_cancel');
}

export async function grokLoginOpenWindow(url: string, proxyUrl?: string, code?: string): Promise<void> {
    await invoke('grok_login_open_window', { url, proxyUrl, code });
}

export async function grokLoginCloseWindow(): Promise<void> {
    await invoke('grok_login_window_close');
}
