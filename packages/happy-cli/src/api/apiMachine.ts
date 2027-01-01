/**
 * WebSocket client for machine/daemon communication with Happy server
 * Similar to ApiSessionClient but for machine-scoped connections
 */

import { io, Socket } from 'socket.io-client';
import os from 'os';
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { logger } from '@/ui/logger';
import { configuration, serverHttpsAgent } from '@/configuration';
import { projectPath } from '@/projectPath';
import { MachineMetadata, DaemonState, Machine, Update, UpdateMachineBody } from './types';
import { registerCommonHandlers, SpawnSessionOptions, SpawnSessionResult } from '../modules/common/registerCommonHandlers';
import { encodeBase64, decodeBase64, encrypt, decrypt } from './encryption';
import { backoff } from '@/utils/time';
import { localRouteNames } from '@/daemon/proxy/routes';
import { isBun, isNode } from '@/utils/runtime';
import { RpcHandlerManager } from './rpc/RpcHandlerManager';
import type { SessionLifecycleResult, RestartSessionResult, RestartProfileAsk, UpdateSessionRequirementsResult } from '../daemon/types';
import type { CliProxyActionResult, CliProxyService } from '../daemon/cliProxyService';
import { legacyLifecycleEnabled } from '../daemon/legacySurface';
import type { ProviderUsageRequest, ProviderUsageResponse } from '@/usage/providerUsage';
import type { HarnessSupportRequest, HarnessSupportResponse } from '@/harnessSupport';
import type { UsageActivityRequest, UsageActivityResponse } from '@/usage/usageActivity';

/** How long a best-effort daemon-state write may take before the caller moves on. */
const DAEMON_STATE_WRITE_TIMEOUT_MS = 2000;
/** How long an App's LAN metadata update waits for the server before queueing locally. */
const MACHINE_METADATA_WRITE_TIMEOUT_MS = 5000;

export type MachineMetadataUpdateAnswer =
    | { result: 'success'; version: number; metadata: string }
    | { result: 'version-mismatch'; version: number; metadata: string }
    | { result: 'error'; message: string };

function pendingMachineMetadataPath(): string {
    return join(configuration.happyHomeDir, 'machine-metadata-pending.json');
}

function readPendingMachineMetadata(): MachineMetadata | null {
    try {
        const path = pendingMachineMetadataPath();
        if (!existsSync(path)) return null;
        const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed as MachineMetadata : null;
    } catch {
        return null;
    }
}

function writePendingMachineMetadata(metadata: MachineMetadata): void {
    try {
        mkdirSync(configuration.happyHomeDir, { recursive: true });
        writeFileSync(pendingMachineMetadataPath(), JSON.stringify(metadata), { mode: 0o600 });
    } catch (error) {
        logger.debug('[API MACHINE] Failed to persist pending machine metadata:', error);
    }
}

function clearPendingMachineMetadataFile(): void {
    try {
        const path = pendingMachineMetadataPath();
        if (existsSync(path)) unlinkSync(path);
    } catch {
        /* best effort */
    }
}

function getLocalMachineMetadata(): MachineMetadata {
    // The routes this machine serves are part of what it is, as far as an App is concerned: they
    // are what a profile can choose. Names only — the hop stays on the relay, the port stays here.
    // Read on each sync rather than cached: this runs rarely, and a routes file edited without a
    // restart is exactly the case this comparison exists to notice.
    const proxyRoutes = localRouteNames();
    return {
        host: os.hostname(),
        platform: os.platform(),
        happyCliVersion: configuration.currentCliVersion,
        homeDir: os.homedir(),
        happyHomeDir: configuration.happyHomeDir,
        happyLibDir: projectPath(),
        ...(proxyRoutes.length > 0 ? { proxyRoutes } : {}),
    };
}

export function shouldSyncMachineMetadata(current: MachineMetadata | null, next: MachineMetadata): boolean {
    if (!current) {
        return true;
    }

    return (
        current.host !== next.host ||
        current.platform !== next.platform ||
        current.happyCliVersion !== next.happyCliVersion ||
        current.homeDir !== next.homeDir ||
        current.happyHomeDir !== next.happyHomeDir ||
        current.happyLibDir !== next.happyLibDir ||
        // The route names are what an App offers in a profile, so a route silently appearing or
        // disappearing has to reach the server even when nothing else about the machine changed.
        // Order is not meaningful here: the list is a set of names.
        !sameNames(current.proxyRoutes, next.proxyRoutes)
    );
}

function sameNames(a: string[] | undefined, b: string[] | undefined): boolean {
    const left = a ?? [];
    const right = b ?? [];
    if (left.length !== right.length) return false;
    const sortedLeft = [...left].sort();
    const sortedRight = [...right].sort();
    return sortedLeft.every((name, i) => name === sortedRight[i]);
}

export function buildSyncedMachineMetadata(current: MachineMetadata | null, local: MachineMetadata): MachineMetadata {
    const merged: MachineMetadata = {
        ...(current ?? {}),
        ...local,
    };
    // The route list is owned by this machine: when it now serves none, the old names must go
    // rather than survive through the spread above and keep offering routes that are gone.
    if (local.proxyRoutes === undefined) {
        delete merged.proxyRoutes;
    }
    return merged;
}

