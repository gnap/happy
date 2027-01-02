/**
 * Operator CLI for the optional CLIProxyAPI local service module.
 *
 * Binary installation/update is local file management; service actions go through the
 * independent `happy services` control socket so daemon restarts and daemon absence do not
 * affect the proxy. The daemon only relays status/control for the App and feeds projected Codex
 * auth records from the profile vault into local services.
 */

import chalk from 'chalk';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
    cliProxyBinaryPath,
    cliProxyInstallManifestPath,
    cliProxyRootDir,
    disableCliProxyServiceConfig,
    finalizeCliProxyInstall,
    installCliProxy,
    readCliProxyInstallManifest,
    rollbackCliProxyInstall,
    uninstallCliProxy,
    type CliProxyInstallManifest,
} from '@/daemon/cliProxyInstall';
import { isProjectedCodexAuthFileName } from '@/daemon/cliProxyCodexAuths';
import {
    callServicesCliProxyStatus,
    createServicesCliProxyKey,
    restartServicesCliProxy,
    revokeServicesCliProxyKey,
    startServicesCliProxy,
    stopServicesCliProxy,
    type ServicesCallResult,
} from '@/services/controlClient';
import type { CliProxyActionResult } from '@/services/cliProxyService';

type InstallFlags = {
    enable: boolean;
    force: boolean;
    archive?: string;
    help: boolean;
};

type StatusPayload = {
    installed: CliProxyInstallManifest | null;
    rootDir: string;
    binaryPath: string;
    binaryExists: boolean;
    binaryOverride: string | null;
    configPath: string;
    servicesReachable: boolean;
    servicesError: string | null;
    service: {
        state: string;
        enabled: boolean;
        version?: string;
        baseUrl: string;
        endpoints: Array<{ id: string; baseUrl: string }>;
        apiKeys: Array<{ id: string; label: string; createdAt: number }>;
        pid?: number;
        lastError?: string;
    } | null;
    localConfig: {
        enabled: boolean;
        host: string;
        port: number;
        apiKeyCount: number;
    } | null;
    projectedAccounts: number;
};

function parseInstallFlags(args: string[]): InstallFlags {
    const flags: InstallFlags = { enable: false, force: false, help: false };
    for (let i = 0; i < args.length; i += 1) {
        const arg = args[i]!;
        if (arg === '-h' || arg === '--help') {
            flags.help = true;
        } else if (arg === '--enable') {
            flags.enable = true;
        } else if (arg === '--force') {
            flags.force = true;
        } else if (arg === '--archive') {
            const value = args[++i];
            if (!value) throw new Error('--archive requires a path');
            flags.archive = value;
        } else {
            throw new Error(`Unknown argument: ${arg}`);
        }
    }
    return flags;
}

function readLocalConfig(rootDir: string): StatusPayload['localConfig'] {
    try {
        const path = join(rootDir, 'config.json');
        if (!existsSync(path)) return null;
        const raw = JSON.parse(readFileSync(path, 'utf8')) as {
            enabled?: unknown;
            host?: unknown;
            port?: unknown;
            apiKeys?: unknown;
        };
        return {
            enabled: raw.enabled === true,
            host: typeof raw.host === 'string' ? raw.host : '127.0.0.1',
            port: typeof raw.port === 'number' ? raw.port : 8317,
            apiKeyCount: Array.isArray(raw.apiKeys) ? raw.apiKeys.length : 0,
        };
    } catch {
        return null;
    }
}

function countProjectedAccounts(rootDir: string): number {
    try {
        return readdirSync(join(rootDir, 'auths')).filter(isProjectedCodexAuthFileName).length;
    } catch {
        return 0;
    }
}

function printInstallHelp(): void {
    console.log(`
${chalk.bold('happy cli-proxy install')}

Usage:
  happy cli-proxy install [--enable] [--force] [--archive <path>]

Installs the CLI's pinned CLIProxyAPI release binary and writes install.json.
Existing service config, API keys, and projected auth files are preserved.
The proxy runs inside the independent local services unit (happy services).
`);
}

