import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { configuration } from '@/configuration';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { spawnHappyCLI } from '@/utils/spawnHappyCLI';
import { isPidAlive } from '@/bridge/registry';
import { servicesStateFile } from './paths';
import type { HappyServicesState } from './types';

export function readServicesState(): HappyServicesState | null {
    try {
        if (!existsSync(servicesStateFile())) return null;
        const parsed = JSON.parse(readFileSync(servicesStateFile(), 'utf8')) as Partial<HappyServicesState>;
        if (typeof parsed.pid !== 'number' || !isPidAlive(parsed.pid)) return null;
        if (
            typeof parsed.version !== 'string'
            || typeof parsed.protocol !== 'number'
            || typeof parsed.startedAt !== 'number'
            || !parsed.modules
            || typeof parsed.modules !== 'object'
        ) {
            return null;
        }
        return parsed as HappyServicesState;
    } catch {
        return null;
    }
}

export async function waitForServicesState(
    timeoutMs = 5_000,
    options: { exceptPid?: number } = {},
): Promise<HappyServicesState | null> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const state = readServicesState();
        if (state && state.pid !== options.exceptPid) return state;
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    const state = readServicesState();
    return state && state.pid !== options.exceptPid ? state : null;
}

type OsServiceManager =
    | { kind: 'launchd'; domain: string; target: string; plist: string; loaded: boolean }
    | { kind: 'systemd'; loaded: boolean };

function serviceLabel(): string {
    return (process.env.HAPPY_VARIANT || '').toLowerCase() === 'dev'
        ? 'com.happy-cli.services.dev'
        : 'com.happy-cli.services';
}

function macPlistMatchesHome(path: string): boolean {
    try {
        if (!existsSync(path)) return false;
        const raw = readFileSync(path, 'utf8');
        const match = /<key>HAPPY_HOME_DIR<\/key>\s*<string>([^<]*)<\/string>/.exec(raw);
        if (!match) return true;
        return match[1]!.replace(/^~/, homedir()) === configuration.happyHomeDir;
    } catch (error) {
        // System LaunchDaemon plists are root-only (0600); a non-root CLI can still
        // inspect the loaded job through launchctl below.
        return (error as NodeJS.ErrnoException).code === 'EACCES';
    }
}

function launchdLoadedMatchesHome(target: string): boolean | null {
    try {
        const out = execFileSync('launchctl', ['print', target], {
            encoding: 'utf8',
            timeout: 2000,
            stdio: ['ignore', 'pipe', 'ignore'],
        });
        const match = /HAPPY_HOME_DIR\s*=>\s*([^\n}]+)/.exec(out);
        return match ? match[1]!.trim() === configuration.happyHomeDir : true;
    } catch {
        return null;
    }
}

function launchdRequiresRoot(manager: OsServiceManager | null): boolean {
    return manager?.kind === 'launchd'
        && manager.domain === 'system'
        && typeof process.getuid === 'function'
        && process.getuid() !== 0;
}

export function servicesNeedsRoot(): boolean {
    return launchdRequiresRoot(detectOsManager());
}

function linuxUnitMatchesHome(): boolean {
    try {
        const envPath = join(homedir(), '.config', 'happy', 'services.env');
        if (!existsSync(envPath)) return false;
        const lines = readFileSync(envPath, 'utf8').split('\n');
        const line = lines.find((entry) => entry.startsWith('HAPPY_HOME_DIR='));
        return line ? line.slice('HAPPY_HOME_DIR='.length).trim() === configuration.happyHomeDir : false;
    } catch {
        return false;
    }
}

function detectOsManager(): OsServiceManager | null {
    if (process.platform === 'darwin') {
        const label = serviceLabel();
        const uid = typeof process.getuid === 'function' ? process.getuid() : 0;
        const candidates: Array<{ domain: string; target: string; plist: string }> = [
            {
                domain: 'system',
                target: `system/${label}`,
                plist: `/Library/LaunchDaemons/${label}.plist`,
            },
            {
                domain: `gui/${uid}`,
                target: `gui/${uid}/${label}`,
                plist: join(homedir(), 'Library', 'LaunchAgents', `${label}.plist`),
            },
        ];
        let installed: OsServiceManager | null = null;
        for (const candidate of candidates) {
            const loadedMatch = launchdLoadedMatchesHome(candidate.target);
            if (loadedMatch === true) return { kind: 'launchd', ...candidate, loaded: true };
            if (loadedMatch === false) continue;
            if (macPlistMatchesHome(candidate.plist)) {
                // plist exists but is not currently bootstrapped
                installed ??= { kind: 'launchd', ...candidate, loaded: false };
            }
        }
        return installed;
    }
    if (process.platform === 'linux') {
        if (!linuxUnitMatchesHome()) return null;
        const unitPath = join(homedir(), '.config', 'systemd', 'user', 'happy-services.service');
        if (!existsSync(unitPath)) return null;
        try {
            execFileSync('systemctl', ['--user', 'is-active', '--quiet', 'happy-services.service'], {
                stdio: 'ignore',
                timeout: 2000,
            });
            return { kind: 'systemd', loaded: true };
        } catch {
            return { kind: 'systemd', loaded: false };
        }
    }
    return null;
}