interface ServerToDaemonEvents {
    update: (data: Update) => void;
    'rpc-request': (data: { method: string, params: string }, callback: (response: string) => void) => void;
    'rpc-registered': (data: { method: string }) => void;
    'rpc-unregistered': (data: { method: string }) => void;
    'rpc-error': (data: { type: string, error: string }) => void;
    auth: (data: { success: boolean, user: string }) => void;
    error: (data: { message: string }) => void;
}

interface DaemonToServerEvents {
    'machine-alive': (data: {
        machineId: string;
        time: number;
    }) => void;

    'machine-update-metadata': (data: {
        machineId: string;
        metadata: string; // Encrypted MachineMetadata
        expectedVersion: number
    }, cb: (answer: {
        result: 'error'
    } | {
        result: 'version-mismatch'
        version: number,
        metadata: string
    } | {
        result: 'success',
        version: number,
        metadata: string
    }) => void) => void;

    'machine-update-state': (data: {
        machineId: string;
        daemonState: string; // Encrypted DaemonState
        expectedVersion: number
    }, cb: (answer: {
        result: 'error'
    } | {
        result: 'version-mismatch'
        version: number,
        daemonState: string
    } | {
        result: 'success',
        version: number,
        daemonState: string
    }) => void) => void;

    'rpc-register': (data: { method: string }) => void;
    'rpc-unregister': (data: { method: string }) => void;
    'rpc-call': (data: { method: string, params: any }, callback: (response: {
        ok: boolean
        result?: any
        error?: string
    }) => void) => void;
}

type MachineRpcHandlers = {
    spawnSession: (options: SpawnSessionOptions) => Promise<SpawnSessionResult>;
    stopSession: (sessionId: string) => boolean;
    /** Remove a session from this machine and from the server. */
    deleteSession: (sessionId: string) => SessionLifecycleResult;
    /** Stop a session and keep it, marked archived. */
    archiveSession: (sessionId: string) => SessionLifecycleResult;
    restartSession: (sessionId: string, sandboxConfig?: any, requiresDesktop?: boolean, expectGeneration?: number, mode?: 'wait' | 'accept', profile?: RestartProfileAsk) => Promise<RestartSessionResult>;
    updateSessionRequirements?: (sessionId: string, requirements: import('@/daemon/machineCapabilities').SessionRequirement[]) => UpdateSessionRequirementsResult | Promise<UpdateSessionRequirementsResult>;
    cliProxyService?: Pick<CliProxyService,
        | 'status'
        | 'start'
        | 'stop'
        | 'restart'
        | 'updateConfig'
        | 'createKey'
        | 'revokeKey'
    >;
    getProviderUsage: (request: ProviderUsageRequest) => Promise<ProviderUsageResponse>;
    getUsageActivity: (request: UsageActivityRequest) => Promise<UsageActivityResponse>;
    getHarnessSupport: (request: HarnessSupportRequest) => Promise<HarnessSupportResponse>;
    requestShutdown: () => void;
}

export class ApiMachineClient {
    private socket!: Socket<ServerToDaemonEvents, DaemonToServerEvents>;
    private keepAliveInterval: NodeJS.Timeout | null = null;
    private rpcHandlerManager: RpcHandlerManager;

    constructor(
        private token: string,
        private machine: Machine,
        private websocketOnly: boolean = false
    ) {
        // Initialize RPC handler manager
        this.rpcHandlerManager = new RpcHandlerManager({
            scopePrefix: this.machine.id,
            encryptionKey: this.machine.encryptionKey,
            encryptionVariant: this.machine.encryptionVariant,
            logger: (msg, data) => logger.debug(msg, data)
        });

        registerCommonHandlers(this.rpcHandlerManager, process.cwd());
    }

