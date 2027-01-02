import fs from 'fs/promises';
import os from 'os';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as tmp from 'tmp';

import { ApiClient } from '@/api/api';
import { TrackedSession, type SessionLifecycleResult, type RestartSessionResult, type RestartProfileAsk, type UpdateSessionRequirementsResult } from './types';
import { MachineMetadata, DaemonState, Metadata, Machine } from '@/api/types';
import { SpawnSessionOptions, SpawnSessionResult } from '@/modules/common/registerCommonHandlers';
import { appendResumeAfterSeqCliArgs } from '@/utils/resumeAfterSeq';
import { logger } from '@/ui/logger';
import { authAndSetupMachineIfNeeded } from '@/ui/auth';
import { configuration } from '@/configuration';
import { startCaffeinate, stopCaffeinate } from '@/utils/caffeinate';
import { getEnvironmentInfo } from '@/ui/doctor';
import { getHappyCliLaunchSpec, spawnHappyCLI } from '@/utils/spawnHappyCLI';
import { readBridgeState, stopBridge, waitForBridgeState } from '@/bridge/control';
import { BRIDGE_PROTOCOL_VERSION } from '@/bridge/types';
import { readServicesState } from '@/services/control';
import {
  getServicesProxyRoutes,
  replaceServicesNamedRoutes,
  replaceServicesProxyRoutes,
  setServicesProxyRoute,
} from '@/services/controlClient';
import { writeDaemonState, DaemonLocallyPersistedState, readDaemonState, acquireDaemonLock, releaseDaemonLock, readSettings, validateProfileForAgent, getProfileEnvironmentVariables, SandboxConfigSchema, PersistedSession, PendingSpawnSpec, migrateLegacySessionState } from '@/persistence';

import { cleanupDaemonState, checkIfDaemonRunningAndCleanupStaleState } from './controlClient';
import { startDaemonControlServer } from './controlServer';
import { startUnixSocketServer } from './unixSocketServer';
import { SessionRegistrar } from './sessionRegistrar';
import { SessionStateSink, type MirroredSessionState } from './sessionStateSink';
import { SessionExpectedStatusReconciler } from './sessionExpectedStatus';
import { listSessionMirrors, removeSessionMirror, writeSessionMirror, type SessionMirrorRecord } from './sessionMirrorPersistence';
import { loadSessionCreateRecord, removeSessionCreateRecord } from '@/api/sessionCreateRecord';
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync, writeFileSync } from 'fs';
import { randomBytes, randomUUID } from 'node:crypto';
import { basename, dirname, extname, join, resolve } from 'path';
import { projectPath } from '@/projectPath';
import { getTmuxUtilities, isTmuxAvailable, parseTmuxSessionIdentifier, formatTmuxSessionIdentifier } from '@/utils/tmux';
import { expandEnvironmentVariables } from '@/utils/expandEnvVars';
import { normalizeWorkspaceDirectory } from '@/utils/userPath';
import { stripProfileManagedEnv } from '@/utils/profileEnv';
import { fetchSessionProfileMeta, recoverProfileWithVault, PROFILE_META_DEADLINE_MS, type SessionProfileMeta } from './fetchSessionProfileMeta';
import { delay } from '@/utils/time';
import { startLanServer, accountFingerprintOf, type LanServerHandle, type LanSessionSummary } from './lanServer';
import { createFederationService, type FederationService } from '@/federation/service';
import { deriveFederationIdentity } from '@/federation/identity';
import { SidecarHub } from './sidecarHub';
import { CliProxyClient } from './cliProxyClient';
import { CliProxyProfileProjector, type CliProxyCodexAuthContext } from './cliProxyProjection';
import {
  CapabilityRegistry,
  DAEMON_PROVIDER_ID,
  GUI_CAPABILITY_ID,
  activationsForSpawn,
  daemonProviderRegistration,
  capabilityErrorFor,
  guiProviderId,
  requirementsFromLegacyRequiresDesktop,
  resolveSessionCapabilityView,
  type CapabilityActivation,
  type CapabilityError,
  type SessionRequirement,
} from './machineCapabilities';
import { RESTARTING_TTL_MS, expiredRestarting } from './restartTracker';
import { restartDecision } from './restartDecision';
import { foldLifecycleSpecs, LifecycleLog, type LifecycleSpec } from './lifecycleLog';
import { replayToServer } from './lifecycleServerReplay';
import { ACCOUNT_PROOF_WINDOW_MS } from './accountProof';
import nacl from 'tweetnacl';
import type { UpdateSessionBody } from '@slopus/happy-wire';
import { versionStateOf } from './versionState';
import { sessionTagOf, serverSessionIdForWebhook, persistedSessionForAddress } from './sessionTag';
import { createSpawnRequestCache } from './spawnRequestCache';
import { mergeSessionRoster } from './sessionRoster';
import { memoryScopeInputForSession } from '@/memory/sessionScope';
import type { MemoryScopeInput } from '@/memory/scope';
import type { MemorySource } from '@/memory/model';
import { callMemoryService, subscribeMemoryChanges } from '@/memory/serviceClient';
import { sessionStatusOf, type SessionPhase, type SessionStatusFacts } from './sessionStatus';
import { decideReconcile, nextReconcileProgress, type ReconcileProgress, type ReconcileSpec } from './lifecycleReconciler';
import { BUILD_VERSION } from '../version';
import type { ApiMachineClient } from '@/api/apiMachine';
import { persistSessionKey, readLegacySessionKey, readSessionKey } from '@/api/sessionKeyPersistence';
import { detectWorktree } from '@/utils/createSessionMetadata';
import { readSessionUid, resolveSessionUid } from '@/api/sessionUid';
import { validatePath } from '@/modules/common/pathSecurity';
import { c as createTar } from 'tar';
import { run as runRipgrep } from '@/modules/ripgrep/index';
import { collapseSessionLogEntries, hasSessionLog, listSessionSubagents, readSessionLogLastEntryAt, readSessionLogPage, readSessionLogRange } from '@/api/sessionLog';
import { decodeBase64, encodeBase64, encrypt, libsodiumEncryptForPublicKey } from '@/api/encryption';
import { startLanDiscovery, type LanDiscoveryHandle } from './lanDiscovery';
import { ENDPOINT_PROTOCOL_VERSION, startEndpointPublisher, type EndpointPublisherHandle, type LanEndpoint } from './lanEndpoints';
import { startRelayClient, type RelayClientHandle } from './relay/relayClient';
import { fetchRelayRoutes } from './relay/routesApi';
import { createProfileVaultClient, vaultIdOf, type ProfileVaultClient, type VaultProfile } from './profileVault';
import { getProviderUsage, observeProviderUsage, peekCachedProviderUsage, type ProviderUsageObservation, type ProviderUsageProfile } from '@/usage/providerUsage';
import { createProviderUsageRelayManager, type UsageRelayManager } from '@/usage/providerUsageRelay';
import { isSmartProfileCompatibleWithHarness, normalizeSmartProfileHarness, resolveSmartProfileFromVault, resolveSmartProfileGroupForRequest } from '@/smartProfile/resolve';
import { getHarnessSupport } from '@/harnessSupport';
import { getUsageActivity } from '@/usage/usageActivity';
import { loadLocalRoutes, reconcileLocalRoutes } from './proxy/routes';
import type { ProxyRoute } from './proxy/transport';
import { directoryRows, type DirectorySession } from './relay/directory';
import { filterLanSnapshotState, type LanSnapshotKnownVersions } from './lanSnapshot';
import { buildSessionScopeUnitName, resolveSessionScopeMode, scopeUnitFromProcCgroup, signalSession, spawnHappyCLIInSessionScope } from './linux/sessionScope';

/**
 * A lineage's public name, by tag, as the CLI minted it.
 *
 * The daemon shares the CLI's happy home, so the uid it publishes is read from the same
 * write-once file the session process uses — no handshake and no wire change to an older
 * session. Only a hit is cached: a spawn the daemon has scheduled may be published before its
 * process has minted the uid, and remembering that absence would hide it forever.
 */
const sessionUidByTag = new Map<string, string>();
function sessionUidOfTag(tag: string | undefined): string | undefined {
  if (!tag) return undefined;
  const cached = sessionUidByTag.get(tag);
  if (cached) return cached;
  const uid = readSessionUid(tag);
  if (uid) sessionUidByTag.set(tag, uid);
  return uid ?? undefined;
}

/** Time to wait for a spawned session to report via /session-started webhook before failing the spawn (Cursor cold start can exceed 30s). */
const SESSION_WEBHOOK_TIMEOUT_MS = 60_000;

/**
 * How many session proxy routes the daemon keeps at once.
 *
 * A route is registered by the session and re-registered with every message, so the live sessions
 * are always the most recently touched entries. Dead ones are evicted in that order once the cap is
 * reached; without the cap a long-lived daemon would accumulate one route — and one hop credential
 * — for every session it had ever spawned.
 */
const MAX_PROXY_ROUTES = 256;

/**
 * The largest file the LAN file route carries in one response.
 *
 * The route reads the file into memory and writes one body; a viewer is not going to render
 * anything near this, and a bound is what keeps one request from pinning the daemon's heap. It is
 * also well above the ~750 KB a base64 RPC payload can carry, so anything the old path could open
 * still can.
 */
const MAX_SESSION_FILE_BYTES = 64 * 1024 * 1024;

/** What a file's extension says it is, for the viewer and the browser that may open the URL. */
const SESSION_FILE_MIME: Record<string, string> = {
  pdf: 'application/pdf',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  gif: 'image/gif',
  webp: 'image/webp',
  svg: 'image/svg+xml',
  txt: 'text/plain; charset=utf-8',
  md: 'text/markdown; charset=utf-8',
  json: 'application/json',
  csv: 'text/csv; charset=utf-8',
  html: 'text/html; charset=utf-8',
  htm: 'text/html; charset=utf-8',
  css: 'text/css; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  mjs: 'text/javascript; charset=utf-8',
  map: 'application/json',
  xml: 'application/xml; charset=utf-8',
  ico: 'image/x-icon',
  avif: 'image/avif',
  woff: 'font/woff',
  woff2: 'font/woff2',
  ttf: 'font/ttf',
  wasm: 'application/wasm',
  zip: 'application/zip',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
};

/**
 * The largest file list the listing route carries.
 *
 * A file index is a few hundred kilobytes for a large monorepo; anything past this is a tree that
 * cannot be browsed usefully anyway, and the cap is what keeps one request from pinning the
 * daemon's memory. Truncation lands on a line boundary, so every listed path is a whole path.
 */
const LISTING_MAX_FILES_BYTES = 8 * 1024 * 1024;
/** A git command that has not answered by now is not going to make the list better. */
const LISTING_COMMAND_TIMEOUT_MS = 15_000;

const execFileAsync = promisify(execFile);

/**
 * A command's stdout, or '' when it failed without writing any.
 *
 * A listing is best-effort by nature — a directory that is not a repository, a git that is not
 * installed, a file that vanished mid-crawl — and none of those is worth failing the request over.
 * The caller still gets the parts that worked, so a non-zero exit is not a reason to discard what
 * the command did print: `rg --files --follow` exits 2 when *any* path it reached errored (a
 * dangling symlink is enough) and still writes every path it saw. Treating that as "no files"
 * turned a tree with thousands of files into an empty project.
 */
async function captureCommand(command: string, args: string[], cwd: string): Promise<string> {
  try {
    const { stdout } = await execFileAsync(command, args, {
      cwd,
      timeout: LISTING_COMMAND_TIMEOUT_MS,
      maxBuffer: 32 * 1024 * 1024,
    });
    return stdout;
  } catch (error) {
    // execFile rejects on a non-zero exit but the error still carries what was written.
    const partial = (error as { stdout?: unknown }).stdout;
    return typeof partial === 'string' ? partial : '';
  }
}

/** Cursor CLI max-mode flag for daemon-spawned sessions. Default on; opt out with HAPPY_CURSOR_INITIAL_MAX_MODE=0|false. */
function cursorCliMaxModeArg(extraEnv: Record<string, string | undefined>): '--max-mode' | '--no-max-mode' {
  const initialMax = extraEnv.HAPPY_CURSOR_INITIAL_MAX_MODE?.trim();
  if (initialMax === '0' || initialMax === 'false') {
    return '--no-max-mode';
  }
  return '--max-mode';
}

/** The first boolean among the candidates, so a deliberate `false` still wins over an older `true`. */
function firstDefinedBoolean(...values: Array<boolean | undefined>): boolean | undefined {
  for (const value of values) {
    if (typeof value === 'boolean') return value;
  }
  return undefined;
}

/**
 * Apply the session's requirement and activation facts to a persisted row without letting an
 * old `true` survive an explicit move back into the daemon's domain. A row that has never been
 * desktop stays without the field; clearing writes `false` so a spread of the previous row cannot
 * restore it. Activation evidence is only overwritten when the caller has a newer spawn's facts.
 */
function withCapabilityFields(
  row: PersistedSession,
  requiresDesktop: boolean | undefined,
  activations?: CapabilityActivation[],
): PersistedSession {
  let next = row;
  if (requiresDesktop === true) {
    if (next.requiresDesktop !== true) next = { ...next, requiresDesktop: true };
  } else if (requiresDesktop === false && next.requiresDesktop === true) {
    next = { ...next, requiresDesktop: false };
  }
  if (activations !== undefined && JSON.stringify(next.capabilityActivations) !== JSON.stringify(activations)) {
    next = { ...next, capabilityActivations: activations };
  }
  return next;
}

function isRunningUnderSystemdService(): boolean {
  return typeof process.env.INVOCATION_ID === 'string' && process.env.INVOCATION_ID.length > 0;
}

/**
 * The named routes this machine serves, read once at load: the same list backs the listeners the
 * daemon starts and the names it publishes, so the two cannot disagree.
 */
const localRouteConfig = loadLocalRoutes(join(configuration.happyHomeDir, 'proxy-routes.json'));

// Prepare initial metadata
export const initialMachineMetadata: MachineMetadata = {
  host: os.hostname(),
  platform: os.platform(),
  happyCliVersion: configuration.currentCliVersion,
  homeDir: os.homedir(),
  happyHomeDir: configuration.happyHomeDir,
  happyLibDir: projectPath(),
  ...(localRouteConfig.length > 0 ? { proxyRoutes: localRouteConfig.map((route) => route.name) } : {})
};

/**
 * Check whether a PID is running and not a zombie/defunct process.
 * `process.kill(pid, 0)` reports zombies as alive on Unix, so we inspect `/proc`
 * on Linux and treat state `Z` as dead.
 */
async function isPidRunningAndNotZombie(pid: number): Promise<boolean> {
  try {
    process.kill(pid, 0);
  } catch {
    return false;
  }

  if (os.platform() !== 'linux') {
    return true;
  }

  try {
    const stat = await fs.readFile(`/proc/${pid}/stat`, 'utf8');
    const closingParen = stat.lastIndexOf(')');
    if (closingParen === -1 || closingParen + 2 >= stat.length) {
      return true;
    }

    const state = stat.slice(closingParen + 2, closingParen + 3);
    return state !== 'Z';
  } catch {
    return false;
  }
}

// Get environment variables for a profile, filtered for agent compatibility
async function getProfileEnvironmentVariablesForAgent(
  profileId: string,
  agentType: 'claude' | 'codex' | 'gemini' | 'agy' | 'grok' | 'cursor' | 'cursor-acp' | 'acp-cursor' | 'happy-agent'
): Promise<Record<string, string>> {
  try {
    const settings = await readSettings();
    const profile = settings.profiles.find(p => p.id === profileId);

    if (!profile) {
      logger.debug(`[DAEMON RUN] Profile ${profileId} not found`);
      return {};
    }

    // Check if profile is compatible with the agent
    if (!validateProfileForAgent(profile, agentType)) {
      logger.debug(`[DAEMON RUN] Profile ${profileId} not compatible with agent ${agentType}`);
      return {};
    }

    // Get environment variables from profile (new schema)
    const envVars = getProfileEnvironmentVariables(profile);

    logger.debug(`[DAEMON RUN] Loaded ${Object.keys(envVars).length} environment variables from profile ${profileId} for agent ${agentType}`);
    return envVars;
  } catch (error) {
    logger.debug('[DAEMON RUN] Failed to get profile environment variables:', error);
    return {};
  }
}

/** Where a build leaves its version, from the bundle's own location outwards. */
function versionArtifacts(): string[] {
  // `argv[1]` is the bundle this daemon was started from: `bun …/dist/index.bun.mjs`.
  const bundlePath = process.argv[1] ?? '';
  const bundleDir = dirname(bundlePath);
  return [join(bundleDir, 'version.json'), join(dirname(bundleDir), 'src', 'version.ts')];
}

/**
 * The bridge runs beside the daemon, not under it.
 *
 * A daemon start makes sure there is a bridge — a machine that boots the daemon gets one without
 * anyone running `happy bridge start`. The bridge outlives daemon restarts; an existing bridge of
 * the same build is left untouched because its sessions are still attached. A bridge from an
 * older build is replaced, since its in-memory protocol (for example the accepted agent list)
 * cannot know about newer sessions. The bridge's own lock decides who runs; replacing it only
 * costs sessions a re-registration.
 *
 * Deliberately a start-time check, not a watchdog: a bridge stopped on purpose stays stopped, and
 * the next daemon start is what brings it back.
 */
