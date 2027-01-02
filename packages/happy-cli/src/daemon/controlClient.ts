/**
 * HTTP client helpers for daemon communication
 * Used by CLI commands to interact with running daemon
 */

import { logger } from '@/ui/logger';
import { clearDaemonState, readDaemonState } from '@/persistence';
import { Metadata } from '@/api/types';
import { projectPath } from '@/projectPath';
import { readFileSync } from 'fs';
import { join } from 'path';
import { configuration } from '@/configuration';

async function daemonPost(path: string, body?: any): Promise<{ error?: string } | any> {
  const state = await readDaemonState();
  if (!state?.httpPort) {
    const errorMessage = 'No daemon running, no state file found';
    logger.debug(`[CONTROL CLIENT] ${errorMessage}`);
    return {
      error: errorMessage
    };
  }

  try {
    process.kill(state.pid!, 0);
  } catch (error) {
    const errorMessage = 'Daemon is not running, file is stale';
    logger.debug(`[CONTROL CLIENT] ${errorMessage}`);
    return {
      error: errorMessage
    };
  }

  try {
    const timeout = process.env.HAPPY_DAEMON_HTTP_TIMEOUT ? parseInt(process.env.HAPPY_DAEMON_HTTP_TIMEOUT) : 30_000;
    const response = await fetch(`http://127.0.0.1:${state.httpPort!}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body || {}),
      // Mostly increased for stress test
      signal: AbortSignal.timeout(timeout)
    });
    
    if (!response.ok) {
      const errorMessage = `Request failed: ${path}, HTTP ${response.status}`;
      logger.debug(`[CONTROL CLIENT] ${errorMessage}`);
      return {
        error: errorMessage
      };
    }
    
    return await response.json();
  } catch (error) {
    const errorMessage = `Request failed: ${path}, ${error instanceof Error ? error.message : 'Unknown error'}`;
    logger.debug(`[CONTROL CLIENT] ${errorMessage}`);
    return {
      error: errorMessage
    }
  }
}

async function daemonGet(path: string): Promise<{ error?: string } | any> {
  const state = await readDaemonState();
  if (!state?.httpPort) {
    return { error: 'No daemon running, no state file found' };
  }
  try {
    process.kill(state.pid!, 0);
  } catch {
    return { error: 'Daemon is not running, file is stale' };
  }
  try {
    const timeout = process.env.HAPPY_DAEMON_HTTP_TIMEOUT ? parseInt(process.env.HAPPY_DAEMON_HTTP_TIMEOUT) : 30_000;
    const response = await fetch(`http://127.0.0.1:${state.httpPort!}${path}`, {
      method: 'GET',
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(timeout),
    });
    if (!response.ok) {
      return { error: `Request failed: ${path}, HTTP ${response.status}` };
    }
    return await response.json();
  } catch (error) {
    return { error: `Request failed: ${path}, ${error instanceof Error ? error.message : 'Unknown error'}` };
  }
}

/** Local loopback control request used by operator CLI commands. */
export async function daemonControlGet(path: string): Promise<{ error?: string } | any> {
  return await daemonGet(path);
}

/** Local loopback control request used by operator CLI commands. */
export async function daemonControlPost(path: string, body?: any): Promise<{ error?: string } | any> {
  return await daemonPost(path, body);
}

export async function notifyDaemonSessionStarted(
  sessionId: string,
  metadata: Metadata,
  identity?: {
    sessionUid?: string;
    sessionTag?: string;
    serverSessionId?: string;
    localFirst?: boolean;
    adopted?: boolean;
  },
): Promise<{ error?: string } | any> {
  return await daemonPost('/session-started', {
    sessionId,
    metadata,
    ...(identity?.sessionUid !== undefined ? { sessionUid: identity.sessionUid } : {}),
    ...(identity?.sessionTag !== undefined ? { sessionTag: identity.sessionTag } : {}),
    ...(identity?.serverSessionId !== undefined ? { serverSessionId: identity.serverSessionId } : {}),
    ...(identity?.localFirst !== undefined ? { localFirst: identity.localFirst } : {}),
    ...(identity?.adopted !== undefined ? { adopted: identity.adopted } : {}),
  });
}