    setRPCHandlers({
        spawnSession,
        stopSession,
        deleteSession,
        archiveSession,
        restartSession,
        updateSessionRequirements,
        cliProxyService,
        getProviderUsage,
        getUsageActivity,
        getHarnessSupport,
        requestShutdown
    }: MachineRpcHandlers) {
        // Register spawn session handler
        this.rpcHandlerManager.registerHandler('spawn-happy-session', async (params: any) => {
            const { directory, sessionId, machineId, approvedNewDirectoryCreation, agent, token, profileId, smartProfileId, smartProfileTier, profileEnvFallback, environmentVariables, sandboxConfig, requiresDesktop, expect, generation, proxyViaRelay, spawnRequestId } = params || {};
            // Keys only: the values carry provider tokens, and a profile can name its SOCKS5 hop
            // there too — a URL with credentials this log has no business holding.
            logger.debug(`[API MACHINE] Spawning session in ${directory ?? '(none)'} agent=${agent ?? '(default)'} profile=${typeof profileId === 'string' ? profileId : '(none)'} envKeys=${Object.keys(environmentVariables ?? {}).join(',') || '(none)'} envFallback=${profileEnvFallback === true} proxyViaRelay=${typeof proxyViaRelay === 'boolean' ? proxyViaRelay : '(unset)'}`);

            if (!directory) {
                throw new Error('Directory is required');
            }

            const result = await spawnSession({
                directory, sessionId, machineId, approvedNewDirectoryCreation, agent, token,
                ...(typeof profileId === 'string' || profileId === null ? { profileId } : {}),
                ...(typeof smartProfileId === 'string' || smartProfileId === null ? { smartProfileId } : {}),
                ...(typeof smartProfileTier === 'string' ? { smartProfileTier } : {}),
                ...(profileEnvFallback === true ? { profileEnvFallback: true } : {}),
                environmentVariables, sandboxConfig,
                ...(requiresDesktop === true ? { requiresDesktop: true } : {}),
                ...(expect === 'accepted' ? { expectAccepted: true } : {}),
                ...(typeof generation === 'number' ? { generation } : {}),
                ...(typeof proxyViaRelay === 'boolean' ? { proxyViaRelay } : {}),
                ...(typeof spawnRequestId === 'string' && spawnRequestId.length > 0 ? { spawnRequestId } : {}),
            });

            switch (result.type) {
                case 'success':
                    logger.debug(`[API MACHINE] Spawned session ${result.sessionId}`);
                    // Additive: `type`/`sessionId` are what earlier Apps read; the rest says
                    // which generation was realized and that it is settled.
                    return {
                        type: 'success',
                        sessionId: result.sessionId,
                        accepted: true,
                        stage: 'running',
                        ref: result.sessionId,
                        ...(result.tag ? { tag: result.tag } : {}),
                        ...(result.generation !== undefined ? { generation: result.generation } : {}),
                        phase: 'Running',
                    };

                case 'accepted':
                    logger.debug(`[API MACHINE] Session accepted (tag ${result.tag.slice(0, 8)}…), waiting to register`);
                    return {
                        type: 'accepted',
                        success: true,
                        accepted: true,
                        stage: 'starting',
                        ref: result.ref,
                        tag: result.tag,
                        ...(result.sessionUid ? { sessionUid: result.sessionUid } : {}),
                        generation: result.generation,
                        phase: result.phase,
                        ...(result.directory ? { directory: result.directory } : {}),
                        ...(result.agent ? { agent: result.agent } : {}),
                        ...(result.machineId ? { machineId: result.machineId } : {}),
                        ...(result.createdAt !== undefined ? { createdAt: result.createdAt } : {}),
                        ...(result.homeDir ? { homeDir: result.homeDir } : {}),
                        ...(result.projectPath ? { projectPath: result.projectPath } : {}),
                        ...(result.branchName ? { branchName: result.branchName } : {}),
                        ...(result.isWorktree !== undefined ? { isWorktree: result.isWorktree } : {}),
                        ...(result.profileId ? { profileId: result.profileId } : {}),
                        ...(result.dataEncryptionKey ? { dataEncryptionKey: result.dataEncryptionKey } : {}),
                    };

                case 'requestToApproveDirectoryCreation':
                    logger.debug(`[API MACHINE] Requesting directory creation approval for: ${result.directory}`);
                    return { type: 'requestToApproveDirectoryCreation', directory: result.directory };

                case 'error':
                    throw new Error(result.errorMessage);
            }
        });

        // Register stop session handler  
        this.rpcHandlerManager.registerHandler('stop-session', (params: any) => {
            const { sessionId } = params || {};

            if (!sessionId) {
                throw new Error('Session ID is required');
            }

            const success = stopSession(sessionId);
            if (!success) {
                throw new Error('Session not found or failed to stop');
            }

            logger.debug(`[API MACHINE] Stopped session ${sessionId}`);
            return { message: 'Session stopped' };
        });

        /**
         * What a delete or an archive looks like to the caller.
         *
         * `success` remains for older Apps; accepted/applied/reason are what a newer one reads.
         * The two actions differ only in the end state: a deletion leaves no row (`Archived`), an
         * archive leaves one (`Stopped`) and says so with `archived`.
         */
        const lifecycleAnswer = (
            sessionId: string,
            kind: 'delete' | 'archive',
            result: SessionLifecycleResult,
        ) => {
            const done = result.applied;
            const stopped = result.stopped === true;
            const noun = kind === 'delete' ? 'deleted' : 'archived';
            return {
                success: done,
                accepted: true,
                applied: done,
                stage: done ? 'done' : 'failed',
                ref: sessionId,
                ...(done ? { phase: kind === 'delete' ? 'Archived' : 'Stopped' } : {}),
                ...(done && kind === 'archive' ? { archived: true } : {}),
                stopped,
                known: result.known,
                ...(result.generation !== undefined ? { generation: result.generation } : {}),
                reason: done
                    ? (stopped ? `stopped-and-${noun}` : noun)
                    : (result.reason ?? `${kind}-failed`),
                message: done
                    ? (kind === 'delete'
                        ? (stopped ? 'Session stopped and deleted' : 'Session deleted')
                        : (stopped ? 'Session stopped and archived' : 'Session archived'))
                    : (kind === 'delete' ? 'Session could not be deleted' : 'Session could not be archived'),
            };
        };

        this.rpcHandlerManager.registerHandler('deleteSession', (params: any) => {
            const { sessionId } = params || {};

            if (!sessionId) {
                throw new Error('Session ID is required');
            }

            // The tombstone is applied even when the machine has no row for the id: it is what the
            // server replay consumes, and the id is what the server addresses.
            const result = deleteSession(sessionId);
            logger.debug(`[API MACHINE] deleteSession: ${sessionId} — stopped=${result.stopped ?? false} applied=${result.applied} known=${result.known}`);
            return lifecycleAnswer(sessionId, 'delete', result);
        });

        // The name older Apps call. It has always meant a deletion, so the compatibility surface
        // is the RPC name, never a second operation behind it. With the legacy surface switched
        // off the method is simply not registered, which is what an older build of this daemon
        // looked like too; `deleteSession` above is untouched.
        if (legacyLifecycleEnabled()) {
            this.rpcHandlerManager.registerHandler('killSession', (params: any) => {
                const { sessionId } = params || {};

                if (!sessionId) {
                    throw new Error('Session ID is required');
                }

                // Reached over the server socket, whose params are ciphertext: the method name is
                // all that is readable, so the client's version is unknown here. A removal gate
                // counts this line by time, not by version.
                logger.warn(`[API MACHINE] Legacy killSession RPC used (delete semantics): ${sessionId} — client version unknown`);
                const result = deleteSession(sessionId);
                logger.debug(`[API MACHINE] killSession (legacy deleteSession): ${sessionId} — applied=${result.applied} known=${result.known}`);
                return lifecycleAnswer(sessionId, 'delete', result);
            });
        }

        this.rpcHandlerManager.registerHandler('archiveSession', (params: any) => {
            const { sessionId } = params || {};

            if (!sessionId) {
                throw new Error('Session ID is required');
            }

            const result = archiveSession(sessionId);
            logger.debug(`[API MACHINE] archiveSession: ${sessionId} — stopped=${result.stopped ?? false} applied=${result.applied} known=${result.known}`);
            return lifecycleAnswer(sessionId, 'archive', result);
        });

        // Register restart session handler.
        // Returns immediately (fire-and-forget) to avoid server-side RPC timeout.
        // The actual restart runs asynchronously; the App will see the session come
        // back online through normal session update events.
        this.rpcHandlerManager.registerHandler('restartSession', async (params: any) => {
            const { sessionId, sandboxConfig, requiresDesktop, expect, generation } = params || {};
            if (!sessionId) {
                throw new Error('Session ID is required');
            }
            const desktop = typeof requiresDesktop === 'boolean' ? requiresDesktop : undefined;
            // The App sends the profile as it is now. A restart after a profile edit has no newer
            // message to recover from, so this is the only copy of the new route and credentials.
            const carriedEnv = params?.environmentVariables;
            const environmentVariables = carriedEnv && typeof carriedEnv === 'object' && !Array.isArray(carriedEnv)
                ? Object.fromEntries(
                    Object.entries(carriedEnv as Record<string, unknown>)
                        .filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
                )
                : undefined;
            const proxyViaRelay = typeof params?.proxyViaRelay === 'boolean' ? params.proxyViaRelay : undefined;
            const profileId = typeof params?.profileId === 'string' || params?.profileId === null
                ? params.profileId as string | null
                : undefined;
            const smartProfileId = typeof params?.smartProfileId === 'string' || params?.smartProfileId === null
                ? params.smartProfileId as string | null
                : undefined;
            const smartProfileTier = typeof params?.smartProfileTier === 'string' || params?.smartProfileTier === null
                ? params.smartProfileTier as string | null
                : undefined;
            const profileEnvFallback = params?.profileEnvFallback === true;
            const profile: RestartProfileAsk | undefined = profileId !== undefined || smartProfileId !== undefined || environmentVariables !== undefined || proxyViaRelay !== undefined
                ? {
                    ...(profileId !== undefined ? { profileId } : {}),
                    ...(smartProfileId !== undefined ? { smartProfileId } : {}),
                    ...(smartProfileTier !== undefined ? { smartProfileTier } : {}),
                    ...(environmentVariables !== undefined ? { environmentVariables } : {}),
                    ...(profileEnvFallback ? { profileEnvFallback: true } : {}),
                    ...(proxyViaRelay !== undefined ? { proxyViaRelay } : {}),
                }
                : undefined;
            logger.debug(`[API MACHINE] restartSession params: sessionId=${sessionId}, sandboxConfig=${JSON.stringify(sandboxConfig)}, expect=${expect ?? 'legacy'}, generation=${generation ?? '-'}, profile=${profileId !== undefined ? `id=${profileId ?? '(none)'}` : smartProfileId !== undefined ? `smart=${smartProfileId ?? '(none)'}` : environmentVariables !== undefined || proxyViaRelay !== undefined ? 'carried' : 'recovered'}`);

            if (expect === 'accepted' || typeof generation === 'number') {
                // The acceptance answer is synchronous work (the generation checks and recording
                // the desired state), so awaiting it does not wait for the restart itself. This is
                // what lets a refusal — a generation this machine does not know — reach the caller
                // instead of being silently dropped.
                const result = await restartSession(sessionId, sandboxConfig, desktop, typeof generation === 'number' ? generation : undefined, 'accept', profile);
                logger.debug(`[API MACHINE] restartSession: ${sessionId} — accepted=${result.accepted} stage=${result.stage} reason=${result.reason ?? '-'}`);
                return result;
            }

            // Legacy callers get the same fire-and-forget they always got; the added fields say
            // what this machine can honestly say at this point in the work.
            restartSession(sessionId, sandboxConfig, desktop, undefined, undefined, profile).then(r => {
                logger.debug(`[API MACHINE] restartSession: ${sessionId} — success=${r.success}`);
            }).catch(err => {
                logger.debug(`[API MACHINE] restartSession: ${sessionId} — error:`, err);
            });
            return { success: true, accepted: true, stage: 'scheduled', ref: sessionId, phase: 'Restarting' };
        });

        // Update declared session requirements without restarting. The App uses this to turn
        // the GUI capability requirement on/off for an existing conversation; satisfying a new
        // requirement is still the single restart action's job.
        this.rpcHandlerManager.registerHandler('updateSessionRequirements', async (params: any) => {
            const sessionId = typeof params?.sessionId === 'string' ? params.sessionId : '';
            const requirements = Array.isArray(params?.requirements) ? params.requirements : null;
            if (!sessionId) {
                throw new Error('Session ID is required');
            }
            if (!requirements) {
                throw new Error('Requirements must be an array');
            }
            if (!updateSessionRequirements) {
                return { success: false, reason: 'unsupported', error: 'this daemon cannot update session requirements' } satisfies UpdateSessionRequirementsResult;
            }
            return updateSessionRequirements(sessionId, requirements);
        });

        // CLIProxyAPI machine-service management over the server-carried machine RPC. The App
        // reaches the same operations over LAN directly; this is the same daemon service.
        if (cliProxyService) {
            this.rpcHandlerManager.registerHandler('cliProxyStatus', async () => {
                return { service: await cliProxyService.status() };
            });
            this.rpcHandlerManager.registerHandler('cliProxyStart', async () => {
                return await cliProxyService.start();
            });
            this.rpcHandlerManager.registerHandler('cliProxyStop', async () => {
                return await cliProxyService.stop();
            });
            this.rpcHandlerManager.registerHandler('cliProxyRestart', async () => {
                return await cliProxyService.restart();
            });
            this.rpcHandlerManager.registerHandler('cliProxyUpdateConfig', async (params: any) => {
                return await cliProxyService.updateConfig({
                    ...(params?.port !== undefined ? { port: params.port } : {}),
                    ...(params?.host !== undefined ? { host: params.host } : {}),
                });
            });
            this.rpcHandlerManager.registerHandler('cliProxyCreateKey', async (params: any) => {
                return await cliProxyService.createKey(typeof params?.label === 'string' ? params.label : undefined);
            });
            this.rpcHandlerManager.registerHandler('cliProxyRevokeKey', async (params: any) => {
                const keyId = typeof params?.keyId === 'string' ? params.keyId : '';
                if (!keyId) return { success: false, service: await cliProxyService.status(), error: 'API key id is required.' } satisfies CliProxyActionResult;
                return await cliProxyService.revokeKey(keyId);
            });
        }

        // Register provider plan-usage handler. The caller sends only authenticated harness
        // profiles; secrets stay inside the encrypted machine RPC and are never logged here.
        this.rpcHandlerManager.registerHandler('getProviderUsage', async (params: any) => {
            return await getProviderUsage(params as ProviderUsageRequest);
        });

        this.rpcHandlerManager.registerHandler('getUsageActivity', async (params: any) => {
            return await getUsageActivity(params as UsageActivityRequest);
        });

        // Daemon-side harness/CLI detection for the composer's harness and profile pickers.
        this.rpcHandlerManager.registerHandler('getHarnessSupport', async (params: any) => {
            return await getHarnessSupport(params as HarnessSupportRequest);
        });

        // Register stop daemon handler
        this.rpcHandlerManager.registerHandler('stop-daemon', () => {
            logger.debug('[API MACHINE] Received stop-daemon RPC request');

            // Trigger shutdown callback after a delay
            setTimeout(() => {
                logger.debug('[API MACHINE] Initiating daemon shutdown from RPC');
                requestShutdown();
            }, 100);

            return { message: 'Daemon stop request acknowledged, starting shutdown sequence...' };
        });
    }