function printHelp(): void {
    console.log(`
${chalk.bold('happy cli-proxy')} - optional CLIProxyAPI local service

Usage:
  happy cli-proxy install [--enable] [--force] [--archive <path>]
  happy cli-proxy update [--force] [--archive <path>]
  happy cli-proxy status [--json]
  happy cli-proxy start
  happy cli-proxy stop
  happy cli-proxy restart
  happy cli-proxy keys list
  happy cli-proxy keys create <label>
  happy cli-proxy keys revoke <keyId>
  happy cli-proxy uninstall [--purge]

Service lifecycle and keys are managed by the independent happy services process.
Install/start local services first with "happy services install" or "happy services start".
`);
}

function actionFailure(response: ServicesCallResult<CliProxyActionResult>): string | null {
    if (!response.ok) return `Happy local services are unavailable: ${response.error}`;
    if (!response.value.success) return response.value.error ?? 'operation failed';
    return null;
}

async function installProxy(args: string[], update: boolean): Promise<void> {
    const flags = parseInstallFlags(args);
    if (flags.help) {
        printInstallHelp();
        return;
    }
    const rootDir = cliProxyRootDir();
    const result = await installCliProxy({
        rootDir,
        archive: flags.archive,
        force: flags.force,
    });
    const changed = result.status !== 'up-to-date';
    if (changed) {
        console.log(chalk.green(`CLIProxyAPI ${result.manifest.version} ${result.status} (${result.manifest.target})`));
        console.log(chalk.gray(`  binary: ${result.binaryPath}`));
    } else {
        console.log(`CLIProxyAPI ${result.manifest.version} is already installed (${result.manifest.target})`);
    }

    const status = await callServicesCliProxyStatus();
    const service = status.ok ? status.value : null;
    const servicesError = status.ok ? null : status.error;
    const shouldEnable = flags.enable;
    // Up-to-date installs/updates are no-ops unless the operator is explicitly enabling the
    // service; do not bounce a healthy proxy just to report "already installed".
    const shouldRestart = Boolean(service && (shouldEnable || (changed && service.enabled)));

    if (shouldRestart) {
        const action = await restartServicesCliProxy();
        const actionErr = actionFailure(action);
        if (actionErr) {
            if (changed && result.hadPreviousBinary) {
                rollbackCliProxyInstall(rootDir, result.previousManifest);
                await restartServicesCliProxy();
                throw new Error(
                    `failed to restart CLIProxyAPI after ${update ? 'update' : 'install'}: ${actionErr}; rolled back to the previous binary`,
                );
            }
            if (changed) finalizeCliProxyInstall(rootDir);
            throw new Error(`CLIProxyAPI installed but failed to start: ${actionErr}`);
        }
        const startedService = action.ok ? action.value.service : null;
        console.log(chalk.green(
            `CLIProxyAPI service ${startedService?.state ?? 'started'}`
            + `${startedService?.pid ? ` (pid ${startedService.pid})` : ''}`,
        ));
    } else if (shouldEnable) {
        if (changed) finalizeCliProxyInstall(rootDir);
        throw new Error(
            `CLIProxyAPI is installed, but Happy local services are unavailable (${servicesError ?? 'not running'}); `
            + 'start them with "happy services start" or install them with "happy services install", '
            + 'then run "happy cli-proxy start"',
        );
    }

    if (changed) finalizeCliProxyInstall(rootDir);
    console.log(chalk.gray(`  install manifest: ${cliProxyInstallManifestPath(rootDir)}`));
}

