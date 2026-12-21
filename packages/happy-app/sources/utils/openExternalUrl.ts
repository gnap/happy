import * as WebBrowser from 'expo-web-browser';
import { isRunningInTauri } from './platform';

/**
 * Open an external http(s) URL in the user's browser.
 *
 * expo-web-browser on the Tauri desktop app falls back to `window.open`, which the WebView
 * does not turn into a system browser, so Tauri goes through its Rust `open_external_url`
 * command instead. Native builds and the browser keep expo-web-browser.
 */
export async function openExternalUrl(url: string): Promise<void> {
    if (isRunningInTauri()) {
        try {
            const { invoke } = await import('@tauri-apps/api/core');
            await invoke('open_external_url', { url });
            return;
        } catch (error) {
            console.error('Failed to open external URL in Tauri:', error);
        }
    }
    await WebBrowser.openBrowserAsync(url);
}