    /**
     * Update machine metadata
     * Currently unused, changes from the mobile client are more likely
     * for example to set a custom name.
     */
    async updateMachineMetadata(handler: (metadata: MachineMetadata | null) => MachineMetadata): Promise<void> {
        await backoff(async () => {
            const updated = handler(this.machine.metadata);

            const answer = await this.socket.emitWithAck('machine-update-metadata', {
                machineId: this.machine.id,
                metadata: encodeBase64(encrypt(this.machine.encryptionKey, this.machine.encryptionVariant, updated)),
                expectedVersion: this.machine.metadataVersion
            });

            if (answer.result === 'success') {
                this.machine.metadata = decrypt(this.machine.encryptionKey, this.machine.encryptionVariant, decodeBase64(answer.metadata));
                this.machine.metadataVersion = answer.version;
                logger.debug('[API MACHINE] Metadata updated successfully');
            } else if (answer.result === 'version-mismatch') {
                if (answer.version > this.machine.metadataVersion) {
                    this.machine.metadataVersion = answer.version;
                    this.machine.metadata = decrypt(this.machine.encryptionKey, this.machine.encryptionVariant, decodeBase64(answer.metadata));
                }
                throw new Error('Metadata version mismatch'); // Triggers retry
            }
        });
    }

    /**
     * Refresh this machine's static metadata, including the named routes it serves.
     *
     * Bounded and offline-safe: `updateMachineMetadataFromLan` sends with a timeout when the
     * socket is up and queues locally when it is not, so a route refresh can never leave the
     * daemon retrying a dead server forever. Change detection happens first, so a route list that
     * did not move costs nothing.
     */
    async syncStaticMachineMetadata(): Promise<void> {
        const localMetadata = getLocalMachineMetadata();
        if (this.machine.metadata && !shouldSyncMachineMetadata(this.machine.metadata, localMetadata)) {
            return;
        }
        const merged = buildSyncedMachineMetadata(this.machine.metadata, localMetadata);
        const answer = await this.updateMachineMetadataFromLan({
            metadata: encodeBase64(encrypt(this.machine.encryptionKey, this.machine.encryptionVariant, merged)),
            expectedVersion: this.machine.metadataVersion,
        });
        if (answer.result !== 'success') {
            logger.debug('[API MACHINE] Static metadata sync did not apply:', answer);
        }
    }

