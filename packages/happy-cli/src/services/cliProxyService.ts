/**
 * The independent local-services CLIProxyAPI module.
 *
 * This module owns the local control plane for an external CLI proxy: it writes the proxy
 * configuration, keeps client API keys (returning a secret once and never exposing it again),
 * generates the loopback listener address, and supervises the Go binary inside the
 * `happy services` process. The daemon is not its lifecycle owner; profile vault refresh and
 * projected Codex auth computation stay in the daemon and arrive here over the services control
 * socket.
 *
 * The Go proxy remains the protocol/execution layer. Enabling or disabling it never changes a
 * session's requirements or restarts any session.
 */

import { spawn, type ChildProcess } from 'node:child_process';
import {
    chmodSync,
    closeSync,
    existsSync,
    mkdirSync,
    openSync,
    readFileSync,
    renameSync,
    statSync,
    unlinkSync,
    writeFileSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { configuration } from '@/configuration';
import { isProjectedCodexAuthFileName } from '@/daemon/cliProxyCodexAuths';
import { CLI_PROXY_RELEASE_VERSION } from '@/daemon/cliProxyRelease';
import { CLI_PROXY_LOG_MAX_BYTES, readCliProxyInstallManifest } from '@/daemon/cliProxyInstall';

export const CLI_PROXY_CAPABILITY_ID = 'cli-proxy';
export const CLI_PROXY_CAPABILITY_VERSION = 1;
export const CLI_PROXY_PROVIDER_ID = 'service:cli-proxy';
export const CLI_PROXY_DEFAULT_PORT = 8317;
export const CLI_PROXY_DEFAULT_HOST = '127.0.0.1';
/** The upstream release this integration is written against. */
export const CLI_PROXY_UPSTREAM_VERSION = CLI_PROXY_RELEASE_VERSION;
export const CLI_PROXY_WATCHDOG_INTERVAL_MS = 15_000;
const CLI_PROXY_WATCHDOG_BACKOFF_MS = [0, 5_000, 15_000, 60_000] as const;

export type CliProxyServiceState = 'not-installed' | 'stopped' | 'starting' | 'ready' | 'error';

export type CliProxyApiKeyMetadata = {
    id: string;
    label: string;
    createdAt: number;
};

/** What the App shows/copies for one client key. The daemon status endpoint is proof-protected. */
export type CliProxyApiKeySnapshot = CliProxyApiKeyMetadata & {
    key: string;
};

/** One API surface exposed by CLIProxyAPI, with the base URL external tools should configure. */
export type CliProxyEndpoint = {
    id: 'anthropic' | 'openai' | 'gemini';
    baseUrl: string;
};

export type CliProxyServiceSnapshot = {
    id: typeof CLI_PROXY_CAPABILITY_ID;
    kind: 'machine-service';
    state: CliProxyServiceState;
    enabled: boolean;
    version?: string;
    baseUrl: string;
    listen: { host: string; port: number };
    /** Different protocol styles external CLIs expect as their base URL. */
    endpoints: CliProxyEndpoint[];
    apiKeys: CliProxyApiKeySnapshot[];
    pid?: number;
    lastError?: string;
    updatedAt: number;
};

export type CliProxyActionResult = {
    success: boolean;
    service: CliProxyServiceSnapshot;
    error?: string;
};

export type CliProxyKeyResult = CliProxyActionResult & {
    key?: CliProxyApiKeyMetadata;
    /** Returned only in the response that created the key. */
    secret?: string;
};

type StoredApiKey = CliProxyApiKeyMetadata & { secret: string };

type StoredCliProxyConfig = {
    v: 1;
    host: string;
    port: number;
    enabled: boolean;
    managementKey: string;
    apiKeys: StoredApiKey[];
};

type StoredCliProxyRuntime = {
    pid?: number;
    startedAt?: number;
    lastError?: string;
};

export type CliProxyServiceOptions = {
    rootDir?: string;
    binaryPath?: string;
    /** Injectable checks keep lifecycle tests away from real processes and sockets. */
    fetchImpl?: typeof fetch;
    isPidAlive?: (pid: number) => boolean;
    killProcess?: (pid: number, signal: NodeJS.Signals) => void;
    spawnProcess?: (
        command: string,
        args: string[],
        options: { cwd: string; env: NodeJS.ProcessEnv; detached: boolean; stdio: ['ignore', number, number] },
    ) => Pick<ChildProcess, 'pid' | 'unref'>;
    clock?: () => number;
    log?: (message: string) => void;
    /** Published snapshot changes (state transitions, config/key changes, watchdog results). */
    onStateChange?: (snapshot: CliProxyServiceSnapshot) => void;
    /** Watchdog interval in milliseconds; 0 disables it (tests use manual ticks). */
    watchdogIntervalMs?: number;
};

/** The daemon computes projected Codex auth files and sends them over the local services socket. */
export type CliProxyProjectedAuthFile = {
    fileName: string;
    content: string;
};

export type CliProxyProjectionRequest = {
    files: CliProxyProjectedAuthFile[];
    /** Existing managed files to keep on transient refresh failure (if they already exist). */
    preserveFileNames?: string[];
};

export type CliProxyProjectionResult = {
    written: number;
    removed: number;
    keptStale: number;
    managedCount: number;
};

/** Control surface exposed by the runtime and mirrored by the daemon's client facade. */
export type CliProxyControlSurface = Pick<
    CliProxyService,
    'status' | 'start' | 'stop' | 'restart' | 'updateConfig' | 'createKey' | 'revokeKey'
>;

function writeFileAtomic(path: string, content: string, mode: number): void {
    const temp = `${path}.${process.pid}.${Date.now()}.tmp`;
    writeFileSync(temp, content, { mode });
    try {
        chmodSync(temp, mode);
    } catch { /* mode is best effort on filesystems without chmod */ }
    renameSync(temp, path);
}

function yamlString(value: string): string {
    // JSON double-quoted strings are valid YAML scalars and handle paths/newlines safely.
    return JSON.stringify(value);
}

function defaultConfig(): StoredCliProxyConfig {
    return {
        v: 1,
        host: CLI_PROXY_DEFAULT_HOST,
        port: CLI_PROXY_DEFAULT_PORT,
        enabled: false,
        managementKey: `mgmt_${randomBytes(32).toString('base64url')}`,
        apiKeys: [],
    };
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function parseConfig(value: unknown): StoredCliProxyConfig | null {
    if (!isRecord(value) || value.v !== 1) return null;
    const host = value.host === 'localhost' ? CLI_PROXY_DEFAULT_HOST : value.host;
    if (host !== CLI_PROXY_DEFAULT_HOST) return null;
    if (typeof value.port !== 'number' || !Number.isInteger(value.port) || value.port < 1 || value.port > 65535) return null;
    if (typeof value.enabled !== 'boolean') return null;
    if (typeof value.managementKey !== 'string' || value.managementKey.length < 16) return null;
    if (!Array.isArray(value.apiKeys)) return null;
    const apiKeys: StoredApiKey[] = [];
    for (const raw of value.apiKeys) {
        if (!isRecord(raw)) return null;
        if (typeof raw.id !== 'string' || typeof raw.label !== 'string' || typeof raw.secret !== 'string' || typeof raw.createdAt !== 'number') {
            return null;
        }
        apiKeys.push({ id: raw.id, label: raw.label, secret: raw.secret, createdAt: raw.createdAt });
    }
    return {
        v: 1,
        host,
        port: value.port,
        enabled: value.enabled,
        managementKey: value.managementKey,
        apiKeys,
    };
}

function validPort(value: unknown): value is number {
    return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 65535;
}

export class CliProxyService {
    private readonly rootDir: string;
    private readonly binaryPath: string;
    private readonly usesBinaryOverride: boolean;
    private readonly configPath: string;
    private readonly generatedConfigPath: string;
    private readonly runtimePath: string;
    private readonly logPath: string;
    private readonly authDir: string;
    private readonly projectedCodexManifestPath: string;
    private readonly fetchImpl: typeof fetch;
    private readonly isPidAlive: (pid: number) => boolean;
    private readonly killProcess: (pid: number, signal: NodeJS.Signals) => void;
    private readonly spawnProcess: NonNullable<CliProxyServiceOptions['spawnProcess']>;
    private readonly clock: () => number;
    private readonly log: (message: string) => void;
    private readonly onStateChange?: (snapshot: CliProxyServiceSnapshot) => void;
    private readonly watchdogIntervalMs: number;
    private config: StoredCliProxyConfig;
    private runtime: StoredCliProxyRuntime = {};
    private cachedSnapshot: CliProxyServiceSnapshot;
    private watchdogTimer: ReturnType<typeof setInterval> | null = null;
    private watchdogBusy = false;
    private watchdogFailures = 0;
    private watchdogNextAttemptAt = 0;
    private lifecycleDepth = 0;

    constructor(options: CliProxyServiceOptions = {}) {
        this.rootDir = options.rootDir ?? join(configuration.happyHomeDir, 'cli-proxy');
        this.usesBinaryOverride = !options.binaryPath && Boolean(process.env.HAPPY_CLIPROXY_BIN);
        this.binaryPath = options.binaryPath
            ?? process.env.HAPPY_CLIPROXY_BIN
            ?? join(this.rootDir, 'bin', process.platform === 'win32' ? 'cli-proxy-api.exe' : 'cli-proxy-api');
        this.configPath = join(this.rootDir, 'config.json');
        this.generatedConfigPath = join(this.rootDir, 'config.yaml');
        this.runtimePath = join(this.rootDir, 'state.json');
        this.logPath = join(this.rootDir, 'cli-proxy.log');
        this.authDir = join(this.rootDir, 'auths');
        this.projectedCodexManifestPath = join(this.rootDir, 'projected-codex-auths.json');
        this.fetchImpl = options.fetchImpl ?? fetch;
        this.isPidAlive = options.isPidAlive ?? ((pid) => {
            try {
                process.kill(pid, 0);
                return true;
            } catch {
                return false;
            }
        });
        this.killProcess = options.killProcess ?? ((pid, signal) => {
            try {
                process.kill(pid, signal);
            } catch { /* already gone */ }
        });
        this.spawnProcess = options.spawnProcess ?? ((command, args, spawnOptions) => spawn(command, args, {
            cwd: spawnOptions.cwd,
            env: spawnOptions.env,
            detached: spawnOptions.detached,
            stdio: spawnOptions.stdio,
        }));
        this.clock = options.clock ?? (() => Date.now());
        this.log = options.log ?? (() => {});
        this.onStateChange = options.onStateChange;
        this.watchdogIntervalMs = options.watchdogIntervalMs ?? CLI_PROXY_WATCHDOG_INTERVAL_MS;
        this.config = this.loadConfig();
        this.runtime = this.loadRuntime();
        this.cachedSnapshot = this.buildSnapshotSync();
    }

    /** Read config/runtime and adopt or start the desired service state. */
    async initialize(): Promise<void> {
        this.ensureRootPermissions();
        this.startWatchdog();
        if (!this.binaryAvailable()) {
            this.runtime = { ...this.runtime, lastError: undefined };
            this.publish();
            return;
        }
        if (!this.config.enabled) {
            await this.refreshStatus();
            return;
        }
        const status = await this.refreshStatus();
        if (status.state === 'ready') {
            this.log(`adopted running proxy pid ${status.pid ?? '?'} on ${status.baseUrl}`);
            return;
        }
        await this.start();
    }

    /** Current status, refreshing the health/process facts first. */
    async status(): Promise<CliProxyServiceSnapshot> {
        return await this.refreshStatus();
    }

    /**
     * Stop the runtime process and watchdog without changing the persisted enabled flag.
     *
     * Used by the local services process during an orderly OS-unit shutdown/restart; the next
     * services start auto-starts the proxy again when it is enabled.
     */
    async shutdown(): Promise<void> {
        this.lifecycleDepth += 1;
        try {
            this.stopWatchdog();
            this.stopRuntimeTimer();
            await this.stopProcess();
        } finally {
            this.lifecycleDepth -= 1;
        }
    }

    private stopRuntimeTimer(): void {
        this.watchdogFailures = 0;
        this.watchdogNextAttemptAt = 0;
    }

    /**
     * Replace the daemon-projected Codex auth files in the auth directory.
     *
     * The daemon computes access-token-only records from the profile vault and sends the complete
     * desired set over the local services socket. This module only writes/cleans the files and
     * updates its projection manifest; removed profiles disappear, transient refresh failures can
     * preserve an existing file, and manual non-managed files are never touched.
     */
    applyProjectedCodexAuths(request: CliProxyProjectionRequest): CliProxyProjectionResult {
        this.ensureRootPermissions();
        mkdirSync(this.authDir, { recursive: true, mode: 0o700 });
        try { chmodSync(this.authDir, 0o700); } catch { /* best effort */ }
        const previousFiles = new Set(this.loadProjectedCodexManifest());
        const nextFiles = new Set<string>();
        const writtenFiles = new Set<string>();
        let written = 0;
        for (const file of request.files) {
            if (!isProjectedCodexAuthFileName(file.fileName)) continue;
            let parsed: unknown;
            try {
                parsed = JSON.parse(file.content);
            } catch {
                this.log(`ignoring malformed projected auth file ${file.fileName}`);
                continue;
            }
            if (!isRecord(parsed) || parsed.refresh_token !== undefined) {
                this.log(`ignoring projected auth file ${file.fileName} with disallowed content`);
                continue;
            }
            const target = join(this.authDir, file.fileName);
            const body = file.content.endsWith('\n') ? file.content : `${file.content}\n`;
            if (this.writeProjectedCodexAuthIfChanged(target, body, parsed)) {
                written += 1;
            }
            nextFiles.add(file.fileName);
            writtenFiles.add(file.fileName);
        }
        let keptStale = 0;
        for (const preserveName of request.preserveFileNames ?? []) {
            if (!isProjectedCodexAuthFileName(preserveName) || writtenFiles.has(preserveName)) continue;
            if (!existsSync(join(this.authDir, preserveName))) continue;
            nextFiles.add(preserveName);
            keptStale += 1;
        }
        let removed = 0;
        for (const fileName of previousFiles) {
            if (nextFiles.has(fileName)) continue;
            if (!isProjectedCodexAuthFileName(fileName)) continue;
            try {
                unlinkSync(join(this.authDir, fileName));
                removed += 1;
            } catch {
                // Already gone or managed by something else; the manifest forgets it below.
            }
        }
        this.saveProjectedCodexManifest(Array.from(nextFiles).sort());
        if (written > 0 || removed > 0 || keptStale > 0) {
            this.log(
                `profile codex projection synced: ${nextFiles.size} account(s), `
                + `${written} written, ${removed} removed, ${keptStale} kept on refresh failure`,
            );
        }
        return { written, removed, keptStale, managedCount: nextFiles.size };
    }

    async start(): Promise<CliProxyActionResult> {
        this.lifecycleDepth += 1;
        try {
            const result = await this.startInternal();
            if (this.config.enabled) this.startWatchdog();
            return result;
        } finally {
            this.lifecycleDepth -= 1;
        }
    }

    private async startInternal(): Promise<CliProxyActionResult> {
        if (!this.binaryAvailable()) {
            const snapshot = await this.refreshStatus();
            return { success: false, service: snapshot, error: 'CLIProxyAPI is not installed on this machine.' };
        }
        if (this.runtime.pid && this.isPidAlive(this.runtime.pid) && await this.checkHealth()) {
            this.config = { ...this.config, enabled: true };
            this.saveConfig();
            const snapshot = await this.refreshStatus();
            return { success: true, service: snapshot };
        }
        this.config = { ...this.config, enabled: true };
        this.saveConfig();
        this.writeGeneratedConfig();
        try {
            this.ensureRootPermissions();
            this.rotateLogIfNeeded();
            const logFd = openSync(this.logPath, 'a', 0o600);
            try { chmodSync(this.logPath, 0o600); } catch { /* best effort */ }
            let child: Pick<ChildProcess, 'pid' | 'unref'>;
            try {
                child = this.spawnProcess(this.binaryPath, ['--config', this.generatedConfigPath], {
                    cwd: this.rootDir,
                    env: process.env,
                    detached: true,
                    stdio: ['ignore', logFd, logFd],
                });
            } finally {
                try { closeSync(logFd); } catch { /* child holds its own copy */ }
            }
            if (!child.pid) {
                throw new Error('CLIProxyAPI did not report a PID');
            }
            child.unref?.();
            this.runtime = { pid: child.pid, startedAt: this.clock() };
            this.saveRuntime();
            this.log(`started pid ${child.pid} on http://${this.config.host}:${this.config.port}`);
            const ready = await this.waitForHealth(5_000);
            if (!ready) {
                const alive = this.isPidAlive(child.pid);
                this.runtime = { ...this.runtime, ...(alive ? {} : { pid: undefined }), lastError: alive ? 'CLIProxyAPI is still starting' : 'CLIProxyAPI exited during startup' };
                this.saveRuntime();
                const snapshot = await this.refreshStatus();
                return {
                    success: false,
                    service: snapshot,
                    error: this.runtime.lastError,
                };
            }
            this.runtime = { ...this.runtime, lastError: undefined };
            this.saveRuntime();
            const snapshot = await this.refreshStatus();
            return { success: true, service: snapshot };
        } catch (error) {
            const message = error instanceof Error ? error.message : String(error);
            this.runtime = { ...this.runtime, lastError: message };
            this.saveRuntime();
            this.log(`start failed: ${message}`);
            const snapshot = await this.refreshStatus();
            return { success: false, service: snapshot, error: message };
        }
    }

    async stop(): Promise<CliProxyActionResult> {
        this.lifecycleDepth += 1;
        try {
            return await this.stopInternal();
        } finally {
            this.lifecycleDepth -= 1;
        }
    }

    private async stopInternal(): Promise<CliProxyActionResult> {
        this.config = { ...this.config, enabled: false };
        this.saveConfig();
        await this.stopProcess();
        this.stopWatchdog();
        this.watchdogFailures = 0;
        this.watchdogNextAttemptAt = 0;
        const snapshot = await this.refreshStatus();
        return { success: true, service: snapshot };
    }

    async restart(): Promise<CliProxyActionResult> {
        this.lifecycleDepth += 1;
        try {
            return await this.restartInternal();
        } finally {
            this.lifecycleDepth -= 1;
        }
    }

    private async restartInternal(): Promise<CliProxyActionResult> {
        this.config = { ...this.config, enabled: true };
        this.saveConfig();
        await this.stopProcess();
        if (!this.binaryAvailable()) {
            const snapshot = await this.refreshStatus();
            return { success: false, service: snapshot, error: 'CLIProxyAPI is not installed on this machine.' };
        }
        return await this.start();
    }

    async updateConfig(patch: { port?: unknown; host?: unknown }): Promise<CliProxyActionResult> {
        let next = this.config;
        if (patch.host !== undefined) {
            const host = patch.host === 'localhost' ? CLI_PROXY_DEFAULT_HOST : patch.host;
            if (host !== CLI_PROXY_DEFAULT_HOST) {
                const snapshot = await this.refreshStatus();
                return { success: false, service: snapshot, error: 'CLIProxyAPI is only allowed to listen on loopback (127.0.0.1).' };
            }
            next = { ...next, host };
        }
        if (patch.port !== undefined) {
            if (!validPort(patch.port)) {
                const snapshot = await this.refreshStatus();
                return { success: false, service: snapshot, error: 'Port must be an integer between 1 and 65535.' };
            }
            next = { ...next, port: patch.port };
        }
        const changed = next.port !== this.config.port || next.host !== this.config.host;
        this.config = next;
        this.saveConfig();
        this.writeGeneratedConfig();
        if (!changed) {
            const snapshot = await this.refreshStatus();
            return { success: true, service: snapshot };
        }
        if (this.config.enabled && this.binaryAvailable()) {
            return await this.restart();
        }
        const snapshot = await this.refreshStatus();
        return { success: true, service: snapshot };
    }

    async createKey(label?: string): Promise<CliProxyKeyResult> {
        const normalizedLabel = typeof label === 'string' && label.trim().length > 0
            ? label.trim().slice(0, 80)
            : `Key ${this.config.apiKeys.length + 1}`;
        const key: StoredApiKey = {
            id: `key_${randomBytes(8).toString('hex')}`,
            label: normalizedLabel,
            secret: `hpy_${randomBytes(24).toString('base64url')}`,
            createdAt: this.clock(),
        };
        this.config = { ...this.config, apiKeys: [...this.config.apiKeys, key] };
        this.saveConfig();
        this.writeGeneratedConfig();
        let action: CliProxyActionResult = { success: true, service: await this.refreshStatus() };
        if (this.config.enabled && this.binaryAvailable()) {
            action = await this.restart();
        }
        return {
            ...action,
            key: { id: key.id, label: key.label, createdAt: key.createdAt },
            secret: key.secret,
        };
    }

    async revokeKey(keyId: string): Promise<CliProxyActionResult> {
        if (!this.config.apiKeys.some((key) => key.id === keyId)) {
            const snapshot = await this.refreshStatus();
            return { success: false, service: snapshot, error: 'API key not found.' };
        }
        this.config = { ...this.config, apiKeys: this.config.apiKeys.filter((key) => key.id !== keyId) };
        this.saveConfig();
        this.writeGeneratedConfig();
        if (this.config.enabled && this.binaryAvailable()) {
            return await this.restart();
        }
        const snapshot = await this.refreshStatus();
        return { success: true, service: snapshot };
    }

    /** Recompute the live status and notify the capability registry. */
    async refreshStatus(): Promise<CliProxyServiceSnapshot> {
        const now = this.clock();
        const binary = this.binaryAvailable();
        let state: CliProxyServiceState;
        let health = false;
        let lastError = this.runtime.lastError;
        const pid = this.runtime.pid;
        const pidAlive = pid !== undefined && this.isPidAlive(pid);
        if (!binary) {
            state = 'not-installed';
            lastError = undefined;
        } else if (pidAlive) {
            health = await this.checkHealth();
            if (health) {
                state = 'ready';
                lastError = undefined;
            } else if (now - (this.runtime.startedAt ?? 0) < 5_000) {
                state = 'starting';
            } else {
                state = 'error';
                lastError = lastError ?? 'CLIProxyAPI is running but did not become ready.';
            }
        } else if (this.config.enabled) {
            state = 'error';
            lastError = lastError ?? 'CLIProxyAPI is not running.';
        } else {
            state = 'stopped';
            lastError = undefined;
        }
        if (!pidAlive && pid !== undefined && !this.config.enabled) {
            this.runtime = { ...this.runtime, pid: undefined };
        }
        const baseUrl = `http://${this.config.host}:${this.config.port}`;
        const endpoints = this.endpointsFor(baseUrl);
        const version = binary ? this.installedVersion() : undefined;
        this.cachedSnapshot = {
            id: CLI_PROXY_CAPABILITY_ID,
            kind: 'machine-service',
            state,
            enabled: this.config.enabled,
            ...(version ? { version } : {}),
            baseUrl,
            listen: { host: this.config.host, port: this.config.port },
            endpoints,
            apiKeys: this.config.apiKeys.map(({ id, label, secret, createdAt }) => ({ id, label, key: secret, createdAt })),
            ...(pidAlive && pid !== undefined ? { pid } : {}),
            ...(lastError ? { lastError } : {}),
            updatedAt: now,
        };
        this.publish();
        return this.cachedSnapshot;
    }

    private buildSnapshotSync(): CliProxyServiceSnapshot {
        const binary = this.binaryAvailable();
        const pidAlive = this.runtime.pid !== undefined && this.isPidAlive(this.runtime.pid);
        const state: CliProxyServiceState = !binary
            ? 'not-installed'
            : pidAlive
                ? 'starting'
                : this.config.enabled ? 'error' : 'stopped';
        const baseUrl = `http://${this.config.host}:${this.config.port}`;
        const version = binary ? this.installedVersion() : undefined;
        return {
            id: CLI_PROXY_CAPABILITY_ID,
            kind: 'machine-service',
            state,
            enabled: this.config.enabled,
            ...(version ? { version } : {}),
            baseUrl,
            listen: { host: this.config.host, port: this.config.port },
            endpoints: this.endpointsFor(baseUrl),
            apiKeys: this.config.apiKeys.map(({ id, label, secret, createdAt }) => ({ id, label, key: secret, createdAt })),
            ...(pidAlive && this.runtime.pid !== undefined ? { pid: this.runtime.pid } : {}),
            ...(this.runtime.lastError ? { lastError: this.runtime.lastError } : {}),
            updatedAt: this.clock(),
        };
    }

    private installedVersion(): string | undefined {
        if (this.usesBinaryOverride) return undefined;
        return readCliProxyInstallManifest(this.rootDir)?.version ?? CLI_PROXY_UPSTREAM_VERSION;
    }

    private ensureRootPermissions(): void {
        try {
            mkdirSync(this.rootDir, { recursive: true, mode: 0o700 });
            chmodSync(this.rootDir, 0o700);
        } catch {
            // Permission normalization is best effort on filesystems that cannot chmod.
        }
    }

    private rotateLogIfNeeded(): void {
        try {
            if (!existsSync(this.logPath) || statSync(this.logPath).size < CLI_PROXY_LOG_MAX_BYTES) return;
            const previous = `${this.logPath}.1`;
            try { unlinkSync(previous); } catch { /* no previous log */ }
            renameSync(this.logPath, previous);
        } catch {
            // Log rotation must never prevent the service from starting.
        }
    }

    private startWatchdog(): void {
        if (this.watchdogIntervalMs <= 0 || this.watchdogTimer) return;
        if (!this.config.enabled || !this.binaryAvailable()) return;
        this.watchdogTimer = setInterval(() => {
            void this.watchdogTick();
        }, this.watchdogIntervalMs);
        (this.watchdogTimer as unknown as { unref?: () => void }).unref?.();
    }

    private stopWatchdog(): void {
        if (!this.watchdogTimer) return;
        clearInterval(this.watchdogTimer);
        this.watchdogTimer = null;
    }

    /** Visible for tests and deterministic supervision checks. */
    async watchdogTick(): Promise<void> {
        if (!this.config.enabled || !this.binaryAvailable() || this.lifecycleDepth > 0 || this.watchdogBusy) {
            return;
        }
        this.watchdogBusy = true;
        try {
            const now = this.clock();
            if (now < this.watchdogNextAttemptAt) return;
            const snapshot = await this.refreshStatus();
            if (snapshot.state === 'ready') {
                this.watchdogFailures = 0;
                this.watchdogNextAttemptAt = 0;
                return;
            }
            if (snapshot.state === 'starting') return;
            this.watchdogFailures += 1;
            const backoffIndex = Math.min(this.watchdogFailures, CLI_PROXY_WATCHDOG_BACKOFF_MS.length - 1);
            this.watchdogNextAttemptAt = now + CLI_PROXY_WATCHDOG_BACKOFF_MS[backoffIndex]!;
            this.log(`watchdog restarting CLIProxyAPI (${snapshot.state}, attempt ${this.watchdogFailures})`);
            const result = await this.restart();
            if (result.success) {
                this.watchdogFailures = 0;
                this.watchdogNextAttemptAt = 0;
            }
        } catch (error) {
            this.log(`watchdog failed: ${error instanceof Error ? error.message : String(error)}`);
        } finally {
            this.watchdogBusy = false;
        }
    }

    private publish(): void {
        this.onStateChange?.(this.cachedSnapshot);
    }

    private endpointsFor(baseUrl: string): CliProxyEndpoint[] {
        return [
            { id: 'anthropic', baseUrl },
            { id: 'openai', baseUrl: `${baseUrl}/v1` },
            { id: 'gemini', baseUrl },
        ];
    }

    private binaryAvailable(): boolean {
        try {
            return existsSync(this.binaryPath);
        } catch {
            return false;
        }
    }

    private async checkHealth(): Promise<boolean> {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 1_500);
        try {
            const response = await this.fetchImpl(`${this.baseUrlForHealth()}/v8/management/server/server-id`, {
                headers: { authorization: `Bearer ${this.config.managementKey}` },
                signal: controller.signal,
            });
            return response.ok;
        } catch {
            return false;
        } finally {
            clearTimeout(timer);
        }
    }

    private baseUrlForHealth(): string {
        return `http://${this.config.host}:${this.config.port}`;
    }

    private async waitForHealth(timeoutMs: number): Promise<boolean> {
        const deadline = this.clock() + timeoutMs;
        while (this.clock() <= deadline) {
            if (await this.checkHealth()) return true;
            await new Promise((resolve) => setTimeout(resolve, 200));
        }
        return await this.checkHealth();
    }

    private async stopProcess(): Promise<void> {
        const pid = this.runtime.pid;
        if (pid === undefined || !this.isPidAlive(pid)) {
            this.runtime = { ...this.runtime, pid: undefined, startedAt: undefined };
            this.saveRuntime();
            return;
        }
        this.killProcess(pid, 'SIGTERM');
        const deadline = this.clock() + 3_000;
        while (this.clock() < deadline && this.isPidAlive(pid)) {
            await new Promise((resolve) => setTimeout(resolve, 100));
        }
        if (this.isPidAlive(pid)) {
            this.killProcess(pid, 'SIGKILL');
            await new Promise((resolve) => setTimeout(resolve, 100));
        }
        this.runtime = { pid: undefined, startedAt: undefined };
        this.saveRuntime();
        this.log(`stopped pid ${pid}`);
    }

    private loadProjectedCodexManifest(): string[] {
        try {
            if (!existsSync(this.projectedCodexManifestPath)) return [];
            const parsed = JSON.parse(readFileSync(this.projectedCodexManifestPath, 'utf8')) as unknown;
            if (!isRecord(parsed) || parsed.v !== 1 || !Array.isArray(parsed.files)) return [];
            return parsed.files.filter((file): file is string =>
                typeof file === 'string' && isProjectedCodexAuthFileName(file));
        } catch {
            return [];
        }
    }

    private saveProjectedCodexManifest(files: string[]): void {
        const content = JSON.stringify({ v: 1, files }, null, 2) + '\n';
        try {
            if (existsSync(this.projectedCodexManifestPath)
                && readFileSync(this.projectedCodexManifestPath, 'utf8') === content) {
                return;
            }
        } catch {
            // Rewrite below.
        }
        writeFileAtomic(this.projectedCodexManifestPath, content, 0o600);
    }

    /**
     * Write a projected Codex auth file, but only when a daemon-owned field actually changed.
     *
     * CLIProxyAPI watches the auth directory and rewrites each file into its own schema — it adds
     * `disabled: false` (and may add other runtime fields). The daemon recomputes the projection
     * on every vault refresh and omits those fields, so a plain byte comparison always differs:
     * the daemon rewrites without `disabled`, the proxy rewrites it back, and the pair ping-pong
     * a few times every refresh, reloading credentials under the proxy — which can stall an
     * in-flight request. Compare only the fields the daemon owns (the keys in `desiredRecord`):
     * when the file already carries them all with equal values, leave it untouched so the proxy's
     * own additions (including a `disabled: true` it set deliberately) survive.
     */
    private writeProjectedCodexAuthIfChanged(path: string, content: string, desiredRecord: Record<string, unknown>): boolean {
        try {
            if (existsSync(path)) {
                const existing: unknown = JSON.parse(readFileSync(path, 'utf8'));
                if (isRecord(existing)
                    && Object.keys(desiredRecord).every((key) =>
                        JSON.stringify(existing[key]) === JSON.stringify(desiredRecord[key]))) {
                    try { chmodSync(path, 0o600); } catch { /* mode is best effort */ }
                    return false;
                }
            }
        } catch {
            // Unreadable or unparsable existing file: fall through and rewrite it.
        }
        writeFileAtomic(path, content, 0o600);
        return true;
    }

    private writeFileIfChanged(path: string, content: string, mode: number): boolean {
        try {
            if (existsSync(path) && readFileSync(path, 'utf8') === content) {
                try { chmodSync(path, mode); } catch { /* mode is best effort */ }
                return false;
            }
        } catch {
            // Write below.
        }
        writeFileAtomic(path, content, mode);
        return true;
    }

    private loadConfig(): StoredCliProxyConfig {
        try {
            if (!existsSync(this.configPath)) return defaultConfig();
            const parsed = parseConfig(JSON.parse(readFileSync(this.configPath, 'utf8')));
            return parsed ?? defaultConfig();
        } catch {
            return defaultConfig();
        }
    }

    private saveConfig(): void {
        this.ensureRootPermissions();
        writeFileAtomic(this.configPath, JSON.stringify(this.config, null, 2) + '\n', 0o600);
    }

    private loadRuntime(): StoredCliProxyRuntime {
        try {
            if (!existsSync(this.runtimePath)) return {};
            const raw = JSON.parse(readFileSync(this.runtimePath, 'utf8')) as Record<string, unknown>;
            return {
                ...(typeof raw.pid === 'number' && Number.isInteger(raw.pid) && raw.pid > 0 ? { pid: raw.pid } : {}),
                ...(typeof raw.startedAt === 'number' ? { startedAt: raw.startedAt } : {}),
                ...(typeof raw.lastError === 'string' ? { lastError: raw.lastError } : {}),
            };
        } catch {
            return {};
        }
    }

    private saveRuntime(): void {
        mkdirSync(this.rootDir, { recursive: true, mode: 0o700 });
        writeFileAtomic(this.runtimePath, JSON.stringify(this.runtime, null, 2) + '\n', 0o600);
    }

    private writeGeneratedConfig(): void {
        this.ensureRootPermissions();
        mkdirSync(this.authDir, { recursive: true, mode: 0o700 });
        try { chmodSync(this.authDir, 0o700); } catch { /* best effort */ }
        const keys = this.config.apiKeys.map((key) => key.secret);
        const lines = [
            'config-version: 8',
            'server:',
            `  host: ${yamlString(this.config.host)}`,
            `  port: ${this.config.port}`,
            '  discovery:',
            '    enabled: false',
            'management:',
            '  allow-remote: false',
            `  secret-key: ${yamlString(this.config.managementKey)}`,
            '  disable-control-panel: true',
            '  disable-auto-update-panel: true',
            'access:',
            keys.length === 0
                ? '  api-keys: []'
                : ['  api-keys:', ...keys.map((key) => `    - ${yamlString(key)}`)].join('\n'),
            'routing:',
            '  strategy: "round-robin"',
            '  session-affinity: true',
            '  session-affinity-ttl: "1h"',
            'oauth:',
            `  auth-dir: ${yamlString(this.authDir)}`,
        ];
        writeFileAtomic(this.generatedConfigPath, lines.join('\n') + '\n', 0o600);
    }
}
