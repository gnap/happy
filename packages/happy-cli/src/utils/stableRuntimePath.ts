import { realpathSync } from 'node:fs';

/**
 * The path an OS service unit should name for a runtime binary.
 *
 * `process.execPath` is the resolved binary. Under Homebrew that is a versioned Cellar path
 * (`/opt/homebrew/Cellar/bun/1.5.0/bin/bun`) which disappears on the next `brew upgrade`, and a
 * LaunchAgent/LaunchDaemon naming it then fails to start with no trace but a launchd exit code.
 * Prefer the prefix's stable `bin/` link when it resolves to the same binary.
 */
export function stableRuntimePath(execPath: string, resolve: (path: string) => string = realpathSync): string {
    const match = /^(.*)\/Cellar\/[^/]+\/[^/]+\/bin\/([^/]+)$/.exec(execPath);
    if (!match) return execPath;
    const candidate = `${match[1]}/bin/${match[2]}`;
    try {
        if (resolve(candidate) === resolve(execPath)) return candidate;
    } catch {
        // No stable link (or it is broken): keep the binary that is running now.
    }
    return execPath;
}