    /**
     * Ask the server to advance the machine metadata, bounded in time.
     *
     * Null means the server did not answer before the bound — the caller then applies the edit
     * locally and queues it for replay instead of leaving the App waiting on a dead socket.
     */
    private async emitServerMetadataUpdate(
        metadata: string,
        expectedVersion: number,
    ): Promise<MachineMetadataUpdateAnswer | null> {
        const ack = this.socket.emitWithAck('machine-update-metadata', {
            machineId: this.machine.id,
            metadata,
            expectedVersion,
        }) as Promise<MachineMetadataUpdateAnswer>;
        ack.catch(() => undefined);
        const timeout = new Promise<null>((resolve) => {
            setTimeout(() => resolve(null), MACHINE_METADATA_WRITE_TIMEOUT_MS).unref?.();
        });
        return await Promise.race([ack, timeout]);
    }

    /**
     * Apply a machine metadata update that arrived over the LAN.
     *
     * With the server socket up, the edit is forwarded unchanged (same ciphertext and same CAS
     * check), so the server remains the version authority and other clients see the usual update.
     * With the server unreachable, the daemon accepts the edit locally when its version matches,
     * bumps its local version and queues the metadata on disk; `flushPendingMachineMetadata`
     * replays it against the server's current version on the next connect.
     */
    async updateMachineMetadataFromLan(params: { metadata: string; expectedVersion: number }): Promise<MachineMetadataUpdateAnswer> {
        let decoded: MachineMetadata;
        try {
            decoded = decrypt(this.machine.encryptionKey, this.machine.encryptionVariant, decodeBase64(params.metadata)) as MachineMetadata;
        } catch {
            return { result: 'error', message: 'metadata is not encrypted for this machine' };
        }
        if (!decoded) {
            return { result: 'error', message: 'metadata is not encrypted for this machine' };
        }
        if (typeof decoded !== 'object' || Array.isArray(decoded)) {
            return { result: 'error', message: 'invalid machine metadata' };
        }
        if (this.socket?.connected) {
            try {
                const answer = await this.emitServerMetadataUpdate(params.metadata, params.expectedVersion);
                if (answer) {
                    if (answer.result === 'success') {
                        this.machine.metadata = decoded;
                        this.machine.metadataVersion = answer.version;
                        clearPendingMachineMetadataFile();
                    } else if (answer.result === 'version-mismatch') {
                        this.machine.metadata = decrypt(this.machine.encryptionKey, this.machine.encryptionVariant, decodeBase64(answer.metadata)) as MachineMetadata;
                        this.machine.metadataVersion = answer.version;
                    }
                    return answer;
                }
            } catch (error) {
                logger.debug('[API MACHINE] Server metadata update failed; queueing locally:', error);
            }
        }
        if (params.expectedVersion !== this.machine.metadataVersion) {
            return {
                result: 'version-mismatch',
                version: this.machine.metadataVersion,
                metadata: encodeBase64(encrypt(this.machine.encryptionKey, this.machine.encryptionVariant, this.machine.metadata)),
            };
        }
        const version = params.expectedVersion + 1;
        this.machine.metadata = decoded;
        this.machine.metadataVersion = version;
        writePendingMachineMetadata(decoded);
        logger.debug('[API MACHINE] Machine metadata update queued locally (server unreachable)');
        return { result: 'success', version, metadata: params.metadata };
    }

