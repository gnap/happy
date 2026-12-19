/**
 * The merged local services process: bridge + memory in one OS service unit.
 *
 * It owns its lock, state, sockets and listeners; daemon restart never affects it. Both modules
 * are designed to be restarted without terminating sessions: bridge adapters re-register and
 * memory clients retry against the journal/pending spool.
 */
import { existsSync, mkdirSync, unlinkSync } from 'node:fs';
import { join } from 'node:path';
import { configuration } from '@/configuration';
import { logger } from '@/ui/logger';
import { BUILD_VERSION } from '@/version';
import { readBridgeState, stopBridge } from '@/bridge/control';
import { bridgeDir, bridgeLockFile, bridgeMessagesFile, bridgeSocketPath, bridgeStateFile } from '@/bridge/paths';
import { startBridgeServer } from '@/bridge/server';
import { BridgeStore, writeFileAtomic } from '@/bridge/store';
import { BRIDGE_PROTOCOL_VERSION } from '@/bridge/types';
import {
    listFederatedPeers,
    sendFederatedEvent,
    sendFederatedMessage,
} from '@/bridge/federationClient';
import { MemoryService } from '@/memory/service';
import { startMemoryServiceServer } from '@/memory/serviceServer';
import { memoryPendingFile, memoryServiceDir } from '@/memory/servicePaths';
import { acquirePidLock } from './lock';
import { servicesDir, servicesLockFile, servicesStateFile } from './paths';
import { SERVICES_PROTOCOL_VERSION, type HappyServicesState } from './types';

function removeIfExists(path: string): void {
    try {
        if (existsSync(path)) unlinkSync(path);
    } catch {
        // best effort
    }
}

export async function runHappyServices(): Promise<void> {
    mkdirSync(servicesDir(), { recursive: true, mode: 0o700 });
    mkdirSync(memoryServiceDir(), { recursive: true, mode: 0o700 });
    mkdirSync(bridgeDir(), { recursive: true, mode: 0o700 });
    const releaseServicesLock = acquirePidLock(servicesLockFile());
    let releaseBridgeLock: (() => void) | null = null;
    let memoryServer: Awaited<ReturnType<typeof startMemoryServiceServer>> | null = null;
    let bridgeServer: Awaited<ReturnType<typeof startBridgeServer>> | null = null;
    let pruneTimer: ReturnType<typeof setInterval> | null = null;

    try {
        // Migration: a standalone bridge might be running from before the merged service.
        const existingBridge = readBridgeState();
        if (existingBridge && existingBridge.pid !== process.pid) {
            logger.info(`[services] stopping standalone bridge pid=${existingBridge.pid} before merged start`);
            const stopped = await stopBridge();
            if (!stopped.stopped) {
                throw new Error(`could not stop standalone bridge: ${stopped.error ?? 'unknown error'}`);
            }
        }
        releaseBridgeLock = acquirePidLock(bridgeLockFile());

        const startedAt = Date.now();
        const memoryService = MemoryService.open({
            repoPath: join(configuration.happyHomeDir, 'memory.git'),
            pendingPath: memoryPendingFile(),
        });
        memoryServer = await startMemoryServiceServer(memoryService);

        const bridgeStore = new BridgeStore({ messages: bridgeMessagesFile() });
        bridgeStore.load();
        let bridgePort = 0;
        bridgeServer = await startBridgeServer({
            store: bridgeStore,
            version: BUILD_VERSION,
            describe: () => ({ port: bridgePort, startedAt }),
            federation: {
                listRemotePeers: listFederatedPeers,
                sendMessage: sendFederatedMessage,
                sendEvent: sendFederatedEvent,
            },
        }, { socketPath: bridgeSocketPath() });
        bridgePort = bridgeServer.port;

        writeFileAtomic(bridgeStateFile(), JSON.stringify({
            pid: process.pid,
            port: bridgePort,
            socketPath: bridgeSocketPath(),
            startedAt,
            version: BUILD_VERSION,
            protocol: BRIDGE_PROTOCOL_VERSION,
        }, null, 2));

        const state: HappyServicesState = {
            pid: process.pid,
            version: BUILD_VERSION,
            protocol: SERVICES_PROTOCOL_VERSION,
            startedAt,
            modules: {
                bridge: {
                    port: bridgePort,
                    socketPath: bridgeSocketPath(),
                    protocol: BRIDGE_PROTOCOL_VERSION,
                },
                memory: {
                    socketPath: memoryServer.socketPath,
                },
            },
        };
        writeFileAtomic(servicesStateFile(), JSON.stringify(state, null, 2));

        pruneTimer = setInterval(() => {
            try {
                bridgeStore.prune();
            } catch (error) {
                logger.warn('[services] periodic bridge message prune failed', { error: String(error) });
            }
        }, 60_000);
        pruneTimer.unref?.();

        logger.info(`[services] started pid=${process.pid} bridgePort=${bridgePort} memorySocket=${memoryServer.socketPath} version=${BUILD_VERSION}`);

        await new Promise<void>((resolve) => {
            const stop = () => resolve();
            process.once('SIGINT', stop);
            process.once('SIGTERM', stop);
            process.once('SIGHUP', stop);
        });
    } finally {
        if (pruneTimer) clearInterval(pruneTimer);
        logger.info('[services] stopping');
        if (memoryServer) await memoryServer.close().catch(() => undefined);
        if (bridgeServer) await bridgeServer.close().catch(() => undefined);
        removeIfExists(bridgeStateFile());
        removeIfExists(servicesStateFile());
        if (releaseBridgeLock) releaseBridgeLock();
        releaseServicesLock();
        logger.info('[services] stopped');
    }
}
