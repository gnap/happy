/**
 * The daemon-managed CLIProxyAPI machine service.
 *
 * This module owns the local control plane for an external CLI proxy: it writes the proxy
 * configuration from daemon-owned state, keeps client API keys (returning a secret once and
 * never exposing it again), generates the loopback listener address, and supervises the Go
 * binary's process. It is deliberately a *machine service*, not a session capability: enabling
 * or disabling it never changes a session's requirements or restarts any session.
 *
 * The Go proxy remains the protocol/execution layer. Smart Profile policy is owned by the daemon
 * and is layered onto it separately; this service is the lifecycle/config surface the App talks
 * to through the daemon.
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
    writeFileSync,
} from 'node:fs';
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { configuration } from '@/configuration';
import {
    type CapabilityProviderRegistration,
} from './machineCapabilities';

export const CLI_PROXY_CAPABILITY_ID = 'cli-proxy';
export const CLI_PROXY_CAPABILITY_VERSION = 1;
export const CLI_PROXY_PROVIDER_ID = 'service:cli-proxy';
export const CLI_PROXY_DEFAULT_PORT = 8317;
export const CLI_PROXY_DEFAULT_HOST = '127.0.0.1';
/** The upstream release this integration is written against. */
export const CLI_PROXY_UPSTREAM_VERSION = '8.2.0';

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
    onProviderChange?: (provider: CapabilityProviderRegistration) => void;
};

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
    private readonly configPath: string;
    private readonly generatedConfigPath: string;
    private readonly runtimePath: string;
    private readonly logPath: string;
    private readonly authDir: string;
    private readonly fetchImpl: typeof fetch;
    private readonly isPidAlive: (pid: number) => boolean;
    private readonly killProcess: (pid: number, signal: NodeJS.Signals) => void;
    private readonly spawnProcess: NonNullable<CliProxyServiceOptions['spawnProcess']>;
    private readonly clock: () => number;
    private readonly log: (message: string) => void;
    private readonly onProviderChange?: (provider: CapabilityProviderRegistration) => void;
    private config: StoredCliProxyConfig;
    private runtime: StoredCliProxyRuntime = {};
    private cachedSnapshot: CliProxyServiceSnapshot;

    constructor(options: CliProxyServiceOptions = {}) {
        this.rootDir = options.rootDir ?? join(configuration.happyHomeDir, 'cli-proxy');
        this.binaryPath = options.binaryPath
            ?? process.env.HAPPY_CLIPROXY_BIN
            ?? join(this.rootDir, 'bin', process.platform === 'win32' ? 'cli-proxy-api.exe' : 'cli-proxy-api');
        this.configPath = join(this.rootDir, 'config.json');
        this.generatedConfigPath = join(this.rootDir, 'config.yaml');
        this.runtimePath = join(this.rootDir, 'state.json');
        this.logPath = join(this.rootDir, 'cli-proxy.log');
        this.authDir = join(this.rootDir, 'auths');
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
        this.onProviderChange = options.onProviderChange;
        this.config = this.loadConfig();
        this.runtime = this.loadRuntime();
        this.cachedSnapshot = this.buildSnapshotSync();
    }

    /** Read config/runtime and adopt or start the desired service state. */
    async initialize(): Promise<void> {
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

    /** Sync view used to register the capability provider while status is loading. */
    providerRegistration(): CapabilityProviderRegistration {
        const snapshot = this.cachedSnapshot;
        const available = snapshot.state === 'ready';
        const reason = available
            ? undefined
            : {
                code: snapshot.state === 'not-installed' ? 'not-installed'
                    : snapshot.state === 'error' ? 'error'
                        : snapshot.enabled ? 'starting' : 'stopped',
                message: snapshot.lastError
                    ?? (snapshot.state === 'not-installed'
                        ? 'CLIProxyAPI is not installed on this machine.'
                        : snapshot.enabled
                            ? 'CLIProxyAPI is starting.'
                            : 'CLIProxyAPI is stopped.'),
                retryable: snapshot.state === 'starting',
            };
        return {
            providerId: CLI_PROXY_PROVIDER_ID,
            providerKind: 'managed-service',
            capabilities: [{
                id: CLI_PROXY_CAPABILITY_ID,
                version: CLI_PROXY_CAPABILITY_VERSION,
                kind: 'machine-service',
                state: available ? 'available' : 'unavailable',
                attributes: {
                    enabled: snapshot.enabled,
                    listen: snapshot.listen,
                    baseUrl: snapshot.baseUrl,
                },
                ...(reason ? { reason } : {}),
            }],
        };
    }

    async start(): Promise<CliProxyActionResult> {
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
            mkdirSync(this.rootDir, { recursive: true });
            const logFd = openSync(this.logPath, 'a', 0o600);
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
        this.config = { ...this.config, enabled: false };
        this.saveConfig();
        await this.stopProcess();
        const snapshot = await this.refreshStatus();
        return { success: true, service: snapshot };
    }

    async restart(): Promise<CliProxyActionResult> {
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
        this.cachedSnapshot = {
            id: CLI_PROXY_CAPABILITY_ID,
            kind: 'machine-service',
            state,
            enabled: this.config.enabled,
            ...(binary ? { version: CLI_PROXY_UPSTREAM_VERSION } : {}),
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
        return {
            id: CLI_PROXY_CAPABILITY_ID,
            kind: 'machine-service',
            state,
            enabled: this.config.enabled,
            ...(binary ? { version: CLI_PROXY_UPSTREAM_VERSION } : {}),
            baseUrl,
            listen: { host: this.config.host, port: this.config.port },
            endpoints: this.endpointsFor(baseUrl),
            apiKeys: this.config.apiKeys.map(({ id, label, secret, createdAt }) => ({ id, label, key: secret, createdAt })),
            ...(pidAlive && this.runtime.pid !== undefined ? { pid: this.runtime.pid } : {}),
            ...(this.runtime.lastError ? { lastError: this.runtime.lastError } : {}),
            updatedAt: this.clock(),
        };
    }

    private publish(): void {
        this.onProviderChange?.(this.providerRegistration());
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
        mkdirSync(this.rootDir, { recursive: true, mode: 0o700 });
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
        mkdirSync(this.rootDir, { recursive: true, mode: 0o700 });
        mkdirSync(this.authDir, { recursive: true, mode: 0o700 });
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
            'oauth:',
            `  auth-dir: ${yamlString(this.authDir)}`,
        ];
        writeFileAtomic(this.generatedConfigPath, lines.join('\n') + '\n', 0o600);
    }
}
