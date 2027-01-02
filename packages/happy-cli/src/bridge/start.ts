/**
 * The bridge process.
 *
 * One lock, one state file, one loopback API and one control socket. The lock is the only thing
 * that decides whether a bridge is running: a state file left behind by a crash is ignored, and
 * the next start removes it. Sessions attach over the loopback API and re-attach on their own, so
 * this process can be restarted without touching them.
 */

import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { logger } from '@/ui/logger';
import { BUILD_VERSION } from '@/version';
import { bridgeDir, bridgeLockFile, bridgeMessagesFile, bridgeSocketPath, bridgeStateFile } from './paths';
import { isPidAlive } from './registry';
import { startBridgeServer } from './server';
import { BridgeStore, writeFileAtomic } from './store';
import {
    listFederatedPeers,
    sendFederatedEvent,
    sendFederatedMessage,
} from './federationClient';
import { BRIDGE_PROTOCOL_VERSION, type BridgeState } from './types';

export async function runBridge(): Promise<void> {
    mkdirSync(bridgeDir(), { recursive: true });
    const releaseLock = acquireLock();

    const startedAt = Date.now();
    let port = 0;

    const store = new BridgeStore({ messages: bridgeMessagesFile() });
    store.load();

    const server = await startBridgeServer({
        store,
        version: BUILD_VERSION,
        describe: () => ({ port, startedAt }),
        // The client is always present; it answers "offline" until a daemon writes its RPC file.
        federation: {
            listRemotePeers: listFederatedPeers,
            sendMessage: sendFederatedMessage,
            sendEvent: sendFederatedEvent,
        },
    }, { socketPath: bridgeSocketPath() });
    port = server.port;

    const state: BridgeState = {
        pid: process.pid,
        port,
        socketPath: bridgeSocketPath(),
        startedAt,
        version: BUILD_VERSION,
        protocol: BRIDGE_PROTOCOL_VERSION,
    };
    writeFileAtomic(bridgeStateFile(), JSON.stringify(state, null, 2));
    logger.info(`[bridge] started pid=${process.pid} port=${port} version=${BUILD_VERSION}`);

    // TTL pruning while the bridge is idle: a long-lived process must not retain expired plaintext
    // message bodies until the next write happens to run.
    const pruneTimer = setInterval(() => {
        try {
            store.prune();
        } catch (error) {
            logger.warn('[bridge] periodic message prune failed', { error: String(error) });
        }
    }, 60_000);
    pruneTimer.unref?.();

    await new Promise<void>((resolve) => {
        const stop = () => resolve();
        process.once('SIGINT', stop);
        process.once('SIGTERM', stop);
        process.once('SIGHUP', stop);
    });

    logger.info('[bridge] stopping');
    clearInterval(pruneTimer);
    await server.close();
    removeIfExists(bridgeStateFile());
    releaseLock();
    logger.info('[bridge] stopped');
}

/** Holds the pid lock, replacing a stale one left by a dead process. */
function acquireLock(): () => void {
    const path = bridgeLockFile();
    try {
        // O_EXCL is the whole point: two bridges starting together must not both pass a check.
        writeFileSync(path, String(process.pid), { flag: 'wx', mode: 0o600 });
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
        const pid = readLockPid(path);
        if (pid !== null && pid !== process.pid && isPidAlive(pid)) {
            throw new Error(`bridge is already running (pid ${pid})`);
        }
        removeIfExists(path);
        writeFileSync(path, String(process.pid), { flag: 'wx', mode: 0o600 });
    }

    return () => removeIfExists(path);
}

function readLockPid(path: string): number | null {
    try {
        const parsed = Number.parseInt(readFileSync(path, 'utf8').trim(), 10);
        return Number.isInteger(parsed) && parsed > 0 ? parsed : null;
    } catch {
        return null;
    }
}

function removeIfExists(path: string): void {
    try {
        if (existsSync(path)) unlinkSync(path);
    } catch {
        // Cleanup is best-effort; a stale file is ignored by the next start.
    }
}
