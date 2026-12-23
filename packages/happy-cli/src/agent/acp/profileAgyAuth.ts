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
const AGY_AUTH_REFERENCE_PLACEHOLDER_KEY = 'happyAgyAuthReference';

function nonEmpty(value: string | undefined): string | undefined {
    const trimmed = value?.trim();
    return trimmed ? trimmed : undefined;
}

export function normalizeAgyAccountId(value: string): string {
    return value.trim().toLowerCase();
}

export function agyAuthReferenceAccountIdFromPlaceholder(tokenJson: string | undefined): string | undefined {
    if (!tokenJson) return undefined;
    try {
        const parsed = JSON.parse(tokenJson) as Record<string, unknown>;
        const reference = parsed?.[AGY_AUTH_REFERENCE_PLACEHOLDER_KEY];
        const accountId = reference && typeof reference === 'object'
            ? (reference as Record<string, unknown>).accountId
            : undefined;
        return typeof accountId === 'string' && accountId.trim()
            ? normalizeAgyAccountId(accountId)
            : undefined;
    } catch {
        return undefined;
    }
}

/**
 * The account-scoped reference a profile carries, or undefined for a legacy inline token.
 *
 * New Apps send `AGY_AUTH_ACCOUNT_ID`; an older App forwards the non-secret placeholder through
 * `AGY_AUTH_JSON`, so accept both shapes.
 */
export function readProfileAgyAuthAccountId(env: Record<string, string | undefined>): string | undefined {
    const explicit = nonEmpty(env.AGY_AUTH_ACCOUNT_ID);
    if (explicit) return normalizeAgyAccountId(explicit);
    const encoded = nonEmpty(env.AGY_AUTH_JSON);
    if (!encoded) return undefined;
    try {
        return agyAuthReferenceAccountIdFromPlaceholder(Buffer.from(encoded, 'base64').toString('utf8'));
    } catch {
        return undefined;
    }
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

/** The unified token file inside a managed Gemini directory. */
export function agyAuthTokenPath(geminiDir: string): string {
    return join(geminiDir, 'antigravity-cli', TOKEN_FILE);
}

/** Read a managed Gemini directory's unified token file, or null when absent/unreadable. */
export function readAgyAuthTokenFile(geminiDir: string): string | null {
    try {
        return readFileSync(agyAuthTokenPath(geminiDir), 'utf8');
    } catch {
        return null;
    }
}

/** Write the token file and the session marker that Agy's file-backed store requires. */
export function writeAgyAuthTokenFile(geminiDir: string, tokenJson: string): void {
    const cliDir = join(geminiDir, 'antigravity-cli');
    mkdirSync(cliDir, { recursive: true, mode: 0o700 });
    writeFileSync(join(cliDir, TOKEN_FILE), tokenJson, { mode: 0o600 });
    writeFileSync(join(cliDir, SESSION_FILE), '', { mode: 0o600 });
}

/** Whether two unified token files describe the same Google login. */
function sameAgyLogin(current: string, incoming: string): boolean {
    try {
        const readIdentity = (raw: string): { email?: string; refresh?: string } | null => {
            const parsed = JSON.parse(raw) as {
                id_token_email?: unknown;
                email?: unknown;
                token?: { refresh_token?: unknown };
            };
            const email = typeof parsed.id_token_email === 'string'
                ? parsed.id_token_email
                : typeof parsed.email === 'string'
                    ? parsed.email
                    : undefined;
            const refresh = typeof parsed.token?.refresh_token === 'string' && parsed.token.refresh_token.length > 0
                ? parsed.token.refresh_token
                : undefined;
            if (!email && !refresh) return null;
            return { ...(email ? { email } : {}), ...(refresh ? { refresh } : {}) };
        };
        const a = readIdentity(current);
        const b = readIdentity(incoming);
        if (!a || !b) return false;
        if (a.email && b.email && a.email !== b.email) return false;
        if (a.refresh && b.refresh) return a.refresh === b.refresh;
        if (a.email && b.email) return a.email === b.email;
        return false;
    } catch {
        return false;
    }
}

/**
 * Writes the login into the session's Gemini directory and returns the path to pass as
 * `--gemini_dir`. Antigravity refreshes the token file itself; a fresh file from the same
 * account is kept so that refresh is not thrown away, while a different account (or an
 * unusable file) is replaced even if its mtime is newer.
 */
export function writeProfileAgyAuth(
    happyHomeDir: string,
    sessionKey: string,
    auth: ProfileAgyAuth,
): string {
    const geminiDir = profileAgyGeminiDir(happyHomeDir, sessionKey);
    const cliDir = join(geminiDir, 'antigravity-cli');
    mkdirSync(cliDir, { recursive: true, mode: 0o700 });

    const tokenPath = join(cliDir, TOKEN_FILE);
    let shouldWrite = true;
    try {
        if (existsSync(tokenPath)) {
            const current = readFileSync(tokenPath, 'utf8');
            const fresh = statSync(tokenPath).mtimeMs >= auth.savedAt - 2_000;
            if (isUsableAgyAuth(current) && fresh && sameAgyLogin(current, auth.tokenJson)) {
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
