import { homedir, tmpdir, platform } from 'node:os';
import { isAbsolute, resolve, join } from 'node:path';
import type { SandboxRuntimeConfig } from '@anthropic-ai/sandbox-runtime';
import type { SandboxConfig } from '@/persistence';
import { expandUserPath, normalizeWorkspaceDirectory } from '@/utils/userPath';

/** Platform-specific temp/cache directories that CLI tools (Claude, bash, node, bun) need write access to. */
function getPlatformTempPaths(): string[] {
    const home = homedir();
    const paths: string[] = [];

    // System temp dirs (all platforms)
    const sysTmp = tmpdir();
    // On macOS, tmpdir() returns a per-user dir like /var/folders/xx/yy/T/
    // Add both the T dir itself and its parent for subpath matching
    if (platform() === 'darwin') {
        const match = sysTmp.match(/^(\/(private\/)?var\/folders\/[^/]{2}\/[^/]+)\/T\/?$/);
        if (match) {
            paths.push(match[1]);              // /var/folders/xx/yy (parent)
            paths.push('/private' + match[1]); // /private/var/folders/xx/yy
            // Also add the T directory itself including /private variant
            paths.push(match[1] + '/T');
            paths.push('/private' + match[1] + '/T');
        }
    }
    paths.push(sysTmp);                  // $TMPDIR
    paths.push('/tmp');                  // always allow /tmp
    paths.push('/private/tmp');          // macOS /tmp -> /private/tmp symlink

    // Xcode build artifacts (DerivedData, Archives, simulators etc.)
    if (platform() === 'darwin') {
        paths.push(join(home, 'Library/Developer'));
    }

    // Cache dirs (platform-specific)
    if (platform() === 'darwin') {
        paths.push(join(home, 'Library/Caches'));
    } else if (platform() === 'linux') {
        paths.push(join(home, '.cache'));
    }

    // Node/npm cache (commonly needed by build tools)
    paths.push(join(home, '.npm'));

    // Bun cache
    if (platform() === 'darwin') {
        paths.push(join(home, 'Library/Caches/bun'));
    }

    return paths;
}

function expandPath(pathValue: string, sessionPath: string): string {
    const expandedHome = expandUserPath(pathValue);
    if (isAbsolute(expandedHome)) {
        return expandedHome;
    }

    return resolve(normalizeWorkspaceDirectory(sessionPath), expandedHome);
}

function resolvePaths(paths: string[], sessionPath: string): string[] {
    return paths.map((pathValue) => expandPath(pathValue, sessionPath));
}

function getSharedAgentStatePaths(sessionPath: string): string[] {
    const codexHome = process.env.CODEX_HOME || '~/.codex';
    const claudeConfigDir = process.env.CLAUDE_CONFIG_DIR || '~/.claude';
    const happyHome = process.env.HAPPY_HOME_DIR || '~/.happy';

    return [
        expandPath(codexHome, sessionPath),
        expandPath(claudeConfigDir, sessionPath),
        expandPath(happyHome, sessionPath),
    ];
}

/**
 * The one Unix socket a sandboxed session may reach: the daemon's machine SSH agent.
 *
 * The path comes from SSH_AUTH_SOCK, but only when it is exactly Happy's agent socket under the
 * same happy home; an inherited or profile-provided agent socket is not allowed to widen the
 * sandbox. Everything else (including ~/.ssh, still denyRead) stays closed.
 */
function getSshAgentSocketPaths(sessionPath: string): string[] {
    const socketPath = process.env.SSH_AUTH_SOCK;
    if (!socketPath) return [];
    const happyHome = process.env.HAPPY_HOME_DIR || '~/.happy';
    const expected = join(expandPath(happyHome, sessionPath), 'ssh-agent.sock');
    const resolved = resolve(socketPath);
    return resolved === expected ? [resolved] : [];
}

function uniquePaths(paths: string[]): string[] {
    return [...new Set(paths)];
}

export function buildSandboxRuntimeConfig(
    sandboxConfig: SandboxConfig,
    sessionPath: string,
): SandboxRuntimeConfig {
    const extraWritePaths = resolvePaths(sandboxConfig.extraWritePaths, sessionPath);
    const sharedAgentStatePaths = getSharedAgentStatePaths(sessionPath);

    const platformTempPaths = getPlatformTempPaths();
    const sshAgentSocketPaths = getSshAgentSocketPaths(sessionPath);
    const allowWrite = (() => {
        switch (sandboxConfig.sessionIsolation) {
            case 'strict':
                return uniquePaths([normalizeWorkspaceDirectory(sessionPath), ...extraWritePaths, ...sharedAgentStatePaths, ...platformTempPaths]);
            case 'workspace': {
                const workspaceRoot = sandboxConfig.workspaceRoot
                    ? expandPath(sandboxConfig.workspaceRoot, sessionPath)
                    : normalizeWorkspaceDirectory(sessionPath);
                return uniquePaths([workspaceRoot, normalizeWorkspaceDirectory(sessionPath), ...extraWritePaths, ...sharedAgentStatePaths, ...platformTempPaths]);
            }
            case 'custom':
                return uniquePaths([
                    ...resolvePaths(sandboxConfig.customWritePaths, sessionPath),
                    ...extraWritePaths,
                    ...sharedAgentStatePaths,
                    ...platformTempPaths,
                ]);
        }
    })();

    const network = (() => {
        switch (sandboxConfig.networkMode) {
            case 'blocked':
                return {
                    allowedDomains: [] as string[],
                    deniedDomains: [] as string[],
                    allowLocalBinding: sandboxConfig.allowLocalBinding,
                    allowUnixSockets: sshAgentSocketPaths,
                };
            case 'allowed':
                return {
                    allowedDomains: undefined as unknown as string[],
                    deniedDomains: [] as string[],
                    allowLocalBinding: sandboxConfig.allowLocalBinding,
                    allowUnixSockets: sshAgentSocketPaths,
                };
            case 'custom':
                return {
                    allowedDomains: sandboxConfig.allowedDomains,
                    deniedDomains: sandboxConfig.deniedDomains,
                    allowLocalBinding: sandboxConfig.allowLocalBinding,
                    allowUnixSockets: sshAgentSocketPaths,
                };
        }
    })();

    const enableWeakerNetworkIsolation = sandboxConfig.networkMode === 'allowed'
        ? true
        : undefined;

    return {
        allowPty: true,
        enableWeakerNetworkIsolation,
        // macOS uses Seatbelt profiles that handle globs directly and never invokes ripgrep,
        // but the runtime still checks for a configured rg binary before initializing.
        ...(platform() === 'darwin' ? { ripgrep: { command: 'true' } } : {}),
        network,
        filesystem: {
            denyRead: resolvePaths(sandboxConfig.denyReadPaths, sessionPath),
            allowWrite,
            denyWrite: resolvePaths(sandboxConfig.denyWritePaths, sessionPath),
        },
    };
}