async function collectStatus(): Promise<StatusPayload> {
    const rootDir = cliProxyRootDir();
    const installed = readCliProxyInstallManifest(rootDir);
    const binaryPath = cliProxyBinaryPath(rootDir);
    const response = await callServicesCliProxyStatus();
    const servicesError = response.ok ? null : response.error;
    const rawService = response.ok ? response.value : null;
    const service: StatusPayload['service'] = rawService
        ? {
            state: rawService.state,
            enabled: rawService.enabled,
            ...(rawService.version ? { version: rawService.version } : {}),
            baseUrl: rawService.baseUrl,
            endpoints: rawService.endpoints,
            apiKeys: rawService.apiKeys.map(({ id, label, createdAt }) => ({ id, label, createdAt })),
            ...(rawService.pid !== undefined ? { pid: rawService.pid } : {}),
            ...(rawService.lastError ? { lastError: rawService.lastError } : {}),
        }
        : null;
    const binaryOverride = process.env.HAPPY_CLIPROXY_BIN?.trim() || null;
    return {
        installed,
        rootDir,
        binaryPath,
        binaryExists: existsSync(binaryPath),
        binaryOverride,
        configPath: join(rootDir, 'config.json'),
        servicesReachable: response.ok,
        servicesError,
        service,
        localConfig: readLocalConfig(rootDir),
        projectedAccounts: countProjectedAccounts(rootDir),
    };
}

function printStatus(status: StatusPayload): void {
    const version = status.installed?.version
        ?? status.service?.version
        ?? (status.binaryExists ? 'unmanaged/unknown' : 'not installed');
    console.log(`${chalk.bold('CLI proxy')}: ${version}`);
    console.log(`  installed binary: ${status.binaryPath}${status.binaryExists ? '' : ' (missing)'}`);
    if (status.binaryOverride) {
        console.log(`  binary override: ${status.binaryOverride} (unmanaged)`);
    }
    if (status.installed) {
        console.log(`  target: ${status.installed.target}`);
        console.log(`  source: ${status.installed.source}`);
        console.log(`  sha256: ${status.installed.sha256}`);
    }
    if (!status.servicesReachable) {
        console.log(`  local services: ${chalk.yellow('unavailable')} (${status.servicesError})`);
    } else if (status.service) {
        console.log(`  service: ${chalk.bold(status.service.state)}${status.service.enabled ? '' : ' (disabled)'}${status.service.pid ? ` pid ${status.service.pid}` : ''}`);
        console.log(`  listen: ${status.service.baseUrl}`);
        for (const endpoint of status.service.endpoints) {
            console.log(`  ${endpoint.id}: ${endpoint.baseUrl}`);
        }
        console.log(`  client keys: ${status.service.apiKeys.length}`);
        if (status.service.lastError) console.log(`  last error: ${status.service.lastError}`);
    } else {
        console.log('  service: unavailable');
    }
    if (status.localConfig) {
        console.log(`  local config: enabled=${status.localConfig.enabled} host=${status.localConfig.host} port=${status.localConfig.port} keys=${status.localConfig.apiKeyCount}`);
    }
    console.log(`  projected Codex accounts: ${status.projectedAccounts}`);
    console.log(`  config: ${status.configPath}`);
}

async function printServiceAction(
    call: () => Promise<ServicesCallResult<CliProxyActionResult>>,
    label: string,
): Promise<void> {
    const response = await call();
    if (!response.ok) {
        throw new Error(
            `Happy local services are unavailable: ${response.error}. `
            + 'Start them with "happy services start" or install them with "happy services install".',
        );
    }
    if (!response.value.success) {
        throw new Error(response.value.error ?? `failed to ${label} CLI proxy`);
    }
    const service = response.value.service;
    console.log(chalk.green(
        `CLI proxy ${label}: ${service.state}`
        + `${service.pid ? ` (pid ${service.pid})` : ''} ${service.baseUrl}`,
    ));
}

