import fs from 'node:fs';
import type { BrowserContext } from '@playwright/test';

/** The isolated account written by scripts/dev-loop.mjs. Never logged. */
export function devLoopAccount(): { token: string; secret: string } {
    const file = process.env.HAPPY_DEV_LOOP_ACCOUNT;
    if (!file) {
        throw new Error('HAPPY_DEV_LOOP_ACCOUNT is not set; run this through scripts/dev-loop.mjs');
    }
    const account = JSON.parse(fs.readFileSync(file, 'utf8')) as { token?: unknown; secret?: unknown };
    if (typeof account.token !== 'string' || typeof account.secret !== 'string') {
        throw new Error(`invalid dev-loop account file: ${file}`);
    }
    return { token: account.token, secret: account.secret };
}

/**
 * Put the isolated account in the web App's storage before its first script runs.
 *
 * `auth_credentials` is the web TokenStorage (localStorage, JSON `{token, secret}`). The second
 * key switches the channel priority to server-only so the App cannot reach the production relay
 * or scan the user's LAN daemons during a test.
 */
export type SeedIsolatedAuthOptions = {
    /** Channel priority to seed; defaults to server-only so a test cannot touch the relay/LAN. */
    channelPriority?: string[];
    /** Relay routes to preload, keyed by machine id, for tests that deliberately exercise the relay. */
    relayEndpoints?: Record<string, { machineId: string; baseUrl: string; source: 'published' | 'derived'; at: number }>;
};

export async function seedIsolatedAuth(context: BrowserContext, options?: SeedIsolatedAuthOptions): Promise<void> {
    const account = devLoopAccount();
    await context.addInitScript(({ token, secret, channelPriority, relayEndpoints }) => {
        localStorage.setItem('auth_credentials', JSON.stringify({ token, secret }));
        // Keep the device's other local settings (sidebar state, theme) across reloads; only
        // the channel priority is forced for isolation.
        let localSettings: Record<string, unknown> = {};
        try {
            const raw = localStorage.getItem('mmkv.default\\local-settings');
            if (raw) localSettings = JSON.parse(raw) as Record<string, unknown>;
        } catch { /* start from defaults */ }
        localStorage.setItem(
            'mmkv.default\\local-settings',
            JSON.stringify({ ...localSettings, channelPriority }),
        );
        if (relayEndpoints) {
            localStorage.setItem('mmkv.default\\relay-endpoints', JSON.stringify(relayEndpoints));
        }
    }, { ...account, channelPriority: options?.channelPriority ?? ['server'], relayEndpoints: options?.relayEndpoints });
}