    /**
     * Replay a metadata edit accepted while the server was unreachable.
     *
     * Merges the pending fields over the server's current metadata (keeping static daemon facts
     * fresh via `buildSyncedMachineMetadata`) and retries with `backoff` on version conflicts, so
     * an edit made on the LAN is not lost to another device's concurrent update.
     */
    private async flushPendingMachineMetadata(): Promise<void> {
        const pending = readPendingMachineMetadata();
        if (!pending) return;
        const localMetadata = getLocalMachineMetadata();
        await backoff(async () => {
            const base = (this.machine.metadata ?? {}) as MachineMetadata;
            const merged = buildSyncedMachineMetadata({ ...base, ...pending }, localMetadata);
            const answer = await this.socket.emitWithAck('machine-update-metadata', {
                machineId: this.machine.id,
                metadata: encodeBase64(encrypt(this.machine.encryptionKey, this.machine.encryptionVariant, merged)),
                expectedVersion: this.machine.metadataVersion,
            }) as MachineMetadataUpdateAnswer;
            if (answer.result === 'success') {
                this.machine.metadata = merged;
                this.machine.metadataVersion = answer.version;
                clearPendingMachineMetadataFile();
                logger.debug('[API MACHINE] Pending machine metadata flushed');
                return;
            }
            if (answer.result === 'version-mismatch') {
                this.machine.metadata = decrypt(this.machine.encryptionKey, this.machine.encryptionVariant, decodeBase64(answer.metadata)) as MachineMetadata;
                this.machine.metadataVersion = answer.version;
                throw new Error('Pending machine metadata version mismatch');
            }
            throw new Error(answer.message || 'Pending machine metadata update failed');
        });
    }