function sessionOutputLogPath(sessionTag: string): string {
  const safe = sessionTag.replace(/[^A-Za-z0-9_.-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 80) || 'session';
  return join(configuration.happyHomeDir, 'logs', `session-${safe}.out.log`);
}

function openSessionOutputLog(sessionTag: string): { path: string; fd: number } | undefined {
  const path = sessionOutputLogPath(sessionTag);
  try {
    mkdirSync(join(configuration.happyHomeDir, 'logs'), { recursive: true, mode: 0o700 });
    const fd = openSync(path, 'a', 0o600);
    return { path, fd };
  } catch (error) {
    logger.debug('[DAEMON RUN] Could not open session output log; discarding session output', error);
    return undefined;
  }
}

function readLogTail(path: string, maxBytes = 8192): string {
  try {
    const stat = statSync(path);
    const length = Math.min(maxBytes, stat.size);
    if (length <= 0) return '';
    const start = stat.size - length;
    const fd = openSync(path, 'r');
    try {
      const buffer = Buffer.alloc(length);
      readSync(fd, buffer, 0, length, start);
      return buffer.toString('utf8');
    } finally {
      closeSync(fd);
    }
  } catch {
    return '';
  }
}

async function ensureBridgeRunning(): Promise<void> {
  // Bridge and memory now live in the independent local services OS unit. Daemon restarts must
  // never stop, replace or spawn that process; only report what is observable.
  const services = readServicesState();
  const bridge = readBridgeState();
  if (services && bridge) {
    const protocol = bridge.protocol ?? BRIDGE_PROTOCOL_VERSION;
    logger.debug(
      `[DAEMON RUN] Local services running (pid ${services.pid}, bridge port ${bridge.port}, protocol ${protocol})`,
    );
    if (protocol !== BRIDGE_PROTOCOL_VERSION) {
      logger.warn(
        `[DAEMON RUN] Local services bridge protocol ${protocol} differs from daemon protocol ${BRIDGE_PROTOCOL_VERSION}; restart happy services when upgrading`,
      );
    }
    return;
  }
  if (bridge) {
    logger.warn(
      `[DAEMON RUN] Standalone bridge running (pid ${bridge.pid}); local services unit is not running. Start happy services to serve memory too.`,
    );
    return;
  }
  logger.warn('[DAEMON RUN] Local services (bridge + memory) are not running. Start happy services or install the OS service unit.');
}

export async function startDaemon(): Promise<void> {
  // We don't have cleanup function at the time of server construction
  // Control flow is:
  // 1. Create promise that will resolve when shutdown is requested
  // 2. Setup signal handlers to resolve this promise with the source of the shutdown
  // 3. Once our setup is complete - if all goes well - we await this promise
  // 4. When it resolves we can cleanup and exit
  //
  // In case the setup malfunctions - our signal handlers will not properly
  // shut down. We will force exit the process with code 1.
  let requestShutdown: (source: 'happy-app' | 'happy-cli' | 'os-signal' | 'exception', errorMessage?: string) => void;
  let resolvesWhenShutdownRequested = new Promise<({ source: 'happy-app' | 'happy-cli' | 'os-signal' | 'exception', errorMessage?: string })>((resolve) => {
    requestShutdown = (source, errorMessage) => {
      logger.debug(`[DAEMON RUN] Requesting shutdown (source: ${source}, errorMessage: ${errorMessage})`);

      // Fallback - in case startup malfunctions - we will force exit the process with code 1
      setTimeout(async () => {
        logger.debug('[DAEMON RUN] Startup malfunctioned, forcing exit with code 1');

        // Give time for logs to be flushed
        await new Promise(resolve => setTimeout(resolve, 100))

        process.exit(1);
      }, 1_000);

      // Start graceful shutdown
      resolve({ source, errorMessage });
    };
  });

  // Setup signal handlers
  process.on('SIGINT', () => {
    logger.debug('[DAEMON RUN] Received SIGINT');
    requestShutdown('os-signal');
  });

  process.on('SIGTERM', () => {
    logger.debug('[DAEMON RUN] Received SIGTERM');
    requestShutdown('os-signal');
  });

  process.on('uncaughtException', (error) => {
    logger.debug('[DAEMON RUN] FATAL: Uncaught exception', error);
    logger.debug(`[DAEMON RUN] Stack trace: ${error.stack}`);
    requestShutdown('exception', error.message);
  });

  process.on('unhandledRejection', (reason, promise) => {
    logger.debug('[DAEMON RUN] FATAL: Unhandled promise rejection', reason);
    logger.debug(`[DAEMON RUN] Rejected promise:`, promise);
    const error = reason instanceof Error ? reason : new Error(`Unhandled promise rejection: ${reason}`);
    logger.debug(`[DAEMON RUN] Stack trace: ${error.stack}`);
    requestShutdown('exception', error.message);
  });

  process.on('exit', (code) => {
    logger.debug(`[DAEMON RUN] Process exiting with code: ${code}`);
  });

  process.on('beforeExit', (code) => {
    logger.debug(`[DAEMON RUN] Process about to exit with code: ${code}`);
  });

  logger.debug('[DAEMON RUN] Starting daemon process...');
  logger.debugLargeJson('[DAEMON RUN] Environment', getEnvironmentInfo());

  // Always require manual daemon restart — no automatic version checks.
  // Version mismatches are surfaced in the App via session metadata comparison.
  const alreadyRunning = await checkIfDaemonRunningAndCleanupStaleState();
  if (alreadyRunning) {
    logger.debug('[DAEMON RUN] Daemon already running, exiting');
    logger.info('Daemon already running');
    process.exit(0);
  }

  // Acquire exclusive lock (proves daemon is running)
  const daemonLockHandle = await acquireDaemonLock(5, 200);
  if (!daemonLockHandle) {
    logger.debug('[DAEMON RUN] Daemon lock file already held, another daemon is running');
    process.exit(0);
  }

  // At this point we should be safe to startup the daemon:
  // 1. Not have a stale daemon state
  // 2. Should not have another daemon process running

  try {
    // Start caffeinate
    const caffeinateStarted = startCaffeinate();
    if (caffeinateStarted) {
      logger.debug('[DAEMON RUN] Sleep prevention enabled');
    }

    // Ensure auth and machine registration BEFORE anything else
    const { credentials, machineId } = await authAndSetupMachineIfNeeded();
    logger.debug('[DAEMON RUN] Auth and machine setup complete');

    const providerUsageContext = () => {
      const encryption = credentials.encryption;
      return {
        happyHomeDir: configuration.happyHomeDir,
        relayUrl: configuration.relayUrl ?? process.env.HAPPY_RELAY_URL ?? null,
        ...(encryption.type === 'dataKey'
          ? {
              machineKey: encryption.machineKey,
              accountSigningPublicKey: encryption.signPublicKey,
              accountContentPublicKey: encryption.publicKey,
              machineId,
            }
          : {}),
      };
    };

    // Machine SSH identity is served by the independent local services process; sessions get
    // its stable socket path while it exists, and daemon restarts do not invalidate it.
    const sshAgentSocketPath = join(configuration.happyHomeDir, 'ssh-agent.sock');

    // The bridge is this machine's companion: present whenever the daemon is, independent of its
    // restarts. Start one only when nothing is already serving.
    await ensureBridgeRunning();

    // Setup state - key by PID
    const pidToTrackedSession = new Map<number, TrackedSession>();
    // The machine's live capability registry. Provider presence is wired in below (the GUI
    // sidecar registers when it connects); requirements/activations are recorded per session.
    const capabilityRegistry = new CapabilityRegistry();
    // The daemon itself advertises the Agent API it always serves beside the legacy LAN protocol;
    // readers use this durable fact to keep Happy Harness messages on that API even when the
    // server or the live channel is degraded.
    capabilityRegistry.setProvider(daemonProviderRegistration());
    const cliProxyService = new CliProxyClient({
      onProviderChange: (provider) => capabilityRegistry.setProvider(provider),
      log: (message) => logger.debug(`[CLI-PROXY] ${message}`),
    });
    const cliProxyProjection = new CliProxyProfileProjector({
      log: (message) => logger.debug(`[CLI-PROXY] ${message}`),
    });
    capabilityRegistry.setProvider(cliProxyService.providerRegistration());
    void cliProxyService.refreshProvider().catch((error) => {
      logger.debug('[CLI-PROXY] provider refresh failed:', error instanceof Error ? error.message : String(error));
    });
    const cliProxyProviderTimer = setInterval(() => {
      void cliProxyService.refreshProvider().catch((error) => {
        logger.debug('[CLI-PROXY] provider refresh failed:', error instanceof Error ? error.message : String(error));
      });
    }, 15_000);
    (cliProxyProviderTimer as unknown as { unref?: () => void }).unref?.();
    const localUid = typeof process.getuid === 'function' ? process.getuid() : -1;
    /**
     * The latest `update-session` state each session has mirrored to us, so a LAN reader that
     * connects late still gets the current agentState/metadata instead of waiting for the server.
     * Ciphertext only, exactly as the server would have sent it.
     */
    const lanSessionState = new Map<string, {
      metadata?: { version: number; value: string };
      agentState?: { version: number; value: string | null };
      activity?: { active: boolean; activeAt: number; thinking: boolean; thinkingAt: number };
    }>();

    /**
     * Mirrors left by a previous daemon. They seed the LAN view immediately and let a sink for a
     * session whose process is gone still reach the server after this daemon restarts.
     */
    const persistedMirrors = new Map<string, SessionMirrorRecord>();
    for (const mirror of listSessionMirrors()) {
      persistedMirrors.set(mirror.tag, mirror);
      const key = mirror.wireId ?? mirror.sessionUid ?? mirror.tag;
      if (mirror.metadata || mirror.agentState) {
        const known = lanSessionState.get(key) ?? {};
        lanSessionState.set(key, {
          ...known,
          ...(mirror.metadata ? { metadata: mirror.metadata } : {}),
          ...(mirror.agentState ? { agentState: mirror.agentState } : {}),
        });
      }
    }

    /**
     * Carries the owner's expected offline status to the server when a process dies without
     * writing it itself (crash, SIGKILL, daemon-side replacement).
     */
    const expectedStatusReconciler = new SessionExpectedStatusReconciler({ credentials });

    /** Server-state sinks for local-first sessions, keyed by the CLI's private tag. */
    const sessionStateSinks = new Map<string, SessionStateSink>();

    const mirrorWriteTimers = new Map<string, ReturnType<typeof setTimeout>>();
    const pendingMirrorWrites = new Map<string, SessionMirrorRecord>();
    function scheduleSessionMirrorWrite(record: SessionMirrorRecord): void {
      pendingMirrorWrites.set(record.tag, record);
      if (mirrorWriteTimers.has(record.tag)) return;
      const timer = setTimeout(() => {
        mirrorWriteTimers.delete(record.tag);
        const pending = pendingMirrorWrites.get(record.tag);
        if (pending) {
          pendingMirrorWrites.delete(record.tag);
          // A write scheduled before an archive must not outlive it.
          if (specFor(undefined, pending.tag)?.lifecycle !== 'archived') {
            writeSessionMirror(pending);
          }
        }
      }, 250);
      timer.unref?.();
      mirrorWriteTimers.set(record.tag, timer);
    }

    function flushSessionMirrorWrites(): void {
      for (const timer of mirrorWriteTimers.values()) clearTimeout(timer);
      mirrorWriteTimers.clear();
      for (const record of pendingMirrorWrites.values()) writeSessionMirror(record);
      pendingMirrorWrites.clear();
    }

    /**
     * Stop caring about a tag's mirror: cancel a pending debounced write, drop the in-memory
     * copy and remove the file. Used when the person deletes/archives the session or when the
     * real client takes over — a timer that fires afterwards must not put the file back.
     */
    function forgetSessionMirror(tag: string | undefined): void {
      if (!tag) return;
      const timer = mirrorWriteTimers.get(tag);
      if (timer) clearTimeout(timer);
      mirrorWriteTimers.delete(tag);
      pendingMirrorWrites.delete(tag);
      persistedMirrors.delete(tag);
      removeSessionMirror(tag);
    }

    function stopSessionStateSink(tag: string | undefined): void {
      if (!tag) return;
      const sink = sessionStateSinks.get(tag);
      if (!sink) return;
      sink.stop();
      sessionStateSinks.delete(tag);
      logger.debug(`[state-sink] stopped for ${tag}`);
    }

    function startSessionStateSink(tag: string, serverSessionId: string, persisted?: SessionMirrorRecord): void {
      if (sessionStateSinks.has(tag)) return;
      const findTracked = () => Array.from(pidToTrackedSession.values())
        .find((candidate) => candidate.sessionTag === tag);
      const tracked = findTracked();
      // A server-first session already owns its state through the real client. Only the local-first
      // window — before that process adopts the server id — needs the daemon to speak for it. A
      // persisted mirror is the evidence that a dead process was local-first.
      if (tracked?.adopted === true) return;
      // A live process decides ownership: a server-first process owns its own state even if an
      // old mirror exists on disk. Only a process that is gone can be represented by its mirror,
      // and only when that mirror says the lineage was local-first.
      if (tracked) {
        if (tracked.localFirst !== true) return;
      } else if (persisted?.localFirst !== true) {
        return;
      }
      // The last state seen stays available after the process exits: the point of the sink is
      // that a dead session can still be replayed to the server. The mirror itself may be pruned
      // once the process is no longer tracked, so the sink keeps its own copy.
      let lastState: MirroredSessionState | undefined = persisted
        ? {
            ...(persisted.metadata ? { metadata: persisted.metadata } : {}),
            ...(persisted.agentState ? { agentState: persisted.agentState } : {}),
          }
        : undefined;
      const sink = new SessionStateSink({
        token: credentials.token,
        sessionId: serverSessionId,
        getState: () => {
          const current = findTracked();
          if (current?.adopted === true) return undefined;
          const mirror = current ? lanSessionState.get(current.wireId ?? current.sessionUid ?? tag) : undefined;
          if (mirror?.metadata || mirror?.agentState) {
            lastState = {
              ...(mirror.metadata ? { metadata: mirror.metadata } : {}),
              ...(mirror.agentState ? { agentState: mirror.agentState } : {}),
            };
          }
          return lastState;
        },
      });
      sessionStateSinks.set(tag, sink);
      sink.start();
      logger.debug(`[state-sink] started for ${tag} (${serverSessionId})`);
    }

    // Session spawning awaiter system
    const pidToAwaiter = new Map<number, (session: TrackedSession) => void>();

    // Ring buffer of recently exited sessions for post-mortem queries (capped at 50)
    const MAX_RECENTLY_EXITED = 50;
    const recentlyExited: TrackedSession[] = [];
    const pushRecentlyExited = (session: TrackedSession) => {
      recentlyExited.push({ ...session, childProcess: undefined });
      if (recentlyExited.length > MAX_RECENTLY_EXITED) {
        recentlyExited.shift();
      }
    };

    /**
     * Sessions that have exited but have not been archived by the user.
     * Keyed by happySessionId. Shown in 'daemon list' alongside active sessions.
     */
    const stoppedSessions = new Map<string, TrackedSession>();
    /** Session IDs that have been explicitly archived and must never respawn. */
    const archivedSessionIds: Record<string, number> = {};

    /**
     * Spawns this machine has accepted and not yet seen register, keyed by tag.
     *
     * This is the spec side of the session list: desired state, written before the process is
     * launched and removed when it registers or fails to. It is what lets a session be visible
     * during the windows where it used to vanish — between "the request was accepted" and "a
     * process exists", and between that and "the server has named it".
     */
    const pendingSpawns = new Map<string, PendingSpawnSpec>();
    const pendingSpawnTimers = new Map<string, ReturnType<typeof setTimeout>>();

    /**
     * How long a spec may exist without registering. A process that has not reported by the
     * webhook deadline will not report at all, and the extra margin only covers a slow report
     * arriving just as the deadline passes.
     */
    const PENDING_SPAWN_GRACE_MS = SESSION_WEBHOOK_TIMEOUT_MS + 30_000;

    const forgetPendingSpawn = (tag: string): boolean => {
      if (!pendingSpawns.delete(tag)) {
        return false;
      }
      const timer = pendingSpawnTimers.get(tag);
      if (timer) {
        clearTimeout(timer);
      }
      pendingSpawnTimers.delete(tag);
      persistNow();
      return true;
    };

    const armPendingSpawnExpiry = (tag: string, delayMs: number): void => {
      const timer = setTimeout(() => {
        if (forgetPendingSpawn(tag)) {
          logger.debug(`[DAEMON RUN] Pending spawn ${tag.slice(0, 8)}… expired without registering`);
        }
      }, Math.max(0, delayMs));
      timer.unref?.();
      pendingSpawnTimers.set(tag, timer);
    };

    /**
     * Wraps the lineage's content key to the account, minting the key file before the child
     * starts when the credential is a dataKey. The child reads the same write-once file, so the
     * accepted answer can hand the App a usable key immediately instead of making it wait for a
     * roster or history read.
     */
    const earlyWrappedSessionKeys = new Map<string, string>();
    const ensureWrappedSessionKey = (tag: string, allowLegacyKey = false, agent?: string): string | undefined => {
      if (credentials.encryption.type !== 'dataKey') {
        return undefined;
      }
      const cached = earlyWrappedSessionKeys.get(tag);
      if (cached) {
        return cached;
      }
      try {
        let key = readSessionKey(tag);
        if (!key && allowLegacyKey) {
          // A session resumed from an older CLI may have its plaintext key only in the legacy
          // `<agent>-session-key*` files. Reusing it keeps the server's wrapped key and this
          // process's ciphertext on the same secret instead of minting a second one.
          key = readLegacySessionKey(tag, agent);
          if (key) {
            persistSessionKey(tag, key);
          }
        }
        if (!key) {
          key = new Uint8Array(randomBytes(32));
          persistSessionKey(tag, key);
        }
        const wrapped = libsodiumEncryptForPublicKey(key, credentials.encryption.publicKey);
        const blob = new Uint8Array(wrapped.length + 1);
        blob[0] = 0;
        blob.set(wrapped, 1);
        const encoded = encodeBase64(blob);
        earlyWrappedSessionKeys.set(tag, encoded);
        return encoded;
      } catch {
        return undefined;
      }
    };

    /** Record the desired state before the process is launched. */
    const expectSpawn = (spec: PendingSpawnSpec, allowLegacyKey = false): void => {
      // Mint the lineage's public name before any process exists. The session process resolves the
      // same write-once file when it starts its metadata, so this is the uid it will use — and it
      // means a scheduled row can be named by something other than the CLI's private tag from the
      // moment it is listed. A failed write still leaves the row keyed the older way.
      const sessionUid = resolveSessionUid(spec.tag);
      ensureWrappedSessionKey(spec.tag, allowLegacyKey, spec.agent);
      pendingSpawns.set(spec.tag, { ...spec, sessionUid });
      armPendingSpawnExpiry(spec.tag, PENDING_SPAWN_GRACE_MS);
      persistNow();

      // The create is a want in the machine's log from the moment it is accepted, not only once
      // a process reports. Write the same `created` running entry registration would write
      // (skip when a restart already stated this generation), then announce it so LAN/relay
      // readers refresh their roster now instead of waiting for the first webhook or a poll.
      // Registration later repeats `created` with the server id when one is learned.
      const alreadyStated = lifecycleLog.read().some((entry) => entry.op === 'created'
        && entry.tag === spec.tag
        && (entry.generation ?? 0) === spec.generation);
      if (!alreadyStated) {
        lifecycleLog.record({
          op: 'created',
          tag: spec.tag,
          ...(sessionUid !== undefined ? { sessionUid } : {}),
          directory: spec.directory,
          agent: spec.agent,
          lifecycle: 'running',
          generation: spec.generation,
          ...(typeof spec.requiresDesktop === 'boolean' ? { requiresDesktop: spec.requiresDesktop } : {}),
        });
        announceLifecycle();
      }
    };

    /**
     * Consume the spec once its process has registered.
     *
     * The spec is returned rather than merely deleted because the registration is the moment its
     * generation becomes a fact about a real process.
     */
    const takePendingSpawn = (tag: string | undefined): PendingSpawnSpec | undefined => {
      if (!tag) {
        return undefined;
      }
      const spec = pendingSpawns.get(tag);
      if (!spec) {
        return undefined;
      }
      forgetPendingSpawn(tag);
      return spec;
    };

    /**
     * Remove any spec describing this session, by either of its names.
     *
     * Called when the desired state becomes "absent": a spec that outlived its tombstone would
     * put a Scheduling row back in the list for a session the user just deleted.
     */
    const forgetPendingSpawnsFor = (sessionId: string, tag?: string): void => {
      for (const [specTag, spec] of pendingSpawns) {
        if (specTag === tag || spec.replacesSessionId === sessionId) {
          forgetPendingSpawn(specTag);
        }
      }
    };

    // Helper functions
    const getCurrentChildren = (): TrackedSession[] => [
      ...Array.from(pidToTrackedSession.values()),
      ...Array.from(stoppedSessions.values()),
    ];
    const getRecentlyExited = () => [...recentlyExited];

    /** Canonical session store: sessionId → all attributes. Single source of truth.
     *  Persisted to daemon.state.json and restored on restart.
     *  `pidToTrackedSession` is the runtime-only active-process index. */
    let sessions: Record<string, PersistedSession> = {};

    type ServerSessionRecord = {
      id: string;
      seq: number;
      active: boolean;
      tag?: string;
      metadata?: string | null;
      metadataVersion?: number;
      agentState?: string | null;
      agentStateVersion?: number;
      dataEncryptionKey?: string | null;
      createdAt?: number;
      updatedAt?: number;
    };

    /** What the server returns per page. A shorter answer is a complete list; a full one is a prefix. */
    const SERVER_SESSION_PAGE_SIZE = 200;
    /**
     * How often the imported half of the catalog is reconciled against a full server list.
     *
     * Deltas cannot express a deletion, so this is the only way an imported row leaves when someone
     * else deletes the session. Slow on purpose: it is a full page of ciphertext, and a stale import
     * is a reader's problem only while some reader is looking at the machine's catalog.
     */
    const SERVER_CATALOG_RECONCILE_MS = 10 * 60_000;
    /**
     * Fold one server session into this machine's durable catalog.
     *
     * The daemon is a peer of the server, not a view onto it: a session the daemon never ran still
     * belongs in its list, because the server may be the only place its record exists and the
     * machine's channels have to be able to answer for it. The ciphertext is kept verbatim; this
     * process never decrypts it. A row that has a live process, a tag or a directory from this
     * machine keeps those — the import fills gaps, it does not overwrite the machine's own facts.
     */
    const mergeServerSessionRecord = (
      record: ServerSessionRecord,
    ): 'imported' | 'updated' | 'skipped' => {
      if (!record.id) {
        return 'skipped';
      }
      // A local-first session is stored under its uid, not the server id. The server's poll record
      // has no uid (that lives in encrypted metadata), so the only links are the adoption the CLI
      // already reported (`serverSessionId`) or — when the server's changed list carries one — the
      // tag. Fold the record into that row rather than growing a second row for one lineage.
      const localFirstRow = sessions[record.id]
        ? undefined
        : Object.values(sessions).find((row) =>
            row.serverSessionId === record.id
            || (record.tag !== undefined
              && row.sessionTag === record.tag
              && row.localFirst === true
              && row.serverSessionId === undefined),
          );
      const existing = sessions[record.id] ?? localFirstRow;
      if (existing) {
        if (existing.serverSessionId === undefined) existing.serverSessionId = record.id;
        existing.lastSeq = Math.max(existing.lastSeq ?? 0, record.seq ?? 0);
        if (!existing.sessionTag && record.tag) existing.sessionTag = record.tag;
        if (!existing.serverMetadata && record.metadata) {
          existing.serverMetadata = { version: record.metadataVersion ?? 0, value: record.metadata };
        }
        if (existing.serverAgentState === undefined && record.agentState !== undefined) {
          existing.serverAgentState = { version: record.agentStateVersion ?? 0, value: record.agentState };
        }
        if (!existing.dataEncryptionKey && record.dataEncryptionKey) {
          existing.dataEncryptionKey = record.dataEncryptionKey;
        }
        if (existing.createdAt === undefined && record.createdAt !== undefined) existing.createdAt = record.createdAt;
        if (record.updatedAt !== undefined) existing.updatedAt = record.updatedAt;
        // A row with no tag and no directory is a seed the older bootstrap wrote from the server's
        // changed list — not a session this machine has run (registration always writes a tag).
        // Naming it for what it is makes the catalog honest: an import, listed while the server
        // names it and pruned when it stops.
        if (existing.origin === undefined && !existing.sessionTag && !existing.directory) {
          existing.origin = 'server';
        }
        return 'updated';
      }
      if (archivedSessionIds[record.id]) {
        return 'skipped';
      }
      sessions[record.id] = {
        sessionId: record.id,
        directory: '',
        sessionTag: record.tag ?? '',
        agent: '',
        pid: -1,
        status: 'stopped',
        lastSeq: record.seq ?? 0,
        origin: 'server',
        ...(record.metadata ? { serverMetadata: { version: record.metadataVersion ?? 0, value: record.metadata } } : {}),
        ...(record.agentState !== undefined ? { serverAgentState: { version: record.agentStateVersion ?? 0, value: record.agentState } } : {}),
        ...(record.dataEncryptionKey ? { dataEncryptionKey: record.dataEncryptionKey } : {}),
        ...(record.createdAt !== undefined ? { createdAt: record.createdAt } : {}),
        ...(record.updatedAt !== undefined ? { updatedAt: record.updatedAt } : {}),
      };
      return 'imported';
    };

    /** The deletion side of the same catalog: what readers reconcile against, not a second store. */
    const getTombstones = (): Array<{ sessionId: string; tag?: string; sessionUid?: string; at: number }> =>
      Object.entries(archivedSessionIds).map(([sessionId, at]) => {
        const tag = sessions[sessionId]?.sessionTag;
        const uid = sessionUidOfTag(tag);
        return {
          sessionId,
          ...(tag ? { tag } : {}),
          ...(uid !== undefined ? { sessionUid: uid } : {}),
          at,
        };
      });

    /**
     * Fold a *complete* server list into the catalog, and drop imports the server no longer has.
     *
     * Used at startup and on a slow interval, because the server's deltas cannot say "deleted": a
     * session that is gone simply stops appearing in what changed. A machine that only ever
     * imported a session would otherwise keep offering it to its readers long after the server —
     * and the machine that deleted it — had forgotten it, and every App reading this machine's
     * catalog would put the row back.
     *
     * A page shorter than the server's limit is a complete set. Anything else is a prefix, and
     * pruning against a prefix would drop rows that merely sort later.
     */
    const applyServerSessionList = (records: readonly ServerSessionRecord[]): void => {
      let seeded = 0;
      let imported = 0;
      for (const record of records) {
        if (!record.id || record.seq < 0) continue;
        const result = mergeServerSessionRecord(record);
        if (result === 'imported') imported++;
        if (result !== 'skipped') seeded++;
      }
      pruneImportedSessions(records);
      logger.debug(`[DAEMON RUN] Server catalog: ${seeded}/${records.length} session(s) folded in (${imported} imported)`);
    };

    /**
     * Drop imported rows a complete server list no longer names.
     *
     * Separate from the fold above because this is also the only recurring use: the poll's deltas
     * already keep `lastSeq` and ciphertext current, and running the fold on a timer would advance
     * `lastSeq` past a wake the auto-respawn path has not seen yet.
     */
    const pruneImportedSessions = (records: readonly ServerSessionRecord[]): void => {
      if (records.length >= SERVER_SESSION_PAGE_SIZE) {
        return;
      }
      const present = new Set(records.map((record) => record.id).filter(Boolean));
      for (const [id, entry] of Object.entries(sessions)) {
        if (archivedSessionIds[id] || present.has(id)) {
          continue;
        }
        // A seed the older bootstrap wrote from the server's changed list, left behind by a build
        // that had no concept of an import: no tag, no directory, no origin. Nothing can run it or
        // read it, and the server has stopped naming it.
        const legacySeed = entry.origin === undefined && !entry.sessionTag && !entry.directory;
        if (entry.origin === 'server' || legacySeed) {
          delete sessions[id];
        }
      }
    };

    /**
     * Write the full daemon state snapshot to disk. Declared here, ahead of the socket and
     * webhook handlers that call it, because those are registered long before the snapshot
     * machinery below is built: it needs `syncStoppedToSessions` and `fileState`, which cannot
     * be hoisted. A frame arriving in that window used to throw a temporal-dead-zone error and
     * be dropped; now it is a no-op, and the state is written once the real one is installed.
     */
    let persistNow: () => void = () => {};
    /** In-memory cooldown: session ID -> last spawn attempt timestamp. Prevents rapid re-spawn loops. */
    const lastSpawnAttemptBySessionId: Record<string, number> = {};
    /** Timestamp used as changedSince for next /v2/sessions poll. */
    let sessionPollSince = Date.now();
    /** When the imported half of the catalog last saw a full server list (boot counts as one). */
    let lastCatalogReconcileAt = Date.now();
    /** True after first poll completes; first poll only records seq baselines without spawning. */
    let initialPollDone = false;
    /** Pre-wake seq for restart-session in this daemon lifetime; passed to CLI via spawn args/env. */
    const resumeAfterSeqBySessionId: Record<string, number> = {};
    let wakePollTimer: ReturnType<typeof setTimeout> | null = null;
    let sessionPollInFlight = false;
    /** Assigned after ApiClient is ready; triggers early session poll when a daemon-spawned PID exits. */
    let scheduleSessionWakePoll: () => void = () => {};
    const noteDaemonManagedLocalStop = (session: TrackedSession) => {
      if (session.startedBy !== 'daemon' || !session.happySessionId) return;
      const knownSeq = sessions[session.happySessionId]?.lastSeq;
      if (knownSeq !== undefined && knownSeq >= 0) {
        resumeAfterSeqBySessionId[session.happySessionId] = knownSeq;
      }
      scheduleSessionWakePoll();
    };
    /**
     * A process died while its owner still expected it online (crash, SIGKILL, or a daemon-side
     * replacement). Hand the last metadata ciphertext to the reconciler, which flips the expected
     * status to offline and retries on a backoff ladder; the CLI's own graceful exit path already
     * writes the same field, so this only fills the case the process could not.
     */
    const noteExpectedOfflineOnExit = (session: TrackedSession) => {
      if (!session.happySessionId || !session.sessionTag) return;
      if (archivedSessionIds[session.happySessionId] !== undefined
        || archivedSessionIds[session.sessionTag] !== undefined) return;
      // A duplicate replacement can kill an old PID while its successor is already serving the
      // same session. The live process is the owner's current intent; its predecessor's exit is
      // not a reason to flip the session offline.
      const anotherLive = Array.from(pidToTrackedSession.values()).some((other) =>
        other.pid !== session.pid
        && other.exitTime === undefined
        && (other.happySessionId === session.happySessionId
          || other.sessionTag === session.sessionTag));
      if (anotherLive) return;
      const wireId = session.wireId ?? session.happySessionId;
      const mirror = lanSessionState.get(wireId)?.metadata
        ?? lanSessionState.get(session.happySessionId)?.metadata;
      const target = {
        sessionId: session.happySessionId,
        tag: session.sessionTag,
        exitAt: session.exitTime ?? Date.now(),
        ...(mirror ? { mirror } : {}),
      };
      const archivedWant = specFor(session.happySessionId, session.sessionTag)?.lifecycle === 'archived'
        || specFor(wireId, session.sessionTag)?.lifecycle === 'archived'
        || (session.sessionUid ? specFor(session.sessionUid, session.sessionTag)?.lifecycle === 'archived' : false);
      if (archivedWant) {
        expectedStatusReconciler.markArchived(target);
      } else {
        expectedStatusReconciler.markOffline(target);
      }
    };
    const persistSessionTagBeforeRemove = (session: TrackedSession) => {
      if (session.happySessionId && session.sessionTag) {
        const existing = sessions[session.happySessionId];
        sessions[session.happySessionId] = withCapabilityFields({
          sessionId: session.happySessionId,
          directory: session.directory ?? existing?.directory ?? '',
          sessionTag: session.sessionTag,
          agent: session.agent ?? existing?.agent ?? 'cursor',
          sandbox: existing?.sandbox,
          scopeUnit: session.scopeUnit ?? existing?.scopeUnit,
          pid: session.pid ?? existing?.pid ?? -1,
          status: 'stopped',
          lastSeq: existing?.lastSeq ?? -1,
          // The generation the process realized outlives the process. Dropping it here would
          // leave the record looking like it never observed the want it did, and the reconciler
          // would read an ordinary exit as a restart that never happened.
          generation: session.generation ?? existing?.generation,
          exitReason: session.exitReason ?? existing?.exitReason,
          exitTime: session.exitTime ?? existing?.exitTime,
        }, firstDefinedBoolean(session.requiresDesktop, existing?.requiresDesktop), session.capabilityActivations);
      }
    };
    const markSessionArchived = (sessionId: string) => {
      archivedSessionIds[sessionId] = Date.now();
      stoppedSessions.delete(sessionId);
    };

    /**
     * Commit a deletion, then project it into the snapshot.
     *
     * The append is the transaction: once it returns, every reader can replay the fact, and a
     * crash before the snapshot is written costs nothing — the next start rebuilds the tombstone
     * from the log. Repeating it is suppressed, because every tombstone in this map came from this
     * function (or was backfilled from the log at startup), so a second entry would only grow the
     * file.
     */
    const commitDeletion = (sessionId: string, tag?: string): number | undefined => {
      if (archivedSessionIds[sessionId] !== undefined) {
        // A retried delete is still applied; it simply states no new want. Telling the caller
        // there is no new generation is more honest than inventing one for a fact already written.
        return undefined;
      }
      // The same line is the desired state and its effect: this machine now wants the session
      // gone, and the tombstone is what makes that true. Numbering the want lets a reader see
      // which of its observations is stale — a delete requested while a restart was in flight is
      // a newer spec than the restart, and the log order says so.
      const observedGeneration = Math.max(
        sessions[sessionId]?.generation ?? 0,
        stoppedSessions.get(sessionId)?.generation ?? 0,
      );
      const generation = observedGeneration + 1;
      const uid = sessionUidOfTag(tag);
      lifecycleLog.record({
        op: 'deleted',
        sessionId,
        ...(tag ? { tag } : {}),
        ...(uid !== undefined ? { sessionUid: uid } : {}),
        lifecycle: 'archived',
        generation,
      });
      markSessionArchived(sessionId);
      expectedStatusReconciler.cancel(sessionId, tag);
      // The session is gone for good; a sink would keep a socket open for a row nobody wants,
      // and its last mirror is not a reflection of anything the person still holds.
      stopSessionStateSink(tag);
      forgetSessionMirror(tag);
      return generation;
    };

    /** Derive human-readable exit reason from code/signal when no webhook reason was given. */
    const resolveExitReason = (code: number | null, signal: string | null | undefined): string => {
      if (signal) {
        if (signal === 'SIGKILL') return 'killed (SIGKILL — OOM or force kill)';
        if (signal === 'SIGTERM') return 'terminated (SIGTERM)';
        if (signal === 'SIGINT') return 'interrupted (SIGINT)';
        return `signal: ${signal}`;
      }
      if (code === 0) return 'completed normally (exit 0)';
      if (code !== null && code !== undefined) return `exited with error (code ${code})`;
      return 'unknown';
    };

    const onChildExited = (pid: number, code?: number | null, signal?: string | null) => {
      const session = pidToTrackedSession.get(pid);
      if (session) {
        // A spawn that dies before registering leaves no session behind, so its spec goes with
        // the process. A registered session's spec was consumed when the webhook arrived.
        if (session.sessionTag) {
          forgetPendingSpawn(session.sessionTag);
        }
        if (session.exitCode === undefined && session.exitSignal === undefined) {
          session.exitCode = code ?? null;
          session.exitSignal = signal ?? null;
        }
        if (!session.exitReason) {
          session.exitReason = resolveExitReason(code ?? null, signal);
        }
        session.exitTime = session.exitTime ?? Date.now();
        if (!session.pendingArchive) noteExpectedOfflineOnExit(session);
        const lanId = session.wireId ?? session.happySessionId;
        if (lanId) {
          markLanSessionInactive(lanId);
        }
        persistSessionTagBeforeRemove(session);
        pushRecentlyExited(session);
        // Process death changes `isAlive`; the relay's next slow tick would say so anyway, but
        // this is the one moment the truth is known.
        relayClient?.publishDirectory();
        if (session.pendingArchive) {
          // App-initiated archive (killSession RPC): do not keep in list
          logger.debug(`[DAEMON RUN] Session ${session.happySessionId} (PID ${pid}) archived by app, removing from list`);
          if (session.happySessionId) {
            commitDeletion(session.happySessionId, session.sessionTag);
            persistNow();
            announceLifecycle();
          }
        } else {
          // Process exited on its own (pause / signal / crash): keep visible until user archives
          logger.debug(`[DAEMON RUN] Session ${session.happySessionId} (PID ${pid}) exited (reason: ${session.exitReason}), moving to stoppedSessions`);
          if (session.happySessionId) {
            stoppedSessions.set(session.happySessionId, {
              ...session,
              childProcess: undefined,
              sandbox: session.happySessionMetadataFromLocalWebhook?.sandbox,
            });
            noteDaemonManagedLocalStop(session);
            persistNow();
          }
        }
      } else {
        logger.debug(`[DAEMON RUN] Removing exited process PID ${pid} from tracking`);
      }
      pidToTrackedSession.delete(pid);
    };

    const terminateTrackedProcess = (pid: number, session: TrackedSession, reason: string) => {
      logger.debug(`[DAEMON RUN] ${reason}: terminating PID ${pid}`);
      session.exitReason = reason;
      session.exitTime = session.exitTime ?? Date.now();
      noteExpectedOfflineOnExit(session);
      const lanId = session.wireId ?? session.happySessionId;
      if (lanId) {
        markLanSessionInactive(lanId);
      }
      persistSessionTagBeforeRemove(session);
      pushRecentlyExited(session);
      relayClient?.publishDirectory();
      pidToAwaiter.delete(pid);
      pidToTrackedSession.delete(pid);

      // A scoped session is stopped through its unit so its children (and their memory) go too.
      signalSession({ pid, scopeUnit: session.scopeUnit }, 'SIGTERM');
    };

    const activeSessionsBySessionId = (sessionId: string): Array<[number, TrackedSession]> =>
      Array.from(pidToTrackedSession.entries())
        // A reader may address a local-first session by its public uid, by the wire id, or (for
        // compatibility with older clients) by its private tag; all name the same process.
        .filter(([, session]) =>
          session.happySessionId === sessionId
          || session.wireId === sessionId
          || session.sessionUid === sessionId
          || session.sessionTag === sessionId,
        );

    /**
     * Every name the live session behind an address answers to, the caller's own name first.
     *
     * The socket a session opened for itself is keyed by whatever it called itself when it said
     * hello — before adoption a local-first process helloed as its uid, after adoption as the
     * server id — while a caller may use any of the other names. Sends and control RPCs therefore
     * resolve the address to the process first, then try the names that process has been known by;
     * a lookup on the raw address alone is what dropped a message for a row the App holds by uid.
     */
    const namesOfLiveSession = (address: string): string[] => {
      const tracked = activeSessionsBySessionId(address)[0]?.[1];
      const names = [address, tracked?.happySessionId, tracked?.wireId, tracked?.sessionUid, tracked?.sessionTag];
      return [...new Set(names.filter((name): name is string => typeof name === 'string' && name.length > 0))];
    };
    const sendToLiveSession = (address: string, message: Record<string, unknown>): boolean =>
      namesOfLiveSession(address).some((name) => sendToSession(name, message));

    /**
     * Everything this machine knows about an address, whether the caller used the server id, the
     * public uid, the wire address or the private tag.
     *
     * Actions arrive from the App with the row id it holds (the uid for a local-first session),
     * while the process and the persisted record may be keyed by the server id. Resolving once
     * here is what keeps stop/delete/archive from acting on a name no map uses.
     */
    type ResolvedSession = {
      tracked?: { pid: number; session: TrackedSession };
      stopped?: { key: string; session: TrackedSession };
      stored?: { key: string; session: PersistedSession };
      tag?: string;
      uid?: string;
      serverSessionId?: string;
    };
    const resolveSession = (address: string): ResolvedSession => {
      const trackedEntry = activeSessionsBySessionId(address)[0];
      let stoppedEntry: [string, TrackedSession] | undefined;
      for (const [key, session] of stoppedSessions) {
        if (key === address
          || session.happySessionId === address
          || session.wireId === address
          || session.sessionUid === address
          || session.sessionTag === address) {
          stoppedEntry = [key, session];
          break;
        }
      }
      const storedEntry = Object.entries(sessions).find(([key, session]) =>
        key === address
        || session.sessionId === address
        || session.serverSessionId === address
        || session.sessionUid === address
        || session.sessionTag === address);
      const tracked = trackedEntry ? { pid: trackedEntry[0], session: trackedEntry[1] } : undefined;
      const stopped = stoppedEntry ? { key: stoppedEntry[0], session: stoppedEntry[1] } : undefined;
      const stored = storedEntry ? { key: storedEntry[0], session: storedEntry[1] } : undefined;
      return {
        ...(tracked ? { tracked } : {}),
        ...(stopped ? { stopped } : {}),
        ...(stored ? { stored } : {}),
        ...(tracked?.session.sessionTag ?? stopped?.session.sessionTag ?? stored?.session.sessionTag
          ? { tag: tracked?.session.sessionTag ?? stopped?.session.sessionTag ?? stored?.session.sessionTag }
          : {}),
        ...(tracked?.session.sessionUid ?? stopped?.session.sessionUid ?? stored?.session.sessionUid
          ? { uid: tracked?.session.sessionUid ?? stopped?.session.sessionUid ?? stored?.session.sessionUid }
          : {}),
        ...(tracked?.session.happySessionId ?? stopped?.session.happySessionId ?? stored?.session.serverSessionId
          ? { serverSessionId: tracked?.session.happySessionId ?? stopped?.session.happySessionId ?? stored?.session.serverSessionId }
          : {}),
      };
    };

    const waitForPidsToExit = async (pids: number[], timeoutMs = 5_000, sessionsByPid?: Map<number, TrackedSession>) => {
      const deadline = Date.now() + timeoutMs;
      let remaining = pids;

      while (remaining.length > 0 && Date.now() < deadline) {
        remaining = remaining.filter((pid) => {
          try { process.kill(pid, 0); return true; } catch { return false; }
        });
        if (remaining.length > 0) {
          await new Promise((resolve) => setTimeout(resolve, 100));
        }
      }

      for (const pid of remaining) {
        logger.debug(`[DAEMON RUN] PID ${pid} did not exit after SIGTERM; sending SIGKILL`);
        const session = sessionsByPid?.get(pid);
        if (session?.scopeUnit) {
          signalSession({ pid, scopeUnit: session.scopeUnit }, 'SIGKILL');
        } else {
          try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
        }
      }
    };

    const replaceDuplicateActiveSessions = (sessionId: string, currentPid: number): boolean => {
      const currentSession = pidToTrackedSession.get(currentPid);
      const currentSpawnTime = currentSession?.spawnTime ?? 0;

      for (const [pid, session] of activeSessionsBySessionId(sessionId)) {
        if (pid === currentPid) continue;

        const existingSpawnTime = session.spawnTime ?? 0;
        if (existingSpawnTime > currentSpawnTime) {
          const current = currentSession ?? {
            startedBy: 'happy directly - likely by user from terminal',
            happySessionId: sessionId,
            pid: currentPid,
          } as TrackedSession;
          terminateTrackedProcess(currentPid, current, `duplicate session ${sessionId} replaced by newer tracked PID ${pid}`);
          return false;
        }

        terminateTrackedProcess(pid, session, `duplicate session ${sessionId} replaced by PID ${currentPid}`);
      }

      return true;
    };

    /** Called by /session-ending webhook: session process pre-announces its exit reason. */
    const onSessionEnding = (sessionId: string, pid: number, reason: string, exitCode?: number, archive?: boolean) => {
      const session = pidToTrackedSession.get(pid);
      if (session) {
        session.exitReason = reason;
        if (exitCode !== undefined) session.exitCode = exitCode;
        if (archive) session.pendingArchive = true;
        logger.debug(`[DAEMON RUN] Session ending (self-reported): ${sessionId} PID ${pid} reason="${reason}" archive=${archive ?? false}`);
        if (archive) {
          commitDeletion(sessionId, session.sessionTag ?? sessions[sessionId]?.sessionTag);
          persistNow();
          announceLifecycle();
        }
      } else {
        // Process already evicted — still record for history if it matches a recently-exited entry
        const recent = recentlyExited.slice().reverse().find((s: TrackedSession) => s.pid === pid && s.happySessionId === sessionId);
        if (recent) {
          recent.exitReason = reason;
          if (exitCode !== undefined) recent.exitCode = exitCode;
          logger.debug(`[DAEMON RUN] Session ending (self-reported, already evicted): ${sessionId} PID ${pid} reason="${reason}"`);;
        }
        if (archive) {
          commitDeletion(sessionId, recent?.sessionTag ?? sessions[sessionId]?.sessionTag);
          persistNow();
          announceLifecycle();
        }
      }
    };

    // Handle webhook from happy session reporting itself
    const onHappySessionWebhook = (
      sessionId: string,
      sessionMetadata: Metadata,
      identity: {
        sessionUid?: string;
        sessionTag?: string;
        serverSessionId?: string;
        localFirst?: boolean;
        /** The process has built its real server client; the daemon no longer speaks for it. */
        adopted?: boolean;
      } = {},
    ) => {
      logger.debugLargeJson(`[DAEMON RUN] Session reported`, sessionMetadata);

      const pid = sessionMetadata.hostPid;
      if (!pid) {
        logger.debug(`[DAEMON RUN] Session webhook missing hostPid for sessionId: ${sessionId}`);
        return;
      }

      // A local-first session is named by its public uid on every local channel, even after the
      // server names it. A server-created session keeps the server id as its wire address. The
      // `sessionId` field is the caller's current address and remains the compatibility input for
      // an older CLI that sends no identity at all.
      const tag = identity.sessionTag ?? sessionMetadata.sessionTag;
      // The public name is written down under the tag from the moment the lineage is scheduled, so
      // a report that does not carry it (an older CLI, or an agent path that was never taught the
      // identity fields) is still resolvable: read it from the same write-once file the session
      // process uses. Without this the row is tracked under the server id only, while the App
      // addresses it by uid — every send and restart then lands on a name no socket is keyed by.
      const knownUid = identity.sessionUid ?? sessionUidOfTag(tag);
      // Ownership is declared by the session process, not inferred from the existence of a public
      // uid: every session now carries metadata.sessionUid, including server-first ones. Treating
      // that field as proof of local-first gave a server-first session the uid wire address and a
      // daemon state sink, which then fought the real client over metadata/agentState versions.
      // Absence means server-first (the old CLI contract); only an explicit `true` opts in.
      const localFirst = identity.localFirst === true;
      const sessionUid = knownUid ?? (localFirst ? sessionId : undefined);
      // The caller's address is the server id unless it *is* the uid — a local-first process
      // reports under its uid until adoption and under the server id afterwards.
      const serverSessionId = identity.serverSessionId
        ?? (sessionId !== sessionUid ? sessionId : undefined);
      const wireId = localFirst ? (sessionUid ?? sessionId) : (serverSessionId ?? sessionId);
      // A restarted local-first process reports its uid before the server answers (or while it
      // is unreachable). The persisted lineage still remembers the server id the App holds for
      // this tag; inheriting it keeps LAN sends and restart lookups addressable by the old
      // server id instead of failing with "no live session socket" until adoption completes.
      const knownServerSessionId = serverSessionIdForWebhook({
        ...(serverSessionId !== undefined ? { explicit: serverSessionId } : {}),
        wireId,
        ...(sessionUid !== undefined ? { sessionUid } : {}),
        ...(tag !== undefined ? { sessionTag: tag } : {}),
        persisted: sessions,
      });

      logger.debug(`[DAEMON RUN] Session webhook: ${wireId} (server ${knownServerSessionId ?? 'pending'}, uid ${sessionUid ?? 'none'}), PID: ${pid}, started by: ${sessionMetadata.startedBy || 'unknown'}`);
      logger.debug(`[DAEMON RUN] Current tracked sessions before webhook: ${Array.from(pidToTrackedSession.keys()).join(', ')}`);
      // A process that reports after its session was archived is the orphan the archive was meant
      // to remove, not a session coming back. Registering it would append a newer `created` and
      // undo the want; the tombstone is the stronger statement, so the process is signalled
      // instead. This is the half the reconciler cannot finish when it had no tracked PID to stop.
      if (archivedSessionIds[wireId] || (knownServerSessionId !== undefined && archivedSessionIds[knownServerSessionId])) {
        logger.debug(`[DAEMON RUN] Session ${wireId} reported after being archived; stopping PID ${pid}`);
        signalSession({ pid }, 'SIGTERM');
        return;
      }
      // A process that is live now supersedes any pending offline write for its dead predecessor.
      expectedStatusReconciler.cancel(knownServerSessionId ?? wireId, tag);
      if (!replaceDuplicateActiveSessions(wireId, pid)) {
        return;
      }
      stoppedSessions.delete(wireId);
      if (knownServerSessionId !== undefined) stoppedSessions.delete(knownServerSessionId);

      // Check if we already have this PID (daemon-spawned)
      const existingSession = pidToTrackedSession.get(pid);

      if (existingSession && existingSession.startedBy === 'daemon') {
        // Update daemon-spawned session with reported data. A local-first process keeps reporting
        // without a server id even after the daemon's registrar learned one; that report must not
        // erase the adoption.
        existingSession.happySessionId = knownServerSessionId ?? existingSession.happySessionId;
        existingSession.wireId = wireId;
        existingSession.sessionUid = sessionUid;
        existingSession.localFirst = localFirst;
        existingSession.happySessionMetadataFromLocalWebhook = sessionMetadata;
        // The process is authoritative about the mode it was launched in; a spawn's explicit
        // false was already put on the tracked record, so only a reported true needs applying.
        if (sessionMetadata.requiresDesktop === true) {
          existingSession.requiresDesktop = true;
        }
        if (tag) {
          existingSession.sessionTag = tag;
        }
        existingSession.lastHeartbeat = Date.now();
        // It just reported itself, so it is running: whatever an earlier disconnect wrote down
        // about it is no longer true.
        existingSession.exitTime = undefined;
        existingSession.exitReason = undefined;
        existingSession.exitCode = undefined;
        existingSession.exitSignal = undefined;
        logger.debug(`[DAEMON RUN] Updated daemon-spawned session ${sessionId} with metadata`);

        // Resolve any awaiter for this PID. A local-first report without a server id is not the
        // answer a blocking spawn waiter needs; that waiter stays armed for the adoption report,
        // while an `expectAccepted` caller was already answered when the process was launched.
        const awaiter = pidToAwaiter.get(pid);
        if (awaiter && serverSessionId !== undefined) {
          pidToAwaiter.delete(pid);
          awaiter(existingSession);
          logger.debug(`[DAEMON RUN] Resolved session awaiter for PID ${pid}`);
        }
      } else if (!existingSession) {
        // New session started externally (or re-registration after daemon restart)
        const trackedSession: TrackedSession = {
          startedBy: sessionMetadata.startedBy === 'daemon' ? 'daemon' : 'happy directly - likely by user from terminal',
          happySessionId: knownServerSessionId,
          wireId,
          sessionUid,
          localFirst,
          happySessionMetadataFromLocalWebhook: sessionMetadata,
          pid,
          directory: sessionMetadata.path,
          sessionTag: tag,
          agent: (sessionMetadata.flavor as TrackedSession['agent']) ?? 'cursor',
          // A session that survived a daemon restart is still in its scope; reading it back from
          // /proc keeps it kill-routable without relying on persisted state.
          scopeUnit: scopeUnitFromProcCgroup(pid) ?? undefined,
          lastHeartbeat: Date.now(),
          // A session restarted into the desktop keeps that mode across a daemon restart; the
          // flag is in the persisted record (and now in the session's own metadata), and this is
          // where a surviving process rejoins.
          ...(sessionMetadata.requiresDesktop === true || sessions[wireId]?.requiresDesktop === true
            ? { requiresDesktop: true }
            : {}),
          ...(sessions[wireId]?.capabilityActivations !== undefined
            ? { capabilityActivations: sessions[wireId].capabilityActivations }
            : {}),
        };
        pidToTrackedSession.set(pid, trackedSession);
        logger.debug(`[DAEMON RUN] Registered session ${wireId} (started by: ${trackedSession.startedBy})`);
      } else {
        // Existing external session: refresh heartbeat and fill in any missing fields
        existingSession.lastHeartbeat = Date.now();
        if (!existingSession.wireId) existingSession.wireId = wireId;
        if (!existingSession.sessionUid) existingSession.sessionUid = sessionUid;
        // A report with no `localFirst` field is an older CLI (server-first); leave what this row
        // already knows. A report that names ownership replaces it, so a stale local-first mark
        // from an earlier daemon build cannot outlive the fact.
        if (identity.localFirst !== undefined) existingSession.localFirst = localFirst;
        if (!existingSession.happySessionId && knownServerSessionId !== undefined) existingSession.happySessionId = knownServerSessionId;
        if (!existingSession.directory && sessionMetadata.path) existingSession.directory = sessionMetadata.path;
        if (!existingSession.sessionTag && tag) existingSession.sessionTag = tag;
        if (!existingSession.agent && sessionMetadata.flavor) existingSession.agent = sessionMetadata.flavor as TrackedSession['agent'];
        if (sessionMetadata.requiresDesktop === true) existingSession.requiresDesktop = true;
        if (existingSession.capabilityActivations === undefined) {
          const storedActivations = sessions[wireId]?.capabilityActivations
            ?? sessions[knownServerSessionId ?? '']?.capabilityActivations;
          if (storedActivations !== undefined) existingSession.capabilityActivations = storedActivations;
        }
      }
      const s = pidToTrackedSession.get(pid);
      const mirrorTag = s?.sessionTag ?? tag ?? identity.sessionTag;
      if (identity.adopted === true) {
        // The process now owns its own server state; a sink writing the stub's last snapshot
        // would fight it over the version counter, and the persisted copy is no longer the truth.
        if (s) s.adopted = true;
      }
      if (mirrorTag && (identity.adopted === true || s?.localFirst !== true)) {
        // Either the real client took over, or this was never a local-first lineage. In both cases
        // the daemon must not keep writing state (or a stale mirror) beside the client that owns
        // it; forgetting the mirror also removes files written while an earlier daemon misread the
        // session as local-first.
        stopSessionStateSink(mirrorTag);
        forgetSessionMirror(mirrorTag);
      }
      if (s?.sessionTag && s.happySessionId && s.localFirst === true && s.adopted !== true) {
        // The registrar normally starts this; a process that learned its id another way still
        // gets a sink while its stub is the only writer.
        startSessionStateSink(s.sessionTag, s.happySessionId);
      }
      // The spec becomes a fact here: the process that realizes it has registered, so its
      // generation is now the record's, and anything still listing the spawn as pending stops.
      const spawnSpec = takePendingSpawn(s?.sessionTag);
      if (s && spawnSpec && s.generation === undefined) {
        s.generation = spawnSpec.generation;
      }
      if (s?.happySessionId) {
        // The first moment this machine knows *which* session it started: the tag comes from the
        // child, and until it does there is nothing to write down that anyone could match. Written
        // before the session is announced anywhere else, so the log is ahead of every replay.
        //
        // Deduplicated on the tag *and* the id rather than the tag alone: a session that is adopted
        // after a restart is written once without an id, and when the server later names it the same
        // session has to be written again — a reader keys on the id, and an entry that never carries
        // one leaves it hanging on a tag forever.
        const storeKey = s.wireId ?? s.happySessionId;
        const knownLifecycle = lifecycleLog.read();
        const alreadyWritten = knownLifecycle.some((entry) => entry.op === 'created'
          && entry.tag === s.sessionTag
          && entry.sessionId === s.happySessionId);
        const desktopRequirement = firstDefinedBoolean(
          s.requiresDesktop,
          typeof sessionMetadata.requiresDesktop === 'boolean' ? sessionMetadata.requiresDesktop : undefined,
          sessions[storeKey]?.requiresDesktop ?? sessions[s.happySessionId]?.requiresDesktop,
        );
        if (s.sessionTag && !alreadyWritten) {
          const uid = sessionUidOfTag(s.sessionTag);
          lifecycleLog.record({
            op: 'created',
            tag: s.sessionTag,
            ...(uid !== undefined ? { sessionUid: uid } : {}),
            sessionId: s.happySessionId,
            directory: s.directory,
            agent: s.agent,
            // A registered session is the machine saying it wants this one running. The generation
            // came to the process from the spawn spec, so a restart's creation is not mistaken for
            // the original one.
            lifecycle: 'running',
            generation: s.generation ?? sessions[storeKey]?.generation ?? 0,
            ...(desktopRequirement !== undefined ? { requiresDesktop: desktopRequirement } : {}),
          });
          announceLifecycle();
        }
        // If the server poll already imported this id as a separate row, fold that record into the
        // local-first row rather than leaving two rows for one lineage. The reverse legacy shape
        // is also possible: an earlier daemon mistook every session with a uid for local-first and
        // stored a server-first session under that uid. Now that the process says otherwise, fold
        // that row in and drop it instead of listing one session under two names.
        const staleLocalFirstRow = s.localFirst === true
          ? undefined
          : Object.values(sessions).find((row) =>
              row.sessionId !== storeKey
              && row.sessionTag === s.sessionTag
              && (row.sessionId === s.sessionUid || row.serverSessionId === s.happySessionId));
        const imported = sessions[s.happySessionId] ?? staleLocalFirstRow;
        const existing = sessions[storeKey] ?? imported;
        if (staleLocalFirstRow !== undefined) {
          delete sessions[staleLocalFirstRow.sessionId];
        }
        sessions[storeKey] = withCapabilityFields({
          // Spread first so what the server imported for this row — its ciphertext and versions —
          // is not thrown away by this machine running the session itself. The fields below are
          // this machine's own facts and win over whatever was recorded.
          ...existing,
          sessionId: storeKey,
          ...(s.sessionUid ? { sessionUid: s.sessionUid } : {}),
          serverSessionId: s.happySessionId,
          localFirst: s.localFirst === true,
          directory: s.directory ?? existing?.directory ?? '',
          sessionTag: s.sessionTag ?? existing?.sessionTag ?? '',
          agent: s.agent ?? existing?.agent ?? 'cursor',
          sandbox: sessionMetadata.sandbox ?? existing?.sandbox,
          scopeUnit: s.scopeUnit ?? existing?.scopeUnit,
          pid: pid,
          status: 'running',
          lastSeq: existing?.lastSeq ?? -1,
          lastHeartbeat: Date.now(),
          generation: s.generation ?? existing?.generation,
          // A row this machine runs is this machine's own answer, whatever it was before: its
          // liveness is no longer the server's word.
          origin: 'daemon',
          ...(s.capabilityActivations !== undefined ? { capabilityActivations: s.capabilityActivations } : {}),
        }, desktopRequirement);
        if (s.happySessionId !== storeKey) {
          delete sessions[s.happySessionId];
        }
      } else if (s?.wireId && s.sessionTag) {
        // Local-first, before the server names it. The row is keyed by the uid readers already
        // hold, and the lifecycle entry carries only the tag/uid — no server id exists yet.
        const storeKey = s.wireId;
        const knownLifecycle = lifecycleLog.read();
        const alreadyWritten = knownLifecycle.some((entry) => entry.op === 'created'
          && entry.tag === s.sessionTag
          && entry.sessionId === undefined);
        const desktopRequirement = firstDefinedBoolean(
          s.requiresDesktop,
          typeof sessionMetadata.requiresDesktop === 'boolean' ? sessionMetadata.requiresDesktop : undefined,
          sessions[storeKey]?.requiresDesktop,
        );
        if (!alreadyWritten) {
          const uid = s.sessionUid ?? sessionUidOfTag(s.sessionTag);
          lifecycleLog.record({
            op: 'created',
            tag: s.sessionTag,
            ...(uid !== undefined ? { sessionUid: uid } : {}),
            directory: s.directory,
            agent: s.agent,
            lifecycle: 'running',
            generation: s.generation ?? sessions[storeKey]?.generation ?? 0,
            ...(desktopRequirement !== undefined ? { requiresDesktop: desktopRequirement } : {}),
          });
          announceLifecycle();
        }
        const existing = sessions[storeKey];
        sessions[storeKey] = withCapabilityFields({
          ...existing,
          sessionId: storeKey,
          ...(s.sessionUid ? { sessionUid: s.sessionUid } : {}),
          localFirst: true,
          directory: s.directory ?? existing?.directory ?? '',
          sessionTag: s.sessionTag ?? existing?.sessionTag ?? '',
          agent: s.agent ?? existing?.agent ?? 'cursor',
          sandbox: sessionMetadata.sandbox ?? existing?.sandbox,
          scopeUnit: s.scopeUnit ?? existing?.scopeUnit,
          pid: pid,
          status: 'running',
          lastSeq: existing?.lastSeq ?? -1,
          lastHeartbeat: Date.now(),
          generation: s.generation ?? existing?.generation,
          origin: 'daemon',
          ...(s.capabilityActivations !== undefined ? { capabilityActivations: s.capabilityActivations } : {}),
        }, desktopRequirement);
      }
      // Persist immediately so session maps survive unclean daemon kills (SIGKILL, OOM, etc.)
      // Each session reports itself every 60s, so this is at most once-per-minute per session.
      persistNow();
    };

    // Whether sessions are spawned into their own systemd scopes. Resolved once: a daemon must not
    // mix backends, and the switch's effect (unset it, restart) has to be predictable.
    const sessionScopeMode = resolveSessionScopeMode();
    logger.info(`[DAEMON RUN] Session spawn backend: ${sessionScopeMode.enabled ? `systemd scope (${sessionScopeMode.slice})` : `direct (${sessionScopeMode.reason})`}`);

    /** Mirror of session proxy routes, forwarded to the local services proxy process. */
    const proxyRoutes = new Map<string, ProxyRoute>();

    // Spawn a new session (sessionId reserved for future --resume functionality)
    const spawnSessionOnce = async (options: SpawnSessionOptions): Promise<SpawnSessionResult> => {
      logger.debugLargeJson('[DAEMON RUN] Spawning session', options);

      const { sessionId, machineId, approvedNewDirectoryCreation = true, resumeSessionTag: explicitResumeSessionTag } = options;
      // The directory may arrive as `~/project` or `$HOME/project` from an App or an older
      // persisted row. Resolve home prefixes once here so fs, spawn cwd, metadata and later
      // path joins all use one absolute directory instead of treating `~` as a relative segment.
      const directory = normalizeWorkspaceDirectory(options.directory ?? '');
      if (!directory) {
        return { type: 'error', errorMessage: 'Directory is required' };
      }
      let directoryCreated = false;
      /** The tag of a spec this call recorded, so a failure after that point can take it back. */
      let pendingTag: string | undefined;

      try {
        await fs.access(directory);
        logger.debug(`[DAEMON RUN] Directory exists: ${directory}`);
      } catch (error) {
        logger.debug(`[DAEMON RUN] Directory doesn't exist, creating: ${directory}`);

        // Check if directory creation is approved
        if (!approvedNewDirectoryCreation) {
          logger.debug(`[DAEMON RUN] Directory creation not approved for: ${directory}`);
          return {
            type: 'requestToApproveDirectoryCreation',
            directory
          };
        }

        try {
          await fs.mkdir(directory, { recursive: true });
          logger.debug(`[DAEMON RUN] Successfully created directory: ${directory}`);
          directoryCreated = true;
        } catch (mkdirError: any) {
          let errorMessage = `Unable to create directory at '${directory}'. `;

          // Provide more helpful error messages based on the error code
          if (mkdirError.code === 'EACCES') {
            errorMessage += `Permission denied. You don't have write access to create a folder at this location. Try using a different path or check your permissions.`;
          } else if (mkdirError.code === 'ENOTDIR') {
            errorMessage += `A file already exists at this path or in the parent path. Cannot create a directory here. Please choose a different location.`;
          } else if (mkdirError.code === 'ENOSPC') {
            errorMessage += `No space left on device. Your disk is full. Please free up some space and try again.`;
          } else if (mkdirError.code === 'EROFS') {
            errorMessage += `The file system is read-only. Cannot create directories here. Please choose a writable location.`;
          } else {
            errorMessage += `System error: ${mkdirError.message || mkdirError}. Please verify the path is valid and you have the necessary permissions.`;
          }

          logger.debug(`[DAEMON RUN] Directory creation failed: ${errorMessage}`);
          return {
            type: 'error',
            errorMessage
          };
        }
      }

      try {

        // Build environment variables with explicit precedence layers:
        // Layer 1 (base): Authentication tokens - protected, cannot be overridden
        // Layer 2 (middle): Profile environment variables - GUI profile OR CLI local profile
        // Layer 3 (top): Auth tokens again to ensure they're never overridden

        // Layer 1: Resolve authentication token if provided
        const authEnv: Record<string, string> = {};
        if (options.token) {
          if (options.agent === 'codex') {

            // Create a temporary directory for Codex
            const codexHomeDir = tmp.dirSync();

            // Write the token to the temporary directory
            fs.writeFile(join(codexHomeDir.name, 'auth.json'), options.token);

            // Set the environment variable for Codex
            authEnv.CODEX_HOME = codexHomeDir.name;
          } else { // Assuming claude
            authEnv.CLAUDE_CODE_OAUTH_TOKEN = options.token;
          }
        }

        // Layer 2: Profile environment variables
        // Priority: vault by profileId > App-provided fallback env > CLI local active profile > none
        let profileEnv: Record<string, string> = {};
        /** The local profile's relay/direct choice, when that is where the profile came from. */
        let localProfileViaRelay: boolean | undefined;
        let explicitProfileId = typeof options.profileId === 'string' && options.profileId.trim().length > 0
          ? options.profileId.trim()
          : undefined;
        const explicitNoProfile = options.profileId === null;
        const requestedSmartProfileId = typeof options.smartProfileId === 'string' && options.smartProfileId.trim().length > 0
          ? options.smartProfileId.trim()
          : undefined;
        let smartProfileEnv: Record<string, string> | undefined;

        if (options.environmentVariables && Object.keys(options.environmentVariables).length > 0) {
          // GUI provided profile environment variables - either the profile source (old callers)
          // or the deliberate fallback when the daemon vault cannot answer.
          profileEnv = options.environmentVariables;
          logger.info(`[DAEMON RUN] Using GUI-provided profile environment variables (${Object.keys(profileEnv).length} vars)`);
          logger.debug(`[DAEMON RUN] GUI profile env var keys: ${Object.keys(profileEnv).join(', ')}`);
        } else if (!explicitProfileId && !explicitNoProfile) {
          // Fallback to CLI local active profile only when the caller did not name a profile.
          try {
            const settings = await readSettings();
            if (settings.activeProfileId) {
              logger.debug(`[DAEMON RUN] No GUI profile provided, loading CLI local active profile: ${settings.activeProfileId}`);

              // Get profile environment variables filtered for agent compatibility
              profileEnv = await getProfileEnvironmentVariablesForAgent(
                settings.activeProfileId,
                options.agent || 'claude'
              );
              localProfileViaRelay =
                settings.profiles.find((profile) => profile.id === settings.activeProfileId)?.proxyViaRelay;

              logger.debug(`[DAEMON RUN] Loaded ${Object.keys(profileEnv).length} environment variables from CLI local profile for agent ${options.agent || 'claude'}`);
              logger.debug(`[DAEMON RUN] CLI profile env var keys: ${Object.keys(profileEnv).join(', ')}`);
            } else {
              logger.debug('[DAEMON RUN] No CLI local active profile set');
            }
          } catch (error) {
            logger.debug('[DAEMON RUN] Failed to load CLI local profile environment variables:', error);
            // Continue without profile env vars - this is not a fatal error
          }
        }

        // Resolve the requested profile from the daemon vault for every runner. The App sends
        // `profileId` as the primary input; `environmentVariables` is only the fallback when the
        // vault cannot answer (or when an older caller carries the id inside env).
        const carriedProfileId = (profileEnv.HAPPY_INITIAL_PROFILE_ID ?? '').trim();
        let initialProfileId = explicitProfileId ?? (carriedProfileId || undefined);
        const preferCallerEnv = options.profileEnvFallback === true;
        if (requestedSmartProfileId) {
          const harness = options.agent === 'codex'
            ? 'codex'
            : options.agent === 'agy'
              ? 'agy'
              : options.agent === 'claude'
                ? 'claude'
                : options.agent ?? 'claude';
          const group = profileVaultClient
            ? resolveSmartProfileGroupForRequest({
                groupId: requestedSmartProfileId,
                harness,
                profiles: profileVaultClient.profiles(),
                explicitGroups: profileVaultClient.smartProfiles(),
              })
            : null;
          if (!group) {
            return { type: 'error', errorMessage: `Smart Profile group ${requestedSmartProfileId} not found` };
          }
          await warmSmartProfileUsage(group, harness);
          const resolved = resolveSmartProfileFromVault({
            group,
            lookupProfile: (profileId) => vaultProfileById(profileId),
            expandEnvironment: (profile) => expandEnvironmentVariables(profile.environmentVariables ?? {}, process.env),
            usageFor: (profileId) => {
              const usage = peekCachedProviderUsage(profileId);
              return usage
                ? { windows: usage.windows, credits: usage.credits, exhausted: usage.exhausted }
                : null;
            },
            harness,
            tier: typeof options.smartProfileTier === 'string' ? options.smartProfileTier : null,
            currentProfileId: initialProfileId ?? null,
            mode: 'auto',
          });
          if (!resolved.ok) {
            return { type: 'error', errorMessage: resolved.error };
          }
          getUsageRelayManager()?.noteProfileUsed(resolved.profile.id);
          initialProfileId = resolved.profile.id;
          explicitProfileId = resolved.profile.id;
          if (resolved.profile.proxyViaRelay !== undefined) localProfileViaRelay = resolved.profile.proxyViaRelay;
          smartProfileEnv = {
            ...resolved.environmentVariables,
            HAPPY_INITIAL_PROFILE_ID: resolved.profile.id,
            HAPPY_INITIAL_SMART_PROFILE_ID: requestedSmartProfileId,
          };
          logger.debug(`[DAEMON RUN] Smart Profile ${requestedSmartProfileId} selected profile ${resolved.profile.id} for ${options.agent ?? 'agent'} spawn`);
        }
        if (initialProfileId) {
          if (smartProfileEnv) {
            profileEnv = {
              ...stripProfileManagedEnv(profileEnv),
              ...smartProfileEnv,
            };
          } else {
            const vault = preferCallerEnv ? null : vaultProfileById(initialProfileId);
            if (vault) {
              profileEnv = {
                ...stripProfileManagedEnv(profileEnv),
                ...vault.environmentVariables,
                HAPPY_INITIAL_PROFILE_ID: initialProfileId,
              };
              if (vault.proxyViaRelay !== undefined) localProfileViaRelay = vault.proxyViaRelay;
              logger.debug(`[DAEMON RUN] Using daemon vault profile ${vault.id} for ${options.agent ?? 'agent'} spawn`);
            } else {
              profileEnv = { ...profileEnv, HAPPY_INITIAL_PROFILE_ID: initialProfileId };
              if (options.profileEnvFallback === true || options.environmentVariables !== undefined) {
                logger.debug(`[DAEMON RUN] Vault profile ${initialProfileId} unavailable; using App-provided profile env fallback`);
              } else {
                logger.debug(`[DAEMON RUN] Vault profile ${initialProfileId} unavailable and no App profile env fallback for ${options.agent ?? 'agent'} spawn`);
              }
            }
          }
        }

        // Final merge: Profile vars first, then auth (auth takes precedence to protect authentication)
        let extraEnv = { ...profileEnv, ...authEnv };
        // Capability advertisement: this daemon can accept a session that exists before the
        // server names it. An older daemon does not set this, so a new CLI keeps the old
        // server-first startup against it and the compatibility path stays intact.
        extraEnv.HAPPY_LOCAL_FIRST = '1';
        logger.debug(`[DAEMON RUN] Final environment variable keys (before expansion) (${Object.keys(extraEnv).length}): ${Object.keys(extraEnv).join(', ')}`);

        // Expand ${VAR} references from daemon's process.env
        // This ensures variable substitution works in both tmux and non-tmux modes
        // Example: ANTHROPIC_AUTH_TOKEN="${Z_AI_AUTH_TOKEN}" → ANTHROPIC_AUTH_TOKEN="sk-real-key"
        extraEnv = expandEnvironmentVariables(extraEnv, process.env);
        logger.debug(`[DAEMON RUN] After variable expansion: ${Object.keys(extraEnv).join(', ')}`);

        // The spawn's desktop mode is daemon policy, not a profile choice. The child publishes it
        // in session metadata, and a restart/reconcile reads the desired mode from the lifecycle
        // log rather than inferring it again.
        extraEnv.HAPPY_REQUIRES_DESKTOP = options.requiresDesktop ? '1' : '0';

        // Which of this environment came from the profile, by name only. The session needs it to
        // know what its spawn-time baseline is: without it the baseline looks like just the
        // provider variables, the first message "discovers" the rest, and the conversation pays a
        // process replacement for values the process already had.
        extraEnv.HAPPY_PROFILE_ENV_KEYS = Object.keys(profileEnv).join(',');

        // One loopback proxy URL per session process, minted even when no profile names a hop
        // yet: a profile can switch to one on a later message, and the process must already know
        // where its proxy is by then. The proxy itself lives in local services so daemon restarts
        // do not close the port; the token ties a request back to this session.
        const proxyPort = readServicesState()?.modules.proxy?.port;
        if (proxyPort) {
          const token = randomBytes(16).toString('hex');
          extraEnv.HAPPY_LOCAL_PROXY_URL = `http://${token}@127.0.0.1:${proxyPort}`;
          // Only a profile that opts in uses the relay; otherwise the daemon dials the hop from
          // this machine, which is what a profile naming a reachable hop always did.
          const viaRelay = options.proxyViaRelay ?? localProfileViaRelay ?? false;
          extraEnv.HAPPY_PROXY_VIA_RELAY = viaRelay ? '1' : '0';
        } else {
          logger.warn('[DAEMON RUN] Local services proxy is not running; sessions will have no HTTP proxy URL');
        }

        // Local services' machine SSH agent. Set after profile env so a profile cannot redirect
        // sessions to a different agent socket. Everything else follows the user's SSH config.
        if (existsSync(sshAgentSocketPath)) {
          extraEnv.SSH_AUTH_SOCK = sshAgentSocketPath;
        }

        // Minted here rather than in the child, so the session has a name before its process
        // exists. The row can then be listed while it starts instead of appearing only once the
        // webhook arrives — and the child treats a supplied tag exactly like one it minted.
        const sessionTag =
          explicitResumeSessionTag?.trim() ||
          (sessionId ? sessions[sessionId]?.sessionTag : undefined) ||
          randomUUID();
        const shouldPassResumeSessionTag =
          options.agent === undefined ||
          options.agent === 'cursor' ||
          options.agent === 'cursor-acp' ||
          options.agent === 'acp-cursor' ||
          options.agent === 'claude' ||
          options.agent === 'codex' ||
          options.agent === 'gemini' ||
          options.agent === 'agy' ||
          options.agent === 'grok' ||
          options.agent === 'happy-agent';

        // Fail-fast validation: Check that any auth variables present are fully expanded
        // Only validate variables that are actually set (different agents need different auth)
        const potentialAuthVars = ['ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'OPENAI_API_KEY', 'CODEX_HOME', 'AZURE_OPENAI_API_KEY', 'GROK_AUTH_ACCOUNT_ID', 'GROK_AUTH_JSON', 'TOGETHER_API_KEY'];
        const unexpandedAuthVars = potentialAuthVars.filter(varName => {
          const value = extraEnv[varName];
          // Only fail if variable IS SET and contains unexpanded ${VAR} references
          return value && typeof value === 'string' && value.includes('${');
        });

        if (unexpandedAuthVars.length > 0) {
          // Extract the specific missing variable names from unexpanded references
          const missingVarDetails = unexpandedAuthVars.map(authVar => {
            const value = extraEnv[authVar];
            const unresolvedMatch = value?.match(/\$\{([A-Z_][A-Z0-9_]*)(:-[^}]*)?\}/);
            const missingVar = unresolvedMatch ? unresolvedMatch[1] : 'unknown';
            return `${authVar} references \${${missingVar}} which is not defined`;
          });

          const errorMessage = `Authentication will fail - environment variables not found in daemon: ${missingVarDetails.join('; ')}. ` +
            `Ensure these variables are set in the daemon's environment (not just your shell) before starting sessions.`;
          logger.warn(`[DAEMON RUN] ${errorMessage}`);
          return {
            type: 'error',
            errorMessage
          };
        }

        // Check if tmux is available and should be used
        const tmuxAvailable = await isTmuxAvailable();
        let useTmux = tmuxAvailable;

        // Get tmux session name from environment variables (now set by profile system)
        // Empty string means "use current/most recent session" (tmux default behavior)
        let tmuxSessionName: string | undefined = extraEnv.TMUX_SESSION_NAME;

        // If tmux is not available or session name is explicitly undefined, fall back to regular spawning
        // Note: Empty string is valid (means use current/most recent tmux session)
        if (!tmuxAvailable || tmuxSessionName === undefined) {
          useTmux = false;
          if (tmuxSessionName !== undefined) {
            logger.debug(`[DAEMON RUN] tmux session name specified but tmux not available, falling back to regular spawning`);
          }
        }
        // A desktop session only exists inside the user's Aqua session; tmux would start the
        // process in the daemon's domain, so this mode always goes through Happy Sidecar.
        if (options.requiresDesktop && useTmux) {
          logger.debug(`[DAEMON RUN] Desktop-required session bypasses tmux; spawning through Happy Sidecar`);
          useTmux = false;
        }

        // The desired state goes on disk before the process is launched. Everything after this
        // point is an attempt to realize it; if the attempt fails, the spec is taken back, and
        // while it exists the roster reports the session as `Scheduling` rather than as absent.
        const spawnGeneration = options.generation ?? 0;
        const capabilityRequirements = requirementsFromLegacyRequiresDesktop(options.requiresDesktop === true);
        let capabilityActivations: CapabilityActivation[] = activationsForSpawn(
          capabilityRequirements,
          { providerId: DAEMON_PROVIDER_ID, capabilities: [] },
          spawnGeneration,
        );

        /**
         * The facts the App needs to place a row in its list before the session process reports:
         * identity, checkout grouping, and the profile it was started under. Everything else the
         * child will publish in its encrypted metadata.
         */
        // A resumed lineage may predate the canonical tag-keyed key store and only have its
        // plaintext in the legacy `<agent>-session-key*` files. Restore that key rather than
        // minting a new one the server's wrapped key and existing history cannot match.
        const restoringSession =
          options.spawnReason === 'restart'
          || options.replacesSessionId !== undefined
          || sessionId !== undefined
          || explicitResumeSessionTag !== undefined;
        const acceptedAnswer = () => {
          const checkout = detectWorktree(directory);
          const profileId = extraEnv.HAPPY_INITIAL_PROFILE_ID?.trim();
          const dataEncryptionKey = ensureWrappedSessionKey(
            sessionTag,
            restoringSession,
            options.agent ?? 'claude',
          );
          return {
            type: 'accepted' as const,
            ref: sessionTag,
            tag: sessionTag,
            ...(sessionUidOfTag(sessionTag) ? { sessionUid: sessionUidOfTag(sessionTag) } : {}),
            generation: spawnGeneration,
            phase: 'Starting' as const,
            directory,
            agent: options.agent ?? 'claude',
            machineId,
            createdAt: Date.now(),
            homeDir: os.homedir(),
            ...(checkout ? {
              projectPath: checkout.projectPath,
              ...(checkout.branchName ? { branchName: checkout.branchName } : {}),
              isWorktree: checkout.isWorktree,
            } : {}),
            ...(profileId ? { profileId } : {}),
            ...(dataEncryptionKey ? { dataEncryptionKey } : {}),
          };
        };
        expectSpawn({
          tag: sessionTag,
          directory,
          agent: options.agent ?? 'claude',
          generation: spawnGeneration,
          requestedAt: Date.now(),
          reason: options.spawnReason ?? (sessionId ? 'restart' : 'create'),
          ...(options.replacesSessionId ? { replacesSessionId: options.replacesSessionId } : {}),
          requiresDesktop: options.requiresDesktop === true,
        }, restoringSession);
        pendingTag = sessionTag;

        if (useTmux && tmuxSessionName !== undefined) {
          if (sessionScopeMode.enabled) {
            logger.info(`[DAEMON RUN] tmux session requested; it will not be placed in a systemd scope (slice=${sessionScopeMode.slice})`);
          }
          // Try to spawn in tmux session
          const sessionDesc = tmuxSessionName || 'current/most recent session';
          logger.debug(`[DAEMON RUN] Attempting to spawn session in tmux: ${sessionDesc}`);

          const tmux = getTmuxUtilities(tmuxSessionName);

          // Construct command for the CLI
          // Determine agent command - support claude, codex, gemini, cursor, cursor-acp, acp-cursor
          let agent: string;
          if (options.agent === 'gemini') agent = 'gemini';
          else if (options.agent === 'agy') agent = 'acp agy';
          else if (options.agent === 'grok') agent = 'acp grok';
          else if (options.agent === 'codex') agent = 'codex';
          else if (options.agent === 'cursor') agent = 'cursor';
          else if (options.agent === 'cursor-acp' || options.agent === 'acp-cursor') agent = 'acp cursor';
          else if (options.agent === 'happy-agent') agent = 'happy-agent';
          else agent = 'claude';
          const launchSpec = getHappyCliLaunchSpec();
          const tmuxCommandArgs = [
            ...launchSpec.argsPrefix,
            ...agent.split(' '),
            '--happy-starting-mode', 'remote',
            '--started-by', 'daemon',
          ];
          if (shouldPassResumeSessionTag) {
            tmuxCommandArgs.push('--resume-session-tag', sessionTag);
          }
          appendResumeAfterSeqCliArgs(tmuxCommandArgs, options.resumeAfterSeq);
          if (typeof options.resumeAfterSeq === 'number' && options.resumeAfterSeq >= 0) {
            logger.debug(`[DAEMON RUN] Passing --resume-after-seq ${options.resumeAfterSeq} to CLI (tmux)`);
          }
          if (options.agent === 'cursor') {
            tmuxCommandArgs.push(cursorCliMaxModeArg(extraEnv));
          }
          const fullCommand = [launchSpec.executable, ...tmuxCommandArgs]
            .map((part) => JSON.stringify(part))
            .join(' ');

          // Spawn in tmux with environment variables
          // IMPORTANT: Pass complete environment (process.env + extraEnv) because:
          // 1. tmux sessions need daemon's expanded auth variables (e.g., ANTHROPIC_AUTH_TOKEN)
          // 2. Regular spawn uses env: { ...process.env, ...extraEnv }
          // 3. tmux needs explicit environment via -e flags to ensure all variables are available
          const windowName = `happy-${Date.now()}-${agent.replace(/\s+/g, '-')}`;
          const hasGuiProfileEnvForTmux =
            !!options.environmentVariables && Object.keys(options.environmentVariables).length > 0;
          const tmuxBaseEnv = hasGuiProfileEnvForTmux
            ? stripProfileManagedEnv(process.env)
            : Object.fromEntries(
              Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
            );
          const tmuxEnv: Record<string, string> = { ...tmuxBaseEnv, ...extraEnv };

          const tmuxResult = await tmux.spawnInTmux([fullCommand], {
            sessionName: tmuxSessionName,
            windowName: windowName,
            cwd: directory
          }, tmuxEnv);  // Pass complete environment for tmux session

          if (tmuxResult.success) {
            logger.debug(`[DAEMON RUN] Successfully spawned in tmux session: ${tmuxResult.sessionId}, PID: ${tmuxResult.pid}`);

            // Validate we got a PID from tmux
            if (!tmuxResult.pid) {
              throw new Error('Tmux window created but no PID returned');
            }

            // Create a tracked session for tmux windows - now we have the real PID!
            const trackedSession: TrackedSession = {
              startedBy: 'daemon',
              pid: tmuxResult.pid, // Real PID from tmux -P flag
              tmuxSessionId: tmuxResult.sessionId,
              directoryCreated,
              directory,
              sessionTag,
              agent: options.agent ?? 'cursor',
              generation: spawnGeneration,
              capabilityActivations,
              message: directoryCreated
                ? `The path '${directory}' did not exist. We created a new folder and spawned a new session in tmux session '${tmuxSessionName}'. Use 'tmux attach -t ${tmuxSessionName}' to view the session.`
                : `Spawned new session in tmux session '${tmuxSessionName}'. Use 'tmux attach -t ${tmuxSessionName}' to view the session.`
            };

            // Add to tracking map so webhook can find it later
            pidToTrackedSession.set(tmuxResult.pid, trackedSession);

            // Wait for webhook to populate session with happySessionId (exact same as regular flow)
            logger.debug(`[DAEMON RUN] Waiting for session webhook for PID ${tmuxResult.pid} (tmux)`);

            return new Promise((resolve) => {
              // Set timeout for webhook (same as regular flow)
              const timeout = setTimeout(() => {
                pidToAwaiter.delete(tmuxResult.pid!);
                logger.debug(`[DAEMON RUN] Session webhook timeout for PID ${tmuxResult.pid} (tmux)`);
                // Nothing registered, so the desired state was not realized.
                forgetPendingSpawn(sessionTag);
                resolve({
                  type: 'error',
                  errorMessage: `Session webhook timeout for PID ${tmuxResult.pid} (tmux)`
                });
              }, SESSION_WEBHOOK_TIMEOUT_MS);

              // Register awaiter for tmux session (exact same as regular flow)
              pidToAwaiter.set(tmuxResult.pid!, (completedSession) => {
                clearTimeout(timeout);
                logger.debug(`[DAEMON RUN] Session ${completedSession.happySessionId} fully spawned with webhook (tmux)`);
                resolve({
                  type: 'success',
                  sessionId: completedSession.happySessionId!,
                  tag: sessionTag,
                  generation: completedSession.generation ?? spawnGeneration,
                });
              });

              if (options.expectAccepted) {
                // The process exists; registration is now a fact this machine will record, not
                // something the caller has to wait through. The timeout above still runs, so a
                // session that never registers loses its spec either way.
                resolve(acceptedAnswer());
              }
            });
          } else {
            logger.debug(`[DAEMON RUN] Failed to spawn in tmux: ${tmuxResult.error}, falling back to regular spawning`);
            useTmux = false;
          }
        }

        // Regular process spawning (fallback or if tmux not available)
        if (!useTmux) {
          logger.debug(`[DAEMON RUN] Using regular process spawning`);

          // Construct arguments for the CLI - support claude, codex, gemini, cursor, cursor-acp, acp-cursor
          let agentArgs: string[];
          switch (options.agent) {
            case 'claude':
            case undefined:
              agentArgs = ['claude'];
              break;
            case 'codex':
              agentArgs = ['codex'];
              break;
            case 'cursor':
              agentArgs = ['cursor'];
              break;
            case 'gemini':
              agentArgs = ['gemini'];
              break;
            case 'agy':
              agentArgs = ['acp', 'agy'];
              break;
            case 'grok':
              agentArgs = ['acp', 'grok'];
              break;
            case 'cursor-acp':
            case 'acp-cursor':
              agentArgs = ['acp', 'cursor'];
              break;
            case 'happy-agent':
              agentArgs = ['happy-agent'];
              break;
            default:
              forgetPendingSpawn(sessionTag);
              return {
                type: 'error',
                errorMessage: `Unsupported agent type: '${options.agent}'. Please update your CLI to the latest version.`
              };
          }
          const args = [
            ...agentArgs,
            '--happy-starting-mode', 'remote',
            '--started-by', 'daemon'
          ];
          if (shouldPassResumeSessionTag) {
            args.push('--resume-session-tag', sessionTag);
          }
          appendResumeAfterSeqCliArgs(args, options.resumeAfterSeq);
          if (typeof options.resumeAfterSeq === 'number' && options.resumeAfterSeq >= 0) {
            logger.debug(`[DAEMON RUN] Passing --resume-after-seq ${options.resumeAfterSeq} to CLI`);
          }
          // Per-session sandbox override — base64-encoded JSON for CLI arg safety.
          // Parse through schema first so the child gets a complete config with defaults.
          if (options.sandboxConfig) {
            const parsedSandbox = SandboxConfigSchema.parse(options.sandboxConfig);
            const sandboxB64 = Buffer.from(JSON.stringify(parsedSandbox)).toString('base64');
            args.push('--sandbox-config', sandboxB64);
            logger.debug(`[DAEMON RUN] Passing --sandbox-config to CLI (sessionIsolation: ${parsedSandbox.sessionIsolation})`);
          }
          if (options.agent === 'cursor') {
            args.push(cursorCliMaxModeArg(extraEnv));
          }

          const hasGuiProfileEnv =
            !!options.environmentVariables && Object.keys(options.environmentVariables).length > 0;
          const spawnEnv = hasGuiProfileEnv
            ? { ...stripProfileManagedEnv(process.env), ...extraEnv }
            : { ...process.env, ...extraEnv };

          // Sandbox is now handled at the SDK level (claudeRemote.ts passes
          // sandbox settings to query()). The daemon just passes --sandbox-config
          // for metadata purposes; no more sandbox-exec wrapping needed here.
          //
          // In scope mode the session starts inside its own transient systemd unit, so its memory
          // (and anything it spawns) is accounted to that unit rather than to the daemon's. The
          // PID is unchanged either way: systemd-run execs the command in place.
          let happyProcess: ReturnType<typeof spawnHappyCLI> | null = null;
          let scopeUnit: string | undefined;
          let sessionOutputPath: string | undefined;
          /**
           * A session that needs the desktop is started by Happy Sidecar, inside the user's Aqua
           * session — the only place the login keychain exists. The daemon still owns the session:
           * it records the pid the sidecar reports and the webhook that follows registers it like
           * any other. There is no ChildProcess in that case, so nothing here may assume one.
           */
          let sidecarPid: number | undefined;
          if (options.requiresDesktop) {
            const capabilityError = capabilityErrorFor(capabilityRequirements, capabilityRegistry.snapshot());
            if (capabilityError || !sidecarHub) {
              forgetPendingSpawn(sessionTag);
              const error: CapabilityError = capabilityError ?? {
                code: 'capability_unavailable',
                capability: GUI_CAPABILITY_ID,
                reason: 'provider_lost',
                message: 'This session needs a desktop session (the login keychain), but no user is logged in on this machine or the sidecar is not running.',
                retryable: true,
                action: 'login',
              };
              return {
                type: 'error',
                errorMessage: error.message,
                capabilityError: error,
              };
            }
            const spec = getHappyCliLaunchSpec();
            const requestId = `spawn-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
            // The sidecar merges its own desktop environment with this delta. The session needs
            // the profile/auth variables and daemon markers exactly as a daemon-domain child
            // would, not only the SSH agent socket.
            const sidecarEnv = Object.fromEntries(
              Object.entries(extraEnv).filter((entry): entry is [string, string] => typeof entry[1] === 'string')
            );
            const spawned = await sidecarHub.requestSpawn({
              requestId,
              sessionId: sessionId ?? directory,
              cwd: directory,
              argv: [spec.executable, ...spec.argsPrefix, ...args],
              ...(Object.keys(sidecarEnv).length > 0 ? { env: sidecarEnv } : {}),
            });
            if ('error' in spawned) {
              forgetPendingSpawn(sessionTag);
              return {
                type: 'error',
                errorMessage: spawned.error,
                capabilityError: {
                  code: 'capability_unavailable',
                  capability: GUI_CAPABILITY_ID,
                  reason: 'provider_lost',
                  message: spawned.error,
                  retryable: true,
                  action: 'retry',
                },
              };
            }
            sidecarPid = spawned.pid;
            const sidecarProvider = capabilityRegistry.provider(guiProviderId(localUid))
              ?? sidecarHub.providerRegistration;
            capabilityActivations = activationsForSpawn(
              capabilityRequirements,
              sidecarProvider,
              spawnGeneration,
            );
            logger.debug(`[DAEMON RUN] Spawned session through Happy Sidecar with PID ${sidecarPid}`);
          } else {
            // Never attach session stdout/stderr to daemon-owned pipes: daemon shutdown must not
            // close a file descriptor the session still writes to. A per-session log file keeps
            // diagnostics while the session owns its inherited descriptor independently.
            const outputLog = openSessionOutputLog(sessionTag);
            sessionOutputPath = outputLog?.path;
            const stdio = outputLog
              ? ['ignore', outputLog.fd, outputLog.fd] as const
              : ['ignore', 'ignore', 'ignore'] as const;
            try {
              if (sessionScopeMode.enabled) {
                scopeUnit = buildSessionScopeUnitName(sessionId ?? directory);
                logger.info(`[DAEMON RUN] Spawning session in systemd scope ${scopeUnit} (slice=${sessionScopeMode.slice})`);
                happyProcess = spawnHappyCLIInSessionScope(args, {
                  cwd: directory,
                  env: spawnEnv,
                  unitName: scopeUnit,
                  slice: sessionScopeMode.slice,
                  stdio: [...stdio],
                });
              } else {
                happyProcess = spawnHappyCLI(args, {
                  cwd: directory,
                  detached: true,  // Sessions stay alive when daemon stops
                  stdio: [...stdio],
                  env: spawnEnv,
                });
              }
            } finally {
              if (outputLog) {
                try { closeSync(outputLog.fd); } catch { /* child keeps its dup */ }
              }
            }
            if (sessionOutputPath) {
              logger.debug(`[DAEMON RUN] Session output log: ${sessionOutputPath}`);
            }
          }

          const spawnDiagnostics = (): string => sessionOutputPath ? readLogTail(sessionOutputPath).trim() : '';
          let settleSpawn: ((result: SpawnSessionResult) => void) | null = null;

          const spawnedPid = sidecarPid ?? happyProcess?.pid;
          if (!spawnedPid) {
            logger.debug('[DAEMON RUN] Failed to spawn process - no PID returned');
            forgetPendingSpawn(sessionTag);
            return {
              type: 'error',
              errorMessage: 'Failed to spawn Happy process - no PID returned'
            };
          }

          logger.debug(`[DAEMON RUN] Spawned process with PID ${spawnedPid}`);

          const trackedSession: TrackedSession = {
            startedBy: 'daemon',
            pid: spawnedPid,
            // Explicit for every spawn so moving out of the desktop can clear a stale true.
            requiresDesktop: options.requiresDesktop === true,
            capabilityActivations,
            ...(happyProcess ? { childProcess: happyProcess } : {}),
            directoryCreated,
            directory,
            sessionTag,
            agent: options.agent ?? 'cursor',
            scopeUnit,
            spawnTime: Date.now(),
            generation: spawnGeneration,
            message: directoryCreated ? `The path '${directory}' did not exist. We created a new folder and spawned a new session there.` : undefined
          };

          pidToTrackedSession.set(spawnedPid, trackedSession);

          if (scopeUnit) {
            // Not a precondition — just proof that the session really left the daemon's cgroup.
            // A mismatch is logged and nothing else: killing a session over a noisy check would be
            // worse than the coupling this exists to remove.
            void (async () => {
              const deadline = Date.now() + 2000;
              while (Date.now() < deadline) {
                if (scopeUnitFromProcCgroup(spawnedPid) === scopeUnit) return;
                await delay(100);
              }
              logger.warn(`[DAEMON RUN] ${scopeUnit}: session PID ${spawnedPid} was not found in that scope after 2s`);
            })();
          }

          happyProcess?.on('exit', (code, signal) => {
            if (!happyProcess) return;
            const s = pidToTrackedSession.get(spawnedPid);
            const sessionId = s?.happySessionId ?? 'unknown';
            const duration = s?.spawnTime ? Math.round((Date.now() - s.spawnTime) / 1000) : null;
            logger.debug(`[DAEMON RUN] Child PID ${spawnedPid} (session ${sessionId}) exited: code=${code} signal=${signal}${duration !== null ? ` after ${duration}s` : ''}`);
            if (spawnedPid) {
              onChildExited(spawnedPid, code, signal);
            }
            // The process is gone, so no webhook is coming; release the spawn wait now instead of
            // leaving the caller on the full timeout.
            settleSpawn?.({
              type: 'error',
              errorMessage: `Session process exited before it reported itself (code=${code} signal=${signal})${spawnDiagnostics() ? `: ${spawnDiagnostics().slice(-1000)}` : ''}`,
            });
          });

          happyProcess?.on('error', (error) => {
            if (!happyProcess) return;
            logger.debug(`[DAEMON RUN] Child process error:`, error);
            if (spawnedPid) {
              const session = pidToTrackedSession.get(spawnedPid);
              if (session && !session.exitReason) {
                session.exitReason = `spawn error: ${error.message}`;
                session.exitTime = Date.now();
              }
              onChildExited(spawnedPid, 1, null);
            }
            settleSpawn?.({ type: 'error', errorMessage: `Failed to start session process: ${error.message}${spawnDiagnostics() ? `: ${spawnDiagnostics().slice(-1000)}` : ''}` });
          });

          // Wait for webhook to populate session with happySessionId
          logger.debug(`[DAEMON RUN] Waiting for session webhook for PID ${spawnedPid}`);

          return new Promise<SpawnSessionResult>((resolve) => {
            let settled = false;
            let timeout: ReturnType<typeof setTimeout> | undefined;
            const settle = (result: SpawnSessionResult) => {
              if (settled) return;
              settled = true;
              if (timeout) clearTimeout(timeout);
              if (spawnedPid) pidToAwaiter.delete(spawnedPid);
              resolve(result);
            };

            // Set timeout for webhook
            timeout = setTimeout(() => {
              logger.debug(`[DAEMON RUN] Session webhook timeout for PID ${spawnedPid}`);
              // Nothing registered, so the desired state was not realized. The exit path below
              // does the same; whichever observes the failure first takes the spec back.
              forgetPendingSpawn(sessionTag);
              settle({
                type: 'error',
                errorMessage: `Session webhook timeout for PID ${spawnedPid}`
              });
            }, SESSION_WEBHOOK_TIMEOUT_MS);

            // Let the exit/error handlers end this wait early.
            settleSpawn = settle;

            // Register awaiter
            pidToAwaiter.set(spawnedPid!, (completedSession) => {
              logger.debug(`[DAEMON RUN] Session ${completedSession.happySessionId} fully spawned with webhook`);
              settle({
                type: 'success',
                sessionId: completedSession.happySessionId!,
                tag: sessionTag,
                generation: completedSession.generation ?? spawnGeneration,
              });
            });

            if (options.expectAccepted) {
              // A process exists, which is all "accepted" promises. Registration still runs its
              // course above; the timeout and exit handler remain armed to take the spec back if
              // it never does.
              resolve(acceptedAnswer());
            }
          });
        }

        // This should never be reached, but TypeScript requires a return statement
        if (pendingTag) forgetPendingSpawn(pendingTag);
        return {
          type: 'error',
          errorMessage: 'Unexpected error in session spawning'
        };
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        logger.debug('[DAEMON RUN] Failed to spawn session:', error);
        if (pendingTag) forgetPendingSpawn(pendingTag);
        return {
          type: 'error',
          errorMessage: `Failed to spawn session: ${errorMessage}`
        };
      }
    };

    /**
     * The one named request is answered once, whichever channel it arrives on.
     *
     * The App mints an id per create and repeats it on its fallback: a LAN answer lost after the
     * process started must not become a second process when the server carries the same ask.
     */
    const spawnRequests = createSpawnRequestCache();
    const spawnSession = (options: SpawnSessionOptions): Promise<SpawnSessionResult> =>
      spawnRequests.run(options.spawnRequestId, () => spawnSessionOnce(options));

    // Stop a session by sessionId or PID fallback.
    // Keep the session tracked until the real exit path runs so it can still
    // move into stoppedSessions / recentlyExited and remain restartable.
    const stopSession = (sessionId: string): boolean => {
      logger.debug(`[DAEMON RUN] Attempting to stop session ${sessionId}`);

      // The caller may address a local-first row by the uid it shows, while the tracked process
      // carries its server id. Resolve before looking at the PID index.
      const resolved = resolveSession(sessionId);
      const active = resolved.tracked
        ?? (sessionId.startsWith('PID-')
          ? (() => {
              const pid = parseInt(sessionId.replace('PID-', ''), 10);
              const session = pidToTrackedSession.get(pid);
              return session ? { pid, session } : undefined;
            })()
          : undefined);
      if (active) {
        const { pid, session } = active;
        signalSession({ pid, scopeUnit: session.scopeUnit }, 'SIGTERM');
        logger.debug(`[DAEMON RUN] Sent SIGTERM to session ${sessionId} (PID ${pid}${session.scopeUnit ? `, scope ${session.scopeUnit}` : ''})`);
        persistSessionTagBeforeRemove(session);
        logger.debug(`[DAEMON RUN] Stop requested for session ${sessionId}; keeping it tracked until exit is observed`);
        return true;
      }

      logger.debug(`[DAEMON RUN] Session ${sessionId} not found`);
      return false;
    };

    // Stop by PID only (no mapping required) – e.g. happy daemon stop-session --pid 88206.
    // Keep tracked sessions in memory until exit is observed so restart-session can still
    // find them if the process is only being stopped, not archived.
    const stopSessionByPid = (pid: number): boolean => {
      logger.debug(`[DAEMON RUN] Stop by PID: ${pid}`);
      const session = pidToTrackedSession.get(pid);
      if (session) persistSessionTagBeforeRemove(session);
      if (session?.scopeUnit) {
        signalSession({ pid, scopeUnit: session.scopeUnit }, 'SIGTERM');
        logger.debug(`[DAEMON RUN] Sent SIGTERM to ${session.scopeUnit}; waiting for exit before removing from tracking`);
        return true;
      }
      try {
        process.kill(pid, 'SIGTERM');
        logger.debug(`[DAEMON RUN] Sent SIGTERM to PID ${pid}; waiting for exit before removing from tracking`);
        return true;
      } catch (err: unknown) {
        const code = err && typeof err === 'object' && 'code' in err ? (err as NodeJS.ErrnoException).code : undefined;
        if (code === 'ESRCH') {
          // Process does not exist – synthesize the exit path so the daemon
          // still records a stopped/recently-exited tombstone if this PID was tracked.
          onChildExited(pid, null, 'SIGTERM');
          logger.debug(`[DAEMON RUN] PID ${pid} already gone (ESRCH)`);
          return true;
        }
        logger.debug(`[DAEMON RUN] Failed to kill PID ${pid}:`, err);
        return false;
      }
    };

    // Handle child process exit

    /**
     * Delete a session: remove it from this machine's list and from the server.
     *
     * The tombstone is written for *every* id, including one this machine has no row for. An
     * unknown id is not a failure: the App is asking for a deletion, the server addresses sessions
     * by id, and the replay can carry the delete without this machine ever having held the row.
     * Refusing here is what made the App's delete look applied while the server kept serving the
     * session.
     */
    const deleteSession = (sessionId: string): SessionLifecycleResult => {
      const resolved = resolveSession(sessionId);
      const tracked = resolved.tracked?.session ?? resolved.stopped?.session;
      const stored = resolved.stored?.session;
      const known = tracked !== undefined || stored !== undefined;
      const tag = resolved.tag;
      // The server knows the session by its own id; the App may have addressed this machine by
      // the uid it holds. Record the deletion under the id the server can act on, and let the
      // uid/tag carry the lineage.
      const deletionId = resolved.serverSessionId ?? stored?.sessionId ?? sessionId;
      // A deletion is about the session, not just its row: a process left behind is an orphan no
      // reader can reach.
      const stopped = stopSession(sessionId);
      // Desired state is now absent, so any spawn spec for the session goes before the tombstone
      // is written — a spec that outlived it would put a Scheduling row back for a session the
      // user just deleted.
      forgetPendingSpawnsFor(sessionId, tag);
      if (deletionId !== sessionId) forgetPendingSpawnsFor(deletionId, tag);
      // Written first: a deletion is a fact every reader has to be able to replay, and the
      // tracking below is what stops being able to tell them.
      const generation = commitDeletion(deletionId, tag);
      // The creation record is a replay of a session the person just removed. Leaving it would
      // let the registrar resurrect the row on the server after the delete.
      if (tag) removeSessionCreateRecord(tag);
      let removed = false;
      for (const [key, session] of stoppedSessions) {
        if (key === sessionId
          || key === deletionId
          || session.happySessionId === sessionId
          || session.wireId === sessionId
          || session.sessionUid === sessionId
          || (tag !== undefined && session.sessionTag === tag)) {
          stoppedSessions.delete(key);
          removed = true;
        }
      }
      if (removed) {
        logger.debug(`[DAEMON RUN] Deleted stopped session ${sessionId}`);
      }
      // Also handle the edge case where it's still in active tracking (e.g. delete while running)
      for (const [pid, session] of activeSessionsBySessionId(sessionId)) {
        pidToTrackedSession.delete(pid);
        logger.debug(`[DAEMON RUN] Deleted active session ${sessionId} (PID ${pid})`);
        removed = true;
      }
      announceLifecycle();
      persistNow();
      return {
        applied: true,
        known,
        stopped,
        ...(tag ? { tag } : {}),
        ...(generation !== undefined ? { generation } : {}),
      };
    };

    /**
     * Archive a session: stop its process and record that this machine wants it put away.
     *
     * An archive is a want with no effect of its own — the row, the server record and the local
     * history all stay — so the line it writes is a `created` spec, not a `deleted` tombstone. The
     * spec goes first: a process stopped without the want recorded would look like an ordinary
     * exit, and neither this daemon after a restart nor the App would know it was meant to stay
     * away. A later `running` want is what brings it back.
     */
    const archiveSession = (sessionId: string): SessionLifecycleResult => {
      const resolved = resolveSession(sessionId);
      const tracked = resolved.tracked?.session ?? resolved.stopped?.session;
      const stored = resolved.stored?.session;
      const known = tracked !== undefined || stored !== undefined;
      const archiveId = resolved.serverSessionId ?? stored?.sessionId ?? sessionId;
      const current = specFor(archiveId, resolved.tag) ?? specFor(sessionId, resolved.tag);
      const tag = resolved.tag ?? current?.tag;
      if (tag === undefined) {
        // A `created` line names the session by its tag. A row this machine never knew cannot be
        // archived, and inventing a tag would make a second lineage.
        return {
          applied: false,
          known,
          reason: 'the machine has no lineage for this session',
        };
      }
      // A scheduled spawn would put a Scheduling row back for a session meant to stay away.
      forgetPendingSpawnsFor(sessionId, tag);
      if (archiveId !== sessionId) forgetPendingSpawnsFor(archiveId, tag);
      let generation: number | undefined;
      if (current?.lifecycle !== 'archived') {
        generation = Math.max(current?.generation ?? 0, stored?.generation ?? 0) + 1;
        const uid = sessionUidOfTag(tag);
        const requiresDesktop = firstDefinedBoolean(
          current?.requiresDesktop,
          stored?.requiresDesktop,
          tracked?.requiresDesktop,
        );
        lifecycleLog.record({
          op: 'created',
          tag,
          sessionId: archiveId,
          ...(uid !== undefined ? { sessionUid: uid } : {}),
          lifecycle: 'archived',
          generation,
          ...(requiresDesktop !== undefined ? { requiresDesktop } : {}),
        });
      }
      // The want is on disk; now make the facts match it. Only the process is stopped — the row
      // stays tracked, which is what lets a later running want resume it. The creation record is
      // not a fact to keep: an archived session must not be registered by a later registrar
      // tick, and a running want writes a fresh one when it starts.
      removeSessionCreateRecord(tag);
      const stopped = stopSession(sessionId);
      // Archived means this machine no longer runs the session; the daemon should stop speaking
      // for its state too. The mirror stays for LAN readers, and a later running want starts a
      // fresh sink when the process reports again.
      stopSessionStateSink(tag);
      if (!tracked) {
        // No live process will report its own exit; put the archived lifecycle on the server so
        // clients that only see server metadata agree with the machine's lifecycle log.
        const wireId = stopped ? (resolved.stopped?.session.wireId ?? resolved.stopped?.session.sessionUid) : undefined;
        const mirror = (wireId ? lanSessionState.get(wireId)?.metadata : undefined)
          ?? lanSessionState.get(archiveId)?.metadata;
        expectedStatusReconciler.markArchived({
          sessionId: archiveId,
          tag,
          exitAt: Date.now(),
          ...(mirror ? { mirror } : {}),
        });
      }
      announceLifecycle();
      persistNow();
      return {
        applied: true,
        known,
        stopped,
        tag,
        ...(generation !== undefined ? { generation } : {}),
      };
    };

    /**
     * What this machine has started and archived, in order, on disk.
     *
     * Written when the fact happens rather than derived from the tracking maps, because those are
     * snapshots: they say what exists *now*, which is a different kind of statement from "this was
     * created at this point in the sequence". Everything outside this process replays this.
     */
    const lifecycleLog = new LifecycleLog(join(configuration.happyHomeDir, 'daemon-lifecycle.jsonl'));

    /**
     * The folded specs, rebuilt when the log moves.
     *
     * The roster asks for a spec per row, and both the LAN listing and the relay's directory ask
     * for the whole roster on a timer; folding the file each time would turn a read that is cheap
     * into a disk read per row. Every writer announces, so that is where the cache is dropped.
     */
    let foldedSpecs: Map<string, LifecycleSpec> | undefined;
    const specsOf = (): Map<string, LifecycleSpec> => {
      foldedSpecs ??= foldLifecycleSpecs(lifecycleLog.read());
      return foldedSpecs;
    };
    /** The newest want for a row this machine has, by tag first and id second. */
    const specFor = (sessionId: string | undefined, tag: string | undefined): LifecycleSpec | undefined => {
      const folded = specsOf();
      const byTag = tag === undefined ? undefined : folded.get(tag);
      if (byTag !== undefined) {
        return byTag;
      }
      return sessionId === undefined ? undefined : folded.get(sessionId);
    };

    // A persisted mirror is enough to start a sink for a session whose process is gone, but not
    // for one this machine put away: the archive is the newer want, and its state no longer moves.
    for (const mirror of persistedMirrors.values()) {
      // Mirrors written before ownership was recorded are ambiguous — an earlier daemon wrote one
      // for every session whose metadata carried a uid. Those must not start a sink beside a live
      // real client; only a mirror that says `localFirst: true` is evidence of a local-first
      // lineage whose process is gone.
      if (mirror.localFirst !== true) continue;
      if (specFor(undefined, mirror.tag)?.lifecycle === 'archived') continue;
      const record = loadSessionCreateRecord(mirror.tag);
      if (record?.serverSessionId) {
        startSessionStateSink(mirror.tag, record.serverSessionId, mirror);
      }
    }

    /**
     * Tells whoever is reading on a live socket that the log has moved.
     *
     * A hint, not the entry: the reader asks for what it missed, with its own cursor. That is what
     * keeps this cheap and keeps the replay per-reader — and it is the alternative to a reader
     * polling a log that changes a handful of times a day.
     */
    /**
     * How far the *server* channel has been replayed to, on disk.
     *
     * A file of its own rather than a field in the daemon's state, because the two are written at
     * very different rates and one of them is a snapshot. Losing this cursor costs one repeated
     * `DELETE`, which is idempotent, so no atomicity dance is needed to keep it.
     */
    const serverReplayCursorFile = join(configuration.happyHomeDir, 'daemon-lifecycle-server-cursor');
    const readServerCursor = (): number => {
      try {
        const raw = readFileSync(serverReplayCursorFile, 'utf-8').trim();
        const parsed = Number.parseInt(raw, 10);
        return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
      } catch {
        return 0;
      }
    };

    /** One replay at a time: two walks over the same entries would send the same DELETE twice. */
    let replayingLifecycle = false;
    /**
     * A fact arrived while a walk was in flight.
     *
     * The walk reads the log once at its start; an append after that read is not in the entries it
     * is carrying, so the walk can finish "at the end" while the log has already moved. This is how
     * that fact gets its own walk instead of waiting for the heartbeat.
     */
    let lifecycleReplayRequested = false;
    /** One pending retry, so a burst of lifecycle events does not become a burst of walks. */
    let lifecycleReplayTimer: ReturnType<typeof setTimeout> | null = null;
    /** Walks that made no progress in a row. Any progress resets it. */
    let lifecycleReplayFailures = 0;
    /**
     * The wait before each retry, before the cap.
     *
     * The first is short because a failed deletion is a user's action and the usual cause is a
     * blip; the tail keeps a machine that cannot reach the server from asking more often than
     * every half hour. The heartbeat still calls the walk, so a timer lost to suspension is not a
     * channel that never tries again.
     */
    const LIFECYCLE_REPLAY_DELAYS_MS = [2_000, 5_000, 15_000, 60_000, 5 * 60_000, 15 * 60_000, 30 * 60_000];

    const scheduleLifecycleReplay = (delayMs: number): void => {
      if (lifecycleReplayTimer) {
        clearTimeout(lifecycleReplayTimer);
      }
      // Spread the machines that are retrying the same server rather than letting them pulse in
      // step. The delay itself is the useful part; the jitter only keeps them out of lockstep.
      const wait = Math.round(delayMs * (0.8 + Math.random() * 0.4));
      lifecycleReplayTimer = setTimeout(() => {
        lifecycleReplayTimer = null;
        void replayLifecycleToServer();
      }, wait);
      lifecycleReplayTimer.unref?.();
    };

    /**
     * Tells the server about the endings in this machine's log.
     *
     * The server is the slow channel — on a machine whose connection takes a minute to come up,
     * doing this inline would mean a deletion that lands only when the network cooperates — so it
     * has a cursor of its own and this walks whatever is past it, whenever what is past it changes.
     *
     * A walk that lands nothing is retried on its own ladder, not left to the next lifecycle event.
     * The cursor is the only thing that moves a deletion forward, and nothing in the machine's log
     * changes when the network does.
     */
    const replayLifecycleToServer = async (): Promise<void> => {
      if (replayingLifecycle) {
        lifecycleReplayRequested = true;
        return;
      }
      replayingLifecycle = true;
      lifecycleReplayRequested = false;
      let from = 0;
      let to = 0;
      let revision = 0;
      let readOk = false;
      try {
        from = readServerCursor();
        const entries = lifecycleLog.read();
        revision = entries.length === 0 ? 0 : entries[entries.length - 1].rev;
        readOk = true;
        to = await replayToServer(entries, from, {
          // Where this machine says it can be reached. The server stores the blob without decoding
          // it, and a client reads it while it is here — a projection of the log entry, not the
          // record, which is why a write that does not land simply leaves the cursor where it is.
          publishReachable: async (endpoints, at) => {
            if (!apiMachineRef) {
              return false;
            }
            try {
              return await apiMachineRef.tryUpdateDaemonState((state) => ({
                ...state,
                status: state?.status ?? 'running',
                p2p: { v: ENDPOINT_PROTOCOL_VERSION, endpoints, at },
              }));
            } catch (error) {
              logger.debug('[DAEMON RUN] Lifecycle replay: reachable projection failed', { error: String(error) });
              return false;
            }
          },
          remove: async (sessionId) => {
            try {
              const response = await fetch(`${configuration.serverUrl}/v1/sessions/${encodeURIComponent(sessionId)}`, {
                method: 'DELETE',
                headers: { authorization: `Bearer ${credentials.token}` },
                signal: AbortSignal.timeout(15_000),
              });
              // Already gone counts as removed: the server answering 404 is the outcome this was
              // asking for, and retrying it forever would be a cursor that never moves.
              return response.ok || response.status === 404;
            } catch (error) {
              logger.debug(`[DAEMON RUN] Lifecycle replay: delete ${sessionId} failed`, { error: String(error) });
              return false;
            }
          },
          advance: (revision) => {
            try {
              writeFileSync(serverReplayCursorFile, String(revision), 'utf-8');
            } catch (error) {
              logger.debug('[DAEMON RUN] Lifecycle replay: could not record the cursor', { error: String(error) });
            }
          },
        });
        if (to !== from) {
          logger.debug(`[DAEMON RUN] Lifecycle replay to server: rev ${from} → ${to}`);
        }
      } catch (error) {
        // A walk that throws landed nothing past `from`; treated like any other refusal instead of
        // escaping as an unhandled rejection from `announceLifecycle`'s fire-and-forget call.
        logger.debug('[DAEMON RUN] Lifecycle replay: walk failed', { error: String(error) });
      } finally {
        replayingLifecycle = false;
      }

      const requestedAgain = lifecycleReplayRequested;
      lifecycleReplayRequested = false;

      if (!readOk) {
        const delay = LIFECYCLE_REPLAY_DELAYS_MS[Math.min(lifecycleReplayFailures, LIFECYCLE_REPLAY_DELAYS_MS.length - 1)];
        lifecycleReplayFailures += 1;
        logger.debug(`[DAEMON RUN] Lifecycle replay: log or cursor unreadable; retry ${lifecycleReplayFailures} in ~${delay}ms`);
        scheduleLifecycleReplay(delay);
        return;
      }
      if (to >= revision) {
        lifecycleReplayFailures = 0;
        if (requestedAgain) {
          // The log moved after this walk read it. One more pass picks that fact up now rather
          // than waiting for the heartbeat.
          scheduleLifecycleReplay(0);
          return;
        }
        // Nothing is waiting. Any timer was armed for a state that no longer exists.
        if (lifecycleReplayTimer) {
          clearTimeout(lifecycleReplayTimer);
          lifecycleReplayTimer = null;
        }
        return;
      }
      if (to > from) {
        // The walk landed something and stopped at the next refusal. The ladder is for a channel
        // that is not moving at all; this one is, so try again soon.
        lifecycleReplayFailures = 0;
        scheduleLifecycleReplay(LIFECYCLE_REPLAY_DELAYS_MS[0]);
        return;
      }
      const delay = LIFECYCLE_REPLAY_DELAYS_MS[Math.min(lifecycleReplayFailures, LIFECYCLE_REPLAY_DELAYS_MS.length - 1)];
      lifecycleReplayFailures += 1;
      logger.debug(`[DAEMON RUN] Lifecycle replay: rev ${to}/${revision} still pending; retry ${lifecycleReplayFailures} in ~${delay}ms`);
      scheduleLifecycleReplay(delay);
    };

/** Nonces already spent, so a lifted signature cannot be used a second time. */
    const accountProofNonces = new Map<string, number>();

    /**
     * Installed by the reconciler below.
     *
     * The log moving is the one event that can create an outstanding want, and it is also the
     * moment a new generation makes a blocked verdict obsolete — so the sweep is triggered here
     * rather than by a poll that would spend most of its ticks finding nothing.
     */
    let requestLifecycleReconcile: (() => void) | null = null;

    const announceLifecycle = (): void => {
      // The folded view is stale the moment the log grows.
      foldedSpecs = undefined;
      // A want that no process has realized is this daemon's to act on, not only to announce.
      requestLifecycleReconcile?.();
      // The readers on a socket, and the server — which is one of them, just slower.
      void replayLifecycleToServer();
      // The relay is a reader too, but not one that asks: it answers for this machine, so it is
      // told. Its own tick would catch up within seconds; this is what makes it immediate.
      relayClient?.publishDirectory();
      lanServer?.broadcast('update', {
        id: `lan-${++lanEventCounter}`,
        seq: 0,
        body: { t: 'lifecycle', revision: lifecycleLog.revision() },
        createdAt: Date.now(),
      });
    };

    /**
     * Sessions this daemon is in the middle of restarting, by session id, and when it started.
     *
     * A restart is invisible from outside: the session stops reporting, which is what an ended
     * session looks like too. This daemon is the only party that knows the difference, so it says
     * so — as a change to *that session's* state, pushed the same way every other session state
     * change is, so a reader applies it where it already keeps the session's state and needs to
     * know nothing new.
     *
     * This map is the daemon's own working state, not a store anybody reads: what readers see is
     * the push, the summary it lists the session in, and the snapshot a reader gets on connect.
     */
    const restartingStartedAt = new Map<string, number>();

    /**
     * When each session's last restart finished, successful or not.
     *
     * A repeat ask shortly after is the same restart come back, not a new one: the asker's first
     * answer can be lost on a flapping route, and its next channel then asks again — which used
     * to terminate the process the first restart had just started. The window below is how long a
     * finished restart keeps answering repeats on its own.
     */
    const lastRestartFinishedAt = new Map<string, number>();

    /**
     * What this daemon has done about each want that the facts do not reflect yet.
     *
     * In memory, not on disk: it is the retry budget of an attempt, not a fact about a session.
     * A daemon restart starts the ladder again, which is the honest reading of a fresh process.
     */
    const reconcileProgress = new Map<string, ReconcileProgress>();
    let reconcileTimer: ReturnType<typeof setTimeout> | null = null;
    let reconcileTimerDueAt = Number.POSITIVE_INFINITY;
    let reconcileRunning = false;
    /** A trigger that arrived during a sweep, which must run again as soon as it ends. */
    let reconcileRequested = false;

    /** Whether a PID this daemon knows of can be signalled right now. */
    const pidAlive = (pid: number | undefined): boolean => {
      if (pid === undefined || pid <= 0) {
        return false;
      }
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };

    /** The live process a spec names, if one is tracked right now. */
    const trackedSessionForSpec = (spec: LifecycleSpec): TrackedSession | undefined => {
      const tracked = [...pidToTrackedSession.values()];
      if (spec.sessionId !== undefined) {
        const byId = tracked.find((session) => session.happySessionId === spec.sessionId);
        if (byId !== undefined) {
          return byId;
        }
      }
      return spec.tag === undefined
        ? undefined
        : tracked.find((session) => session.sessionTag === spec.tag);
    };

    /**
     * The persisted row behind a spec, resolving tag/uid/server-id aliases the way readers do.
     *
     * A local-first row is keyed by its uid while an older lifecycle spec may still carry the
     * server id (or only the tag). Looking up `sessions[spec.sessionId]` alone missed a surviving
     * process after daemon restart, so reconcile spawned beside it and the duplicate lock killed
     * both. Resolve by any known name before deciding the session is gone.
     */
    const persistedSessionForSpec = (spec: LifecycleSpec): PersistedSession | undefined =>
      persistedSessionForAddress(sessions, spec);

    /** A spawn this machine has accepted for the spec and not seen register. */
    const pendingSpawnForSpec = (spec: LifecycleSpec): PendingSpawnSpec | undefined => {
      if (spec.tag !== undefined) {
        const byTag = pendingSpawns.get(spec.tag);
        if (byTag !== undefined) {
          return byTag;
        }
      }
      if (spec.sessionId !== undefined) {
        for (const pending of pendingSpawns.values()) {
          if (pending.replacesSessionId === spec.sessionId) {
            return pending;
          }
        }
      }
      return undefined;
    };

    /**
     * The facts behind a spec, resolved the same way the roster resolves them.
     *
     * The observation has to be the roster's own projection, or the daemon would act on a reading
     * no reader is given: the same precedence of tombstone, restart, live process and record.
     */
    const observeSpec = (spec: LifecycleSpec, now: number): SessionStatusFacts => {
      const tracked = trackedSessionForSpec(spec);
      const alive = tracked !== undefined && tracked.exitTime === undefined && pidAlive(tracked.pid);
      const stored = persistedSessionForSpec(spec);
      const pending = pendingSpawnForSpec(spec);
      const restartingSince = spec.sessionId === undefined ? undefined : restartingStartedAt.get(spec.sessionId);
      const archivedAt = spec.sessionId === undefined ? undefined : archivedSessionIds[spec.sessionId];
      // A process from before this daemon that the tracked index has not adopted yet: it can be
      // seen (the PID answers) but not stopped, so a newer want has to wait for it instead of
      // spending attempts against it. Read as `Restarting` only while it is the reason the want is
      // outstanding; once it rejoins, the ordinary live facts take over and the replacement runs.
      const awaitingRejoin = stored !== undefined
        && stored.status === 'running'
        && stored.exitTime === undefined
        && pidAlive(stored.pid)
        && (stored.generation ?? 0) < spec.generation;
      return {
        ...(alive && tracked !== undefined
          ? { live: { pid: tracked.pid, spawnTime: tracked.spawnTime, lastHeartbeat: tracked.lastHeartbeat } }
          : {}),
        registered: tracked?.happySessionId !== undefined,
        ...(pending !== undefined ? { schedulingSince: pending.requestedAt } : {}),
        ...(restartingSince !== undefined
          ? { restartingSince }
          : awaitingRejoin
            ? { restartingSince: now }
            : {}),
        ...(stored !== undefined
          ? {
              stored: {
                origin: stored.origin,
                status: stored.status,
                exitReason: stored.exitReason,
                exitTime: stored.exitTime,
                lastHeartbeat: stored.lastHeartbeat,
                updatedAt: stored.updatedAt,
                generation: stored.generation,
              },
            }
          : {}),
        ...(archivedAt !== undefined ? { archivedAt } : {}),
        generation: spec.generation,
        now,
      };
    };

    type ResumeTarget = { directory: string; agent: NonNullable<SpawnSessionOptions['agent']> };

    /** An agent name from a record that may predate the field, read as the default it used. */
    const resumeAgent = (agent: string | undefined): ResumeTarget['agent'] =>
      (agent || 'claude') as ResumeTarget['agent'];

    /**
     * Where to start the process again.
     *
     * The record is the normal answer; a tag-only spec whose row was lost with the state file
     * falls back to the log entry, because the log is the thing that outlived the snapshot.
     */
    const resumeTargetOf = (spec: LifecycleSpec): ResumeTarget | undefined => {
      const persisted = persistedSessionForSpec(spec);
      if (persisted?.directory) {
        return { directory: persisted.directory, agent: resumeAgent(persisted.agent) };
      }
      const tracked = trackedSessionForSpec(spec);
      if (tracked?.directory) {
        return { directory: tracked.directory, agent: resumeAgent(tracked.agent) };
      }
      const stopped = spec.sessionId === undefined ? undefined : stoppedSessions.get(spec.sessionId);
      if (stopped?.directory) {
        return { directory: stopped.directory, agent: resumeAgent(stopped.agent) };
      }
      const pending = pendingSpawnForSpec(spec);
      if (pending !== undefined) {
        return { directory: pending.directory, agent: resumeAgent(pending.agent) };
      }
      const entries = lifecycleLog.read();
      for (let i = entries.length - 1; i >= 0; i -= 1) {
        const entry = entries[i];
        if (entry.op === 'reachable') {
          continue;
        }
        const sameTag = spec.tag !== undefined && entry.tag === spec.tag;
        const sameId = spec.sessionId !== undefined && entry.sessionId === spec.sessionId;
        if ((sameTag || sameId) && entry.directory) {
          return { directory: entry.directory, agent: resumeAgent(entry.agent) };
        }
      }
      return undefined;
    };

    /** The server id a spec can be applied to, when one of the names this machine knows maps to one. */
    const sessionIdOfSpec = (spec: LifecycleSpec): string | undefined => {
      if (spec.sessionId !== undefined) {
        return spec.sessionId;
      }
      const tracked = trackedSessionForSpec(spec);
      if (tracked?.happySessionId !== undefined) {
        return tracked.happySessionId;
      }
      if (spec.tag === undefined) {
        return undefined;
      }
      return Object.values(sessions).find((row) => row.sessionTag === spec.tag)?.sessionId;
    };

    /**
     * The desktop mode a want should realize.
     *
     * The lifecycle log is the durable desired state; a session record from before the spec
     * carried the field still answers for it, and an explicit `false` is a move back to the
     * daemon's own domain — not an unknown to be filled from the previous mode.
     */
    const desktopRequirementOfSpec = (spec: LifecycleSpec): boolean | undefined => {
      const persisted = persistedSessionForSpec(spec);
      const tracked = trackedSessionForSpec(spec);
      const sessionId = sessionIdOfSpec(spec);
      const stopped = sessionId !== undefined ? stoppedSessions.get(sessionId) : undefined;
      return firstDefinedBoolean(
        spec.requiresDesktop,
        tracked?.requiresDesktop,
        persisted?.requiresDesktop,
        stopped?.requiresDesktop,
      );
    };

    /**
     * Realize a `running` want that no process has observed.
     *
     * The same spawn the restart path performs, with the generation the want was stated at, so the
     * record and the status agree once it registers. The profile is recovered the same way, or a
     * process started to satisfy a restart would come up without the credentials its last turn
     * carried.
     */
    const performResume = async (spec: LifecycleSpec, key: string, now: number): Promise<void> => {
      const target = resumeTargetOf(spec);
      const sessionId = sessionIdOfSpec(spec);
      if (target === undefined) {
        logger.debug(`[DAEMON RUN] Reconcile: no directory for ${key}; cannot resume generation ${spec.generation}`);
        return;
      }
      const persisted = persistedSessionForSpec(spec);
      const tracked = trackedSessionForSpec(spec);
      const stopped = sessionId === undefined ? undefined : stoppedSessions.get(sessionId);
      // The process from before this daemon is still there but has not rejoined the tracked index,
      // so it cannot be stopped yet. Waiting is the only safe answer: starting now would put two
      // processes behind one tag, and the next sweep can replace it once it has reconnected.
      if (tracked === undefined && persisted?.status === 'running' && pidAlive(persisted.pid)) {
        logger.debug(`[DAEMON RUN] Reconcile: PID ${persisted.pid} for ${key} has not rejoined yet; not starting beside it`);
        return;
      }
      // A live process at the old generation is what the newer want replaces. Stopping it is the
      // first half of the act the restart path performs; the spawn below is the second.
      const live = [...pidToTrackedSession.entries()].filter(([, session]) =>
        session.exitTime === undefined
        && pidAlive(session.pid)
        && ((sessionId !== undefined && session.happySessionId === sessionId)
          || (spec.tag !== undefined && session.sessionTag === spec.tag)));
      if (sessionId !== undefined) {
        // The auto-respawn path shares this budget: whichever of the two is about to start a
        // process, the other should not start a second one for the same session. Written before
        // the stop, because the exit it causes is exactly what the budget has to absorb.
        lastSpawnAttemptBySessionId[sessionId] = now;
      }
      if (live.length > 0) {
        logger.debug(`[DAEMON RUN] Reconcile: stopping ${live.length} live process(es) for ${key} before resuming generation ${spec.generation}`);
        for (const [pid, session] of live) {
          terminateTrackedProcess(pid, session, `reconciling ${key}`);
        }
        await waitForPidsToExit(live.map(([pid]) => pid), 5_000, new Map(live));
      }
      const recoveredProfile = recoverProfileWithVault(
        sessionId === undefined
          ? null
          : await Promise.race([
              fetchSessionProfileMeta(sessionId, machineId, spec.tag),
              delay(PROFILE_META_DEADLINE_MS).then(() => null),
            ]),
        vaultProfileById,
      );
      logger.debug(`[DAEMON RUN] Reconcile: resuming ${key} at generation ${spec.generation}`);
      const requiresDesktop = desktopRequirementOfSpec(spec);
      const result = await spawnSession({
        directory: target.directory,
        agent: target.agent,
        ...(spec.tag !== undefined ? { resumeSessionTag: spec.tag } : {}),
        ...(recoveredProfile?.profileId ? { profileId: recoveredProfile.profileId } : {}),
        ...(recoveredProfile?.smartProfileId !== undefined ? { smartProfileId: recoveredProfile.smartProfileId } : {}),
        ...(recoveredProfile?.smartProfileTier !== undefined ? { smartProfileTier: recoveredProfile.smartProfileTier } : {}),
        environmentVariables: recoveredProfile?.environmentVariables ?? undefined,
        ...(typeof recoveredProfile?.proxyViaRelay === 'boolean'
          ? { proxyViaRelay: recoveredProfile.proxyViaRelay }
          : {}),
        ...(persisted?.sandbox ? { sandboxConfig: persisted.sandbox } : {}),
        generation: spec.generation,
        spawnReason: 'restart',
        ...(sessionId !== undefined ? { replacesSessionId: sessionId } : {}),
        expectAccepted: true,
        ...(requiresDesktop !== undefined ? { requiresDesktop } : {}),
      });
      if (result.type === 'error') {
        logger.debug(`[DAEMON RUN] Reconcile: resume of ${key} failed: ${result.errorMessage}`);
      } else if (result.type === 'requestToApproveDirectoryCreation') {
        logger.debug(`[DAEMON RUN] Reconcile: directory ${result.directory} for ${key} is gone; not resuming`);
      }
    };

    /**
     * Realize an `archived` want whose effect has not landed.
     *
     * The want is already in the log — that is where this spec came from — so the only effect is
     * stopping the process (and cancelling a spawn that has not produced one yet). The row stays:
     * an archived session is kept, not removed, and a later `running` want is what resumes it.
     */
    const performArchive = (spec: LifecycleSpec): void => {
      const sessionId = sessionIdOfSpec(spec);
      if (sessionId === undefined) {
        logger.debug(`[DAEMON RUN] Reconcile: archived want for ${spec.tag ?? spec.sessionId ?? '?'} has no id to apply`);
        return;
      }
      const applied = stopSession(sessionId);
      forgetPendingSpawnsFor(sessionId, spec.tag);
      persistNow();
      logger.debug(`[DAEMON RUN] Reconcile: applied archived want for ${sessionId} (process stopped: ${applied})`);
    };

    const reconcileSpecOf = (spec: LifecycleSpec, key: string): ReconcileSpec => {
      const requiresDesktop = desktopRequirementOfSpec(spec);
      return {
        key,
        lifecycle: spec.lifecycle,
        generation: spec.generation,
        at: spec.at,
        ...(spec.tag !== undefined ? { tag: spec.tag } : {}),
        ...(spec.sessionId !== undefined ? { sessionId: spec.sessionId } : {}),
        ...(requiresDesktop !== undefined ? { requiresDesktop } : {}),
      };
    };

    const scheduleLifecycleReconcile = (delayMs: number): void => {
      const dueAt = Date.now() + Math.max(0, delayMs);
      // A sooner request wins; a later one leaves the existing timer alone. Without this, an
      // announcement arriving during a sweep would be postponed by the ladder it was meant to
      // short-circuit.
      if (reconcileTimer !== null && dueAt >= reconcileTimerDueAt) {
        return;
      }
      if (reconcileTimer !== null) {
        clearTimeout(reconcileTimer);
      }
      reconcileTimerDueAt = dueAt;
      reconcileTimer = setTimeout(() => {
        reconcileTimer = null;
        reconcileTimerDueAt = Number.POSITIVE_INFINITY;
        // A sweep of its own must not end in an unhandled rejection: the next sweep is what
        // retries, and a failure here is one attempt, not a dead reconciler.
        void runLifecycleReconcile().catch((error: unknown) => {
          logger.debug('[DAEMON RUN] Reconcile sweep failed:', error);
        });
      }, Math.max(0, delayMs));
      reconcileTimer.unref?.();
    };

    /**
     * Act once on every want, then schedule the earliest retry.
     *
     * The whole table is read every time, rather than the spec that triggered the sweep: a spec
     * can become actionable because something else changed (a spawn timed out, a restart ended),
     * and the comparison is cheap beside a single spawn.
     */
    const runLifecycleReconcile = async (): Promise<void> => {
      if (reconcileRunning) {
        // The log can move while a spawn is being prepared. The running sweep read its specs
        // before that entry existed, so it is not allowed to be the last word on it.
        reconcileRequested = true;
        return;
      }
      reconcileRunning = true;
      const now = Date.now();
      try {
        const seen = new Set<string>();
        for (const spec of specsOf().values()) {
          const key = spec.tag ?? spec.sessionId;
          if (key === undefined) {
            continue;
          }
          seen.add(key);
          const observation = sessionStatusOf(observeSpec(spec, now));
          const progress = reconcileProgress.get(key);
          const reconcileSpec = reconcileSpecOf(spec, key);
          const decision = decideReconcile({
            spec: reconcileSpec,
            observation: {
              phase: observation.phase,
              observedGeneration: observation.observedGeneration,
              desktopAvailable: capabilityRegistry.isAvailable(GUI_CAPABILITY_ID),
            },
            ...(progress !== undefined ? { progress } : {}),
            now,
          });
          const next = nextReconcileProgress(decision, reconcileSpec, progress, now);
          if (next === undefined) {
            reconcileProgress.delete(key);
          } else {
            reconcileProgress.set(key, next);
          }
          try {
            if (decision.kind === 'resume') {
              await performResume(spec, key, now);
            } else if (decision.kind === 'archive') {
              performArchive(spec);
            }
          } catch (error) {
            // One session's failure must not stop the others from being reconciled. The attempt
            // was already counted, so the ladder still applies and the reason is on the record.
            logger.debug(`[DAEMON RUN] Reconcile: action for ${key} failed:`, error);
          }
        }
        for (const key of [...reconcileProgress.keys()]) {
          if (!seen.has(key)) {
            reconcileProgress.delete(key);
          }
        }
        // The earliest outstanding retry. A blocked want has no next attempt, on purpose: only a
        // newer generation (which announces) or a daemon restart reopens it.
        let earliest = Number.POSITIVE_INFINITY;
        for (const progress of reconcileProgress.values()) {
          earliest = Math.min(earliest, progress.nextAttemptAt);
        }
        if (Number.isFinite(earliest)) {
          scheduleLifecycleReconcile(Math.max(0, earliest - Date.now()));
        }
      } finally {
        reconcileRunning = false;
        if (reconcileRequested) {
          reconcileRequested = false;
          scheduleLifecycleReconcile(0);
        }
      }
    };

    requestLifecycleReconcile = () => scheduleLifecycleReconcile(0);

    /**
     * The LAN/relay fan-out. Declared here, above the restart path that pushes through it: a
     * `let` read before its declaration throws, and a restart can be asked for from the moment the
     * control server is up, which is earlier than the LAN listener is.
     *
     * The relay client is here for the same reason and one more: the log moving is what makes both
     * the LAN hint and the relay's directory refresh, and a log entry can be written by a session
     * registering with this daemon before the LAN half has finished starting.
     */
    let lanServer: LanServerHandle | null = null;
    let federationService: FederationService | null = null;
    let sidecarHub: SidecarHub | null = null;
    let relayClient: RelayClientHandle | null = null;
    let profileVaultClient: ProfileVaultClient | null = null;
    let profileVaultTimer: ReturnType<typeof setInterval> | null = null;
    let refreshProfileVault: (() => void) | null = null;
    let lastProfileVaultVersion = 0;
    let appliedMemoryGitRemote: string | null | undefined;
    let memoryRemoteApplyPending = false;
    const applyVaultMemoryRemote = (vault: { payload: { memoryGitRemote?: unknown } } | null): void => {
      if (!vault || !Object.prototype.hasOwnProperty.call(vault.payload, 'memoryGitRemote')) return;
      const raw = vault.payload.memoryGitRemote;
      const next = typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : null;
      if (next === appliedMemoryGitRemote) return;
      if (next === null && (appliedMemoryGitRemote === undefined || appliedMemoryGitRemote === null)) {
        // No account-level remote configured: leave a local CLI remote alone.
        appliedMemoryGitRemote = null;
        return;
      }
      if (memoryRemoteApplyPending) return;
      memoryRemoteApplyPending = true;
      void callMemoryService({ type: 'setRemote', url: next })
        .then((result) => {
          if (result?.ok === true) appliedMemoryGitRemote = next;
          else logger.debug('[profile-vault] memory remote apply failed:', result?.error ?? 'memory service unavailable');
        })
        .catch((error) => logger.debug('[profile-vault] memory remote apply failed:', error))
        .finally(() => { memoryRemoteApplyPending = false; });
    };
    const vaultProfileById = (profileId: string): VaultProfile | null => {
      if (!profileVaultClient) return null;
      return profileVaultClient.profile(profileId);
    };
    /**
     * Refresh account usage for Smart Profile members before ranking them.
     *
     * Usage is cached in memory and lost on daemon restart; without this a fresh daemon has only
     * unknown readings and could fall back to an account that cannot report quota at all. The
     * probe is bounded/cached by providerUsage and failures leave the member unknown.
     */
    /** Which usage harness one vault profile represents, or null when none applies. */
    const usageHarnessForVaultProfile = (profile: VaultProfile): 'claude' | 'codex' | 'agy' | 'grok' | null => {
      const env = profile.environmentVariables ?? {};
      const compat = profile.compatibility ?? {};
      const has = (key: string) => typeof env[key] === 'string' && env[key].trim().length > 0;
      const codexAuth = has('CODEX_AUTH_ACCOUNT_ID') || has('CODEX_AUTH_JSON');
      const agyAuth = has('AGY_AUTH_ACCOUNT_ID') || has('AGY_AUTH_JSON');
      const agyApi = has('GEMINI_API_KEY') || has('GOOGLE_GEMINI_BASE_URL') || has('AGY_ADC_AUTH');
      const grokAuth = has('GROK_AUTH_ACCOUNT_ID') || has('GROK_AUTH_JSON');
      const grokApi = has('XAI_API_KEY') || has('GROK_API_KEY');
      const claudeOauth = has('CLAUDE_CODE_OAUTH_TOKEN');
      const claudeBase = has('ANTHROPIC_BASE_URL');
      const claudeApi = has('ANTHROPIC_AUTH_TOKEN') || has('ANTHROPIC_API_KEY') || claudeBase;
      const enabled = (['claude', 'codex', 'agy', 'grok'] as const).filter((agent) => (
        agent === 'agy' ? compat.agy === true || compat.gemini === true : compat[agent] === true
      ));
      const agent = enabled.length === 1
        ? enabled[0]
        : codexAuth ? 'codex'
          // A multi-harness profile is Agy only with a packaged Agy login, the same rule as the App.
          // "Gemini-compatible without a Gemini key" used to count too, which made gateway
          // profiles (LLM Center) probe as Agy accounts. Gateways have no usage source wired up
          // yet; one authorization per gateway (usage, model filtering) is a planned rework.
          : agyAuth ? 'agy'
            : grokAuth ? 'grok'
              : compat.grok === true && !grokApi ? 'grok'
              : (claudeOauth && !claudeBase) || (!claudeApi && (compat.claude === true || enabled.length === 0)) ? 'claude'
                : undefined;
      if (!agent) return null;
      if (agent === 'codex') return codexAuth ? 'codex' : null;
      if (agent === 'agy') return agyAuth || !agyApi ? 'agy' : null;
      if (agent === 'grok') return grokAuth || !grokApi ? 'grok' : null;
      return (claudeOauth && !claudeBase) || !claudeApi ? 'claude' : null;
    };

    const vaultUsageProfiles = (): ProviderUsageProfile[] => {
      if (!profileVaultClient) return [];
      const profiles: ProviderUsageProfile[] = [];
      for (const profile of profileVaultClient.profiles()) {
        const harness = usageHarnessForVaultProfile(profile);
        if (!harness) continue;
        profiles.push({
          profileId: profile.id,
          harness,
          environmentVariables: profile.environmentVariables ?? {},
        });
      }
      return profiles;
    };

    let usageRelayManager: UsageRelayManager | null = null;
    const getUsageRelayManager = (): UsageRelayManager | null => {
      if (usageRelayManager) return usageRelayManager;
      if (!profileVaultClient || !configuration.relayUrl) return null;
      const ctx = providerUsageContext();
      if (!ctx.accountContentPublicKey) return null;
      usageRelayManager = createProviderUsageRelayManager({
        context: ctx,
        getProfiles: vaultUsageProfiles,
        getMachineKeys: () => profileVaultClient?.snapshot()?.payload.machineKeys ?? {},
        log: (message) => logger.debug(`[usage-relay] ${message}`),
      });
      usageRelayManager.start();
      return usageRelayManager;
    };

    /**
     * Make Smart Profile members rankable. Reads the shared relay document first; a member with
     * a recent reading is ranked on it and refreshed in the background, and only members with no
     * reading are waited for. Probing is done by whichever daemon wins the per-profile lease.
     */
    const warmSmartProfileUsage = async (
      group: { memberProfileIds: readonly string[] },
      harness: string,
    ): Promise<void> => {
      const normalized = normalizeSmartProfileHarness(harness);
      if (!profileVaultClient || !normalized) return;
      if (normalized !== 'claude' && normalized !== 'codex' && normalized !== 'agy') return;
      const probeHarness = normalized as 'claude' | 'codex' | 'agy';
      const profiles = group.memberProfileIds.flatMap((profileId) => {
        const profile = profileVaultClient?.profile(profileId);
        if (!profile || !isSmartProfileCompatibleWithHarness(profile, normalized)) return [];
        // Only a member whose account reports usage for this harness can be probed. An API-key
        // profile shared by several harnesses has no usage endpoint in any of them; probing it
        // once per harness only made the harnesses overwrite each other's relay record.
        if (usageHarnessForVaultProfile(profile) !== probeHarness) return [];
        return [{
          profileId: profile.id,
          harness: probeHarness,
          environmentVariables: profile.environmentVariables ?? {},
        }];
      });
      if (profiles.length === 0) return;
      try {
        const manager = getUsageRelayManager();
        // Rank on any recent reading (refreshed in the background); wait only for members with
        // none, since those cannot be ranked at all, and bound that wait: probes run through the
        // profile's route and can legitimately take tens of seconds. Whatever is still running
        // keeps going in the background and lands in the shared document for the next attempt.
        const waitMs = 15_000;
        if (manager) await manager.ensureUsable(profiles, { waitMs });
        else {
          let timer: ReturnType<typeof setTimeout> | undefined;
          await Promise.race([
            getProviderUsage({ profiles }, providerUsageContext()).catch(() => undefined),
            new Promise<void>((resolve) => {
              timer = setTimeout(resolve, waitMs);
              timer.unref?.();
            }),
          ]).finally(() => { if (timer) clearTimeout(timer); });
        }
        logger.debug(
          '[DAEMON RUN] Smart Profile usage warm: '
          + (profiles.map((profile) => {
            const entry = peekCachedProviderUsage(profile.profileId);
            return entry
              ? `${profile.profileId.slice(0, 8)}:${entry.windows.map((window) => window.usedPercent).join('/') || '-'}:exhausted=${entry.exhausted === true}`
              : `${profile.profileId.slice(0, 8)}:unknown`;
          }).join(', ') || '(none)'),
        );
      } catch (error) {
        logger.debug('[DAEMON RUN] Smart Profile usage warm failed:', error instanceof Error ? error.message : String(error));
      }
    };

    /** Only has to make the envelope's `id` unique; the App does not key on it. */
    let lanEventCounter = 0;

    /**
     * Tells every reader of this session that it is, or is no longer, being restarted.
     *
     * A session state change, in the server's own envelope shape, so the App's update handler runs
     * against it unchanged — the same path a session's own metadata and agentState take when the
     * session forwards them here. What is different is only who is speaking: those are the session
     * saying something about itself, and this is the daemon saying the one thing about a session it
     * is in a position to know and the session cannot say, because it is the process being
     * replaced.
     *
     * Deliberately not awaited and not stored: the restart must not wait on it, and a reader that
     * misses the frame has two other ways to learn the same fact — the session summary it lists,
     * and the snapshot a reader is handed when it connects.
     */
    const announceRestarting = (
      sessionId: string,
      startedAt: number | null,
      /**
       * The projection beside the timestamp, when the caller has one. `restartingAt` alone still
       * answers the old question ("is it restarting?"); these say where the row stands and at
       * which generation, so a reader does not have to turn a timestamp back into a phase.
       *
       * The observed generation is not the wanted one: at the start of a restart the record still
       * describes the process being replaced, and a failed attempt never realizes the new want.
       * Saying the want had been observed would let this optimistic frame outrank the listing
       * that later reports the failure.
       */
      status?: {
        phase: SessionPhase;
        generation: number;
        observedGeneration: number;
        observedAt: number;
      },
    ): void => {
      logger.debug(`[DAEMON RUN] ${startedAt === null ? 'Restart finished' : 'Restarting'}: ${sessionId}`);
      const body: UpdateSessionBody = {
        t: 'update-session',
        id: sessionId,
        restartingAt: startedAt,
        ...(status === undefined
          ? {}
          : {
              phase: status.phase,
              generation: status.generation,
              observedGeneration: status.observedGeneration,
              observedAt: status.observedAt,
            }),
      };
      lanServer?.broadcast('update', {
        id: `lan-${++lanEventCounter}`,
        seq: 0,
        body,
        createdAt: Date.now(),
      });
    };

    /**
     * Change a session's declared capability requirements without restarting it.
     *
     * The requirement belongs to the conversation, not to the process currently running it. This
     * writes the new requirement to the lifecycle spec, the session record and any tracked
     * process, and records that a running process no longer satisfies a newly added capability
     * (so the session view reports `needs_restart`). It deliberately does not bump the generation
     * or stop the process: satisfying the new requirement is the single Restart action's job.
     */
    const updateSessionRequirements = (
      sessionId: string,
      requirements: readonly SessionRequirement[],
    ): UpdateSessionRequirementsResult => {
      if (!Array.isArray(requirements)) {
        return { success: false, reason: 'invalid', error: 'Requirements must be an array.' };
      }
      const normalized: SessionRequirement[] = [];
      for (const raw of requirements) {
        const capability = raw && typeof raw.capability === 'string' ? raw.capability : '';
        if (!capability) {
          return { success: false, reason: 'invalid', error: 'Each requirement needs a capability id.' };
        }
        const version = typeof raw.version === 'number' && Number.isFinite(raw.version) && raw.version >= 1
          ? raw.version
          : undefined;
        const duplicate = normalized.findIndex((entry) => entry.capability === capability);
        const requirement: SessionRequirement = {
          capability,
          ...(version !== undefined ? { version } : {}),
          ...(raw.options && typeof raw.options === 'object' ? { options: raw.options } : {}),
        };
        if (duplicate === -1) {
          normalized.push(requirement);
        } else if ((version ?? 1) > (normalized[duplicate].version ?? 1)) {
          normalized[duplicate] = requirement;
        }
      }
      const capabilitySnapshot = capabilityRegistry.snapshot();
      for (const requirement of normalized) {
        const capabilityError = capabilityErrorFor([requirement], capabilitySnapshot);
        if (capabilityError?.code === 'capability_unsupported') {
          return {
            success: false,
            reason: 'capability-unsupported',
            error: capabilityError.message,
            capabilityError,
          };
        }
        // The spawn path currently only knows how to place `gui`; accepting another requirement
        // would promise something this daemon cannot satisfy on restart.
        if (requirement.capability !== GUI_CAPABILITY_ID) {
          const unsupported: CapabilityError = {
            code: 'capability_unsupported',
            capability: requirement.capability,
            reason: 'version_unsupported',
            message: `This daemon cannot place a session that requires "${requirement.capability}".`,
            retryable: false,
          };
          return {
            success: false,
            reason: 'capability-unsupported',
            error: unsupported.message,
            capabilityError: unsupported,
          };
        }
      }

      const resolved = resolveSession(sessionId);
      const tracked = resolved.tracked?.session;
      const stopped = resolved.stopped?.session;
      const stored = resolved.stored?.session;
      if (!tracked && !stopped && !stored) {
        return { success: false, reason: 'not-found', error: 'Session not found.' };
      }
      const tag = resolved.tag ?? stored?.sessionTag;
      const currentSpec = tag !== undefined
        ? (specFor(resolved.serverSessionId ?? stored?.sessionId ?? sessionId, tag) ?? specFor(sessionId, tag))
        : undefined;
      const previousRequiresDesktop = firstDefinedBoolean(
        currentSpec?.requiresDesktop,
        tracked?.requiresDesktop,
        stopped?.requiresDesktop,
        stored?.requiresDesktop,
      );
      const requiresDesktop = normalized.some((requirement) => requirement.capability === GUI_CAPABILITY_ID);
      const requirementUnchanged = previousRequiresDesktop === requiresDesktop;
      const names = new Set<string>([
        sessionId,
        resolved.tag,
        resolved.uid,
        resolved.serverSessionId,
        tracked?.happySessionId,
        tracked?.wireId,
        tracked?.sessionUid,
        tracked?.sessionTag,
        stopped?.happySessionId,
        stopped?.wireId,
        stopped?.sessionUid,
        stopped?.sessionTag,
        stored?.sessionId,
        stored?.serverSessionId,
        stored?.sessionUid,
        stored?.sessionTag,
      ].filter((name): name is string => typeof name === 'string' && name.length > 0));
      const matches = (record: { sessionId?: string; serverSessionId?: string; sessionUid?: string; sessionTag?: string }): boolean =>
        (record.sessionId !== undefined && names.has(record.sessionId))
        || (record.serverSessionId !== undefined && names.has(record.serverSessionId))
        || (record.sessionUid !== undefined && names.has(record.sessionUid))
        || (record.sessionTag !== undefined && names.has(record.sessionTag));

      const activationFor = (existing: CapabilityActivation[] | undefined): CapabilityActivation[] | undefined => {
        // Re-declaring an unchanged requirement changes nothing about the process that is
        // already running. In particular, a legacy session without activation evidence must
        // not suddenly acquire a synthetic `missing` record — it may already be running inside
        // the GUI domain.
        if (requirementUnchanged) return existing;
        if (!requiresDesktop) return existing;
        const current = existing ?? [];
        const gui = current.find((entry) => entry.capability === GUI_CAPABILITY_ID);
        if (gui?.state === 'active' || (previousRequiresDesktop === true && gui?.state === 'missing')) {
          return existing;
        }
        return [
          ...current.filter((entry) => entry.capability !== GUI_CAPABILITY_ID),
          {
            capability: GUI_CAPABILITY_ID,
            providerId: DAEMON_PROVIDER_ID,
            state: 'missing',
            evidence: 'spawn',
            reason: {
              code: 'activation_missing',
              message: 'This session was not started in an environment that provides the GUI capability; restart it to satisfy the new requirement.',
              retryable: false,
            },
          },
        ];
      };

      const updatedAt = Date.now();
      for (const [key, row] of Object.entries(sessions)) {
        if (!matches(row)) continue;
        const activations = activationFor(row.capabilityActivations);
        sessions[key] = withCapabilityFields(
          { ...row, updatedAt },
          requiresDesktop,
          activations,
        );
      }
      if (tracked) {
        tracked.requiresDesktop = requiresDesktop;
        const activations = activationFor(tracked.capabilityActivations);
        if (activations !== undefined) tracked.capabilityActivations = activations;
      }
      for (const [key, row] of stoppedSessions) {
        if (!(key === sessionId || names.has(key) || matches(row))) continue;
        row.requiresDesktop = requiresDesktop;
        const activations = activationFor(row.capabilityActivations);
        if (activations !== undefined) row.capabilityActivations = activations;
      }

      if (tag !== undefined) {
        const uid = resolved.uid ?? sessionUidOfTag(tag);
        const directory = tracked?.directory ?? stopped?.directory ?? stored?.directory;
        const agent = tracked?.agent ?? stopped?.agent ?? stored?.agent;
        lifecycleLog.record({
          op: 'created',
          tag,
          ...(uid !== undefined ? { sessionUid: uid } : {}),
          ...(resolved.serverSessionId ?? stored?.serverSessionId ?? stored?.sessionId
            ? { sessionId: resolved.serverSessionId ?? stored?.serverSessionId ?? stored?.sessionId }
            : {}),
          ...(directory ? { directory } : {}),
          ...(agent ? { agent } : {}),
          lifecycle: currentSpec?.lifecycle ?? 'running',
          generation: currentSpec?.generation ?? tracked?.generation ?? stored?.generation ?? 0,
          requiresDesktop,
        });
        announceLifecycle();
      }
      persistNow();

      const resolvedRequirements = requirementsFromLegacyRequiresDesktop(requiresDesktop);
      const storedAfter = stored ? sessions[stored.sessionId] ?? Object.values(sessions).find(matches) : Object.values(sessions).find(matches);
      const activations = tracked?.capabilityActivations
        ?? storedAfter?.capabilityActivations
        ?? stopped?.capabilityActivations;
      const capability = resolveSessionCapabilityView(resolvedRequirements, capabilityRegistry.snapshot(), activations);
      logger.debug(`[DAEMON RUN] Requirements updated for ${sessionId}: gui=${requiresDesktop} status=${capability.status}`);
      return {
        success: true,
        sessionId: resolved.serverSessionId ?? stored?.sessionId ?? sessionId,
        requirements: resolvedRequirements,
        capability,
      };
    };

    /**
     * Restart a session, announcing it for exactly as long as it takes.
     *
     * The announcement brackets the work rather than outliving it: readers are told when it starts
     * and told again when it is over, so what they draw is the machine's own timing instead of a
     * grace they have to guess at. The grace still exists behind it, for a daemon that dies
     * mid-restart and so never gets to say it finished.
     */
    const restartSession = async (
      sessionId: string,
      sandboxConfig?: any,
      requiresDesktop?: boolean,
      /**
       * The generation the caller observed when it decided to ask. A repeat carrying the same
       * number is the same restart, not a second one — the answer is the state the first one
       * reached, and no process is killed twice.
       */
      expectGeneration?: number,
      /**
       * `accept` answers once the machine has taken responsibility; `wait` blocks for the
       * outcome. The RPC route uses `accept` because waiting out a webhook exceeds its timeout.
       */
      mode: 'wait' | 'accept' = 'wait',
      /**
       * The profile the caller says the new process should boot with.
       *
       * The App is the only party holding the profile as it is *now*; the recovery below can only
       * read the last user message, which predates a restart asked for right after an edit.
       */
      profile?: RestartProfileAsk,
    ): Promise<RestartSessionResult> => {
      // The request addresses the session by whichever name the App holds — often the server id,
      // while the durable record is keyed by the local uid. Resolve that alias once, here, or
      // every generation lookup below reads a different (empty) row: the classic "machine at
      // generation 0" after a daemon restart.
      const recordKey = sessions[sessionId] !== undefined
        ? sessionId
        : Object.keys(sessions).find((key) => {
          const record = sessions[key];
          return record.sessionUid === sessionId
            || record.sessionId === sessionId
            || record.serverSessionId === sessionId
            || record.sessionTag === sessionId;
        });
      const restartRecord = recordKey !== undefined ? sessions[recordKey] : undefined;
      const stoppedRecord = stoppedSessions.get(sessionId)
        ?? Array.from(stoppedSessions.values()).find((session) =>
          session.happySessionId === sessionId
          || session.sessionUid === sessionId
          || session.sessionTag === sessionId);
      // The id's generation as any of this machine's records know it. The store is written when a
      // spawn registers; the tracked process carries it earlier, and the disposed map later.
      const trackedGeneration = Array.from(pidToTrackedSession.values())
        .find(session =>
          session.happySessionId === sessionId
          || session.sessionUid === sessionId
          || session.sessionTag === restartRecord?.sessionTag
          || session.sessionTag === sessionId)?.generation;
      const currentGeneration = Math.max(
        restartRecord?.generation ?? 0,
        stoppedRecord?.generation ?? 0,
        trackedGeneration ?? 0,
      );
      const priorSpec = specFor(
        sessionId,
        restartRecord?.sessionTag ?? stoppedRecord?.sessionTag,
      );
      const desiredGeneration = priorSpec?.generation ?? 0;
      const desktopLookupTag = restartRecord?.sessionTag ?? stoppedRecord?.sessionTag;
      const trackedForDesktop = Array.from(pidToTrackedSession.values()).find((session) =>
        session.happySessionId === sessionId
        || session.wireId === sessionId
        || session.sessionUid === sessionId
        || session.sessionTag === sessionId
        || (desktopLookupTag !== undefined && session.sessionTag === desktopLookupTag));
      // Explicit wins (including false, a move out of the desktop); otherwise the existing desired
      // state, then the session's own records. The resolved value goes into the lifecycle log so
      // a failed/interrupted restart is resumed in the same mode, not silently as a daemon one.
      const requiresDesktopForRestart = firstDefinedBoolean(
        requiresDesktop,
        priorSpec?.requiresDesktop,
        trackedForDesktop?.requiresDesktop,
        restartRecord?.requiresDesktop,
        stoppedRecord?.requiresDesktop,
      );

      const finished = lastRestartFinishedAt.get(sessionId);
      const decision = restartDecision({
        expectGeneration,
        currentGeneration,
        desiredGeneration,
        inFlight: restartingStartedAt.has(sessionId),
        ...(finished !== undefined ? { finishedAt: finished } : {}),
        now: Date.now(),
      });

      switch (decision.kind) {
        case 'refuse-ahead': {
          // The caller knows about a spec this machine does not. Acting would be guessing at what
          // it wants; saying so is what lets it wait for the machine to catch up or fall back.
          logger.debug(`[DAEMON RUN] Restart refused: generation ${expectGeneration} ahead of ${currentGeneration} for ${sessionId}`);
          return {
            success: false,
            accepted: false,
            stage: 'refused',
            ref: sessionId,
            generation: currentGeneration,
            phase: restartingStartedAt.has(sessionId) ? 'Restarting' : 'Stopped',
            reason: 'generation-ahead',
            error: `This machine is at generation ${currentGeneration}; the request was made against ${expectGeneration}.`,
            message: 'Restart refused: the request is ahead of this machine\'s state',
          };
        }
        case 'in-flight': {
          // The idempotent read of a restart this machine is performing: the repeat is the same
          // ask, and answering it as scheduled is what stops the process being killed twice.
          logger.debug(`[DAEMON RUN] Restart already in flight: ${sessionId}`);
          return {
            success: true,
            accepted: true,
            stage: 'scheduled',
            ref: sessionId,
            generation: currentGeneration,
            phase: 'Restarting',
            reason: 'already-restarting',
          };
        }
        case 'already-applied': {
          // The generation it was made against has been superseded by the restart it asked for.
          // Answer the outcome, do not repeat the act.
          logger.debug(`[DAEMON RUN] Restart already applied at generation ${expectGeneration} (now ${currentGeneration}): ${sessionId}`);
          return {
            success: true,
            accepted: true,
            stage: 'running',
            ref: sessionId,
            generation: currentGeneration,
            phase: 'Running',
            reason: 'already-applied',
          };
        }
        case 'already-restarted': {
          logger.debug(`[DAEMON RUN] Restart finished inside the repeat window, answering as done: ${sessionId}`);
          return {
            success: true,
            accepted: true,
            stage: 'running',
            ref: sessionId,
            generation: currentGeneration,
            phase: 'Running',
            reason: 'already-restarted',
          };
        }
        case 'proceed':
          break;
      }
      if (finished !== undefined) {
        lastRestartFinishedAt.delete(sessionId);
      }
      // Requirements are checked before the machine accepts the restart or touches the running
      // process: if no provider can satisfy the session's declared capability, the caller gets a
      // structured refusal instead of a stopped session that later fails to start. The check is
      // repeated at spawn because a provider can disappear between acceptance and launch.
      const capabilityErrorBeforeRestart = capabilityErrorFor(
        requirementsFromLegacyRequiresDesktop(requiresDesktopForRestart),
        capabilityRegistry.snapshot(),
      );
      if (capabilityErrorBeforeRestart) {
        logger.debug(`[DAEMON RUN] Restart refused for ${sessionId}: ${capabilityErrorBeforeRestart.code}/${capabilityErrorBeforeRestart.reason}`);
        return {
          success: false,
          accepted: false,
          stage: 'refused',
          ref: sessionId,
          generation: currentGeneration,
          phase: restartingStartedAt.has(sessionId) ? 'Restarting' : 'Stopped',
          reason: capabilityErrorBeforeRestart.code,
          error: capabilityErrorBeforeRestart.message,
          capabilityError: capabilityErrorBeforeRestart,
        };
      }
      const nextGeneration = decision.generation;
      const startedAt = Date.now();
      // The want is written before the work begins, for the same reason a spawn is: when the
      // restart is still running the world should already say what this machine is trying to make
      // true. It repeats `created` rather than inventing an op — a session that is being replaced
      // is still a session this machine wants running, and older readers already know to ignore a
      // creation they have seen.
      if (restartRecord?.sessionTag) {
        // The lineage keeps its uid across a restart: it is the same tag and the same session
        // process file, not a new name for a new conversation.
        const uid = sessionUidOfTag(restartRecord.sessionTag);
        lifecycleLog.record({
          op: 'created',
          tag: restartRecord.sessionTag,
          ...(uid !== undefined ? { sessionUid: uid } : {}),
          sessionId,
          ...(restartRecord.directory ? { directory: restartRecord.directory } : {}),
          ...(restartRecord.agent ? { agent: restartRecord.agent } : {}),
          lifecycle: 'running',
          generation: nextGeneration,
          ...(requiresDesktopForRestart !== undefined ? { requiresDesktop: requiresDesktopForRestart } : {}),
        });
        announceLifecycle();
      }
      restartingStartedAt.set(sessionId, startedAt);
      announceRestarting(sessionId, startedAt, {
        phase: 'Restarting',
        generation: nextGeneration,
        // The record still holds the generation of the process being replaced; the new want is
        // exactly what has not been observed yet.
        observedGeneration: currentGeneration,
        observedAt: startedAt,
      });
      // A restart that failed never moved the record, so its observation stays at
      // `currentGeneration`; the want it was accepted at stays at `nextGeneration` either way.
      let succeeded = false;
      // The work runs either way; `mode` only decides whether the caller waits for the outcome
      // or for the acceptance. Starting it before the branch matters: a caller that asked to be
      // told "accepted" must not be answered before the machine has taken responsibility.
      const work = (async (): Promise<RestartSessionResult> => {
        try {
          const result = await performRestart(sessionId, sandboxConfig, requiresDesktopForRestart, nextGeneration, profile);
          // Only a restart that happened arms the repeat window and moves the record: one that
          // failed has nothing for a repeat ask to be a repeat of, and a bumped generation would
          // make the retry look like it had already happened.
          if (result.success) {
            succeeded = true;
            lastRestartFinishedAt.set(sessionId, Date.now());
            const record = sessions[recordKey ?? sessionId];
            if (record) {
              sessions[recordKey ?? sessionId] = withCapabilityFields(
                { ...record, generation: nextGeneration },
                requiresDesktopForRestart,
              );
              persistNow();
            }
          }
          return result.success
            ? {
                success: true,
                accepted: true,
                stage: 'running',
                ref: result.newSessionId ?? sessionId,
                generation: nextGeneration,
                phase: 'Running',
                newSessionId: result.newSessionId,
              }
            : {
                success: false,
                accepted: true,
                stage: 'failed',
                ref: sessionId,
                generation: currentGeneration,
                phase: 'Stopped',
                error: result.error,
                ...(result.capabilityError !== undefined ? { capabilityError: result.capabilityError } : {}),
                ...(result.error ? { message: result.error } : {}),
              };
        } catch (error) {
          logger.debug(`[DAEMON RUN] Restart failed for ${sessionId}:`, error);
          return {
            success: false,
            accepted: true,
            stage: 'failed',
            ref: sessionId,
            generation: currentGeneration,
            error: error instanceof Error ? error.message : String(error),
            message: 'Restart failed',
          };
        } finally {
          // Called off once there is an answer, whatever the answer was: the new process is up and
          // has registered, or the restart did not happen. Either way nothing is in flight.
          restartingStartedAt.delete(sessionId);
          const record = sessions[sessionId];
          // The same timestamp the listing derives from the record, not the time this frame was
          // built: a reader orders statements by (generation, observedGeneration, observedAt),
          // and an announcement stamped "now" would outrank the listing that carries the same
          // observation, keeping the optimistic frame alive after it stopped being true.
          const observedAt = succeeded
            ? record?.lastHeartbeat ?? Date.now()
            : record?.exitTime ?? record?.updatedAt ?? record?.lastHeartbeat ?? Date.now();
          announceRestarting(sessionId, null, {
            phase: succeeded ? 'Running' : 'Stopped',
            // The want stays where it was accepted. A failed restart does not roll the spec back:
            // the next listing reports the same generation with the old observation, and the
            // reconciler is what decides whether to try again.
            generation: nextGeneration,
            observedGeneration: succeeded ? nextGeneration : currentGeneration,
            observedAt,
          });
        }
      })();

      if (mode === 'accept') {
        // The caller asked "did you take it", not "how did it end". The work above owns the
        // outcome and its own logging; nothing here may throw on a caller that already left.
        void work;
        return {
          success: true,
          accepted: true,
          stage: 'scheduled',
          ref: sessionId,
          generation: nextGeneration,
          phase: 'Restarting',
        };
      }
      return work;
    };

    // Kill existing process and spawn a new one reconnecting to the same server session
    const performRestart = async (sessionId: string, sandboxConfig?: any, requiresDesktop?: boolean, generation?: number, profile?: RestartProfileAsk): Promise<{ success: boolean; newSessionId?: string; generation?: number; error?: string; capabilityError?: CapabilityError }> => {
      logger.debug(`[DAEMON RUN] Restart session: ${sessionId}`);
      const persistedState = await readDaemonState();

      // Find in active sessions first, then stoppedSessions, then recently-exited ring buffer
      let found: TrackedSession | undefined;
      const activeMatches = activeSessionsBySessionId(sessionId);
      if (activeMatches.length > 0) {
        found = activeMatches[0][1];
      } else {
        // A local-first process that has not reported its persisted server id yet is still the
        // same lineage; resolve through the tag so a restart never spawns beside the live process
        // and collides on its SQLite lock.
        const tagForAddress = sessionTagOf(sessionId, pidToTrackedSession.values(), sessions);
        if (tagForAddress) {
          activeMatches.push(...activeSessionsBySessionId(tagForAddress));
          if (activeMatches.length > 0) {
            found = activeMatches[0][1];
          }
        }
      }
      if (!found) {
        // The address may be the uid the App holds while the row was stored under the server id;
        // a restart that only asked the map by key answered "Session not found" for a live session.
        found = stoppedSessions.get(sessionId)
          ?? Array.from(stoppedSessions.values()).find((s: TrackedSession) =>
            s.happySessionId === sessionId || s.sessionUid === sessionId || s.sessionTag === sessionId);
        if (found) logger.debug(`[DAEMON RUN] Restart: session ${sessionId} found in stoppedSessions`);
      }
      if (!found) {
        found = recentlyExited.slice().reverse().find((s: TrackedSession) =>
          s.happySessionId === sessionId || s.sessionUid === sessionId || s.sessionTag === sessionId);
        if (found) {
          logger.debug(`[DAEMON RUN] Restart: session ${sessionId} found in recentlyExited (exitReason: ${found.exitReason ?? 'unknown'})`);
        }
      }

      if (!found) {
        const byAddress = (record: PersistedSession | undefined): boolean =>
          record?.sessionUid === sessionId || record?.serverSessionId === sessionId || record?.sessionTag === sessionId;
        const persisted = sessions[sessionId]
          ?? persistedState?.sessions?.[sessionId]
          ?? Object.values(sessions).find(byAddress)
          ?? Object.values(persistedState?.sessions ?? {}).find(byAddress);
        const persistedDirectory = persisted?.directory;
        if (persistedDirectory) {
          if (archivedSessionIds[sessionId]) {
            logger.debug(`[DAEMON RUN] Restart: refusing archived session ${sessionId}`);
            return { success: false, error: 'Session has been archived and cannot be restarted' };
          }
          const unexpectedActiveMatches = activeSessionsBySessionId(sessionId);
          if (unexpectedActiveMatches.length > 0) {
            logger.debug(`[DAEMON RUN] Restart: refusing persisted restore for ${sessionId}; ${unexpectedActiveMatches.length} active process(es) still exist`);
            return { success: false, error: 'Session has active process(es); cannot restore from persisted mapping' };
          }
          const persistedAgent = persisted?.agent ?? 'cursor';
          found = {
            startedBy: 'daemon',
            happySessionId: sessionId,
            pid: persisted?.pid ?? -1,
            directory: persistedDirectory,
            sessionTag: persisted?.sessionTag,
            agent: (
              persistedAgent === 'claude' ||
              persistedAgent === 'codex' ||
              persistedAgent === 'cursor' ||
              persistedAgent === 'gemini' ||
              persistedAgent === 'agy' ||
              persistedAgent === 'grok' ||
              persistedAgent === 'acp-cursor' ||
              persistedAgent === 'happy-agent'
            ) ? persistedAgent : 'cursor',
            ...(typeof persisted?.requiresDesktop === 'boolean' ? { requiresDesktop: persisted.requiresDesktop } : {}),
          };
          logger.debug(`[DAEMON RUN] Restart: session ${sessionId} restored from persisted session record`);
        } else {
          logger.debug(`[DAEMON RUN] Restart: session ${sessionId} not found`);
          return { success: false, error: 'Session not found' };
        }
      }

      if (!found.directory) {
        logger.debug(`[DAEMON RUN] Restart: session ${sessionId} has no directory`);
        return { success: false, error: 'Session directory unknown (session may predate restart support)' };
      }

      const { directory, agent } = found;
      const sessionTag =
        found.sessionTag ??
        sessions[sessionId]?.sessionTag ??
        persistedState?.sessions?.[sessionId]?.sessionTag;

      if (!sessionTag) {
        logger.debug(`[DAEMON RUN] Restart: session ${sessionId} is missing its own session tag`);
        return { success: false, error: 'Session tag unknown for this session; cannot safely restart' };
      }

      const capabilityError = capabilityErrorFor(
        requirementsFromLegacyRequiresDesktop(requiresDesktop),
        capabilityRegistry.snapshot(),
      );
      if (capabilityError) {
        logger.debug(`[DAEMON RUN] Restart stopped before replacing ${sessionId}: ${capabilityError.code}/${capabilityError.reason}`);
        return {
          success: false,
          error: capabilityError.message,
          capabilityError,
        };
      }

      // Kill tracked processes. Unix socket's isSessionConnected prevents
      // daemon from respawning if old sessions are still connected.
      const activePids = activeSessionsBySessionId(sessionId);
      if (activePids.length === 0) {
        const activeTag = sessionTagOf(sessionId, pidToTrackedSession.values(), sessions);
        if (activeTag) activePids.push(...activeSessionsBySessionId(activeTag));
      }
      if (activePids.length > 0) {
        logger.debug(`[DAEMON RUN] Restart: terminating ${activePids.length} active process(es) for ${sessionId} before respawn`);
        for (const [pid, session] of activePids) {
          terminateTrackedProcess(pid, session, `restart requested for session ${sessionId}`);
        }
        await waitForPidsToExit(activePids.map(([pid]) => pid), 5_000, new Map(activePids));
      }

      // Spawn new process, reconnecting to the same server session via explicit CLI arg.
      // Recover the App's last profile + env from the most recent user message so the
      // respawned process is auth-ready before any A2A inbox turn fires. (Without this,
      // the child boots with daemon-baseline env and inbox turns 401 until the next
      // human user message arrives carrying meta.environmentVariables.)
      //
      // resumeAfterSeq is intentionally omitted here: restart-session is a user-initiated
      // "wipe and pick up from now" action. Passing the stale daemon-tracked seq would
      // make the child fetch every user message that arrived since the last poll and
      // re-execute them, which surfaces as the App replaying historical messages on
      // restart. The offline-wake auto-respawn path still passes resumeAfterSeq because
      // that flow is meant to catch up missed messages while the PID was dead.
      //
      // Bounded on purpose: a stalled server must not be able to wedge a user-initiated
      // restart. Every value here is optional -- null just means the child spawns with the
      // daemon's baseline env and learns the profile from the next user message -- so giving
      // up early costs nothing that the unbounded wait was buying.
      //
      // The caller names the profile first; its vault is authoritative. The caller's env is only
      // the fallback (old daemon/App or a profile edit not yet published), and older daemons still
      // recover a profile from the last message when no caller value is present.
      const callerProfile = profile && (
        profile.profileId !== undefined
        || profile.environmentVariables !== undefined
        || profile.proxyViaRelay !== undefined
      ) ? profile : null;
      const profileToRecover = callerProfile ?? await Promise.race([
        fetchSessionProfileMeta(sessionId, machineId, sessionTag),
        delay(PROFILE_META_DEADLINE_MS).then(() => null),
      ]);
      let recoveredProfile = recoverProfileWithVault(profileToRecover, vaultProfileById);
      if (callerProfile
        && recoveredProfile?.environmentVariables == null
        && callerProfile.profileId !== null
        && callerProfile.profileId !== undefined) {
        // The caller named a profile the vault could not resolve (and sent no fallback env). Try
        // the session's own last-message profile before giving up.
        const fallback = await Promise.race([
          fetchSessionProfileMeta(sessionId, machineId, sessionTag),
          delay(PROFILE_META_DEADLINE_MS).then(() => null),
        ]);
        const recoveredFallback = recoverProfileWithVault(fallback, vaultProfileById);
        if (recoveredFallback?.environmentVariables) {
          recoveredProfile = {
            profileId: recoveredProfile?.profileId ?? recoveredFallback.profileId,
            environmentVariables: recoveredFallback.environmentVariables,
            proxyViaRelay: recoveredProfile?.proxyViaRelay ?? recoveredFallback.proxyViaRelay,
          };
        }
      }
      // RPC-provided sandboxConfig takes priority; falls back to session metadata
      const perSessionSandbox = sandboxConfig ?? found.happySessionMetadataFromLocalWebhook?.sandbox ?? undefined;
      const smartProfileIdForSpawn = profile?.smartProfileId !== undefined
        ? profile.smartProfileId
        : recoveredProfile?.smartProfileId;
      const smartProfileTierForSpawn = profile?.smartProfileTier !== undefined
        ? profile.smartProfileTier
        : recoveredProfile?.smartProfileTier;
      const result = await spawnSession({
        directory,
        agent,
        resumeSessionTag: sessionTag,
        ...(recoveredProfile?.profileId !== undefined ? { profileId: recoveredProfile.profileId } : {}),
        ...(smartProfileIdForSpawn !== undefined ? { smartProfileId: smartProfileIdForSpawn } : {}),
        ...(smartProfileTierForSpawn !== undefined ? { smartProfileTier: smartProfileTierForSpawn } : {}),
        ...(callerProfile?.profileEnvFallback === true ? { profileEnvFallback: true } : {}),
        environmentVariables: recoveredProfile?.environmentVariables ?? undefined,
        ...(typeof recoveredProfile?.proxyViaRelay === 'boolean'
          ? { proxyViaRelay: recoveredProfile.proxyViaRelay }
          : {}),
        sandboxConfig: perSessionSandbox,
        // The spec this spawn realizes, and what it replaces. Both are for this machine's own
        // records — the child is told only its tag.
        ...(generation !== undefined ? { generation } : {}),
        spawnReason: 'restart',
        replacesSessionId: sessionId,
        // Explicit wins; otherwise the session keeps the mode it was started with. A restart is
        // the only way to move an existing conversation between the daemon domain and the desktop.
        ...(requiresDesktop !== undefined
          ? { requiresDesktop }
          : found.requiresDesktop !== undefined
            ? { requiresDesktop: found.requiresDesktop }
            : {}),
      });

      if (result.type === 'success') {
        // Remove old stopped entry — new session is live under a new ID
        stoppedSessions.delete(sessionId);
        logger.debug(`[DAEMON RUN] Restarted session ${sessionId} -> new session ${result.sessionId}`);
        return { success: true, newSessionId: result.sessionId, generation: result.generation ?? generation };
      } else {
        logger.debug(`[DAEMON RUN] Restart spawn failed:`, result);
        return {
          success: false,
          error: result.type === 'error' ? result.errorMessage : 'Spawn failed',
          ...(result.type === 'error' && result.capabilityError !== undefined
            ? { capabilityError: result.capabilityError }
            : {}),
        };
      }
    };

    // Proxy route mirror sync with local services: seed from services after a daemon restart,
    // and push the mirror back after a services restart so live sessions keep their routes.
    let lastProxyServicesPid: number | null | undefined;
    let proxyRouteSyncDirty = false;
    let proxyRouteSyncTimer: ReturnType<typeof setInterval> | null = null;
    const syncProxyRoutesWithServices = async (): Promise<void> => {
      const state = readServicesState();
      if (!state?.modules.proxy) return;
      const pidChanged = lastProxyServicesPid !== state.pid;
      if (!pidChanged && !proxyRouteSyncDirty) return;
      if (pidChanged) {
        lastProxyServicesPid = state.pid;
        const remote = await getServicesProxyRoutes();
        if (remote) {
          for (const [token, route] of Object.entries(remote)) {
            if (!proxyRoutes.has(token)) proxyRoutes.set(token, route);
          }
          if (proxyRoutes.size > MAX_PROXY_ROUTES) {
            for (const token of [...proxyRoutes.keys()].slice(0, proxyRoutes.size - MAX_PROXY_ROUTES)) {
              proxyRoutes.delete(token);
            }
          }
        }
      }
      const pushed = await replaceServicesProxyRoutes(Object.fromEntries(proxyRoutes));
      if (pushed) {
        proxyRouteSyncDirty = false;
      } else {
        logger.debug('[DAEMON RUN] Could not sync proxy routes to local services');
        lastProxyServicesPid = undefined;
        proxyRouteSyncDirty = true;
      }
    };
    void syncProxyRoutesWithServices();
    proxyRouteSyncTimer = setInterval(() => { void syncProxyRoutesWithServices(); }, 5_000);
    proxyRouteSyncTimer.unref?.();

    /**
     * Memory is served by the merged local services process (`happy services serve`). The daemon
     * only resolves session scopes from its registry for old session RPCs and debug/live-session
     * routes, then forwards requests to the memory service socket.
     */
    let memoryEventsStop: { stop: () => void } | null = null;
    const memoryScopeInputForAddress = (
      address: { sessionId: string | null; sessionTag: string | null },
      options: { omitSession?: boolean } = {},
    ) => {
      const resolved = resolveSession(address.sessionId ?? address.sessionTag ?? '');
      const tracked = resolved.tracked?.session ?? resolved.stopped?.session;
      const stored = resolved.stored?.session;
      const metadata = tracked?.happySessionMetadataFromLocalWebhook;
      const tag = resolved.tag ?? address.sessionTag ?? stored?.sessionTag ?? tracked?.sessionTag;
      const sessionUid = metadata?.sessionUid ?? resolved.uid ?? sessionUidOfTag(tag);
      const addressSessionId = address.sessionId ?? undefined;
      return memoryScopeInputForSession({
        // An internal child agent is not the main session: it gets the repository/worktree scope
        // from its workspace, without inheriting the main session's session anchor.
        ...(options.omitSession ? {} : {
          sessionUid: sessionUid ?? (addressSessionId && !addressSessionId.startsWith('session:') ? addressSessionId : undefined),
          sessionTag: tag,
          sessionName: metadata?.summary?.text,
        }),
        workspacePath: metadata?.path ?? tracked?.directory ?? stored?.directory,
        projectPath: metadata?.projectPath,
        branchName: metadata?.branchName,
        isWorktree: metadata?.isWorktree,
        machineId: metadata?.machineId ?? machineId,
        host: metadata?.host,
      });
    };
    const memoryDebugScopeInput = (target?: {
      scope?: MemoryScopeInput;
      sessionId?: string;
      sessionTag?: string;
    }): MemoryScopeInput | undefined => {
      if (target?.scope) return target.scope;
      const addresses = [target?.sessionId, target?.sessionTag].filter((value): value is string => !!value);
      if (addresses.length === 0) return undefined;
      const found = addresses.find((address) => {
        const resolved = resolveSession(address);
        return !!(resolved.tracked || resolved.stopped || resolved.stored);
      });
      if (!found) {
        throw new Error(`Session ${addresses[0]} not found on this daemon`);
      }
      return memoryScopeInputForAddress({
        sessionId: found === target?.sessionId ? target.sessionId ?? null : null,
        sessionTag: target?.sessionTag ?? null,
      });
    };
    const memoryServiceRequest = async (
      scopeInput: MemoryScopeInput,
      rawRequest: unknown,
      source?: { kind: 'system' | 'agent' | 'user'; id: string | null },
    ): Promise<Record<string, unknown>> => {
      const raw = rawRequest && typeof rawRequest === 'object' && !Array.isArray(rawRequest)
        ? rawRequest as { op?: unknown; childAgentId?: unknown }
        : undefined;
      const op = typeof raw?.op === 'string' ? raw.op : 'unknown';
      const result = await callMemoryService({
        type: 'request',
        scope: scopeInput,
        request: rawRequest,
        ...(source ? { source } : {}),
      });
      if (!result) {
        logger.debug(`[MEMORY] op=${op} failed: memory service is unavailable`);
        return { ok: false, error: 'memory service is unavailable' };
      }
      if (result.ok === true) {
        logger.debug(
          `[MEMORY] op=${op} ok`
          + (raw?.childAgentId ? ` child=${String(raw.childAgentId)}` : '')
          + (result.warning ? ` warning=${String(result.warning)}` : ''),
        );
      } else {
        logger.debug(`[MEMORY] op=${op} failed: ${String(result.error ?? 'unknown')}`);
      }
      return result;
    };
    const memoryDebugStatus = async (target?: {
      scope?: MemoryScopeInput;
      sessionId?: string;
      sessionTag?: string;
    }): Promise<Record<string, unknown>> => {
      const scopeInput = memoryDebugScopeInput(target);
      const response = await callMemoryService({
        type: 'status',
        ...(scopeInput ? { scope: scopeInput } : {}),
      });
      if (!response) return { ok: false, error: 'memory service is unavailable' };
      return {
        ...response,
        daemonVersion: BUILD_VERSION,
        daemonPid: process.pid,
      };
    };
    try {
      memoryEventsStop = subscribeMemoryChanges((revision) => {
        lanServer?.broadcast('memory.changed', { revision });
      });
    } catch (error) {
      logger.debug('[MEMORY] failed to start memory event subscription:', error);
    }

    // Shared by the loopback control server and the authenticated LAN surface: both resolve a
    // session target to its scope and write through the same resident memory service.
    const memoryRequestHandlers = {
      request: async ({ scope, sessionId, sessionTag, request, source }: {
        scope?: MemoryScopeInput;
        sessionId?: string;
        sessionTag?: string;
        request: unknown;
        source?: MemorySource;
      }) => {
        const scopeInput = memoryDebugScopeInput({ ...(scope ? { scope } : {}), ...(sessionId ? { sessionId } : {}), ...(sessionTag ? { sessionTag } : {}) });
        if (!scopeInput) throw new Error('memory request scope is unavailable');
        return await memoryServiceRequest(scopeInput, request, source);
      },
      createEntity: async (body: {
        scope?: MemoryScopeInput;
        sessionId?: string;
        sessionTag?: string;
        key?: string;
        type: string;
        name: string;
        source?: MemorySource;
      }) => {
        const scopeInput = memoryDebugScopeInput({
          ...(body.scope ? { scope: body.scope } : {}),
          ...(body.sessionId ? { sessionId: body.sessionId } : {}),
          ...(body.sessionTag ? { sessionTag: body.sessionTag } : {}),
        });
        if (!scopeInput) throw new Error('memory entity scope is unavailable');
        const response = await callMemoryService({
          type: 'createEntity',
          scope: scopeInput,
          ...(body.key ? { key: body.key } : {}),
          entityType: body.type,
          name: body.name,
          ...(body.source ? { source: body.source } : {}),
        });
        if (!response) throw new Error('memory service is unavailable');
        return response;
      },
    };
    // Start control server
    const { port: controlPort, stop: stopControlServer } = await startDaemonControlServer({
      getChildren: getCurrentChildren,
      getRecentlyExited,
      stopSession,
      stopSessionByPid,
      port: configuration.daemonHttpPort,
      spawnSession,
      restartSession,
      deleteSession,
      archiveSession,
      requestShutdown: () => requestShutdown('happy-cli'),
      onHappySessionWebhook,
      onSessionEnding,
      memory: {
        status: (target) => memoryDebugStatus(target),
        graph: async (options) => {
          const response = await callMemoryService({
            type: 'graph',
            ...(options?.truncated ? { truncated: true } : {}),
          });
          if (!response) throw new Error('memory service is unavailable');
          if (response.ok === false) throw new Error(String(response.error ?? 'memory graph failed'));
          return response.graph;
        },
        entity: async (entityId) => {
          const response = await callMemoryService({ type: 'entity', entityId });
          if (!response) throw new Error('memory service is unavailable');
          if (response.ok === false) return undefined;
          return response.entity;
        },
        journal: async ({ limit = 50, offset = 0 } = {}) => {
          const response = await callMemoryService({ type: 'journal', limit, offset });
          if (!response) throw new Error('memory service is unavailable');
          if (response.ok === false) throw new Error(String(response.error ?? 'memory journal failed'));
          return (response.entries ?? []) as unknown[];
        },
        ...memoryRequestHandlers,
      },
      cliProxy: cliProxyService,
      onProxyConfig: (token, config) => {
        if (!config) {
          proxyRoutes.delete(token);
          void setServicesProxyRoute(token, null).then((ok) => {
            if (!ok) {
              proxyRouteSyncDirty = true;
              logger.debug('[DAEMON RUN] Could not clear proxy route in local services');
            }
          });
          return;
        }
        // Sessions re-register on every message, so recency is liveness: the eviction order
        // below only ever discards routes whose session has stopped reporting.
        const route: ProxyRoute = {
          // Absent when the profile names no hop: the relay dials the target itself.
          ...(config.socks5 ? { socks5: config.socks5 } : {}),
          viaRelay: config.viaRelay,
          ...(config.only && config.only.length > 0 ? { only: config.only } : {}),
          ...(config.label ? { label: config.label } : {}),
        };
        proxyRoutes.delete(token);
        proxyRoutes.set(token, route);
        if (proxyRoutes.size > MAX_PROXY_ROUTES) {
          const oldest = proxyRoutes.keys().next().value;
          if (oldest !== undefined) proxyRoutes.delete(oldest);
        }
        void setServicesProxyRoute(token, route).then((ok) => {
          if (!ok) {
            proxyRouteSyncDirty = true;
            logger.debug('[DAEMON RUN] Could not set proxy route in local services');
          }
        });
      },
    });

    /**
     * The server sink for sessions created without it.
     *
     * It runs here, in the daemon, rather than in the session process: the creation record and
     * the outbox are already ciphertext plus the account-wrapped key, and the daemon holds the
     * account credentials. A dead session process therefore cannot block the server from
     * catching up. It is an independent retrying loop; a down server only makes it idle.
     */
    const sessionRegistrar = new SessionRegistrar({
      token: credentials.token,
      onRegistered: (record, serverSessionId, seq) => {
        // The create may have been in flight when the person deleted the session. The record was
        // removed, but this answer is already here; accepting it would resurrect a row nobody
        // wants. Record the deletion under the server id we just learned so the replay removes it.
        if (archivedSessionIds[record.sessionUid] !== undefined
          || archivedSessionIds[record.tag] !== undefined
          || archivedSessionIds[serverSessionId] !== undefined) {
          logger.debug(`[DAEMON RUN] Session ${record.tag} was deleted while its create was in flight; deleting ${serverSessionId}`);
          commitDeletion(serverSessionId, record.tag);
          announceLifecycle();
          persistNow();
          return;
        }
        const tracked = activeSessionsBySessionId(record.sessionUid)[0]?.[1]
          ?? Array.from(pidToTrackedSession.values()).find((candidate) => candidate.sessionTag === record.tag);
        // Registration answers a local-first create; a server-first process creates its own row
        // and already owns its state. Do not turn the latter into a daemon-owned lineage merely
        // because the registrar happened to replay its create record.
        const localFirst = tracked?.localFirst === true
          || sessions[tracked?.wireId ?? record.sessionUid]?.localFirst === true;
        if (tracked) {
          tracked.happySessionId = serverSessionId;
          if (localFirst) {
            tracked.wireId = tracked.wireId ?? record.sessionUid;
          }
          tracked.sessionUid = tracked.sessionUid ?? record.sessionUid;
        }
        const key = tracked?.wireId ?? (localFirst ? record.sessionUid : serverSessionId);
        const existing = sessions[key] ?? sessions[serverSessionId];
        const desktopRequirement = firstDefinedBoolean(
          tracked?.requiresDesktop,
          existing?.requiresDesktop,
        );
        sessions[key] = withCapabilityFields({
          ...(existing ?? {
            directory: tracked?.directory ?? '',
            sessionTag: record.tag,
            agent: tracked?.agent ?? 'claude',
            pid: tracked?.pid ?? -1,
            status: 'running' as const,
            lastSeq: -1,
          }),
          sessionId: key,
          sessionUid: record.sessionUid,
          serverSessionId,
          ...(localFirst ? { localFirst: true } : {}),
          lastSeq: Math.max(existing?.lastSeq ?? -1, seq),
          lastHeartbeat: Date.now(),
          origin: 'daemon',
          serverMetadata: existing?.serverMetadata ?? { version: record.metadataVersion, value: record.metadata },
          serverAgentState: existing?.serverAgentState
            ?? (record.agentState ? { version: record.agentStateVersion, value: record.agentState } : null),
          dataEncryptionKey: existing?.dataEncryptionKey ?? record.dataEncryptionKey,
        }, desktopRequirement, tracked?.capabilityActivations);
        if (serverSessionId !== key) {
          delete sessions[serverSessionId];
        }
        persistNow();
        relayClient?.publishDirectory();
        if (localFirst) {
          startSessionStateSink(record.tag, serverSessionId);
        }
        logger.debug(`[DAEMON RUN] Session ${key} registered with the server as ${serverSessionId}`);
      },
    });
    sessionRegistrar.start();

    // Start Unix Domain Socket server for real-time daemon ↔ session IPC.
    // Sessions connect on startup and register via { type: 'hello' }.
    // Replaces the periodic HTTP webhook for registration and heartbeat.
    const { stop: stopSocketServer, socketPath, isSessionConnected, sendToSession, requestSessionRpc, requestAgentApi } = startUnixSocketServer({
      onMemoryRequest: async (address, request) => {
        const raw = request.request as { op?: unknown; childAgentId?: unknown } | null | undefined;
        const childAgentId = typeof raw?.childAgentId === 'string' && raw.childAgentId.trim()
          ? raw.childAgentId.trim()
          : undefined;
        return await memoryServiceRequest(
          memoryScopeInputForAddress(address, { omitSession: childAgentId !== undefined }),
          request.request,
          childAgentId ? { kind: 'agent', id: childAgentId } : undefined,
        );
      },
      onProfileRequest: async (_address, request) => {
        if (!profileVaultClient) return { ok: false, error: 'profile vault is not available' };
        if (!profileVaultClient.snapshot()) {
          await profileVaultClient.refresh().catch((error) => {
            logger.debug('[profile-vault] refresh on request failed:', error);
          });
        }
        const client = profileVaultClient;
        const profileResponse = (profile: VaultProfile) => ({
          id: profile.id,
          name: profile.name,
          ...(profile.compatibility ? { compatibility: profile.compatibility } : {}),
          environmentVariables: expandEnvironmentVariables(profile.environmentVariables ?? {}, process.env),
          ...(profile.proxyRoute ? { proxyRoute: profile.proxyRoute } : {}),
          ...(profile.proxyViaRelay !== undefined ? { proxyViaRelay: profile.proxyViaRelay } : {}),
        });
        const profiles = client.profiles();
        if (request.method === 'list') {
          return {
            ok: true,
            profiles: profiles.map((profile) => ({
              id: profile.id,
              name: profile.name,
              ...(profile.compatibility ? { compatibility: profile.compatibility } : {}),
            })),
          };
        }
        if (request.method === 'resolve' && typeof request.profileId === 'string') {
          const profile = client.profile(request.profileId);
          if (!profile) return { ok: false, error: 'profile not found' };
          getUsageRelayManager()?.noteProfileUsed(profile.id);
          return { ok: true, profile: profileResponse(profile) };
        }
        if (request.method === 'smart-select' && typeof request.smartProfileId === 'string') {
          const requestedHarness = typeof request.harness === 'string' ? request.harness : '';
          const group = resolveSmartProfileGroupForRequest({
            groupId: request.smartProfileId,
            harness: requestedHarness,
            profiles: client.profiles(),
            explicitGroups: client.smartProfiles(),
          });
          if (!group) return { ok: false, error: 'smart profile group not found' };
          await warmSmartProfileUsage(group, requestedHarness || (group.harness ?? ''));
          const resolved = resolveSmartProfileFromVault({
            group,
            lookupProfile: (profileId) => client.profile(profileId),
            expandEnvironment: (profile) => expandEnvironmentVariables(profile.environmentVariables ?? {}, process.env),
            usageFor: (profileId) => {
              const usage = peekCachedProviderUsage(profileId);
              return usage
                ? { windows: usage.windows, credits: usage.credits, exhausted: usage.exhausted }
                : null;
            },
            harness: requestedHarness || (group.harness ?? ''),
            tier: typeof request.tier === 'string' ? request.tier : null,
            currentProfileId: typeof request.currentProfileId === 'string' ? request.currentProfileId : null,
            mode: request.selectionMode === 'auto' ? 'auto' : 'human',
          });
          if (!resolved.ok) {
            return {
              ok: false,
              error: resolved.error,
              ...(resolved.blocked ? { blocked: resolved.blocked } : {}),
            };
          }
          getUsageRelayManager()?.noteProfileUsed(resolved.profile.id);
          return {
            ok: true,
            selection: {
              groupId: group.id,
              harness: resolved.harness,
              tier: resolved.tier,
              profile: profileResponse(resolved.profile),
              reason: resolved.selection.reason,
              blocked: resolved.selection.blocked,
            },
          };
        }
        return { ok: false, error: 'invalid profile request' };
      },
      onProviderUsage(_sessionId, raw) {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
        const observation = raw as Partial<ProviderUsageObservation>;
        if (typeof observation.profileId !== 'string' || observation.profileId.length === 0) return;
        if (observation.harness !== 'claude' && observation.harness !== 'codex') return;
        const profile = profileVaultClient?.profile(observation.profileId);
        if (!profile) {
          logger.debug(`[provider-usage] live observation for profile ${observation.profileId.slice(0, 8)} ignored: not in vault`);
          return;
        }
        const entry = observeProviderUsage(
          {
            profileId: observation.profileId,
            harness: observation.harness,
            usage: observation.usage as ProviderUsageObservation['usage'],
          },
          providerUsageContext(),
          profile.environmentVariables ?? {},
        );
        if (entry) {
          logger.debug(`[provider-usage] live ${entry.harness}:${(entry.profileId ?? '').slice(0, 8)} windows=${entry.windows.length}`);
          getUsageRelayManager()?.observeLive(entry.profileId ?? observation.profileId);
        }
      },
      onSessionEvent(sessionId, event) {
        // The fan-out point for the LAN socket: a session forwarding one of its own server-shaped
        // updates so a LAN reader can see it live. The daemon has no other view of session traffic
        // — the session talks to the server directly — so this is the only source for it.
        //
        // Wrapped in the server's own envelope shape so the App's update handler runs unchanged
        // against this channel. The outer `seq` is the user-wide counter the App explicitly
        // ignores for cursors; the ordering it does use, the session-internal `message.seq`,
        // travels inside `body` and is passed through untouched.
        //
        // The address is the session's stable `wireId`, not whatever id this particular client used
        // in the frame: a local-first session keeps its uid after the server names it, so readers
        // that opened the row by uid do not lose it at adoption.
        const tracked = sessionId ? activeSessionsBySessionId(sessionId)[0]?.[1] : undefined;
        const wireId = tracked?.wireId ?? sessionId ?? '';
        const forwarded = sessionId && wireId !== sessionId && event && typeof event === 'object' && 'id' in event
          ? { ...event, id: (event as { id?: unknown }).id === sessionId ? wireId : (event as { id?: unknown }).id }
          : event;
        // A session's keepAlive, on its way to the machine's own readers. The server turns this
        // into an `activity` ephemeral frame; the LAN does the same here, in the same shape, so the
        // App's ephemeral handler runs unchanged against either channel. It is not a server-shaped
        // update, so it must not fall through to the `update` broadcast below.
        if (sessionId && forwarded.t === 'session-alive') {
          const alive = forwarded as { time?: unknown; thinking?: unknown; thinkingAt?: unknown };
          const at = typeof alive.time === 'number' ? alive.time : Date.now();
          const thinking = alive.thinking === true;
          const known = lanSessionState.get(wireId) ?? {};
          const previous = known.activity;
          // Keep the turn's start while it is still the same turn; a repeated frame must not
          // reset it, or "thinking since" drifts with every heartbeat the old CLI still sends.
          const thinkingAt = thinking
            ? (typeof alive.thinkingAt === 'number'
              ? alive.thinkingAt
              : (previous?.thinking ? previous.thinkingAt : at))
            : 0;
          const activity = {
            active: true,
            activeAt: Math.max(previous?.activeAt ?? 0, at),
            thinking,
            thinkingAt,
          };
          if (previous
            && previous.active === activity.active
            && previous.thinking === activity.thinking
            && previous.thinkingAt === activity.thinkingAt) {
            // State unchanged: advance the cache's timestamp without waking every LAN reader.
            lanSessionState.set(wireId, { ...known, activity });
            return;
          }
          lanSessionState.set(wireId, { ...known, activity });
          lanServer?.broadcast('ephemeral', { type: 'activity', id: wireId, ...activity });
          return;
        }
        if (sessionId && forwarded.t === 'session-end') {
          markLanSessionInactive(wireId);
          return;
        }
        if (sessionId && forwarded.t === 'update-session') {
          const change = forwarded as { metadata?: { version: number; value: string }; agentState?: { version: number; value: string | null } };
          const known = lanSessionState.get(wireId) ?? {};
          if (change.metadata && change.metadata.version >= (known.metadata?.version ?? 0)) {
            known.metadata = change.metadata;
          }
          if (change.agentState && change.agentState.version >= (known.agentState?.version ?? 0)) {
            known.agentState = change.agentState;
          }
          lanSessionState.set(wireId, known);
          const mirrorTag = tracked?.sessionTag ?? sessions[wireId]?.sessionTag;
          // Only a local-first lineage needs the daemon to speak for it on the server. A
          // server-first session's real client owns that state already; persisting its mirror
          // would make a restart start a sink that competes with it.
          const mirrorIsLocalFirst = tracked?.localFirst === true || sessions[wireId]?.localFirst === true;
          // A final update-session frame can arrive after the delete/archive removed the row; the
          // process is dying, not changing its mind. The lifecycle spec is the durable answer.
          const mirrorIsArchived = mirrorTag !== undefined
            && specFor(undefined, mirrorTag)?.lifecycle === 'archived';
          if (mirrorTag && mirrorIsLocalFirst && !mirrorIsArchived && tracked?.adopted !== true && (known.metadata || known.agentState)) {
            // The ciphertext, not the decrypted state: the daemon cannot read it and the server
            // needs exactly these bytes. Persisting here is what lets a sink survive a restart
            // even when the session process does not.
            const record: SessionMirrorRecord = {
              v: 1,
              tag: mirrorTag,
              wireId,
              localFirst: true,
              ...(tracked?.sessionUid ? { sessionUid: tracked.sessionUid } : {}),
              ...(known.metadata ? { metadata: known.metadata } : {}),
              ...(known.agentState ? { agentState: known.agentState } : {}),
              updatedAt: Date.now(),
            };
            persistedMirrors.set(mirrorTag, record);
            scheduleSessionMirrorWrite(record);
          }
        }
        lanServer?.broadcast('update', {
          id: `lan-${++lanEventCounter}`,
          seq: 0,
          body: forwarded,
          createdAt: Date.now(),
        });
      },
      onLanDelivery(sessionId, localId, delivered) {
        // Relay the session's verdict to whoever is reading over the LAN. The App marked the
        // message sent when it wrote it, so this is the only thing that can tell it the message
        // was dropped rather than delivered.
        lanServer?.broadcast('delivered', { sessionId, localId, delivered });
        if (!delivered) {
          logger.debug(`[DAEMON RUN] LAN user message ${localId} rejected by ${sessionId}`);
        }
      },
      onAgentApiEvent(sessionId, event) {
        // Live Happy Harness Agent API events are only produced by happy-agent session processes;
        // the LAN server resolves the session summary and fans out to `/v0/events/stream`.
        if (sessionId) {
          lanServer?.broadcastAgentApiEvent(sessionId, event);
        }
      },
      onSessionHello(_sock, msg) {
        const { sessionId, pid, sessionTag, sessionUid, serverSessionId, localFirst, adopted, metadata, presence } = msg;
        if (!sessionId || !pid) return;
        logger.debug(`[DAEMON RUN] Socket session registered: ${sessionId} (pid=${pid})`);
        // Build sessionMetadata — must match Metadata type. hostPid is required by the handler.
        const sessionMetadata: any = {
          ...(metadata ?? {}),
          path: metadata?.path ?? '',
          sessionTag: sessionTag ?? '',
          flavor: metadata?.flavor ?? 'claude',
          startedBy: metadata?.startedBy ?? 'daemon',
          hostPid: pid,
          lifecycleState: 'running',
          lifecycleStateSince: Date.now(),
          expectedStatus: metadata?.expectedStatus ?? 'online',
          expectedStatusSince: metadata?.expectedStatusSince ?? Date.now(),
          sandbox: metadata?.sandbox ?? null,
          dangerouslySkipPermissions: metadata?.dangerouslySkipPermissions ?? false,
        };
        onHappySessionWebhook(sessionId, sessionMetadata, {
          ...(sessionUid !== undefined ? { sessionUid } : {}),
          ...(sessionTag !== undefined ? { sessionTag } : {}),
          ...(serverSessionId !== undefined ? { serverSessionId } : {}),
          ...(localFirst !== undefined ? { localFirst } : {}),
          ...(adopted !== undefined ? { adopted } : {}),
        });
        // The daemon may have restarted with an empty mirror; the hello carries the session's
        // current state so a LAN reader is not left with "idle" until the next turn boundary.
        // Addressed by the stable wire id, not the name this process happened to hello with: a
        // local-first process and an App row are keyed by uid while a server-first process says
        // its server id, and a presence frame under the wrong name is dropped. That is how a
        // restarted session could stay "Working" on a reader that never saw the initial idle.
        const helloWireId = activeSessionsBySessionId(sessionId)[0]?.[1]?.wireId ?? sessionId;
        if (presence) {
          const known = lanSessionState.get(helloWireId) ?? {};
          const previous = known.activity;
          const thinking = presence.thinking === true;
          const thinkingAt = thinking
            ? (typeof presence.thinkingAt === 'number' ? presence.thinkingAt : Date.now())
            : 0;
          const activity = {
            active: true,
            activeAt: Math.max(previous?.activeAt ?? 0, Date.now()),
            thinking,
            thinkingAt,
          };
          lanSessionState.set(helloWireId, { ...known, activity });
          if (!previous
            || previous.active !== activity.active
            || previous.thinking !== activity.thinking
            || previous.thinkingAt !== activity.thinkingAt) {
            lanServer?.broadcast('ephemeral', { type: 'activity', id: helloWireId, ...activity });
          }
        }
      },
      onSessionDisconnect(sessionId) {
        if (!sessionId) return;
        logger.debug(`[DAEMON RUN] Socket session disconnected: ${sessionId}`);
        const tracked = activeSessionsBySessionId(sessionId)[0]?.[1];
        if (!tracked || tracked.pid <= 0) {
          return;
        }
        // The socket is a channel, not the process. A session that lost it may well still be
        // running and about to reconnect — and marking it exited here made the LAN summary (and
        // so the App, whose owner-channel answer is final) read a live session as offline for as
        // long as its process lived. Only a process that is actually gone is an exit; the child's
        // own exit event and the PID checks are the authority on that.
        try {
          process.kill(tracked.pid, 0);
          return;
        } catch {
          // Gone: fall through and record the exit.
        }
        tracked.exitTime = Date.now();
        markLanSessionInactive(tracked.wireId ?? sessionId);
        relayClient?.publishDirectory();
        onSessionEnding(sessionId, tracked.pid, 'socket disconnected');
      },
    });
    logger.debug(`[DAEMON RUN] Unix socket server started at ${socketPath}`);

    //
    // LAN API — opt-in, read-only, authenticated.
    //
    // Deliberately separate from the control server above: that one has no authentication
    // (loopback is its only protection) and can spawn/stop sessions. This one only reads,
    // so widening it to the network does not widen the control surface.
    //

    /**
     * A session's process is gone: mark its LAN activity offline at once instead of waiting for
     * the App to re-read `/lan/sessions`. Idempotent — an already-inactive session emits nothing.
     */
    function markLanSessionInactive(sessionId: string): void {
      const known = lanSessionState.get(sessionId) ?? {};
      if (known.activity && !known.activity.active) {
        return;
      }
      const activity = {
        active: false,
        activeAt: Date.now(),
        thinking: false,
        thinkingAt: 0,
      };
      lanSessionState.set(sessionId, { ...known, activity });
      lanServer?.broadcast('ephemeral', { type: 'activity', id: sessionId, ...activity });
    }
    let lanDiscovery: LanDiscoveryHandle | null = null;
    let endpointPublisher: EndpointPublisherHandle | null = null;
    let relayEndpoint: LanEndpoint | null = null;
    // The LAN machine route answers while a client bootstraps without the server. The daemon's
    // machine record is created later in startup; until then the route says "not ready" (503).
    let currentMachine: Machine | null = null;
    // The endpoint publisher needs the machine socket, but that client is created later in
    // startup (it depends on a network round trip). Referencing `apiMachine` directly here
    // would hit the temporal dead zone the moment the first tick ran; this indirection is
    // assigned once the client exists.
    let apiMachineRef: ApiMachineClient | null = null;

    // Named relay routes: the relay owns the list, this machine owns the ports. Fetch the list on
    // startup, whenever the relay connection comes back, and periodically; reconcile
    // `proxy-routes.json`, ask local services to serve the listeners, and publish the names in
    // machine metadata so the App's profile picker offers them.
    const RELAY_ROUTES_REFRESH_MS = 5 * 60_000;
    const RELAY_ROUTES_RETRY_MS = 30_000;
    let relayRoutesTimer: ReturnType<typeof setInterval> | null = null;
    let relayRoutesInFlight = false;
    let relayRoutesRerun = false;
    let relayRoutesRerunForce = false;
    let relayRoutesLastAttemptAt = 0;
    let relayRoutesLastSuccessAt = 0;
    let relayRoutesKnown: ReturnType<typeof reconcileLocalRoutes>['routes'] | null = null;
    let relayRoutesServicesPid: number | null | undefined;
    let relayRoutesMetadataDirty = false;
    let relayRoutesServicesSynced = false;
    const syncRelayRoutes = async (options: { force?: boolean } = {}): Promise<void> => {
      if (!configuration.relayUrl || credentials.encryption.type !== 'dataKey') return;
      if (relayRoutesInFlight) {
        relayRoutesRerun = true;
        relayRoutesRerunForce = relayRoutesRerunForce || options.force === true;
        return;
      }
      const now = Date.now();
      const servicesPid = readServicesState()?.pid;
      const servicesChanged = servicesPid !== undefined && servicesPid !== relayRoutesServicesPid;
      const needsFetch = options.force
        || relayRoutesKnown === null
        || now - relayRoutesLastSuccessAt >= RELAY_ROUTES_REFRESH_MS;
      const fetchAllowed = options.force
        || relayRoutesLastAttemptAt === 0
        || now - relayRoutesLastAttemptAt >= (relayRoutesKnown === null ? RELAY_ROUTES_RETRY_MS : RELAY_ROUTES_REFRESH_MS);
      const shouldFetch = needsFetch && fetchAllowed;
      const needsMetadata = relayRoutesMetadataDirty && relayRoutesServicesSynced && apiMachineRef !== null;
      if (!shouldFetch && !servicesChanged && !needsMetadata) return;
      relayRoutesInFlight = true;
      try {
        let routes = relayRoutesKnown;
        let routesChanged = false;
        if (shouldFetch) {
          relayRoutesLastAttemptAt = Date.now();
          let names: string[];
          try {
            names = await fetchRelayRoutes({
              relayUrl: configuration.relayUrl,
              machineKey: credentials.encryption.machineKey,
            });
          } catch (error) {
            logger.debug('[DAEMON RUN] relay routes unavailable:', error);
            return;
          }
          const reconciled = reconcileLocalRoutes(
            join(configuration.happyHomeDir, 'proxy-routes.json'),
            names,
          );
          routes = reconciled.routes;
          routesChanged = reconciled.changed;
          relayRoutesLastSuccessAt = Date.now();
          relayRoutesKnown = routes;
          if (routesChanged) {
            relayRoutesMetadataDirty = true;
            logger.info(`[DAEMON RUN] relay routes synced: ${routes.map((route) => route.name).join(', ') || '(none)'}`);
          }
        }
        if (routes && (shouldFetch || servicesChanged)) {
          const applied = await replaceServicesNamedRoutes(routes);
          if (applied === null) {
            logger.debug('[DAEMON RUN] Could not sync named routes to local services');
            relayRoutesServicesPid = null;
            relayRoutesServicesSynced = false;
            return;
          }
          relayRoutesServicesPid = readServicesState()?.pid ?? null;
          relayRoutesServicesSynced = true;
        }
        if (relayRoutesMetadataDirty && relayRoutesServicesSynced && apiMachineRef) {
          try {
            await apiMachineRef.syncStaticMachineMetadata();
            relayRoutesMetadataDirty = false;
          } catch (error) {
            logger.debug('[DAEMON RUN] Could not publish relay routes in machine metadata:', error);
          }
        }
      } catch (error) {
        logger.debug('[DAEMON RUN] relay routes sync failed:', error);
      } finally {
        relayRoutesInFlight = false;
        if (relayRoutesRerun) {
          relayRoutesRerun = false;
          const force = relayRoutesRerunForce;
          relayRoutesRerunForce = false;
          void syncRelayRoutes(force ? { force: true } : {});
        }
      }
    };
    void syncRelayRoutes();
    relayRoutesTimer = setInterval(() => { void syncRelayRoutes(); }, 30_000);
    relayRoutesTimer.unref?.();

    if (configuration.enableLan) {
      if (credentials.encryption.type !== 'dataKey') {
        // LAN auth is a challenge-response keyed on the machine key, which only dataKey
        // credentials have. The account secret is not a substitute — it decrypts every
        // session — and keying the HMAC on an absent key would be attacker-computable.
        logger.warn('[DAEMON RUN] HAPPY_LAN_ENABLED ignored: LAN auth requires dataKey credentials');
      } else {
        try {
          const accountFingerprint = accountFingerprintOf(credentials.encryption.publicKey);
          // Captured here because the narrowing on `credentials.encryption` does not survive
          // into the callback below.
          const accountPublicKey = credentials.encryption.publicKey;
          /**
           * The account's *signing* public key — ed25519, not the curve25519 box key above.
           *
           * Account proofs are `crypto_sign_detached` signatures; verifying them with the box
           * key can only ever return false, which is why this route never worked. The App now
           * appends the signing key when it pairs a terminal; a terminal paired before that has
           * none, and can be given one for debugging with HAPPY_ACCOUNT_SIGNING_PUBLIC_KEY
           * (base64) — the App logs its key when it signs a proof.
           */
          const signKeyOverride = process.env.HAPPY_ACCOUNT_SIGNING_PUBLIC_KEY;
          const accountSignPublicKey = credentials.encryption.signPublicKey
            ?? (signKeyOverride ? decodeBase64(signKeyOverride) : undefined);
          if (accountSignPublicKey) {
            logger.debug(`[DAEMON RUN] account proof: verifying with ed25519 key ${encodeBase64(accountSignPublicKey).slice(0, 12)}…`);
          } else {
            logger.debug('[DAEMON RUN] account proof: no signing public key (pair again, or set HAPPY_ACCOUNT_SIGNING_PUBLIC_KEY); side-effecting LAN routes will refuse');
          }
          /**
         * What this daemon can say about the sessions it runs.
         *
         * One function, two consumers: the LAN API serves it to a reader that asks this machine
         * directly, and the relay publishes it so an App can list every machine's sessions through
         * the one relay connection it holds. Both want exactly the same summary.
         */
        /**
         * Wrapped session keys, by CLI tag.
         *
         * `readSessionKey` is a disk read and `libsodiumEncryptForPublicKey` is a box; the roster
         * is rebuilt every few seconds and published to the relay, so doing either per publish
         * per session would be a filesystem and crypto loop. A session key never changes.
         */
        const wrappedKeyByTag = new Map<string, string>();
        const wrappedSessionKey = (tag: string | undefined): string | undefined => {
          if (!tag) return undefined;
          const cached = wrappedKeyByTag.get(tag);
          if (cached) return cached;
          try {
            const key = readSessionKey(tag);
            if (!key) return undefined;
            const wrapped = libsodiumEncryptForPublicKey(key, accountPublicKey);
            const blob = new Uint8Array(wrapped.length + 1);
            blob[0] = 0;
            blob.set(wrapped, 1);
            const encoded = encodeBase64(blob);
            wrappedKeyByTag.set(tag, encoded);
            return encoded;
          } catch {
            return undefined;
          }
        };
        const sessionSummaries = (): LanSessionSummary[] => {
          const now = Date.now();
          const capabilitySnapshot = capabilityRegistry.snapshot();
          const guiCapabilityAvailable = capabilityRegistry.isAvailable(GUI_CAPABILITY_ID);
          const capabilityActivationsFor = (summary: LanSessionSummary): CapabilityActivation[] | undefined => {
            const names = new Set(
              [summary.happySessionId, summary.serverSessionId, summary.sessionUid, summary.tag]
                .filter((name): name is string => typeof name === 'string' && name.length > 0),
            );
            if (names.size === 0) return undefined;
            const matches = (record: {
              happySessionId?: string;
              wireId?: string;
              sessionUid?: string;
              sessionTag?: string;
            }): boolean => [record.happySessionId, record.wireId, record.sessionUid, record.sessionTag]
              .some((name) => name !== undefined && names.has(name));
            for (const tracked of pidToTrackedSession.values()) {
              if (matches(tracked) && tracked.capabilityActivations !== undefined) {
                return tracked.capabilityActivations;
              }
            }
            for (const name of names) {
              const stored = sessions[name];
              if (stored?.capabilityActivations !== undefined) return stored.capabilityActivations;
              const stopped = stoppedSessions.get(name);
              if (stopped?.capabilityActivations !== undefined) return stopped.capabilityActivations;
            }
            for (const stored of Object.values(sessions)) {
              if (stored.capabilityActivations === undefined) continue;
              if ((stored.sessionUid !== undefined && names.has(stored.sessionUid))
                || (stored.serverSessionId !== undefined && names.has(stored.serverSessionId))
                || (stored.sessionTag !== undefined && names.has(stored.sessionTag))) {
                return stored.capabilityActivations;
              }
            }
            return undefined;
          };
          // One projection for every row, whichever source it came from. `statusFor` is only the
          // lookup: the rules live in `sessionStatusOf`, so the live list, the persisted roster
          // and a control result cannot drift apart.
          const statusFor = (
            sessionId: string | undefined,
            tag: string | undefined,
            facts: Omit<SessionStatusFacts, 'stored' | 'now' | 'desired' | 'reconciliation'>,
          ) => {
            const stored = sessionId ? sessions[sessionId] : undefined;
            // The log is what the machine wants; the facts are what it can see. Every row carries
            // both, so a reader can tell a settled row from one this daemon is still working on.
            const spec = specFor(sessionId, tag);
            const progress = spec === undefined
              ? undefined
              : reconcileProgress.get(spec.tag ?? spec.sessionId ?? '');
            const blocked = spec !== undefined
              && progress?.blocked !== undefined
              && progress.generation === spec.generation
              ? progress
              : undefined;
            return sessionStatusOf({
              ...facts,
              // The newest want is the revision the phase is being reconciled against. A tracked
              // process still carrying the previous one is exactly the gap this exposes.
              ...(spec ? { generation: spec.generation } : {}),
              ...(stored ? {
                stored: {
                  origin: stored.origin,
                  status: stored.status,
                  exitReason: stored.exitReason,
                  exitTime: stored.exitTime,
                  lastHeartbeat: stored.lastHeartbeat,
                  updatedAt: stored.updatedAt,
                  generation: stored.generation,
                },
              } : {}),
              ...(spec ? {
                desired: { lifecycle: spec.lifecycle, generation: spec.generation, at: spec.at },
              } : {}),
              ...(blocked?.blocked ? {
                reconciliation: {
                  reason: blocked.blocked.reason,
                  since: blocked.blocked.at,
                  attempts: blocked.attempts,
                  blocked: true,
                },
              } : {}),
              now,
            });
          };
          /**
           * Project the desktop requirement from the same hierarchy the reconciler acts on.
           *
           * The lifecycle spec is the durable desired state, so an explicit false can move a row
           * out of the desktop; without a spec value the live record and persisted session answer.
           */
          const withDesktopState = (summary: LanSessionSummary): LanSessionSummary => {
            const spec = specFor(
              summary.happySessionId ?? summary.serverSessionId ?? summary.sessionUid,
              summary.tag,
            );
            const required = firstDefinedBoolean(
              spec?.requiresDesktop,
              summary.desktop?.required,
            ) === true;
            if (!required) {
              if (summary.desktop === undefined && summary.capabilities === undefined) return summary;
              const { desktop: _drop, capabilities: _dropCapabilities, ...rest } = summary;
              return rest;
            }
            return { ...summary, desktop: { required: true, available: guiCapabilityAvailable } };
          };
          // The restart timestamp, with the grace readers apply. Expiry is normally removed
          // elsewhere; checking here as well is what keeps the list and a control result from
          // disagreeing during the sweep.
          const restartingSinceOf = (sessionId: string | undefined): number | undefined => {
            if (!sessionId) return undefined;
            const at = restartingStartedAt.get(sessionId);
            return at !== undefined && now - at < RESTARTING_TTL_MS ? at : undefined;
          };
          const summaries: LanSessionSummary[] = [...pidToTrackedSession.values()]
            // A session is listed as soon as the daemon knows it, not once the server acknowledges
            // it. It has a tag from spawn but no server id until the server answers -- and while
            // the server is down that is exactly the session a reader most needs to see. Filtering
            // on the id is what made a waiting session vanish from the LAN list, the relay hub and
            // the App at once. Only a session with neither name is dropped: nothing could ask for it.
            .filter(session => session.happySessionId !== undefined || session.sessionTag !== undefined)
            .map((session): LanSessionSummary => {
              const isAlive = session.exitTime
                ? false
                : (() => { try { process.kill(session.pid, 0); return true; } catch { return false; } })();
              const restartingSince = restartingSinceOf(session.happySessionId);
              const status = statusFor(session.happySessionId, session.sessionTag, {
                // A tracked session that has exited is still in the index for a moment; the record
                // and the exit, not the index, are what describe it then.
                ...(isAlive ? { live: { pid: session.pid, spawnTime: session.spawnTime, lastHeartbeat: session.lastHeartbeat } } : {}),
                registered: session.happySessionId !== undefined,
                ...(restartingSince !== undefined ? { restartingSince } : {}),
                ...(session.generation !== undefined ? { generation: session.generation } : {}),
              });
              const wireId = session.wireId ?? session.happySessionId;
              const mirrored = wireId ? lanSessionState.get(wireId) : undefined;
              const storedDesktop = (wireId ? sessions[wireId] : undefined)
                ?? (session.happySessionId ? sessions[session.happySessionId] : undefined)
                ?? (session.sessionUid ? sessions[session.sessionUid] : undefined);
              // A row with no server id, or one whose stable wire address is its uid, is local-first
              // for the reader: the App must key it by uid and, once adopted, read the server id as
              // an attribute rather than moving the row.
              const localFirst = session.localFirst === true
                || session.happySessionId === undefined
                || (session.wireId !== undefined && session.wireId !== session.happySessionId);
              return {
              ...(session.happySessionId ? { happySessionId: session.happySessionId } : {}),
              ...(session.sessionTag ? { tag: session.sessionTag } : {}),
              ...(session.sessionUid ? { sessionUid: session.sessionUid } : {}),
              ...(localFirst ? { localFirst: true } : {}),
              ...(session.happySessionId && wireId && session.happySessionId !== wireId
                ? { serverSessionId: session.happySessionId }
                : {}),
              directory: session.directory ?? '',
              agent: session.agent ?? '',
              startedBy: String(session.startedBy),
              // The session's own metadata, mirrored here when it last updated, and only when the
              // server has named the session — there is nothing mirrored before that.
              // The mode lives in the durable record as well as on the tracked session: a
              // process that survived a daemon restart is re-registered on a path that has not
              // read the flag back, and the roster must not start claiming it is not a desktop
              // session just because the daemon was restarted.
              ...(firstDefinedBoolean(session.requiresDesktop, storedDesktop?.requiresDesktop)
                ? { desktop: { required: true, available: guiCapabilityAvailable } }
                : {}),
              ...(mirrored?.metadata
                ? {
                    metadataVersion: mirrored.metadata.version,
                    metadata: mirrored.metadata.value,
                  }
                : {}),
              // The session's agentState, mirrored the same way. `lanSocket` lives here: a reader
              // that has it can choose LAN/relay for a session the server has not described yet.
              ...(mirrored?.agentState
                ? {
                    agentStateVersion: mirrored.agentState.version,
                    agentState: mirrored.agentState.value,
                  }
                : {}),
              // The list needs the name before it needs messages; carrying the key is what lets
              // the App open the metadata the roster already has.
              ...((() => {
                const wrapped = wrappedSessionKey(session.sessionTag);
                return wrapped ? { dataEncryptionKey: wrapped } : {};
              })()),
              isAlive,
              lastHeartbeat: session.lastHeartbeat,
              // The tail of the session's own log, cached by the helper until the segment moves.
              // `updatedAt` is not a substitute: it advances for state writes that are not messages.
              ...(session.sessionTag
                ? (() => {
                    const lastMessageAt = readSessionLogLastEntryAt(session.sessionTag!, machineId);
                    return lastMessageAt !== undefined ? { lastMessageAt } : {};
                  })()
                : {}),
              ...(restartingSince !== undefined ? { restartingSince } : {}),
              ...status,
              };
            });
          // And every session this machine has on disk that is not among them. A process exiting
          // changes whether a session is alive, not whether it exists — only archiving means that
          // — so the durable store is what this list is of, and the live index above is what says
          // which of them are running. See `mergeSessionRoster` for what a reboot did without it.
          const roster = mergeSessionRoster(summaries, sessions, archivedSessionIds, {
            desktopAvailable: guiCapabilityAvailable,
          });
          summaries.length = 0;
          summaries.push(...roster.map((summary): LanSessionSummary => {
            // The lineage's public name rides with every row that has a tag, whichever store the
            // row came from: a reader that keys a deletion by lineage needs it on the disk-only
            // rows too, which are exactly the ones an App reads after a reboot.
            const uid = summary.sessionUid ?? sessionUidOfTag(summary.tag);
            const lastMessageAt = summary.lastMessageAt
              ?? (summary.tag ? readSessionLogLastEntryAt(summary.tag, machineId) : undefined);
            const named = {
              ...summary,
              ...(uid !== undefined ? { sessionUid: uid } : {}),
              ...(lastMessageAt !== undefined ? { lastMessageAt } : {}),
            };
            // The live rows above already carry a phase; a row that came only from disk has no
            // process behind it, so it is projected from the record and whatever restart is in
            // flight. Liveness is never inferred from the store here: `isAlive` stays the overlay's
            // answer, and the status is derived from the same facts.
            if (summary.phase !== undefined) {
              return named;
            }
            const restartingSince = restartingSinceOf(summary.happySessionId);
            return {
              ...named,
              ...(restartingSince !== undefined ? { restartingSince } : {}),
              ...statusFor(summary.happySessionId, summary.tag, {
                registered: false,
                ...(restartingSince !== undefined ? { restartingSince } : {}),
              }),
            };
          }));
          // A session being restarted is not tracked for part of that: the old process has been
          // signalled and the new one has not registered yet. Left out, it would vanish from the
          // list — and vanishing is how a restart reads from outside, which is the reading this
          // exists to replace. So the ones this daemon is restarting are added back, not alive and
          // saying why.
          const tracked = new Set(summaries.map(summary => summary.happySessionId));
          for (const [id, at] of restartingStartedAt) {
            if (now - at < RESTARTING_TTL_MS && !tracked.has(id)) {
              const tag = sessions[id]?.sessionTag;
              const uid = sessionUidOfTag(tag);
              summaries.push({
                happySessionId: id,
                ...(uid !== undefined ? { sessionUid: uid } : {}),
                directory: '',
                agent: '',
                startedBy: 'daemon',
                isAlive: false,
                restartingSince: at,
                ...(sessions[id]?.requiresDesktop
                  ? { desktop: { required: true, available: guiCapabilityAvailable } }
                  : {}),
                ...statusFor(id, tag, { restartingSince: at }),
              });
            }
          }
          // And the spawns that have not become sessions yet. A create has no id and may have no
          // process — the tag is all it has — which is exactly the row a reader needs to see the
          // session at the moment it is asked for. A restart's row already exists under its id,
          // so only the names not already listed are added: the same session must not appear
          // twice with two phases.
          const listedTags = new Set(summaries.map(summary => summary.tag));
          const listedIds = new Set(summaries.map(summary => summary.happySessionId));
          for (const spec of pendingSpawns.values()) {
            if (listedTags.has(spec.tag)) continue;
            if (spec.replacesSessionId !== undefined && listedIds.has(spec.replacesSessionId)) continue;
            const uid = sessionUidOfTag(spec.tag);
            summaries.push({
              tag: spec.tag,
              ...(uid !== undefined ? { sessionUid: uid } : {}),
              // No server id exists yet; the reader keys this row by the uid the spec minted.
              localFirst: true,
              directory: spec.directory,
              agent: spec.agent,
              startedBy: 'daemon',
              isAlive: false,
              ...(spec.requiresDesktop ? { desktop: { required: true, available: guiCapabilityAvailable } } : {}),
              ...statusFor(spec.replacesSessionId, spec.tag, {
                schedulingSince: spec.requestedAt,
                generation: spec.generation,
              }),
            });
          }
          return summaries.map((summary): LanSessionSummary => {
            const normalized = withDesktopState(summary);
            // Publish the capability comparison for every row, including the empty requirement
            // set. Readers need to tell "this session declares no requirements" from an older
            // daemon that never sent a capability view — otherwise withdrawing a requirement
            // would be overridden by stale session metadata.
            return {
              ...normalized,
              capabilities: resolveSessionCapabilityView(
                requirementsFromLegacyRequiresDesktop(normalized.desktop?.required === true),
                capabilitySnapshot,
                capabilityActivationsFor(normalized),
              ),
            };
          });
        };

        /**
         * The roster as the relay's directory carries it — the four fields it serves, and nothing
         * else. See `daemon/relay/directory.ts` for why the narrowing happens on this side.
         *
         * The LAN's list is deliberately not narrowed the same way: a reader there also gets the
         * encrypted metadata and the wrapped session key, which is what lets it render a row
         * without the server.
         */
        const sessionDirectory = (): DirectorySession[] => directoryRows(sessionSummaries());

        // The sidecar control channel. Started here because this block already establishes the
        // daemon's local identity (account key, home directory); the sidecar itself is not tied to
        // the LAN, and this moves out of this block once the client half exists.
        const sidecarProviderId = guiProviderId(localUid);
        sidecarHub = new SidecarHub({
          socketPath: join(configuration.happyHomeDir, 'sidecar.sock'),
          expectedUid: localUid,
          // The client half does not exist yet: a spawn is recorded and refused, never silently
          // dropped, so the protocol can be exercised before sessions can be started through it.
          onSpawn: (request) => {
            logger.debug(`[SIDECAR] spawn requested for ${request.sessionId} (client not wired yet)`);
            sidecarHub?.send({ t: 'error', requestId: request.requestId, code: 'not-implemented', message: 'the daemon cannot start sessions through the sidecar yet' });
          },
          onSignal: (sessionId) => logger.debug(`[SIDECAR] signal requested for ${sessionId} (not wired yet)`),
          onEvent: (frame) => {
            logger.debug(`[SIDECAR] event ${frame.t}`);
            if (frame.t === 'exit') {
              // The sidecar was the parent; the daemon still owns the record and its cleanup.
              onChildExited(frame.pid, frame.code, frame.signal);
            }
          },
          onCapabilityProvider: (provider) => {
            if (provider) {
              capabilityRegistry.setProvider(provider);
            } else {
              capabilityRegistry.removeProvider(sidecarProviderId);
            }
          },
          log: (message) => logger.debug(message),
        });
        sidecarHub.start();

        /**
         * Read-only grants for HTML previews, by token.
         *
         * The URL an iframe loads carries one: its subresource requests cannot carry the account's
         * proof, so the grant is the URL. Bound to the session's working tree, read-only, and
         * short-lived — a copied URL stops working, and a token past its window buys nothing.
         */
        const PREVIEW_TOKEN_TTL_MS = 30 * 60_000;
        const PREVIEW_TOKEN_LIMIT = 8;
        const previewTokens = new Map<string, { sessionId: string; directory: string; expiresAt: number }>();
        const directoryOfSession = (sessionId: string): string | null => {
          const live = [...pidToTrackedSession.values()]
            .find((session) => session.happySessionId === sessionId)?.directory;
          return live || sessions[sessionId]?.directory || null;
        };

        // Federation lives beside the LAN API: the App installs links over the same channel, and
        // linked peers reach the daemon through the relay onto the same port. It is built before
        // the server so its routes can delegate to a live service from the first request.
        const federation = createFederationService({
          identity: deriveFederationIdentity(machineId, credentials.encryption.machineKey),
          relayUrl: configuration.relayUrl ?? '',
        });
        federationService = federation;

        const machineKey = credentials.encryption.machineKey;
        const wrappedMachineKeyBytes = libsodiumEncryptForPublicKey(machineKey, accountPublicKey);
        const wrappedMachineKeyBlob = new Uint8Array(wrappedMachineKeyBytes.length + 1);
        wrappedMachineKeyBlob[0] = 0; // version byte, matching api.ts and /lan/history
        wrappedMachineKeyBlob.set(wrappedMachineKeyBytes, 1);
        const wrappedMachineDataKey = encodeBase64(wrappedMachineKeyBlob);

        const started = await startLanServer({
            secret: machineKey,
            machineId,
            accountFingerprint,
            getMachine: () => {
              const machine = currentMachine;
              if (!machine) {
                return null;
              }
              return {
                dataEncryptionKey: wrappedMachineDataKey,
                ...(machine.metadata
                  ? {
                      metadata: encodeBase64(encrypt(machineKey, 'dataKey', machine.metadata)),
                      metadataVersion: machine.metadataVersion,
                    }
                  : { metadataVersion: machine.metadataVersion }),
                daemonState: machine.daemonState
                  ? encodeBase64(encrypt(machineKey, 'dataKey', machine.daemonState))
                  : null,
                daemonStateVersion: machine.daemonStateVersion,
              };
            },
            port: configuration.lanPort,
            getSnapshot: (known?: LanSnapshotKnownVersions) => {
              // The mirror is keyed by the address readers use, which for a local-first session
              // is the uid even after the server names it. Collecting only `happySessionId`
              // made the snapshot prune exactly those rows, so a connecting reader lost the
              // metadata/agentState (`lanSocket` included) on every reconnect.
              const live = new Set<string>();
              for (const tracked of pidToTrackedSession.values()) {
                if (tracked.happySessionId) live.add(tracked.happySessionId);
                if (tracked.wireId) live.add(tracked.wireId);
                if (tracked.sessionUid) live.add(tracked.sessionUid);
                if (tracked.sessionTag) live.add(tracked.sessionTag);
              }
              const frames: Array<{ event: 'update' | 'ephemeral'; payload: unknown }> = [];
              for (const [id, state] of lanSessionState) {
                if (!live.has(id)) {
                  lanSessionState.delete(id);
                  continue;
                }
                const { activity } = state;
                // A reader that told us which versions it already holds gets only what moved.
                // Nothing left to send means no update frame at all; its activity, when present,
                // is still delivered as the tiny ephemeral below.
                const stateToSend = filterLanSnapshotState(state, known?.[id]);
                if (stateToSend.metadata || stateToSend.agentState) {
                  frames.push({
                    event: 'update',
                    payload: {
                      id: `lan-${++lanEventCounter}`,
                      seq: 0,
                      body: { t: 'update-session', id, ...stateToSend },
                      createdAt: Date.now(),
                    },
                  });
                }
                // The activity is an ephemeral on the live channel, so a late reader gets it in
                // the same shape and the App's existing handler applies it unchanged.
                if (activity) {
                  frames.push({
                    event: 'ephemeral',
                    payload: { type: 'activity', id, ...activity },
                  });
                }
              }
              // A reader that connects in the middle of a restart would otherwise never hear about
              // it: the push went out before it was listening. Same fact, same shape, handed over
              // with the rest of the session state instead of waited for.
              for (const id of restartingStartedAt.keys()) {
                frames.push({
                  event: 'update',
                  payload: {
                    id: `lan-${++lanEventCounter}`,
                    seq: 0,
                    body: { t: 'update-session', id, restartingAt: restartingStartedAt.get(id) } satisfies UpdateSessionBody,
                    createdAt: Date.now(),
                  },
                });
              }
              return frames;
            },
            getSessions: sessionSummaries,
            getCapabilities: () => capabilityRegistry.snapshot(),
            cliProxyService,
            memory: {
              graph: async () => {
                const response = await callMemoryService({ type: 'graph' });
                if (!response) throw new Error('memory service is unavailable');
                if (response.ok === false) throw new Error(String(response.error ?? 'memory graph failed'));
                return response.graph;
              },
              entityDetail: async (entityId) => {
                const response = await callMemoryService({ type: 'entity', entityId });
                if (!response) throw new Error('memory service is unavailable');
                if (response.ok === false) return undefined;
                return response.entity;
              },
              ...memoryRequestHandlers,
            },
            getTombstones,
            // Starting a session is a machine operation; the server's RPC is one route to it, not
            // the only one. Same handler, same refusals, whichever channel the App reaches.
            spawnSession,
            // The App's delete and archive land here: each is a transaction in this machine's log,
            // replayed to the server only when it has an effect there (a deletion does, an archive
            // does not).
            deleteSession,
            archiveSession,
            // The same handler the control server and the server route call, so a restart means one
            // thing however it was asked for — including every refusal, which is where the rules
            // about archived sessions and sessions with live processes live.
            restartSession,
            updateSessionRequirements,
            // Control calls that act *inside* a running session, forwarded to its own process over
            // the socket it already holds open. The daemon adds nothing but the routing: it cannot
            // read the parameters, and the handlers are the same ones the server's rpc-call reaches,
            // so a permission answered over the LAN is answered exactly as one answered over the
            // server. Refused when no live session has that id — the one thing the caller needs told
            // apart, since it cannot otherwise know whether anybody was asked.
            // Authorising the side-effecting routes by the *account* rather than by the machine key
            // every paired device holds. The material is already here: the account's public key is
            // what the mDNS account fingerprint is derived from.
            accountProof: {
              verify: (message, signature) => {
                try {
                  if (!accountSignPublicKey) {
                    return false;
                  }
                  return nacl.sign.detached.verify(
                    new TextEncoder().encode(message),
                    decodeBase64(signature),
                    accountSignPublicKey,
                  );
                } catch {
                  // A malformed signature is a refusal, not a crash on a route anyone can reach.
                  return false;
                }
              },
              nonceSeen: (nonce) => accountProofNonces.has(nonce),
              rememberNonce: (nonce) => {
                accountProofNonces.set(nonce, Date.now());
                // Pruned here rather than on a timer: a nonce only has to outlive the window its
                // signature was good for, and this is the only moment the set grows.
                for (const [seen, at] of accountProofNonces) {
                  if (Date.now() - at > ACCOUNT_PROOF_WINDOW_MS) {
                    accountProofNonces.delete(seen);
                  }
                }
              },
            },
            federation: {
              identity: () => federation.identity(),
              status: () => federation.status(),
              link: (body) => federation.link(body),
              unlink: (body) => federation.unlink(body),
              peer: (body) => federation.peer(body),
            },
            lifecycle: {
              revision: () => lifecycleLog.revision(),
              entriesSince: (since: number) => lifecycleLog.entriesSince(since),
            },
            onSessionControl: ({ sessionId, method, params }) => {
              if (activeSessionsBySessionId(sessionId).length === 0) {
                return false;
              }
              return sendToLiveSession(sessionId, { type: 'rpc', rpc: { method, params } });
            },
            onSessionRpc: async ({ sessionId, method, params }) => {
              const target = namesOfLiveSession(sessionId).find((name) => isSessionConnected(name));
              if (!target) {
                return { ok: false, error: 'no live session by that id on this machine', reason: 'absent' };
              }
              return requestSessionRpc(target, method, params);
            },
            onAgentApiRequest: async ({ sessionId, request }) => {
              const target = namesOfLiveSession(sessionId).find((name) => isSessionConnected(name));
              if (!target) {
                return { ok: false, error: 'no live happy-agent session by that id on this machine', reason: 'absent' };
              }
              return requestAgentApi(target, request);
            },
            onMachineRpc: async ({ method, params }) => {
              const client = apiMachineRef;
              if (!client) {
                return { ok: false, error: 'machine is not ready' };
              }
              try {
                return { ok: true, result: await client.handleRpc(method, params) };
              } catch (error) {
                return { ok: false, error: error instanceof Error ? error.message : String(error) };
              }
            },
            onMachineMetadataUpdate: async (request) => {
              const client = apiMachineRef;
              if (!client) {
                return { result: 'error', message: 'machine is not ready' };
              }
              return await client.updateMachineMetadataFromLan(request);
            },
            // The daemon is the only party that knows both what it is running and what is on disk,
            // and the two differ whenever the bundle was rebuilt under it. Read per request, since
            // rebuilding is exactly what happens while it runs.
            versionState: () => versionStateOf(BUILD_VERSION, versionArtifacts(), (path) => {
              try {
                return readFileSync(path, 'utf-8');
              } catch {
                return null;
              }
            }),
            onSend: ({ sessionId, localId, content }) => {
              // Hand it to the session that owns it. The session routes it exactly as a
              // server-delivered message, so its own outgoing sync then carries it to the server —
              // which is what keeps the two channels in agreement without the App writing twice.
              const delivered = sendToLiveSession(sessionId, {
                type: 'deliver',
                deliver: { sessionId, localId, content },
              });
              logger.debug(
                `[DAEMON RUN] LAN user message for ${sessionId}: ${delivered ? 'delivered to session' : 'no live session socket'}`,
              );
              if (!delivered) {
                // Nobody will ever send a verdict for a message no session received, so say so now
                // rather than leaving the App to time out and call it an unexplained failure.
                lanServer?.broadcast('delivered', { sessionId, localId, delivered: false });
              }
            },
            getHistory: (address, query) => {
              // Two ways in. By session id is what a client learns from the server; by tag is
              // the CLI's own identity, which exists before the server has ever answered -- so a
              // session waiting out a server stall is still reachable. Neither requires the
              // session to be tracked: the log is keyed by (tag, site) on disk, so both survive a
              // daemon restart. See `sessionTagOf` for why the id side has to read two stores.
              const tag = 'tag' in address
                ? address.tag
                : sessionTagOf(address.sessionId, pidToTrackedSession.values(), sessions);
              if (!tag) {
                return null; // not reported yet -- the client should retry, not give up
              }
              if (!hasSessionLog(tag, machineId)) {
                return null; // no local log: a 404 lets the reader fall back to the server
              }
              // The hashed key store is the authoritative one: it is what the CLI actually
              // encrypts with. The legacy `<agent>-session-key-<tag>` files are a parallel
              // store used by the A2A path and are not guaranteed to exist.
              const sessionKey = readSessionKey(tag);
              if (!sessionKey) {
                return null; // rotated or never persisted; the history is unreadable
              }
              const wrapped = libsodiumEncryptForPublicKey(sessionKey, accountPublicKey);
              const dataEncryptionKey = new Uint8Array(wrapped.length + 1);
              dataEncryptionKey.set([0], 0); // version byte, matching api.ts
              dataEncryptionKey.set(wrapped, 1);
              // A bounded repair addressed by our own coordinates: the writer's counters. It
              // reads the plaintext `(site, n)` mirror beside each ciphertext, so the answer
              // neither depends on the server's sequence nor needs a page of decryption to find
              // the missing entries. The page fields do not describe a range and are left empty.
              if (query.fromN !== undefined && query.toN !== undefined && query.site !== undefined) {
                const entries = readSessionLogRange({
                  tag,
                  site: machineId,
                  fromN: query.fromN,
                  toN: query.toN,
                  maxEntries: query.maxEntries,
                });
                return {
                  tag,
                  dataEncryptionKey: encodeBase64(dataEncryptionKey),
                  entries,
                  cursor: '',
                  older: '',
                  hasNewer: false,
                  hasOlder: false,
                  reset: false,
                };
              }
              const page = readSessionLogPage({
                tag,
                site: machineId,
                since: query.since,
                before: query.before,
                maxEntries: query.maxEntries,
                subagent: query.subagent,
                mainThread: query.mainThread,
              });
              return {
                tag,
                dataEncryptionKey: encodeBase64(dataEncryptionKey),
                // The page as *messages*, not as wire traffic: the log records both directions,
                // and this is the boundary where the reader stops paying for that. See
                // `collapseSessionLogEntries`.
                entries: collapseSessionLogEntries(page.entries),
                cursor: page.cursor,
                older: page.older,
                hasNewer: page.hasNewer,
                hasOlder: page.hasOlder,
                reset: page.reset,
              };
            },
            listSubagents: (address) => {
              // Same tag resolution as the history read above: a stream is listed from the log the
              // tag files, so a session the server has not named is still listable.
              const tag = 'tag' in address
                ? address.tag
                : sessionTagOf(address.sessionId, pidToTrackedSession.values(), sessions);
              if (!tag) {
                return null;
              }
              return listSessionSubagents({ tag, site: machineId });
            },
            getToolContent: async ({ sessionId, callId }) => {
              // The session's own directory, which the daemon pinned at spawn and the persisted
              // record keeps after a restart. A session this machine never ran has no content
              // anywhere, and the 404 sends the caller to the server.
              const live = [...pidToTrackedSession.values()]
                .find((session) => session.happySessionId === sessionId)?.directory;
              const directory = live || sessions[sessionId]?.directory;
              if (!directory) {
                return null;
              }
              const readJson = async (path: string): Promise<unknown> => {
                try {
                  return JSON.parse(await fs.readFile(path, 'utf8')) as unknown;
                } catch {
                  return undefined;
                }
              };
              const base = join(directory, '.happy', 'tool-content');
              const args = await readJson(join(base, `${callId}.json`));
              const result = await readJson(join(base, `${callId}_result.json`));
              return args === undefined && result === undefined ? null : { args, result };
            },
            getSessionFile: async ({ sessionId, path }) => {
              // The directory the daemon pinned at spawn, for the same reason as tool content: a
              // session this machine never ran has no working tree here, and the 404 sends the
              // caller to the server, which still has the session process.
              const live = [...pidToTrackedSession.values()]
                .find((session) => session.happySessionId === sessionId)?.directory;
              const directory = live || sessions[sessionId]?.directory;
              if (!directory) {
                return null;
              }
              // A relative path is relative to the session's working tree; an absolute one is
              // allowed only when it is inside it. This is the same check the session's own
              // `readFile` RPC makes, which is the point: the LAN route must not offer more.
              const validation = validatePath(path, directory);
              if (!validation.valid) {
                logger.debug(`[lan] file refused ${sessionId}: ${validation.error}`);
                return null;
              }
              const absolute = resolve(directory, path);
              try {
                const info = await fs.stat(absolute);
                if (info.isDirectory()) {
                  // Distinct from "no such file": the path is real, the request is wrong. A client
                  // that tapped a folder should be told that, not told this machine never had it.
                  return { error: 'is-directory' as const };
                }
                if (!info.isFile()) {
                  return null;
                }
                if (info.size > MAX_SESSION_FILE_BYTES) {
                  return { error: 'too-large', size: info.size };
                }
                const bytes = await fs.readFile(absolute);
                const extension = extname(absolute).slice(1).toLowerCase();
                return {
                  bytes,
                  name: basename(absolute),
                  mime: SESSION_FILE_MIME[extension] ?? 'application/octet-stream',
                };
              } catch {
                return null;
              }
            },
            getSessionListing: async ({ sessionId }) => {
              const live = [...pidToTrackedSession.values()]
                .find((session) => session.happySessionId === sessionId)?.directory;
              const directory = live || sessions[sessionId]?.directory;
              if (!directory) {
                return null;
              }
              // The answers the file browser needs, from the machine that holds the tree, in one
              // round of concurrency. The file crawl prefers the system `rg`: the CLI's bundled
              // launcher spawns node first, which costs more than the crawl itself. The launcher
              // stays as the fallback for a machine with no ripgrep on PATH.
              const [insideWorkTree, unstaged, staged, status, directCrawl] = await Promise.all([
                captureCommand('git', ['rev-parse', '--is-inside-work-tree'], directory),
                captureCommand('git', ['diff', '--numstat', '--no-renames', '--no-ext-diff'], directory),
                captureCommand('git', ['diff', '--cached', '--numstat', '--no-renames', '--no-ext-diff'], directory),
                captureCommand('git', ['status', '--porcelain=v2', '--branch', '--untracked-files=all'], directory),
                captureCommand('rg', ['--files', '--follow'], directory),
              ]);
              // Same rule as the system binary: the launcher reports what rg wrote even when rg
              // reported a partial failure with exit 2. Exit 1 (no matches) writes nothing.
              const crawl = directCrawl.length > 0
                ? directCrawl
                : await runRipgrep(['--files', '--follow'], { cwd: directory })
                  .then((result) => result.stdout)
                  .catch(() => '');
              const gitRepo = insideWorkTree.trim() === 'true';
              const gitStatus = gitRepo ? status : '';
              // The combined shape the App's parser was written against: unstaged, the marker, staged.
              const gitDiff = gitRepo ? `${unstaged}\n---STAGED---\n${staged}` : '';
              let files = crawl;
              let filesTruncated = false;
              if (files.length > LISTING_MAX_FILES_BYTES) {
                const cut = files.lastIndexOf('\n', LISTING_MAX_FILES_BYTES);
                files = files.slice(0, cut > 0 ? cut + 1 : LISTING_MAX_FILES_BYTES);
                filesTruncated = true;
              }
              return { gitRepo, gitStatus, gitDiff, files, ...(filesTruncated ? { filesTruncated } : {}) };
            },
            getSessionFolder: async ({ sessionId, path }) => {
              const live = [...pidToTrackedSession.values()]
                .find((session) => session.happySessionId === sessionId)?.directory;
              const directory = live || sessions[sessionId]?.directory;
              if (!directory) {
                return null;
              }
              // The empty path is the session's own directory: "download the whole tree".
              const validation = validatePath(path, directory);
              if (!validation.valid) {
                return null;
              }
              const target = resolve(directory, path);
              try {
                if (!(await fs.stat(target)).isDirectory()) {
                  return null;
                }
              } catch {
                return null;
              }
              const name = `${(basename(target) || 'project').replace(/[^A-Za-z0-9._-]/g, '_')}.tar.gz`;
              // Packed here rather than file-by-file on the far side. `.git` is the one entry left
              // out: it is the repository's own bookkeeping, routinely larger than the tree, and
              // never what someone asking for a folder means.
              const stream = createTar({
                gzip: true,
                cwd: target,
                portable: true,
                filter: (entry: string) => !entry.split('/').includes('.git'),
              }, ['.']);
              // `tar`'s pack is a minipass stream: Fastify sends it by its `pipe`, and the route's
              // type only promises that much.
              return { stream: stream as unknown as NodeJS.ReadableStream, name };
            },
            createPreview: async ({ sessionId, path }) => {
              const directory = directoryOfSession(sessionId);
              if (!directory) {
                return null;
              }
              // The grant is for the *tree*, not one file: a page's references reach siblings and
              // parents, and the path here is only what the reader asked to open.
              const validation = validatePath(path, directory);
              if (!validation.valid) {
                return null;
              }
              const absolute = resolve(directory, path);
              try {
                if (!(await fs.stat(absolute)).isFile()) {
                  return null;
                }
              } catch {
                return null;
              }
              const now = Date.now();
              for (const [token, grant] of previewTokens) {
                if (grant.expiresAt <= now) previewTokens.delete(token);
              }
              // Bounded: opening and closing previews repeatedly must not accumulate grants.
              if (previewTokens.size >= PREVIEW_TOKEN_LIMIT) {
                const oldest = [...previewTokens.entries()].sort((a, b) => a[1].expiresAt - b[1].expiresAt)[0];
                if (oldest) previewTokens.delete(oldest[0]);
              }
              const token = randomBytes(24).toString('hex');
              const expiresAt = now + PREVIEW_TOKEN_TTL_MS;
              previewTokens.set(token, { sessionId, directory, expiresAt });
              logger.debug(`[lan] preview grant ${sessionId}:${path} ttl=${Math.round(PREVIEW_TOKEN_TTL_MS / 60000)}m`);
              return { token, expiresAt };
            },
            readPreviewFile: async ({ token, path }) => {
              const grant = previewTokens.get(token);
              if (!grant) {
                return null;
              }
              if (grant.expiresAt <= Date.now()) {
                previewTokens.delete(token);
                return null;
              }
              // The same confinement the file route applies, against the directory the grant
              // names: `..`, symlink-free resolution, and absolute paths all end at this check.
              const validation = validatePath(path, grant.directory);
              if (!validation.valid) {
                return null;
              }
              const absolute = resolve(grant.directory, path);
              try {
                const info = await fs.stat(absolute);
                if (!info.isFile() || info.size > MAX_SESSION_FILE_BYTES) {
                  return null;
                }
                const bytes = await fs.readFile(absolute);
                return {
                  bytes,
                  name: basename(absolute),
                  mime: SESSION_FILE_MIME[extname(absolute).slice(1).toLowerCase()] ?? 'application/octet-stream',
                };
              } catch {
                return null;
              }
            },
            getSessionDiff: async ({ sessionId, path }) => {
              const live = [...pidToTrackedSession.values()]
                .find((session) => session.happySessionId === sessionId)?.directory;
              const directory = live || sessions[sessionId]?.directory;
              if (!directory) {
                return null;
              }
              // The same confinement the file route applies: a diff is only offered for a path
              // inside the session's own working tree.
              const validation = validatePath(path, directory);
              if (!validation.valid) {
                logger.debug(`[lan] diff refused ${sessionId}: ${validation.error}`);
                return null;
              }
              // `--` ends git's options, so a path that begins with `-` stays a path.
              const diff = await captureCommand('git', ['diff', '--no-ext-diff', '--', path], directory);
              return { diff };
            },
          });
          lanServer = started;
          if (configuration.relayUrl) {
            const relayUrl = new URL(configuration.relayUrl);
            if (credentials.encryption.type === 'dataKey' && credentials.encryption.signPublicKey) {
              try {
                const accountPublicKey = credentials.encryption.signPublicKey;
                profileVaultClient = createProfileVaultClient({
                  relayUrl: configuration.relayUrl,
                  vaultId: vaultIdOf(accountPublicKey),
                  accountPublicKey,
                  machineKey: credentials.encryption.machineKey,
                  happyHomeDir: configuration.happyHomeDir,
                });
                const syncProfileCodexProjection = () => {
                  if (!profileVaultClient) return;
                  void cliProxyProjection.syncProfileCodexAuths().catch((error) => {
                    logger.debug('[CLI-PROXY] profile codex projection failed:', error);
                  });
                };
                cliProxyProjection.configureProfileCodexAuths({
                  getProfileVault: () => {
                    const vault = profileVaultClient?.snapshot();
                    return vault ? { profiles: vault.profiles } : null;
                  },
                  getCodexAuthContext: (): CliProxyCodexAuthContext | null => {
                    const context = providerUsageContext();
                    if (!context.machineKey || !context.accountSigningPublicKey) return null;
                    return {
                      happyHomeDir: context.happyHomeDir,
                      relayUrl: context.relayUrl,
                      machineKey: context.machineKey,
                      accountSigningPublicKey: context.accountSigningPublicKey,
                    };
                  },
                });
                refreshProfileVault = () => {
                  const client = profileVaultClient;
                  if (!client) return;
                  void client.refresh()
                    .then((vault) => {
                      if (vault && vault.version !== lastProfileVaultVersion) {
                        lastProfileVaultVersion = vault.version;
                        logger.debug(`[profile-vault] loaded version=${vault.version} profiles=${vault.profiles.length}`);
                      }
                      if (vault) applyVaultMemoryRemote(vault);
                    })
                    .catch((error) => logger.debug('[profile-vault] refresh failed:', error))
                    .finally(() => syncProfileCodexProjection());
                };
                applyVaultMemoryRemote(profileVaultClient.snapshot());
                syncProfileCodexProjection();
                refreshProfileVault();
                profileVaultTimer = setInterval(() => refreshProfileVault?.(), 30_000);
                (profileVaultTimer as unknown as { unref?: () => void }).unref?.();
              } catch (error) {
                logger.warn('[DAEMON RUN] profile vault unavailable:', error);
                profileVaultClient = null;
              }
            }
            relayClient = startRelayClient({
              relayUrl: configuration.relayUrl,
              machineKey: credentials.encryption.machineKey,
              lanPort: started.port,
              // The local services proxy owns the egress lanes now; the daemon control lane
              // carries directory/App routes only, avoiding slot/replace conflicts.
              egressLanes: 0,
              // What the relay's directory says about this machine, so an App can list this
              // machine's sessions without asking it, or holding a connection to it. Narrowed to
              // the directory's own fields on this side: see `sessionDirectory`.
              getSessions: sessionDirectory,
              // And where it can be reached on the LAN, which is the half an App needs when the
              // server is the thing that is missing.
              getReachable: () => {
                const entry = lifecycleLog.latestReachable();
                return entry ? { endpoints: entry.endpoints, at: entry.at, rev: entry.rev } : null;
              },
              // Vault public key + machine-key proof for Apps that wrap profile keys per daemon.
              getVaultKey: () => {
                const registration = profileVaultClient?.registration();
                return registration ? { publicKey: registration.publicKey, proof: registration.proof } : null;
              },
              // The relay tells connected daemons when a snapshot lands; refresh immediately
              // rather than waiting for the 30s poll.
              onVaultUpdated: () => refreshProfileVault?.(),
              // Republish as soon as the relay is (un)available rather than at the next slow tick.
              onStatus: (connected) => {
                void endpointPublisher?.tick();
                if (connected) {
                  refreshProfileVault?.();
                  void syncRelayRoutes({ force: true });
                }
              },
            });
            relayEndpoint = {
              t: 'relay',
              addr: relayUrl.hostname,
              port: Number(relayUrl.port) || (relayUrl.protocol === 'http:' ? 80 : 443),
              tag: relayClient.identity.tag,
            };
            logger.debug(`[DAEMON RUN] relay client started for ${configuration.relayUrl}, tag ${relayClient.identity.tag}`);
          }
          lanDiscovery = await startLanDiscovery({ port: started.port, machineId, accountFingerprint });
          logger.debug(`[DAEMON RUN] LAN API listening on port ${started.port}`);
          await federation.start();

          // Publish the endpoint so a client can cache it while the server is healthy and
          // fall back to it when the server is not. Change-driven: it recomputes on a slow
          // tick and writes only when the address set actually moves, so a roamed laptop
          // re-publishes and a settled one stays quiet.
          endpointPublisher = startEndpointPublisher({
            lanPort: started.port,
            extraEndpoints: () => (relayEndpoint ? [relayEndpoint] : []),
            // Recorded in this machine's log rather than written to the server: the address is a
            // fact about this machine, and every channel replays the log at its own pace — a LAN
            // client directly, the server and the relay each through a cursor of their own.
            record: (endpoints) => {
              try {
                lifecycleLog.recordReachable(endpoints.endpoints, endpoints.at);
              } catch (error) {
                logger.debug('[DAEMON RUN] could not record the endpoints', { error: String(error) });
                return false;
              }
              logger.debug(`[DAEMON RUN] reachable recorded: ${endpoints.endpoints.map((e) => `${e.t}:${e.addr}:${e.port}`).join(' ')}`);
              announceLifecycle();
              return true;
            },
          });
          void endpointPublisher.tick();
        } catch (error) {
          // An opt-in feature must never stop the daemon from starting.
          logger.warn('[DAEMON RUN] LAN API not started', { error: String(error) });
          relayClient?.stop();
          relayClient = null;
          if (profileVaultTimer) {
            clearInterval(profileVaultTimer);
            profileVaultTimer = null;
          }
          profileVaultClient = null;
          refreshProfileVault = null;
          relayEndpoint = null;
          await federationService?.stop().catch(() => undefined);
          federationService = null;
          await lanServer?.stop().catch(() => undefined);
          await lanDiscovery?.stop().catch(() => undefined);
          lanServer = null;
          lanDiscovery = null;
        }
      }
    }

    // Periodic liveness check: verify sessions are still running by checking their PID.
    // - PID alive and not zombie → keep session, just note if heartbeat is stale
    // - PID gone or zombie       → evict (process is dead regardless of heartbeat state)
    // Sessions with a childProcess also get cleaned up via the 'exit' event,
    // but the PID check here catches any that slip through (e.g. SIGKILL).
    const SESSION_HEARTBEAT_STALE_MS = 90_000; // 3× heartbeat interval
    const ttlCleanupInterval = setInterval(() => {
      void (async () => {
        const now = Date.now();
        for (const [pid, session] of pidToTrackedSession.entries()) {
          const pidAlive = await isPidRunningAndNotZombie(pid);
          if (!pidAlive) {
            if (!session.exitReason) {
              session.exitReason = 'evicted (pid missing or zombie — no exit event received)';
              session.exitTime = session.exitTime ?? Date.now();
            }
            noteExpectedOfflineOnExit(session);
            logger.debug(`[DAEMON RUN] Evicting dead session ${session.happySessionId} (PID ${pid} not found or zombie, reason: ${session.exitReason})`);
            persistSessionTagBeforeRemove(session);
            pushRecentlyExited(session);
            if (session.happySessionId) {
              stoppedSessions.set(session.happySessionId, { ...session, childProcess: undefined });
              noteDaemonManagedLocalStop(session);
              persistNow();
            }
            pidToTrackedSession.delete(pid);
            continue;
          }
          // PID alive: just log if heartbeat is stale (for visibility), do not evict
          if (session.lastHeartbeat && now - session.lastHeartbeat > SESSION_HEARTBEAT_STALE_MS) {
            logger.debug(`[DAEMON RUN] Session ${session.happySessionId} (PID ${pid}) is alive but heartbeat is stale (${Math.round((now - session.lastHeartbeat) / 1000)}s ago)`);
          }
        }
      })().catch((error) => {
        logger.debug('[DAEMON RUN] TTL cleanup error:', error);
      });
    }, 30_000);
    ttlCleanupInterval.unref(); // don't prevent daemon from exiting

    // Write initial daemon state (no lock needed for state file).
    // Load the canonical `sessions` map from disk — migrates legacy format automatically.
    const prevState = await readDaemonState();
    if (prevState?.archivedSessionIds) Object.assign(archivedSessionIds, prevState.archivedSessionIds);

    // Load unified sessions — migrate from legacy parallel-map format if needed.
    if (prevState?.sessions) {
      sessions = { ...prevState.sessions };
    } else if (prevState) {
      // Legacy format detected — migrate once, then persist new format.
      sessions = migrateLegacySessionState(prevState);
      logger.debug(`[DAEMON RUN] Migrated ${Object.keys(sessions).length} session(s) from legacy parallel-map format`);
    }

    // Spawns accepted by the previous process survive it for the rest of their grace: the child
    // may still be coming up, and dropping its row at exactly that moment is the disappearance
    // the roster exists to prevent. A spec whose session was archived meanwhile is not restored.
    if (prevState?.pendingSpawns) {
      const now = Date.now();
      for (const spec of Object.values(prevState.pendingSpawns)) {
        if (!spec?.tag || !spec.directory) continue;
        if (spec.replacesSessionId && archivedSessionIds[spec.replacesSessionId]) continue;
        const remaining = PENDING_SPAWN_GRACE_MS - (now - spec.requestedAt);
        if (remaining <= 0) continue;
        pendingSpawns.set(spec.tag, spec);
        armPendingSpawnExpiry(spec.tag, remaining);
      }
    }

    // The log is the record; the snapshot's map is a projection, and the two can disagree after a
    // crash or a cleaned state file. Fold both ways:
    //  - a tombstone in the log whose snapshot entry was lost still has to suppress the row;
    //  - a tombstone only in an older snapshot predates this log, so backfill it — otherwise the
    //    server replay would never hear about a deletion this machine has been enforcing locally.
    {
      const entries = lifecycleLog.read();
      const specs = foldLifecycleSpecs(entries);
      const loggedDeletions = new Set<string>();
      for (const entry of entries) {
        if (entry.op === 'deleted' && entry.sessionId) {
          loggedDeletions.add(entry.sessionId);
          if (archivedSessionIds[entry.sessionId] === undefined) {
            archivedSessionIds[entry.sessionId] = entry.at;
          }
        }
      }
      for (const [sessionId, at] of Object.entries({ ...archivedSessionIds })) {
        if (loggedDeletions.has(sessionId)) {
          continue;
        }
        const tag = sessions[sessionId]?.sessionTag;
        // The tombstone must be newer than every want this machine already recorded for the
        // session. The state file is written after the log, so a crash in between leaves a
        // `created` in the log that the snapshot never learned about; taking only the snapshot's
        // generation would state an older want than the machine actually holds.
        const observedGeneration = Math.max(
          sessions[sessionId]?.generation ?? 0,
          specs.get(tag ?? sessionId)?.generation ?? 0,
          specs.get(sessionId)?.generation ?? 0,
        );
        const uid = sessionUidOfTag(tag);
        lifecycleLog.record({
          op: 'deleted',
          sessionId,
          at,
          ...(tag ? { tag } : {}),
          ...(uid !== undefined ? { sessionUid: uid } : {}),
          lifecycle: 'archived',
          generation: observedGeneration + 1,
        });
        logger.debug(`[DAEMON RUN] Backfilled lifecycle tombstone for ${sessionId}`);
      }
      // Those appends bypassed `announceLifecycle`; a roster read may already have cached the
      // fold from before them.
      foldedSpecs = undefined;
    }

    // A want the previous process accepted and did not realize is this process's to finish: a
    // restart that died between the append and the spawn, most of all. The PID check below has
    // not run yet, so the observation is the record's — which is the honest reading at this point.
    scheduleLifecycleReconcile(0);

    // Verify PIDs from persisted sessions are actually dead. If a PID survived the
    // daemon restart (detached child), mark it running — the session will reconnect
    // via Unix socket and re-register properly.
    {
      const MAX_STOPPED_AGE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
      const now = Date.now();
      let pidCheckRevived = 0;
      let expiredCount = 0;

      for (const [id, entry] of Object.entries(sessions)) {
        // Skip archived
        if (archivedSessionIds[id]) continue;
        // Purge entries older than 7 days with no directory (orphaned)
        if (!entry.directory && entry.exitTime && now - entry.exitTime > MAX_STOPPED_AGE_MS) {
          delete sessions[id];
          expiredCount++;
          continue;
        }
        // Check PID liveness
        if (entry.pid > 0 && await isPidRunningAndNotZombie(entry.pid)) {
          logger.debug(`[DAEMON RUN] Session ${id} PID ${entry.pid} still alive after daemon restart — marking running`);
          sessions[id] = { ...entry, status: 'running', lastHeartbeat: Date.now() };
          pidCheckRevived++;
        }
      }

      if (pidCheckRevived > 0 || expiredCount > 0) {
        logger.debug(`[DAEMON RUN] PID check: ${pidCheckRevived} alive, ${expiredCount} expired (cleaned)`);
      }
    }

    // Populate stoppedSessions runtime map from sessions entries with status 'stopped'.
    // pidToTrackedSession is populated later when sessions reconnect via socket/webhook.
    // Archived rows are tombstones, not stopped sessions: re-adding them here made a deleted
    // session reappear in `/list` after every daemon restart even though its lifecycle had
    // already been committed as archived.
    for (const [id, entry] of Object.entries(sessions)) {
      if (archivedSessionIds[id]) continue;
      if (entry.status === 'stopped' && entry.directory && entry.sessionTag) {
        stoppedSessions.set(id, {
          startedBy: 'daemon',
          happySessionId: id,
          pid: entry.pid,
          directory: entry.directory,
          sessionTag: entry.sessionTag,
          agent: entry.agent as any,
          exitReason: entry.exitReason,
          exitTime: entry.exitTime,
          lastHeartbeat: entry.lastHeartbeat,
          sandbox: entry.sandbox,
          scopeUnit: entry.scopeUnit,
          ...(entry.generation !== undefined ? { generation: entry.generation } : {}),
          ...(typeof entry.requiresDesktop === 'boolean' ? { requiresDesktop: entry.requiresDesktop } : {}),
          ...(entry.capabilityActivations !== undefined ? { capabilityActivations: entry.capabilityActivations } : {}),
        });
      }
    }

    // Also catch sessions from metadata-only maps that aren't in stoppedSessions
    // This covers the case where daemon was killed before serializing stoppedSessions
    // (e.g., SIGKILL or OOM), but metadata maps survived.
    {
      let stoppedFallbackCount = 0;
      for (const [id, entry] of Object.entries(sessions)) {
        if (!id || !entry.directory) continue;
        if (stoppedSessions.has(id)) continue;
        if (archivedSessionIds[id]) continue;
        if (Array.from(pidToTrackedSession.values()).some(s => s.happySessionId === id)) continue;
        if (!entry.sessionTag || !entry.agent) continue;
        stoppedSessions.set(id, {
          startedBy: 'daemon',
          happySessionId: id,
          pid: entry.pid,
          directory: entry.directory,
          sessionTag: entry.sessionTag,
          agent: entry.agent as any,
          scopeUnit: entry.scopeUnit,
          ...(entry.generation !== undefined ? { generation: entry.generation } : {}),
          ...(typeof entry.requiresDesktop === 'boolean' ? { requiresDesktop: entry.requiresDesktop } : {}),
          ...(entry.capabilityActivations !== undefined ? { capabilityActivations: entry.capabilityActivations } : {}),
        });
        stoppedFallbackCount++;
      }
      logger.debug(`[DAEMON RUN] Restored ${stoppedSessions.size} stopped session(s) from persisted state (${stoppedFallbackCount} from metadata fallback)`);
    }

    /** Serialize the runtime stoppedSessions map into the sessions record for disk persistence. */
    const syncStoppedToSessions = () => {
      for (const [id, s] of stoppedSessions) {
        const existing = sessions[id];
        sessions[id] = withCapabilityFields({
          // The server's ciphertext for this row is still worth keeping: a session that stopped
          // has not stopped having a name, and a reader that opens the catalog should find it.
          ...existing,
          sessionId: id,
          directory: s.directory ?? existing?.directory ?? '',
          sessionTag: s.sessionTag ?? existing?.sessionTag ?? '',
          agent: s.agent ?? existing?.agent ?? 'cursor',
          sandbox: (s as any).sandbox ?? existing?.sandbox,
          scopeUnit: s.scopeUnit ?? existing?.scopeUnit,
          pid: s.pid ?? existing?.pid ?? -1,
          status: 'stopped',
          lastSeq: existing?.lastSeq ?? -1,
          exitReason: s.exitReason ?? existing?.exitReason,
          exitTime: s.exitTime ?? existing?.exitTime,
          lastHeartbeat: s.lastHeartbeat ?? existing?.lastHeartbeat,
          // It ran here, so this machine is the one that can answer for it.
          origin: 'daemon',
        }, firstDefinedBoolean(s.requiresDesktop, existing?.requiresDesktop), s.capabilityActivations);
      }
    };

    /** Derive legacy parallel-map fields from the unified sessions record for backward compat. */
    const buildLegacyFields = () => {
      const lastSessionTagByDirectory: Record<string, string> = {};
      const lastSessionTagBySessionId: Record<string, string> = {};
      const lastDirectoryBySessionId: Record<string, string> = {};
      const lastAgentBySessionId: Record<string, string> = {};
      const lastSandboxBySessionId: Record<string, any> = {};
      const lastSeqBySessionId: Record<string, number> = {};
      const stoppedSessions: Array<{
        happySessionId: string; pid: number; directory?: string; sessionTag?: string;
        agent?: string; exitReason?: string; exitTime?: number; lastHeartbeat?: number;
      }> = [];

      for (const [, entry] of Object.entries(sessions)) {
        if (!entry.sessionId || entry.sessionId.startsWith('dir:')) continue;
        if (entry.directory && entry.sessionTag) lastSessionTagByDirectory[entry.directory] = entry.sessionTag;
        if (entry.sessionTag) lastSessionTagBySessionId[entry.sessionId] = entry.sessionTag;
        if (entry.directory) lastDirectoryBySessionId[entry.sessionId] = entry.directory;
        if (entry.agent) lastAgentBySessionId[entry.sessionId] = entry.agent;
        if (entry.sandbox) lastSandboxBySessionId[entry.sessionId] = entry.sandbox;
        if (entry.lastSeq >= 0) lastSeqBySessionId[entry.sessionId] = entry.lastSeq;
        if (entry.status === 'stopped') {
          stoppedSessions.push({
            happySessionId: entry.sessionId, pid: entry.pid, directory: entry.directory,
            sessionTag: entry.sessionTag, agent: entry.agent,
            exitReason: entry.exitReason, exitTime: entry.exitTime, lastHeartbeat: entry.lastHeartbeat,
          });
        }
      }

      return { lastSessionTagByDirectory, lastSessionTagBySessionId, lastDirectoryBySessionId, lastAgentBySessionId, lastSandboxBySessionId, lastSeqBySessionId, stoppedSessions };
    };

    /** Write the full daemon state snapshot to disk immediately. */
    persistNow = () => {
      syncStoppedToSessions();
      // Update running sessions' PIDs into sessions record
      for (const [, tracked] of pidToTrackedSession) {
        const id = tracked.happySessionId;
        if (!id || !sessions[id]) continue;
        sessions[id] = withCapabilityFields({
          ...sessions[id],
          directory: tracked.directory ?? sessions[id].directory,
          sessionTag: tracked.sessionTag ?? sessions[id].sessionTag,
          agent: tracked.agent ?? sessions[id].agent,
          scopeUnit: tracked.scopeUnit ?? sessions[id].scopeUnit,
          pid: tracked.pid,
          status: 'running',
          lastHeartbeat: tracked.lastHeartbeat ?? sessions[id].lastHeartbeat,
        }, firstDefinedBoolean(tracked.requiresDesktop, sessions[id].requiresDesktop), tracked.capabilityActivations);
      }
      writeDaemonState({
        pid: process.pid,
        httpPort: controlPort,
        startTime: fileState.startTime,
        startedWithCliVersion: configuration.currentCliVersion,
        lastHeartbeat: fileState.lastHeartbeat,
        daemonLogPath: fileState.daemonLogPath,
        sessions: { ...sessions },
        archivedSessionIds: { ...archivedSessionIds },
        ...(pendingSpawns.size > 0 ? { pendingSpawns: Object.fromEntries(pendingSpawns) } : {}),
        ...buildLegacyFields(),
      });
    };
    const fileState: DaemonLocallyPersistedState = {
      pid: process.pid,
      httpPort: controlPort,
      startTime: new Date().toLocaleString(),
      startedWithCliVersion: configuration.currentCliVersion,
      daemonLogPath: logger.logFilePath,
      sessions: { ...sessions },
      archivedSessionIds: { ...archivedSessionIds },
      ...(pendingSpawns.size > 0 ? { pendingSpawns: Object.fromEntries(pendingSpawns) } : {}),
      ...buildLegacyFields(),
    };
    writeDaemonState(fileState);
    logger.debug('[DAEMON RUN] Daemon state written');

    // Prepare initial daemon state.
    //
    // The build is part of it because the record the App reads is the only place the rest of the
    // world can learn what this daemon is running: the local state file knows it too, but nothing
    // else can read that file, and a session judged against a machine's build needs an answer that
    // exists on the other side. `restartRequired` rides along for the same reason — this process is
    // the only one that can compare what it is running with what is on the disk.
    const initialDaemonState: DaemonState = {
      status: 'offline',
      pid: process.pid,
      httpPort: controlPort,
      startedAt: Date.now(),
      startedWithCliVersion: BUILD_VERSION,
      profileIdResolution: true,
      smartProfile: true,
      restartRequired: versionStateOf(BUILD_VERSION, versionArtifacts(), (path) => {
        try {
          return readFileSync(path, 'utf-8');
        } catch {
          return null;
        }
      }).restartRequired,
    };

    // Create API client
    const api = await ApiClient.create(credentials);

    // Get or create machine
    const machine = await api.getOrCreateMachine({
      machineId,
      metadata: initialMachineMetadata,
      daemonState: initialDaemonState
    });
    currentMachine = machine;
    logger.debug(`[DAEMON RUN] Machine registered: ${machine.id}`);

    // Create realtime machine session.
    // Use websocket-only here; Bun has been verified to connect successfully on this path.
    const apiMachine = api.machineSyncClient(machine, true);
    apiMachineRef = apiMachine;

    // Set RPC handlers
    apiMachine.setRPCHandlers({
      spawnSession,
      stopSession,
      deleteSession,
      archiveSession,
      restartSession,
      updateSessionRequirements,
      cliProxyService,
      getProviderUsage: async (request) => {
        const requested = Array.isArray(request?.profiles) ? request.profiles : [];
        const manager = getUsageRelayManager();
        if (manager && requested.length > 0) {
          await manager.ensureFresh(requested).catch((error) => {
            logger.debug('[usage-relay] ensure before getProviderUsage failed:', error instanceof Error ? error.message : String(error));
          });
        }
        return await getProviderUsage(request, providerUsageContext());
      },
      getUsageActivity: async (request) => {
        return await getUsageActivity(request, {
          token: credentials.token,
          serverUrl: configuration.serverUrl,
        });
      },
      getHarnessSupport: async (request) => {
        return await getHarnessSupport(request);
      },
      requestShutdown: () => requestShutdown('happy-app')
    });

    // Connect to server
    apiMachine.connect();

    try {
      const bootstrapSessions = await api.listChangedSessions(0);
      applyServerSessionList(bootstrapSessions);
      persistNow();
    } catch (err) {
      logger.debug('[DAEMON RUN] Failed to bootstrap session seq baselines:', err);
    }

    const RESPAWN_COOLDOWN_MS = 5 * 60 * 1000; // 5 minutes between respawn attempts per session

    /**
     * Poll server for new messages and auto-respawn daemon-managed sessions whose local PID has exited.
     * Wake eligibility is based on local stoppedSessions (daemon spawn), not server `active`.
     * `resumeAfterSeq` distinguishes offline wake catch-up from a normal online session start.
     */
    const pollSessionsForAutoRespawn = async () => {
      if (sessionPollInFlight) return;
      sessionPollInFlight = true;
      try {
        const pollSince = sessionPollSince;
        sessionPollSince = Date.now();

        const changedSessions = await api.listChangedSessions(pollSince);
        logger.debug(`[DAEMON RUN] Session poll: ${changedSessions.length} session(s) changed since last poll`);

        const now = Date.now();
        for (const record of changedSessions) {
          const { id, seq, active } = record;
          // A local-first session is stored under its uid, not the server's id, so the sequence
          // baseline and every row below have to resolve the alias or the wake silently skips
          // the very sessions that use the local-first startup path.
          const beforeMerge = resolveSession(id);
          const prevSeq = (sessions[id] ?? beforeMerge.stored?.session)?.lastSeq ?? -1;
          // The catalog is fed by the same poll: a session created on another machine, or one
          // this daemon has never run, becomes visible to its own readers even while the server
          // and this machine disagree about whether it is active.
          mergeServerSessionRecord(record);

          if (seq > prevSeq && prevSeq >= 0) {
            resumeAfterSeqBySessionId[id] = prevSeq;
          }

          if (!initialPollDone) continue;
          if (seq <= prevSeq) continue;

          const resolved = resolveSession(id);
          const sessionEntry = resolved.stored?.session ?? sessions[id];
          const trackedEntry = resolved.tracked?.session;
          const stoppedEntry = resolved.stopped?.session ?? stoppedSessions.get(id);
          const daemonManagedStopped = stoppedEntry?.startedBy === 'daemon';
          if (active && !daemonManagedStopped) {
            logger.debug(`[DAEMON RUN] Auto-respawn skipped for ${id}: server active=true (local process still online or external session)`);
            continue;
          }
          if (active && daemonManagedStopped) {
            logger.debug(`[DAEMON RUN] Auto-respawn for ${id}: ignoring server active=true (local daemon-spawned PID exited)`);
          }

          // Archived is a lifecycle want, not only a tombstone: `archiveSession` writes a
          // `created` spec with lifecycle archived and deliberately keeps the row (so it can be
          // resumed), which leaves `archivedSessionIds` empty. Without asking the log here the
          // poll saw the session as merely stopped and respawned it seconds after archiving.
          const sessionSpec = specFor(id, resolved.tag ?? sessionEntry?.sessionTag);
          const wantedArchived = sessionSpec?.lifecycle === 'archived';
          if (archivedSessionIds[id] || wantedArchived) {
            logger.debug(`[DAEMON RUN] Auto-respawn skipped for archived session ${id}`);
            continue;
          }

          // Liveness check, fastest to slowest:
          // 1. pidToTrackedSession (in-memory, instant)
          // 2. PID still running? (process.kill(pid, 0), instant) — catches sessions
          //    whose socket hasn't reconnected yet after daemon restart.
          // 3. Unix socket connected? (in-memory set, instant) — ground truth once
          //    the old session binary reconnects.
          const inMemory = trackedEntry !== undefined;
          if (inMemory
            || isSessionConnected(id)
            || (resolved.uid !== undefined && isSessionConnected(resolved.uid))
            || (resolved.serverSessionId !== undefined && isSessionConnected(resolved.serverSessionId))) continue;
          if (stoppedEntry && stoppedEntry.pid > 0 && await isPidRunningAndNotZombie(stoppedEntry.pid)) {
            logger.debug(`[DAEMON RUN] Auto-respawn skipped for ${id}: PID ${stoppedEntry.pid} still alive (awaiting socket reconnect)`);
            continue;
          }

          const directory = sessionEntry?.directory ?? stoppedEntry?.directory;
          if (!directory) continue;

          const lastAttempt = lastSpawnAttemptBySessionId[id] ?? 0;
          if (now - lastAttempt < RESPAWN_COOLDOWN_MS) {
            logger.debug(`[DAEMON RUN] Auto-respawn cooldown active for session ${id} (last attempt ${Math.round((now - lastAttempt) / 1000)}s ago)`);
            continue;
          }

          const tag = resolved.tag ?? sessionEntry?.sessionTag ?? stoppedEntry?.sessionTag;
          if (!tag) {
            logger.debug(`[DAEMON RUN] Auto-respawn skipped for session ${id}: no session-specific tag is known`);
            continue;
          }

          const agent = ((stoppedEntry?.agent ?? sessionEntry?.agent) as 'cursor' | 'claude' | 'codex' | 'gemini' | 'agy' | 'grok' | 'acp-cursor' | 'happy-agent') ?? 'cursor';
          // Avoid resumeAfterSeq=0 on first poll (prevSeq=-1, seq=1): tag-respawn often loads an older session.
          const resumeAfterSeq = prevSeq >= 0 ? prevSeq : (seq > 1 ? seq - 1 : undefined);
          logger.debug(
            `[DAEMON RUN] Auto-respawning session ${id} (${agent}) in ${directory} (seq ${prevSeq} → ${seq}, tag=${tag.slice(0, 8)}, resumeAfterSeq=${resumeAfterSeq ?? 'none'}, offlineWake=${daemonManagedStopped})`,
          );

          lastSpawnAttemptBySessionId[id] = now;
          const autoSandbox = sessionEntry?.sandbox ?? stoppedEntry?.sandbox ?? undefined;
          // The desired mode is part of the wake: a session that was moved into the desktop must
          // not come back as a daemon-domain process. A missing sidecar is a failed attempt, not
          // a reason to quietly spawn the wrong mode.
          const autoRequiresDesktop = firstDefinedBoolean(
            sessionSpec?.requiresDesktop,
            sessionEntry?.requiresDesktop,
            stoppedEntry?.requiresDesktop,
          );
          // Recover the profile the session was last using, the same way a user-initiated restart
          // does. Without it the child starts with the daemon's baseline environment and *no*
          // ANTHROPIC credentials, and an inbox turn that arrives before the next user message is
          // answered with "Not logged in" — which is exactly what a post-reboot respawn looked
          // like. Bounded, because a stalled server must not hold up the poll: no profile simply
          // means the child learns it from the next user message, as before.
          void (async () => {
            const recoveredProfile = recoverProfileWithVault(
              await Promise.race([
                fetchSessionProfileMeta(id, machineId, tag),
                delay(PROFILE_META_DEADLINE_MS).then(() => null),
              ]),
              vaultProfileById,
            );
            const spawned = await spawnSession({
              directory,
              agent,
              resumeSessionTag: tag,
              resumeAfterSeq,
              ...(recoveredProfile?.profileId ? { profileId: recoveredProfile.profileId } : {}),
              ...(recoveredProfile?.smartProfileId !== undefined ? { smartProfileId: recoveredProfile.smartProfileId } : {}),
              ...(recoveredProfile?.smartProfileTier !== undefined ? { smartProfileTier: recoveredProfile.smartProfileTier } : {}),
              environmentVariables: recoveredProfile?.environmentVariables ?? undefined,
              ...(typeof recoveredProfile?.proxyViaRelay === 'boolean'
                ? { proxyViaRelay: recoveredProfile.proxyViaRelay }
                : {}),
              sandboxConfig: autoSandbox,
              ...(autoRequiresDesktop !== undefined ? { requiresDesktop: autoRequiresDesktop } : {}),
            });
            if (spawned.type === 'error') {
              logger.debug(`[DAEMON RUN] Auto-respawn failed for session ${id}: ${spawned.errorMessage}`);
            }
          })().catch((err: unknown) => {
            logger.debug(`[DAEMON RUN] Auto-respawn failed for session ${id}:`, err);
          });
        }

        initialPollDone = true;

        // The deltas above cannot carry a deletion. Reconciled slowly, because a full list is a
        // whole page of ciphertext and a stale import only matters to a reader looking at it.
        if (now - lastCatalogReconcileAt >= SERVER_CATALOG_RECONCILE_MS) {
          lastCatalogReconcileAt = now;
          try {
            pruneImportedSessions(await api.listChangedSessions(0));
            persistNow();
          } catch (err) {
            logger.debug('[DAEMON RUN] Session catalog reconcile failed:', err);
          }
        }
      } catch (err) {
        logger.debug('[DAEMON RUN] Session poll error:', err);
      } finally {
        sessionPollInFlight = false;
      }
    };

    scheduleSessionWakePoll = () => {
      if (wakePollTimer) clearTimeout(wakePollTimer);
      wakePollTimer = setTimeout(() => {
        wakePollTimer = null;
        void pollSessionsForAutoRespawn();
      }, 2_000);
      wakePollTimer.unref?.();
    };

    // Every 60 seconds:
    // 1. Prune stale sessions
    // 2. Write heartbeat
    const heartbeatIntervalMs = parseInt(process.env.HAPPY_DAEMON_HEARTBEAT_INTERVAL || '60000');
    let heartbeatRunning = false
    const heartbeatTimer = setInterval(async () => {
      if (heartbeatRunning) {
        return;
      }
      heartbeatRunning = true;

      if (process.env.DEBUG) {
        logger.debug(`[DAEMON RUN] Health check started at ${new Date().toLocaleString()}`);
      }

      // A deletion the server refused is retried from the same cursor: the machine's log does not
      // change when the network does, so this is the only thing that ever pushes it forward again.
      void replayLifecycleToServer();
      // The sweep's own timers cover every retry it scheduled; this is the once-a-minute check
      // that catches a want whose timer never fired (a clock jump, a stopped event loop).
      requestLifecycleReconcile?.();

      // A restart whose grace has run out and which never said it finished is called off here —
      // a daemon that died mid-restart, say, or one whose new process never came back. Readers age
      // it out on their own, so this is what stops them being told about it at all, and what keeps
      // a session id per restart from accumulating for the life of the daemon.
      for (const sessionId of expiredRestarting(restartingStartedAt)) {
        announceRestarting(sessionId, null);
      }

      // Prune stale sessions
      for (const [pid, session] of pidToTrackedSession.entries()) {
        if (!(await isPidRunningAndNotZombie(pid))) {
          logger.debug(`[DAEMON RUN] Moving stale session PID ${pid} to stoppedSessions`);
          if (!session.exitReason) session.exitReason = 'evicted (pid missing or zombie — detected in heartbeat)';
          session.exitTime = session.exitTime ?? Date.now();
          persistSessionTagBeforeRemove(session);
          pushRecentlyExited(session);
          if (session.happySessionId) {
            stoppedSessions.set(session.happySessionId, { ...session, childProcess: undefined });
            noteDaemonManagedLocalStop(session);
          }
          pidToTrackedSession.delete(pid);
        }
      }

      // Before wrecklessly overriting the daemon state file, we should check if we are the ones who own it
      // Race condition is possible, but thats okay for the time being :D
      const daemonState = await readDaemonState();
      if (daemonState && daemonState.pid !== process.pid) {
        logger.debug('[DAEMON RUN] Somehow a different daemon was started without killing us. We should kill ourselves.')
        requestShutdown('exception', 'A different daemon was started without killing us. We should kill ourselves.')
      }

      // Heartbeat
      try {
        persistNow();
        if (process.env.DEBUG) {
          logger.debug(`[DAEMON RUN] Health check completed at ${new Date().toLocaleString()}`);
        }
      } catch (error) {
        logger.debug('[DAEMON RUN] Failed to write heartbeat', error);
      }

      await pollSessionsForAutoRespawn();

      heartbeatRunning = false;
    }, heartbeatIntervalMs); // Every 60 seconds in production

    // Setup signal handlers
    const cleanupAndShutdown = async (source: 'happy-app' | 'happy-cli' | 'os-signal' | 'exception', errorMessage?: string) => {
      logger.debug(`[DAEMON RUN] Starting proper cleanup (source: ${source}, errorMessage: ${errorMessage})...`);

      // Clear health check interval
      if (heartbeatTimer) {
        clearInterval(heartbeatTimer);
        logger.debug('[DAEMON RUN] Health check interval cleared');
      }
      sessionRegistrar.stop();
      expectedStatusReconciler.dispose();
      for (const sink of sessionStateSinks.values()) {
        sink.stop();
      }
      sessionStateSinks.clear();
      flushSessionMirrorWrites();

      // Update daemon state before shutting down. Deliberately the bounded variant: the
      // regular one retries forever, so on an unreachable server this await would never
      // return and every teardown step below it -- stopping the LAN listener, withdrawing
      // the mDNS advertisement, releasing the daemon lock -- would never run.
      await apiMachine.tryUpdateDaemonState((state: DaemonState | null) => ({
        ...state,
        status: 'shutting-down',
        shutdownRequestedAt: Date.now(),
        shutdownSource: source
      }));

      // Give time for metadata update to send
      await new Promise(resolve => setTimeout(resolve, 100));

      apiMachine.shutdown();
      memoryEventsStop?.stop();
      memoryEventsStop = null;
      await stopSocketServer();
      await stopControlServer();
      // Withdraw the advertisement before the listener goes away, so peers do not keep a
      // stale record pointing at a closed port.
      endpointPublisher?.stop();
      if (proxyRouteSyncTimer) clearInterval(proxyRouteSyncTimer);
      proxyRouteSyncTimer = null;
      if (relayRoutesTimer) clearInterval(relayRoutesTimer);
      relayRoutesTimer = null;
      clearInterval(cliProxyProviderTimer);
      relayClient?.stop();
      await federationService?.stop().catch(() => undefined);
      federationService = null;
      await lanDiscovery?.stop().catch(() => undefined);
      await lanServer?.stop().catch(() => undefined);
      sidecarHub?.stop();
      sidecarHub = null;
      await cleanupDaemonState();
      await stopCaffeinate();
      await releaseDaemonLock(daemonLockHandle);

      logger.debug('[DAEMON RUN] Cleanup completed, exiting process');
      process.exit(0);
    };

    logger.debug('[DAEMON RUN] Daemon started successfully, waiting for shutdown request');

    // Wait for shutdown request
    const shutdownRequest = await resolvesWhenShutdownRequested;
    await cleanupAndShutdown(shutdownRequest.source, shutdownRequest.errorMessage);
  } catch (error) {
    logger.debug('[DAEMON RUN][FATAL] Failed somewhere unexpectedly - exiting with code 1', error);
    process.exit(1);
  }
}
