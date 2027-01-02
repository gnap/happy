/**
 * The merged local services process: bridge, memory, session/route proxy, SSH agent, and CLI
 * proxy in one independent OS service unit.
 *
 * It owns its lock, state, sockets and listeners; daemon restart never affects it. Modules are
 * designed to be restarted without terminating sessions: bridge adapters re-register, memory
 * clients retry against the journal/pending spool, and sessions reconnect to the stable proxy
 * listeners. The CLI proxy module is supervised here, not by the daemon.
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
import { CliProxyService, type CliProxyServiceSnapshot } from './cliProxyService';
import { acquirePidLock } from './lock';
import { servicesControlSocketPath, servicesDir, servicesLockFile, servicesStateFile } from './paths';
import {
    SERVICES_PROTOCOL_VERSION,
    type HappyServicesCliProxyModule,
    type HappyServicesState,
} from './types';

function summarizeCliProxy(snapshot: CliProxyServiceSnapshot): HappyServicesCliProxyModule {
    return {
        state: snapshot.state,
        enabled: snapshot.enabled,
        ...(snapshot.version ? { version: snapshot.version } : {}),
        baseUrl: snapshot.baseUrl,
        listen: snapshot.listen,
        apiKeyCount: snapshot.apiKeys.length,
        ...(snapshot.pid !== undefined ? { pid: snapshot.pid } : {}),
        ...(snapshot.lastError ? { lastError: snapshot.lastError } : {}),
    };
}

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
    let cliProxyService: CliProxyService | null = null;
    let servicesControlServer: ServicesControlServerHandle | null = null;
    let publishedState: HappyServicesState | null = null;

    let memoryInfo: HappyServicesState['modules']['memory'];
    let bridgeInfo: HappyServicesState['modules']['bridge'];
    let cliProxyInfo: HappyServicesState['modules']['cliProxy'];
    let cliProxyInfoJson = '';
    const moduleErrors: NonNullable<HappyServicesState['moduleErrors']> = {};
    const errorMessage = (error: unknown) => error instanceof Error ? error.message : String(error);
    const updatePublishedNamedRoutes = (names: string[]): void => {
        if (!publishedState?.modules.proxy) return;
        publishedState = {
            ...publishedState,
            modules: {
                ...publishedState.modules,
                proxy: { ...publishedState.modules.proxy, namedRoutes: names },
            },
        };
        writeFileAtomic(servicesStateFile(), JSON.stringify(publishedState, null, 2));
    };
    const publishCliProxySnapshot = (snapshot: CliProxyServiceSnapshot): void => {
        const next = summarizeCliProxy(snapshot);
        const nextJson = JSON.stringify(next);
        if (nextJson === cliProxyInfoJson) return;
        cliProxyInfoJson = nextJson;
        cliProxyInfo = next;
        if (!publishedState) return;
        publishedState = {
            ...publishedState,
            modules: {
                ...publishedState.modules,
                cliProxy: next,
            },
        };
        writeFileAtomic(servicesStateFile(), JSON.stringify(publishedState, null, 2));
    };
    const startedAt = Date.now();
    try {
        // Modules initialize independently: one broken subsystem must not take the others down.
        // Machine SSH identity starts before memory so remote memory sync can use its socket.
        const credentials = await readCredentials().catch(() => null);
        const machineKey = credentials?.encryption.type === 'dataKey'
            ? credentials.encryption.machineKey
            : null;
        const sshAgentSocketPath = join(configuration.happyHomeDir, 'ssh-agent.sock');
        const sshAgentPublicKeyPath = join(configuration.happyHomeDir, 'ssh-agent.pub');

        // Machine SSH identity lives here so daemon restarts do not invalidate SSH_AUTH_SOCK
        // for running sessions. The key is derived locally from credentials; no network call.
        let sshAgentInfo: HappyServicesState['modules']['sshAgent'];
        try {
            if (machineKey) {
                machineSshAgent = await startMachineSshAgent({
                    socketPath: sshAgentSocketPath,
                    machineKey,
                });
                writeMachineSshPublicKeyFile(sshAgentPublicKeyPath, machineSshAgent.identity);
                sshAgentInfo = {
                    socketPath: sshAgentSocketPath,
                    publicKeyPath: sshAgentPublicKeyPath,
                    fingerprint: machineSshAgent.identity.fingerprint,
                };
                logger.debug(
                    `[services][ssh-agent] listening at ${sshAgentSocketPath}`
                    + ` hostname=${machineSshAgent.identity.hostname}`
                    + ` fingerprint=${machineSshAgent.identity.fingerprint}`,
                );
            }
        } catch (error) {
            logger.warn('[services][ssh-agent] failed to start:', error);
            moduleErrors.sshAgent = errorMessage(error);
            machineSshAgent = null;
        }

        try {
            memoryService = MemoryService.open({
                repoPath: join(configuration.happyHomeDir, 'memory.git'),
                pendingPath: memoryPendingFile(),
                remote: {
                    name: 'origin',
                    ...(process.env.HAPPY_MEMORY_REMOTE_BRANCH?.trim()
                        ? { branch: process.env.HAPPY_MEMORY_REMOTE_BRANCH.trim() }
                        : {}),
                },
                ...(machineKey
                    ? {
                        remoteSsh: {
                            socketPath: sshAgentSocketPath,
                            publicKeyPath: sshAgentPublicKeyPath,
                        },
                    }
                    : {}),
            });
            memoryServer = await startMemoryServiceServer(memoryService);
            memoryInfo = { socketPath: memoryServer.socketPath };
        } catch (error) {
            logger.warn('[services][memory] failed to start:', error);
            moduleErrors.memory = errorMessage(error);
            memoryServer = null;
            memoryService = null;
        }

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

            bridgeInfo = {
                port: bridgePort,
                socketPath: bridgeSocketPath(),
                protocol: BRIDGE_PROTOCOL_VERSION,
            };
            pruneTimer = setInterval(() => {
                try {
                    bridgeStore.prune();
                } catch (error) {
                    logger.warn('[services] periodic bridge message prune failed', { error: String(error) });
                }
            }, 60_000);
            pruneTimer.unref?.();
        } catch (error) {
            logger.warn('[services][bridge] failed to start:', error);
            moduleErrors.bridge = errorMessage(error);
            if (bridgeServer) {
                await bridgeServer.close().catch(() => undefined);
                bridgeServer = null;
            }
            if (pruneTimer) {
                clearInterval(pruneTimer);
                pruneTimer = null;
            }
            removeIfExists(bridgeStateFile());
            if (releaseBridgeLock) {
                releaseBridgeLock();
                releaseBridgeLock = null;
            }
        }

        // Session HTTP proxy + named relay route listeners live here so daemon restarts do not
        // close the ports sessions were pointed at. Route configs arrive over services.sock.
        try {
            proxyRuntime = new ServicesProxyRuntime();
            await proxyRuntime.start(machineKey);
        } catch (error) {
            logger.warn('[services][proxy] failed to start:', error);
            moduleErrors.proxy = errorMessage(error);
            await proxyRuntime?.stop().catch(() => undefined);
            proxyRuntime = null;
        }
        let proxyInfo: HappyServicesState['modules']['proxy'];
        if (proxyRuntime) {
            proxyInfo = { port: proxyRuntime.port, namedRoutes: proxyRuntime.names };
        }

        // CLIProxyAPI is another module of this independent services process. Its binary is
        // installed by the operator CLI, while profile OAuth projection arrives from the daemon
        // over the control socket; daemon restarts never stop this process or the proxy.
        try {
            cliProxyService = new CliProxyService({
                log: (message) => logger.debug(`[services][cli-proxy] ${message}`),
                onStateChange: publishCliProxySnapshot,
            });
            await cliProxyService.initialize();
            publishCliProxySnapshot(await cliProxyService.status());
        } catch (error) {
            logger.warn('[services][cli-proxy] failed to start:', error);
            moduleErrors.cliProxy = errorMessage(error);
            await cliProxyService?.shutdown().catch(() => undefined);
            cliProxyService = null;
            cliProxyInfo = undefined;
        }

        if (proxyRuntime || cliProxyService) {
            const cliProxy = cliProxyService;
            servicesControlServer = await startServicesControlServer({
                socketPath: servicesControlSocketPath(),
                setProxyRoute: (token, route) => proxyRuntime?.setProxyRoute(token, route),
                replaceProxyRoutes: (routes) => proxyRuntime?.replaceProxyRoutes(routes),
                replaceNamedRoutes: async (routes) => {
                    if (!proxyRuntime) throw new Error('proxy runtime is unavailable');
                    const names = await proxyRuntime.replaceNamedRoutes(routes);
                    updatePublishedNamedRoutes(names);
                    return names;
                },
                getProxyRoutes: () => proxyRuntime?.getProxyRoutes() ?? {},
                ...(cliProxy ? {
                    cliProxy: {
                        status: () => cliProxy.status(),
                        start: () => cliProxy.start(),
                        stop: () => cliProxy.stop(),
                        restart: () => cliProxy.restart(),
                        updateConfig: (patch) => cliProxy.updateConfig(patch),
                        createKey: (label) => cliProxy.createKey(label),
                        revokeKey: (keyId) => cliProxy.revokeKey(keyId),
                        applyProjectedCodexAuths: (request) => cliProxy.applyProjectedCodexAuths(request),
                    },
                } : {}),
            });
        }

        const state: HappyServicesState = {
            pid: process.pid,
            version: BUILD_VERSION,
            protocol: SERVICES_PROTOCOL_VERSION,
            startedAt,
            modules: {
                ...(bridgeInfo ? { bridge: bridgeInfo } : {}),
                ...(memoryInfo ? { memory: memoryInfo } : {}),
                ...(sshAgentInfo ? { sshAgent: sshAgentInfo } : {}),
                ...(proxyInfo ? { proxy: proxyInfo } : {}),
                ...(cliProxyInfo ? { cliProxy: cliProxyInfo } : {}),
            },
            ...(Object.keys(moduleErrors).length > 0 ? { moduleErrors } : {}),
        };
        publishedState = state;
        writeFileAtomic(servicesStateFile(), JSON.stringify(state, null, 2));

        logger.info(
            `[services] started pid=${process.pid}`
            + ` bridgePort=${bridgeInfo?.port ?? '-'}`
            + ` memorySocket=${memoryInfo?.socketPath ?? '-'}`
            + ` proxyPort=${proxyInfo?.port ?? '-'}`
            + ` cliProxy=${cliProxyInfo?.state ?? '-'}`
            + ` version=${BUILD_VERSION}`,
        );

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
        if (cliProxyService) await cliProxyService.shutdown().catch(() => undefined);
        if (proxyRuntime) await proxyRuntime.stop().catch(() => undefined);
        if (machineSshAgent) await machineSshAgent.close().catch(() => undefined);
        removeIfExists(bridgeStateFile());
        removeIfExists(servicesStateFile());
        if (releaseBridgeLock) releaseBridgeLock();
        releaseServicesLock();
        logger.info('[services] stopped');
    }
}