    /** Whether the machine socket is currently connected. */
    isSocketConnected(): boolean {
        return this.socket.connected;
    }

    /**
     * Runs one machine-scoped RPC on the daemon's own channel.
     *
     * The same handler table, framing and machine-key encryption the server's `rpc-call` path
     * uses: `params` arrives encrypted by the caller with the machine key, the handler decrypts
     * it and the encrypted answer goes back. The LAN route only replaces the transport, not the
     * protocol.
     */
    async handleRpc(method: string, params: string): Promise<string> {
        return await this.rpcHandlerManager.handleRequest({
            method: `${this.machine.id}:${method}`,
            params,
        });
    }

    /**
     * Write daemon state once, giving up if the server does not answer in time.
     *
     * `updateDaemonState` wraps its body in `backoff`, which only returns on success -- on an
     * unreachable server it never resolves. That is fine for callers that can afford to wait,
     * but it must never be awaited on the shutdown path: that blocks the rest of the teardown
     * (including withdrawing the LAN advertisement) for as long as the server stays down.
     *
     * Returns whether the write landed. Callers that want eventual delivery retry on a later
     * tick rather than spinning here.
     */
    async tryUpdateDaemonState(handler: (state: DaemonState | null) => DaemonState): Promise<boolean> {
        try {
            const updated = handler(this.machine.daemonState);
            const ack = this.socket.emitWithAck('machine-update-state', {
                machineId: this.machine.id,
                daemonState: encodeBase64(encrypt(this.machine.encryptionKey, this.machine.encryptionVariant, updated)),
                expectedVersion: this.machine.daemonStateVersion
            });
            // The ack may still arrive after we give up on it; swallow it so it cannot
            // surface as an unhandled rejection.
            ack.catch(() => undefined);

            const answer = await Promise.race([
                ack,
                new Promise<null>((resolve) => {
                    setTimeout(() => resolve(null), DAEMON_STATE_WRITE_TIMEOUT_MS).unref?.();
                }),
            ]);
            if (answer === null) {
                logger.debug('[API MACHINE] Daemon state write timed out; continuing without it');
                return false;
            }
            if (answer.result === 'success') {
                this.machine.daemonState = decrypt(this.machine.encryptionKey, this.machine.encryptionVariant, decodeBase64(answer.daemonState));
                this.machine.daemonStateVersion = answer.version;
                return true;
            }
            // Someone else wrote first: adopt their version and let the caller retry later,
            // rather than spinning inside an unbounded loop the way updateDaemonState does.
            if (answer.result === 'version-mismatch' && answer.version > this.machine.daemonStateVersion) {
                this.machine.daemonStateVersion = answer.version;
                this.machine.daemonState = decrypt(this.machine.encryptionKey, this.machine.encryptionVariant, decodeBase64(answer.daemonState));
            }
            return false;
        } catch (error) {
            logger.debug('[API MACHINE] Daemon state write failed; continuing without it', { error: String(error) });
            return false;
        }
    }

    /**
     * Update daemon state (runtime info) - similar to session updateAgentState
     * Simplified without lock - relies on backoff for retry
     */
    async updateDaemonState(handler: (state: DaemonState | null) => DaemonState): Promise<void> {
        await backoff(async () => {
            const updated = handler(this.machine.daemonState);

            const answer = await this.socket.emitWithAck('machine-update-state', {
                machineId: this.machine.id,
                daemonState: encodeBase64(encrypt(this.machine.encryptionKey, this.machine.encryptionVariant, updated)),
                expectedVersion: this.machine.daemonStateVersion
            });

            if (answer.result === 'success') {
                this.machine.daemonState = decrypt(this.machine.encryptionKey, this.machine.encryptionVariant, decodeBase64(answer.daemonState));
                this.machine.daemonStateVersion = answer.version;
                logger.debug('[API MACHINE] Daemon state updated successfully');
            } else if (answer.result === 'version-mismatch') {
                if (answer.version > this.machine.daemonStateVersion) {
                    this.machine.daemonStateVersion = answer.version;
                    this.machine.daemonState = decrypt(this.machine.encryptionKey, this.machine.encryptionVariant, decodeBase64(answer.daemonState));
                }
                throw new Error('Daemon state version mismatch'); // Triggers retry
            }
        });
    }

