/**
 * The managed Antigravity config a profile's Google login is materialised into.
 *
 * Antigravity CLI stores its sign-in in the OS keyring by default. A profile has to move that
 * credential between machines, so the profile carries the unified token file from `agy login`
 * and this module seeds a per-session Gemini directory with it. `--gemini_dir` points `agy acp`
 * at that directory and `AGY_CLI_FORCE_FILE_TOKEN_STORAGE=1` keeps it on the file-backed store.
 *
 * The directory is keyed by the session tag so it survives a process restart, and the token
 * file is only overwritten when the profile's sign-in is newer or the file on disk is unusable:
 * Antigravity rewrites the file when it refreshes its token, and replacing that with an older
 * copy would throw away the refreshed credential.
 */

import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export type ProfileAgyAuth = {
    /** The `antigravity-oauth-token-unified` body produced by `agy login`, verbatim. */
    tokenJson: string;
    /** When the sign-in happened, in epoch milliseconds. Newer beats a refreshed file on disk. */
    savedAt: number;
};

const TOKEN_FILE = 'antigravity-oauth-token-unified';
const SESSION_FILE = 'antigravity-oauth-token-unified-session';

function nonEmpty(value: string | undefined): string | undefined {
    const trimmed = value?.trim();
    return trimmed ? trimmed : undefined;
}

/** Whether a string looks like an Antigravity unified OAuth token file. */
export function isUsableAgyAuth(tokenJson: string): boolean {
    try {
        const parsed = JSON.parse(tokenJson) as {
            token?: { access_token?: unknown; refresh_token?: unknown };
        };
        const access = parsed?.token?.access_token;
        const refresh = parsed?.token?.refresh_token;
        return (typeof access === 'string' && access.length > 0)
            || (typeof refresh === 'string' && refresh.length > 0);
    } catch {
        return false;
    }
}

/**
 * The login a profile put on the session process, if it carries one.
 *
 * The wire form is base64 so the value survives an environment record unchanged. A malformed
 * value is treated as absent rather than crashing the session.
 */
export function readProfileAgyAuth(env: Record<string, string | undefined>): ProfileAgyAuth | undefined {
    const encoded = nonEmpty(env.AGY_AUTH_JSON);
    if (!encoded) return undefined;
    let tokenJson: string;
    try {
        tokenJson = Buffer.from(encoded, 'base64').toString('utf8');
    } catch {
        return undefined;
    }
    if (!isUsableAgyAuth(tokenJson)) return undefined;
    const savedAt = Number(env.AGY_AUTH_SAVED_AT);
    return { tokenJson, savedAt: Number.isFinite(savedAt) ? savedAt : 0 };
}

/** Where this session's managed Gemini directory lives. */
export function profileAgyGeminiDir(happyHomeDir: string, sessionKey: string): string {
    const safe = sessionKey.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64) || 'session';
    return join(happyHomeDir, 'agy', safe, 'gemini');
}

/**
 * Writes the login into the session's Gemini directory and returns the path to pass as
 * `--gemini_dir`. Antigravity refreshes the token file itself; `savedAt` only lets a newer
 * profile sign-in replace a stale file.
 */
export function writeProfileAgyAuth(happyHomeDir: string, sessionKey: string, auth: ProfileAgyAuth): string {
    const geminiDir = profileAgyGeminiDir(happyHomeDir, sessionKey);
    const cliDir = join(geminiDir, 'antigravity-cli');
    mkdirSync(cliDir, { recursive: true, mode: 0o700 });

    const tokenPath = join(cliDir, TOKEN_FILE);
    let shouldWrite = true;
    try {
        if (existsSync(tokenPath)) {
            const current = readFileSync(tokenPath, 'utf8');
            const fresh = statSync(tokenPath).mtimeMs >= auth.savedAt - 2_000;
            if (isUsableAgyAuth(current) && fresh) {
                shouldWrite = false;
            }
        }
    } catch {
        // An unreadable file is no better than a missing one.
    }
    if (shouldWrite) {
        writeFileSync(tokenPath, auth.tokenJson, { mode: 0o600 });
    }
    // Antigravity's file-backed token store requires the empty session marker alongside the
    // unified token file; without it the CLI reports that no account is signed in.
    writeFileSync(join(cliDir, SESSION_FILE), '', { mode: 0o600 });
    return geminiDir;
}