/**
 * Notify the daemon that this session process is about to exit.
 * Call this before process.exit() so the daemon can record the reason
 * without waiting for the periodic PID check (which would only log "evicted").
 *
 * @param sessionId - The happy server session ID
 * @param pid       - process.pid of the session process
 * @param reason    - Human-readable exit reason (e.g. 'completed normally', 'killed by app', 'signal: SIGTERM')
 * @param exitCode  - Optional process exit code (0 = success, non-zero = error)
 */
export async function notifyDaemonSessionEnding(
  sessionId: string,
  pid: number,
  reason: string,
  exitCode?: number,
  archive?: boolean,
): Promise<void> {
  try {
    await daemonPost('/session-ending', { sessionId, pid, reason, exitCode, archive });
  } catch {
    // Best-effort; do not block the exit path
  }
}

export async function listDaemonSessions(): Promise<any[]> {
  const result = await daemonPost('/list');
  return result.children || [];
}

/**
 * Stop a session by session id (requires daemon to have it in its mapping)
 * or by PID (no mapping needed).
 */
export async function stopDaemonSession(sessionIdOrPid: string | number): Promise<boolean> {
  const body = typeof sessionIdOrPid === 'number'
    ? { pid: sessionIdOrPid }
    : { sessionId: sessionIdOrPid };
  const result = await daemonPost('/stop-session', body);
  return result.success || false;
}

export async function listDaemonSessionHistory(): Promise<any[]> {
  const result = await daemonPost('/list-history');
  return result.recentlyExited || [];
}

export type RestartDaemonSessionResult = {
  success: boolean;
  newSessionId?: string;
  error?: string;
  accepted?: boolean;
  stage?: string;
  ref?: string;
  generation?: number;
  phase?: string;
  reason?: string;
  message?: string;
};

/**
 * Restart a session through the local daemon HTTP control server.
 *
 * With `accepted: true` the daemon answers as soon as it has taken responsibility instead of
 * waiting for the old process to die and the replacement to register; the session row then
 * moves through Restarting to Running. Callers that need the finished outcome can omit it.
 */
export async function restartDaemonSession(
  sessionId: string,
  options?: { accepted?: boolean },
): Promise<RestartDaemonSessionResult> {
  const result = await daemonPost('/restart-session', {
    sessionId,
    ...(options?.accepted ? { expect: 'accepted' } : {}),
  });
  return result;
}

/**
 * Call one of the daemon's loopback memory debug endpoints (`/memory/status`, `/memory/graph`,
 * `/memory/entity`, `/memory/journal`, `/memory/request`). Used by `happy memory ...`; failures
 * come back as `{ error }` like other control calls.
 */
export async function postDaemonMemoryControl(path: string, body?: unknown): Promise<any> {
  return await daemonPost(path, body);
}

export async function getDaemonA2aMessageUri(sessionId: string): Promise<string | null> {
  const state = await readDaemonState();
  if (!state?.httpPort || !state?.pid) {
    return null;
  }

  try {
    process.kill(state.pid, 0);
  } catch {
    return null;
  }

  return `http://127.0.0.1:${state.httpPort}/a2a/${encodeURIComponent(sessionId)}/message`;
}

export async function archiveDaemonSession(sessionId: string): Promise<boolean> {
  const result = await daemonPost('/archive-session', { sessionId });
  return result.success || false;
}

/**
 * Spawn a new session in the given directory (e.g. to reconnect from server session list).
 * Optional agent plus explicit resumeSessionTag for reconnecting to the same server session.
 */