    connect() {
        const serverUrl = configuration.serverUrl;
        logger.debug(`[API MACHINE] Connecting to ${serverUrl}`);

        // Polling is where a hanging request leaks a connection, so it is never the starting
        // transport on Bun — it used to be pinned there as a workaround, which is exactly what made
        // an unreachable server cost a socket per attempt. Node keeps the upgrade path.
        const socketOptions = this.websocketOnly || isBun()
            ? {
                transports: ['websocket'],
                upgrade: false,
              }
            : {
                transports: ['polling', 'websocket'],
              };

        this.socket = io(serverUrl, {
            ...socketOptions,
            auth: {
                token: this.token,
                clientType: 'machine-scoped' as const,
                machineId: this.machine.id
            },
            path: '/v1/updates',
            withCredentials: true,
            reconnection: true,
            reconnectionDelay: 1000,
            reconnectionDelayMax: 5000,
            // See apiSession.ts: an attempt that never completes must not be left dangling.
            timeout: 20_000,
            requestTimeout: 30_000,
            ...(isNode() && { agent: serverHttpsAgent as any }),
        });

        this.socket.on('connect', () => {
            logger.debug('[API MACHINE] Connected to server');

            const localMetadata = getLocalMachineMetadata();

            // metadataVersion 0 means registration fell back to offline mode: our copy is the
            // local metadata, not the server's, which may still name a previous CLI version.
            if (readPendingMachineMetadata()) {
                // A rename accepted over the LAN while the server was unreachable takes precedence;
                // its flush also refreshes the static fields on the way through.
                this.flushPendingMachineMetadata().catch((error) => {
                    logger.debug('[API MACHINE] Failed to flush pending machine metadata on connect:', error);
                });
            } else if (this.machine.metadataVersion === 0 || shouldSyncMachineMetadata(this.machine.metadata, localMetadata)) {
                logger.debug('[API MACHINE] Local machine metadata changed, syncing static metadata');
                this.updateMachineMetadata((metadata) => buildSyncedMachineMetadata(metadata, localMetadata)).catch((error) => {
                    logger.debug('[API MACHINE] Failed to sync machine metadata on connect:', error);
                });
            }

            // Update daemon state to running
            // We need to override previous state because the daemon (this process)
            // has restarted with new PID & port
            this.updateDaemonState((state) => ({
                ...state,
                status: 'running',
                pid: process.pid,
                httpPort: this.machine.daemonState?.httpPort,
                startedAt: Date.now(),
                // Capability, not runtime state: an existing machine record created by an older
                // CLI does not have it, and without it Apps fall back to sending full profile
                // env on every message instead of resolving the profile from this daemon's vault.
                profileIdResolution: true,
            smartProfile: true,
            }));


            // Register all handlers
            this.rpcHandlerManager.onSocketConnect(this.socket);

            // Start keep-alive
            this.startKeepAlive();
        });

        this.socket.on('disconnect', () => {
            logger.debug('[API MACHINE] Disconnected from server');
            this.rpcHandlerManager.onSocketDisconnect();
            this.stopKeepAlive();
        });

        // Single consolidated RPC handler
        this.socket.on('rpc-request', async (data: { method: string, params: string }, callback: (response: string) => void) => {
            logger.debugLargeJson(`[API MACHINE] Received RPC request:`, data);
            callback(await this.rpcHandlerManager.handleRequest(data));
        });

        // Handle update events from server
        this.socket.on('update', (data: Update) => {
            // Machine clients should only care about machine updates
            if (data.body.t === 'update-machine' && (data.body as UpdateMachineBody).machineId === this.machine.id) {
                // Handle machine metadata or daemon state updates from other clients (e.g., mobile app)
                const update = data.body as UpdateMachineBody;

                if (update.metadata) {
                    logger.debug('[API MACHINE] Received external metadata update');
                    this.machine.metadata = decrypt(this.machine.encryptionKey, this.machine.encryptionVariant, decodeBase64(update.metadata.value));
                    this.machine.metadataVersion = update.metadata.version;
                }

                if (update.daemonState) {
                    logger.debug('[API MACHINE] Received external daemon state update');
                    this.machine.daemonState = decrypt(this.machine.encryptionKey, this.machine.encryptionVariant, decodeBase64(update.daemonState.value));
                    this.machine.daemonStateVersion = update.daemonState.version;
                }
            } else {
                logger.debug(`[API MACHINE] Received unknown update type: ${(data.body as any).t}`);
            }
        });

        this.socket.on('connect_error', (error) => {
            logger.debug(`[API MACHINE] Connection error: ${error.message}`);
        });

        this.socket.io.on('error', (error: any) => {
            logger.debug('[API MACHINE] Socket error:', error);
        });
    }

    private startKeepAlive() {
        this.stopKeepAlive();
        this.keepAliveInterval = setInterval(() => {
            const payload = {
                machineId: this.machine.id,
                time: Date.now()
            };
            if (process.env.DEBUG) { // too verbose for production
                logger.debugLargeJson(`[API MACHINE] Emitting machine-alive`, payload);
            }
            this.socket.emit('machine-alive', payload);
        }, 20000);
        logger.debug('[API MACHINE] Keep-alive started (20s interval)');
    }

    private stopKeepAlive() {
        if (this.keepAliveInterval) {
            clearInterval(this.keepAliveInterval);
            this.keepAliveInterval = null;
            logger.debug('[API MACHINE] Keep-alive stopped');
        }
    }

    shutdown() {
        logger.debug('[API MACHINE] Shutting down');
        this.stopKeepAlive();
        if (this.socket) {
            this.socket.close();
            logger.debug('[API MACHINE] Socket closed');
        }
    }
}