export async function stopServices(): Promise<{ stopped: boolean; error?: string }> {
    const manager = detectOsManager();
    const state = readServicesState();
    if (!state) return { stopped: false, error: 'services are not running' };
    if (launchdRequiresRoot(manager)) {
        return { stopped: false, error: 'services is installed as a system LaunchDaemon; run with sudo' };
    }
    try {
        if (manager?.kind === 'launchd' && manager.loaded) {
            execFileSync('launchctl', ['bootout', manager.target], { stdio: 'ignore', timeout: 5000 });
        } else if (manager?.kind === 'systemd' && manager.loaded) {
            execFileSync('systemctl', ['--user', 'stop', 'happy-services.service'], { stdio: 'ignore', timeout: 5000 });
        } else {
            process.kill(state.pid, 'SIGTERM');
        }
    } catch (error) {
        return { stopped: false, error: error instanceof Error ? error.message : String(error) };
    }
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
        if (!isPidAlive(state.pid)) return { stopped: true };
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return { stopped: false, error: 'services did not stop within 5s' };
}

export async function startServices(): Promise<HappyServicesState | null> {
    const manager = detectOsManager();
    if (launchdRequiresRoot(manager)) return null;
    if (manager?.kind === 'launchd') {
        if (manager.loaded) {
            try { execFileSync('launchctl', ['kickstart', manager.target], { stdio: 'ignore', timeout: 5000 }); } catch { /* wait reports */ }
        } else {
            try {
                execFileSync('launchctl', ['bootstrap', manager.domain, manager.plist], { stdio: 'ignore', timeout: 5000 });
            } catch {
                try { execFileSync('launchctl', ['kickstart', manager.target], { stdio: 'ignore', timeout: 5000 }); } catch { /* wait reports */ }
            }
        }
        return await waitForServicesState();
    }
    if (manager?.kind === 'systemd') {
        try { execFileSync('systemctl', ['--user', 'start', 'happy-services.service'], { stdio: 'ignore', timeout: 5000 }); } catch { /* wait reports */ }
        return await waitForServicesState();
    }
    const child = spawnHappyCLI(['services', 'serve'], {
        detached: true,
        stdio: 'ignore',
        env: process.env,
    });
    child.unref();
    return await waitForServicesState();
}

export function startServicesDetached(): void {
    const child = spawnHappyCLI(['services', 'serve'], {
        detached: true,
        stdio: 'ignore',
        env: process.env,
    });
    child.unref();
}

export async function restartServices(): Promise<{ state: HappyServicesState | null; error?: string }> {
    const existing = readServicesState();
    const manager = detectOsManager();
    if (launchdRequiresRoot(manager)) {
        return { state: null, error: 'services is installed as a system LaunchDaemon; run with sudo' };
    }
    if (manager?.kind === 'launchd') {
        if (manager.loaded) {
            try {
                execFileSync('launchctl', ['kickstart', '-k', manager.target], { stdio: 'ignore', timeout: 5000 });
            } catch (error) {
                return { state: null, error: error instanceof Error ? error.message : String(error) };
            }
            const state = await waitForServicesState(10_000, { exceptPid: existing?.pid });
            return state ? { state } : { state: null, error: 'services did not come back after restart' };
        }
        if (existing) {
            const stopped = await stopServices();
            if (!stopped.stopped) return { state: null, error: stopped.error };
        }
        const started = await startServices();
        return started
            ? { state: started }
            : { state: null, error: 'services did not come back after restart' };
    }
    if (manager?.kind === 'systemd') {
        if (manager.loaded) {
            try {
                execFileSync('systemctl', ['--user', 'restart', 'happy-services.service'], { stdio: 'ignore', timeout: 5000 });
            } catch (error) {
                return { state: null, error: error instanceof Error ? error.message : String(error) };
            }
            const state = await waitForServicesState(10_000, { exceptPid: existing?.pid });
            return state ? { state } : { state: null, error: 'services did not come back after restart' };
        }
        if (existing) {
            const stopped = await stopServices();
            if (!stopped.stopped) return { state: null, error: stopped.error };
        }
        const started = await startServices();
        return started
            ? { state: started }
            : { state: null, error: 'services did not come back after restart' };
    }
    if (existing) {
        const stopped = await stopServices();
        if (!stopped.stopped) return { state: null, error: stopped.error };
    }
    const child = spawnHappyCLI(['services', 'serve'], {
        detached: true,
        stdio: 'ignore',
        env: process.env,
    });
    child.unref();
    const state = await waitForServicesState();
    return state ? { state } : { state: null, error: 'Failed to start local services' };
}