export async function spawnDaemonSession(opts: {
  directory: string;
  agent?: 'claude' | 'codex' | 'cursor' | 'cursor-acp' | 'gemini' | 'agy' | 'grok' | 'happy-agent';
  environmentVariables?: Record<string, string>;
  resumeSessionTag?: string;
  sandboxConfig?: unknown;
  /** Whether the profile's traffic goes through the relay. Absent means no, matching the profile default. */
  proxyViaRelay?: boolean;
}): Promise<{ success: boolean; sessionId?: string; error?: string }> {
  const result = await daemonPost('/spawn-session', {
    directory: opts.directory,
    agent: opts.agent,
    environmentVariables: opts.environmentVariables,
    resumeSessionTag: opts.resumeSessionTag,
    sandboxConfig: opts.sandboxConfig,
    proxyViaRelay: opts.proxyViaRelay,
  });
  if (result.error) return { success: false, error: result.error };
  if (result.success && result.sessionId) return { success: true, sessionId: result.sessionId };
  if (result.success) return { success: true };
  return { success: false, error: (result as any).error ?? 'Spawn failed' };
}

/**
 * Registers the proxy route for one session, or clears it.
 *
 * Sent by the session process, not the daemon: the profile — and therefore the SOCKS5 address — is
 * resolved where the agent's environment is built, while the proxy listener lives in the daemon.
 * The token is the per-session credential, so it is the only thing the daemon needs to tell one
 * session's requests from another's. Failures are left to the caller's fire-and-forget path: an
 * unregistered token refuses requests, which is the safe direction.
 */
export async function notifyDaemonNetworkProxy(
  token: string,
  config: { socks5?: string; viaRelay: boolean; only?: string[]; label?: string } | null,
): Promise<{ error?: string } | any> {
  return await daemonPost('/proxy-config', {
    token,
    // `null` hop with the relay off is the only combination that means "forget this route": a
    // `null` hop with the relay on is a real route, the relay dialling targets itself.
    socks5: config?.socks5 ?? null,
    viaRelay: config?.viaRelay ?? false,
    ...(config?.only && config.only.length > 0 ? { only: config.only } : {}),
    ...(config?.label ? { label: config.label } : {}),
  });
}

export async function stopDaemonHttp(): Promise<void> {
  await daemonPost('/stop');
}

/**
 * The version check is still quite naive.
 * For instance we are not handling the case where we upgraded happy,
 * the daemon is still running, and it recieves a new message to spawn a new session.
 * This is a tough case - we need to somehow figure out to restart ourselves,
 * yet still handle the original request.
 * 
 * Options:
 * 1. Periodically check during the health checks whether our version is the same as CLIs version. If not - restart.
 * 2. Wait for a command from the machine session, or any other signal to
 * check for version & restart.
 *   a. Handle the request first
 *   b. Let the request fail, restart and rely on the client retrying the request
 * 
 * I like option 1 a little better.
 * Maybe we can ... wait for it ... have another daemon to make sure 
 * our daemon is always alive and running the latest version.
 * 
 * That seems like an overkill and yet another process to manage - lets not do this :D
 * 
 * TODO: This function should return a state object with
 * clear state - if it is running / or errored out or something else.
 * Not just a boolean.
 * 
 * We can destructure the response on the caller for richer output.
 * For instance when running `happy daemon status` we can show more information.
 */
export async function checkIfDaemonRunningAndCleanupStaleState(): Promise<boolean> {
  const state = await readDaemonState();
  if (!state) return false;

  // Tombstone state: daemon cleanly stopped but session data was preserved — not running
  if (!state.pid || !state.httpPort) return false;

  // Check if the daemon process is still alive
  try {
    process.kill(state.pid, 0);
    return true;
  } catch {
    // Stale state (process died unexpectedly): clear the live fields but keep session data
    logger.debug('[DAEMON RUN] Daemon PID not running, cleaning up stale state');
    await cleanupDaemonState();
    return false;
  }
}

