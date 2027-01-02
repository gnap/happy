import os from 'node:os';
import path from 'node:path';

/**
 * Expand a shell-style home prefix (`~`, `~/…`, `$HOME/…`, `${HOME}/…`) against a machine's home.
 * Relative paths stay relative so callers can resolve them against their own workspace.
 */
export function expandUserPath(input: string, homeDir: string = os.homedir()): string {
    const value = input.trim();
    if (!value) return '';
    const home = homeDir.replace(/[\\/]+$/, '') || homeDir;
    if (value === '~') return home;
    if (value.startsWith('~/') || value.startsWith('~\\')) {
        return path.join(home, value.slice(2));
    }
    if (value === '$HOME' || value === '${HOME}') return home;
    if (value.startsWith('$HOME/') || value.startsWith('$HOME\\')) {
        return path.join(home, value.slice(6));
    }
    if (value.startsWith('${HOME}/') || value.startsWith('${HOME}\\')) {
        return path.join(home, value.slice(8));
    }
    return value;
}

/**
 * The absolute, separator-normalized workspace directory a spawned session runs in.
 *
 * The App and older daemons may hand over `~/project` or `$HOME/project`; Node's fs and spawn do
 * not expand shell prefixes, so storing that string verbatim made `~/project` a literal relative
 * directory and every later join prefixed the daemon's cwd onto it. Normalize once at the spawn
 * boundary: metadata and every file route then see the one absolute path.
 */
export function normalizeWorkspaceDirectory(input: string, homeDir: string = os.homedir()): string {
    const expanded = expandUserPath(input, homeDir);
    if (!expanded) return '';
    return path.resolve(expanded);
}