async function handleKeys(args: string[]): Promise<void> {
    const sub = args[0];
    if (!sub || sub === '-h' || sub === '--help') {
        console.log(`
${chalk.bold('happy cli-proxy keys')}

Usage:
  happy cli-proxy keys list
  happy cli-proxy keys create <label>
  happy cli-proxy keys revoke <keyId>
`);
        return;
    }
    if (sub === 'list') {
        const response = await callServicesCliProxyStatus();
        if (!response.ok) {
            throw new Error(
                `Happy local services are unavailable: ${response.error}. `
                + 'Start them with "happy services start" or install them with "happy services install".',
            );
        }
        const keys = response.value.apiKeys;
        if (keys.length === 0) {
            console.log('No client API keys');
            return;
        }
        for (const key of keys) {
            const created = new Date(key.createdAt).toISOString();
            console.log(`${key.id}\t${key.label}\t${created}`);
        }
        return;
    }
    if (sub === 'create') {
        const label = args.slice(1).join(' ').trim();
        if (!label) throw new Error('Usage: happy cli-proxy keys create <label>');
        const response = await createServicesCliProxyKey(label);
        if (!response.ok) {
            throw new Error(
                `Happy local services are unavailable: ${response.error}. `
                + 'Start them with "happy services start" or install them with "happy services install".',
            );
        }
        const created = response.value;
        if (!created.success) throw new Error(created.error ?? 'failed to create API key');
        if (!created.key || !created.secret) throw new Error('local services did not return the created key');
        console.log(`Created key ${created.key.id} (${created.key.label})`);
        console.log(created.secret);
        return;
    }
    if (sub === 'revoke') {
        const keyId = args[1]?.trim();
        if (!keyId) throw new Error('Usage: happy cli-proxy keys revoke <keyId>');
        const response = await revokeServicesCliProxyKey(keyId);
        if (!response.ok) {
            throw new Error(
                `Happy local services are unavailable: ${response.error}. `
                + 'Start them with "happy services start" or install them with "happy services install".',
            );
        }
        if (!response.value.success) throw new Error(response.value.error ?? 'failed to revoke API key');
        console.log(`Revoked key ${keyId}`);
        return;
    }
    throw new Error(`Unknown keys subcommand: ${sub}`);
}

async function uninstallProxy(args: string[]): Promise<void> {
    let purge = false;
    for (const arg of args) {
        if (arg === '--purge') purge = true;
        else if (arg === '-h' || arg === '--help') {
            console.log('Usage: happy cli-proxy uninstall [--purge]');
            return;
        } else {
            throw new Error(`Unknown argument: ${arg}`);
        }
    }
    const stop = await stopServicesCliProxy();
    if (!stop.ok || !stop.value.success) {
        // Local services absent/unavailable: still disable the persisted service state so a later
        // services start does not unexpectedly auto-start with removed files.
        disableCliProxyServiceConfig();
    }
    const result = uninstallCliProxy({ purge });
    console.log(`Removed ${result.removed.length} CLI proxy path(s)`);
    if (result.preserved.length > 0) {
        console.log(chalk.gray(`  preserved: ${result.preserved.join(', ')} (use --purge to remove keys/config)`));
    }
}

export async function handleCliProxyCommand(args: string[]): Promise<void> {
    const sub = args[0];
    try {
        if (!sub || sub === '-h' || sub === '--help' || sub === 'help') {
            printHelp();
            return;
        }
        if (sub === 'install') {
            await installProxy(args.slice(1), false);
            return;
        }
        if (sub === 'update') {
            await installProxy(args.slice(1), true);
            return;
        }
        if (sub === 'status') {
            let json = false;
            for (const arg of args.slice(1)) {
                if (arg === '--json') json = true;
                else if (arg === '-h' || arg === '--help') {
                    console.log('Usage: happy cli-proxy status [--json]');
                    return;
                } else {
                    throw new Error(`Unknown argument: ${arg}`);
                }
            }
            const status = await collectStatus();
            if (json) console.log(JSON.stringify(status, null, 2));
            else printStatus(status);
            return;
        }
        if (sub === 'start') {
            await printServiceAction(startServicesCliProxy, 'started');
            return;
        }
        if (sub === 'stop') {
            await printServiceAction(stopServicesCliProxy, 'stopped');
            return;
        }
        if (sub === 'restart') {
            await printServiceAction(restartServicesCliProxy, 'restarted');
            return;
        }
        if (sub === 'keys') {
            await handleKeys(args.slice(1));
            return;
        }
        if (sub === 'uninstall') {
            await uninstallProxy(args.slice(1));
            return;
        }
        throw new Error(`Unknown cli-proxy subcommand: ${sub}`);
    } catch (error) {
        console.error(chalk.red('Error:'), error instanceof Error ? error.message : 'Unknown error');
        if (process.env.DEBUG && error instanceof Error) console.error(error);
        process.exit(1);
    }
}
