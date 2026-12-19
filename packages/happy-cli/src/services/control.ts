import { existsSync, readFileSync } from 'node:fs';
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

export async function waitForServicesState(timeoutMs = 5_000): Promise<HappyServicesState | null> {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        const state = readServicesState();
        if (state) return state;
        await new Promise((resolve) => setTimeout(resolve, 100));
    }
    return readServicesState();
}

export async function stopServices(): Promise<{ stopped: boolean; error?: string }> {
    const state = readServicesState();
    if (!state) return { stopped: false, error: 'services are not running' };
    try {
        process.kill(state.pid, 'SIGTERM');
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

export function startServicesDetached(): void {
    const child = spawnHappyCLI(['services', 'serve'], {
        detached: true,
        stdio: 'ignore',
        env: process.env,
    });
    child.unref();
}