/**
 * Check if the running daemon version matches the current CLI version.
 * This should work from both the daemon itself & a new CLI process.
 * Works via the daemon.state.json file.
 * 
 * @returns true if versions match, false if versions differ or no daemon running
 */
export async function isDaemonRunningCurrentlyInstalledHappyVersion(): Promise<boolean> {
  logger.debug('[DAEMON CONTROL] Checking if daemon is running same version');
  const runningDaemon = await checkIfDaemonRunningAndCleanupStaleState();
  if (!runningDaemon) {
    logger.debug('[DAEMON CONTROL] No daemon running, returning false');
    return false;
  }

  const state = await readDaemonState();
  if (!state) {
    logger.debug('[DAEMON CONTROL] No daemon state found, returning false');
    return false;
  }
  
  try {
    // Read package.json on demand from disk - so we are guaranteed to get the latest version
    const packageJsonPath = join(projectPath(), 'package.json');
    const packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf-8'));
    // Use the compiled BUILD_VERSION (with commit hash) to match the daemon state format
    const currentCliVersion = configuration.currentCliVersion;

    logger.debug(`[DAEMON CONTROL] Current CLI version: ${currentCliVersion}, Daemon started with version: ${state.startedWithCliVersion}`);
    return currentCliVersion === state.startedWithCliVersion;
    
    // PREVIOUS IMPLEMENTATION - Keeping this commented in case we need it
    // Kirill does not understand how the upgrade of npm packages happen and whether 
    // we will get a new path or not when happy-coder is upgraded globally.
    // If reading package.json doesn't work correctly after npm upgrades, 
    // we can revert to spawning a process (but should add timeout and cleanup!)
    /*
    const { spawnHappyCLI } = await import('@/utils/spawnHappyCLI');
    const happyProcess = spawnHappyCLI(['--version'], { stdio: 'pipe' });
    let version: string | null = null;
    happyProcess.stdout?.on('data', (data) => {
      version = data.toString().trim();
    });
    await new Promise(resolve => happyProcess.stdout?.on('close', resolve));
    logger.debug(`[DAEMON CONTROL] Current CLI version: ${version}, Daemon started with version: ${state.startedWithCliVersion}`);
    return version === state.startedWithCliVersion;
    */
  } catch (error) {
    logger.debug('[DAEMON CONTROL] Error checking daemon version', error);
    return false;
  }
}

export async function cleanupDaemonState(): Promise<void> {
  try {
    await clearDaemonState();
    logger.debug('[DAEMON RUN] Daemon state file removed');
  } catch (error) {
    logger.debug('[DAEMON RUN] Error cleaning up daemon metadata', error);
  }
}

export async function stopDaemon() {
  try {
    const state = await readDaemonState();
    if (!state) {
      logger.debug('No daemon state found');
      return;
    }

    if (!state.pid || !state.httpPort) {
      logger.debug('No daemon running (tombstone state)');
      return;
    }

    logger.debug(`Stopping daemon with PID ${state.pid}`);

    // Try HTTP graceful stop
    try {
      await stopDaemonHttp();

      // Wait for daemon to die
      await waitForProcessDeath(state.pid, 2000);
      logger.debug('Daemon stopped gracefully via HTTP');
      return;
    } catch (error) {
      logger.debug('HTTP stop failed, will force kill', error);
    }

    // Force kill
    try {
      process.kill(state.pid, 'SIGKILL');
      logger.debug('Force killed daemon');
    } catch (error) {
      logger.debug('Daemon already dead');
    }
  } catch (error) {
    logger.debug('Error stopping daemon', error);
  }
}

async function waitForProcessDeath(pid: number, timeout: number): Promise<void> {
  const start = Date.now();
  while (Date.now() - start < timeout) {
    try {
      process.kill(pid, 0);
      await new Promise(resolve => setTimeout(resolve, 100));
    } catch {
      return; // Process is dead
    }
  }
  throw new Error('Process did not die within timeout');
}