import { open } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';

/** A Claude Code settings file is small; anything much larger is not one it would read. */
const MAX_SETTINGS_BYTES = 1024 * 1024;

export interface ClaudeSettingsEnvironment {
    readonly path: string;
    readonly env: Readonly<Record<string, string>>;
}

/** The Claude Code config directory for this profile environment, with the native default. */
export function claudeSettingsConfigDirectory(env: NodeJS.ProcessEnv = process.env): string {
    return env.CLAUDE_CONFIG_DIR?.trim()
        || process.env.CLAUDE_CONFIG_DIR?.trim()
        || join(homedir(), '.claude');
}

/**
 * Reads the `env` block of Claude Code's user settings.
 *
 * Happy Harness starts the Claude SDK without setting sources, so unlike the Claude Code CLI it
 * never reads this file itself. A missing, unreadable, oversized, or invalid file contributes
 * nothing, exactly as an absent block would; only string values are kept.
 */
export async function readClaudeSettingsEnvironment(
    configDirectory: string,
): Promise<ClaudeSettingsEnvironment> {
    const path = join(configDirectory, 'settings.json');
    let text: string;
    try {
        const file = await open(path, 'r');
        try {
            const buffer = Buffer.alloc(MAX_SETTINGS_BYTES + 1);
            const { bytesRead } = await file.read(buffer, 0, buffer.length, 0);
            if (bytesRead > MAX_SETTINGS_BYTES) return { path, env: {} };
            text = buffer.subarray(0, bytesRead).toString('utf8');
        } finally {
            await file.close();
        }
    } catch {
        return { path, env: {} };
    }
    let parsed: unknown;
    try {
        parsed = JSON.parse(text);
    } catch {
        return { path, env: {} };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { path, env: {} };
    }
    const rawEnv = (parsed as { env?: unknown }).env;
    if (!rawEnv || typeof rawEnv !== 'object' || Array.isArray(rawEnv)) {
        return { path, env: {} };
    }
    const env: Record<string, string> = {};
    for (const [name, value] of Object.entries(rawEnv as Record<string, unknown>)) {
        if (typeof value === 'string') env[name] = value;
    }
    return { path, env };
}

/**
 * Applies Claude Code's settings env beneath an explicit profile environment.
 *
 * Profile env is the App's authoritative contract, so a key the profile named is never replaced
 * by the global settings file. Settings values still fill anything the profile did not set.
 */
export function mergeClaudeSettingsEnvironment(
    sourceEnv: NodeJS.ProcessEnv,
    settingsEnv: Readonly<Record<string, string>>,
    profileEnvKeys: ReadonlySet<string>,
): NodeJS.ProcessEnv {
    const merged: NodeJS.ProcessEnv = { ...sourceEnv };
    for (const [key, value] of Object.entries(settingsEnv)) {
        if (profileEnvKeys.has(key)) continue;
        merged[key] = value;
    }
    return merged;
}
