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
import { readCredentials } from '@/persistence';
import { startMachineSshAgent, writeMachineSshPublicKeyFile, type MachineSshAgentHandle } from '@/sshAgent/agent';
import { MemoryService } from '@/memory/service';
import { startMemoryServiceServer } from '@/memory/serviceServer';
import { memoryPendingFile, memoryServiceDir } from '@/memory/servicePaths';
import { startServicesControlServer, type ServicesControlServerHandle } from './controlServer';
import { ServicesProxyRuntime } from './proxyRuntime';
import { acquirePidLock } from './lock';
import { servicesControlSocketPath, servicesDir, servicesLockFile, servicesStateFile } from './paths';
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
    let machineSshAgent: MachineSshAgentHandle | null = null;
    let memoryService: MemoryService | null = null;
    let proxyRuntime: ServicesProxyRuntime | null = null;
    let servicesControlServer: ServicesControlServerHandle | null = null;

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
        memoryService = MemoryService.open({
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

        const credentials = await readCredentials().catch(() => null);
        const machineKey = credentials?.encryption.type === 'dataKey'
            ? credentials.encryption.machineKey
            : null;

        // Machine SSH identity lives here so daemon restarts do not invalidate SSH_AUTH_SOCK
        // for running sessions. The key is derived locally from credentials; no network call.
        let sshAgentInfo: HappyServicesState['modules']['sshAgent'];
        try {
            if (machineKey) {
                const socketPath = join(configuration.happyHomeDir, 'ssh-agent.sock');
                const publicKeyPath = join(configuration.happyHomeDir, 'ssh-agent.pub');
                machineSshAgent = await startMachineSshAgent({
                    socketPath,
                    machineKey,
                });
                writeMachineSshPublicKeyFile(publicKeyPath, machineSshAgent.identity);
                sshAgentInfo = {
                    socketPath,
                    publicKeyPath,
                    fingerprint: machineSshAgent.identity.fingerprint,
                };
                logger.debug(
                    `[services][ssh-agent] listening at ${socketPath}`
                    + ` hostname=${machineSshAgent.identity.hostname}`
                    + ` fingerprint=${machineSshAgent.identity.fingerprint}`,
                );
            }
        } catch (error) {
            logger.warn('[services][ssh-agent] failed to start:', error);
            machineSshAgent = null;
        }

        // Session HTTP proxy + named relay route listeners live here so daemon restarts do not
        // close the ports sessions were pointed at. Route configs arrive over services.sock.
        try {
            proxyRuntime = new ServicesProxyRuntime();
            await proxyRuntime.start(machineKey);
        } catch (error) {
            logger.warn('[services][proxy] failed to start:', error);
            await proxyRuntime?.stop().catch(() => undefined);
            proxyRuntime = null;
        }
        let proxyInfo: HappyServicesState['modules']['proxy'];
        if (proxyRuntime) {
            proxyInfo = { port: proxyRuntime.port, namedRoutes: proxyRuntime.names };
            servicesControlServer = await startServicesControlServer({
                socketPath: servicesControlSocketPath(),
                setProxyRoute: (token, route) => proxyRuntime?.setProxyRoute(token, route),
                replaceProxyRoutes: (routes) => proxyRuntime?.replaceProxyRoutes(routes),
                getProxyRoutes: () => proxyRuntime?.getProxyRoutes() ?? {},
            });
        }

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
                ...(sshAgentInfo ? { sshAgent: sshAgentInfo } : {}),
                ...(proxyInfo ? { proxy: proxyInfo } : {}),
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
        if (memoryService && (memoryService.pendingFlush || memoryService.pendingSpoolEntries > 0)) {
            try {
                memoryService.flush();
            } catch (error) {
                logger.warn('[services][memory] final flush failed; pending spool kept for next start:', error);
            }
        }
        if (bridgeServer) await bridgeServer.close().catch(() => undefined);
        if (servicesControlServer) await servicesControlServer.close().catch(() => undefined);
        if (proxyRuntime) await proxyRuntime.stop().catch(() => undefined);
        if (machineSshAgent) await machineSshAgent.close().catch(() => undefined);
        removeIfExists(bridgeStateFile());
        removeIfExists(servicesStateFile());
        if (releaseBridgeLock) releaseBridgeLock();
        releaseServicesLock();
        logger.info('[services] stopped');
    }
}
