import { existsSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { isPidAlive } from '@/bridge/registry';

/** O_EXCL pid lock with stale-pid recovery. Returns a release function. */
export function acquirePidLock(path: string): () => void {
    const tryCreate = (): void => {
        writeFileSync(path, String(process.pid), { flag: 'wx', mode: 0o600 });
    };
    try {
        tryCreate();
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        let pid: number | null = null;
        try {
            const parsed = Number.parseInt(readFileSync(path, 'utf8').trim(), 10);
            pid = Number.isInteger(parsed) && parsed > 0 ? parsed : null;
        } catch {
            // unreadable lock: treat as stale
        }
        if (pid !== null && pid !== process.pid && isPidAlive(pid)) {
            throw new Error(`service is already running (pid ${pid})`);
        }
        try { unlinkSync(path); } catch { /* best effort */ }
        tryCreate();
    }
    return () => {
        try {
            if (existsSync(path)) {
                const pid = Number.parseInt(readFileSync(path, 'utf8').trim(), 10);
                if (pid === process.pid) unlinkSync(path);
            }
        } catch {
            // best effort
        }
    };
}
