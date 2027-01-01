/**
 * Installs the merged local services process as an OS service unit:
 * - macOS: LaunchDaemon when run as root (or user LaunchAgent otherwise)
 * - Linux: systemd user service `happy-services.service`
 *
 * The unit is independent of the daemon; daemon restarts never stop or replace it. It hosts the
 * bridge, memory, route/session proxy, SSH agent, and CLI proxy modules.
 */
import { chmodSync, existsSync, mkdirSync, readFileSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import os from 'node:os';
import { execFileSync, execSync } from 'node:child_process';
import { logger } from '@/ui/logger';
import { trimIdent } from '@/utils/trimIdent';
import { getHappyCliLaunchSpec } from '@/utils/spawnHappyCLI';
import { projectPath } from '@/projectPath';
import { stableRuntimePath } from '@/utils/stableRuntimePath';

type Variant = 'stable' | 'dev';

function resolveVariant(): Variant {
    return (process.env.HAPPY_VARIANT || '').toLowerCase() === 'dev' ? 'dev' : 'stable';
}

function resolveHappyHomeDir(variant: Variant): string {
    if (process.env.HAPPY_HOME_DIR) return process.env.HAPPY_HOME_DIR.replace(/^~/, os.homedir());
    return variant === 'dev' ? `${os.homedir()}/.happy-dev` : `${os.homedir()}/.happy`;
}

function xmlEscape(value: string): string {
    return value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&apos;');
}

function macUserHome(user: string): string {
    try {
        const out = execFileSync('dscl', ['.', '-read', `/Users/${user}`, 'NFSHomeDirectory'], { encoding: 'utf8' });
        const match = /NFSHomeDirectory:\s*(.+)/.exec(out);
        if (match?.[1]?.trim()) return match[1].trim();
    } catch { /* fall through */ }
    return `/Users/${user}`;
}

function resolveDaemonIdentity(happyHomeDir: string): { user: string; group: string; uid: number } | null {
    if (typeof process.getuid !== 'function' || process.getuid() !== 0) return null;
    let uid = process.env.SUDO_UID ? Number(process.env.SUDO_UID) : undefined;
    let gid = process.env.SUDO_GID ? Number(process.env.SUDO_GID) : undefined;
    if ((uid === undefined || gid === undefined) && existsSync(happyHomeDir)) {
        const stat = statSync(happyHomeDir);
        uid = uid ?? stat.uid;
        gid = gid ?? stat.gid;
    }
    if (uid === undefined || gid === undefined || !Number.isFinite(uid) || !Number.isFinite(gid)) {
        throw new Error('cannot determine target user for macOS LaunchDaemon; set HAPPY_HOME_DIR to an existing user home directory');
    }
    const user = process.env.HAPPY_DAEMON_USER
        ?? execFileSync('id', ['-un', String(uid)], { encoding: 'utf8' }).trim();
    let group = process.env.HAPPY_DAEMON_GROUP;
    if (!group && process.platform === 'darwin') {
        // macOS `id -gn <gid>` treats the numeric gid as a user name; look the group up
        // through the directory service instead.
        try {
            const out = execFileSync('dscacheutil', ['-q', 'group', '-a', 'gid', String(gid)], { encoding: 'utf8' });
            group = /^name:\s*(.+)$/m.exec(out)?.[1]?.trim() || undefined;
        } catch { /* fall through to id */ }
    }
    group = group ?? execFileSync('id', ['-gn', String(gid)], { encoding: 'utf8' }).trim();
    return { user, group, uid };
}

function readXmlEnvValue(path: string, key: string): string | undefined {
    try {
        if (!existsSync(path)) return undefined;
        const raw = readFileSync(path, 'utf8');
        const escaped = key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const match = new RegExp(`<key>${escaped}</key>\\s*<string>([^<]*)</string>`).exec(raw);
        const value = match?.[1]?.trim();
        return value ? value.replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>') : undefined;
    } catch {
        return undefined;
    }
}

function readEnvFileValue(path: string, key: string): string | undefined {
    try {
        if (!existsSync(path)) return undefined;
        const line = readFileSync(path, 'utf8').split('\n').find((entry) => entry.startsWith(`${key}=`));
        const value = line?.slice(key.length + 1).trim();
        return value || undefined;
    } catch {
        return undefined;
    }
}

function resolveRelayUrl(happyHomeDir: string, variant: Variant, isRoot: boolean, existingServicesPaths: string[]): string | undefined {
    const fromEnv = process.env.HAPPY_RELAY_URL?.trim();
    if (fromEnv) return fromEnv;
    if (process.platform === 'darwin') {
        const daemonLabel = variant === 'dev' ? 'com.happy-cli.daemon.dev' : 'com.happy-cli.daemon';
        const userHome = (() => {
            try {
                const out = execFileSync('dscl', ['.', '-read', `/Users/${process.env.SUDO_USER ?? process.env.USER ?? ''}`, 'NFSHomeDirectory'], { encoding: 'utf8' });
                return /NFSHomeDirectory:\s*(.+)/.exec(out)?.[1]?.trim() ?? os.homedir();
            } catch {
                return os.homedir();
            }
        })();
        // The dev host keeps the daemon in the system LaunchDaemon while services may be a
        // non-root LaunchAgent, so read both candidate locations regardless of installer uid.
        const candidates = [
            `/Library/LaunchDaemons/${daemonLabel}.plist`,
            join(userHome, 'Library', 'LaunchAgents', `${daemonLabel}.plist`),
            ...existingServicesPaths,
        ];
        for (const path of candidates) {
            const value = readXmlEnvValue(path, 'HAPPY_RELAY_URL');
            if (value) return value;
        }
        return undefined;
    }
    const candidates = [
        join(os.homedir(), '.config', 'happy', 'daemon.env'),
        ...existingServicesPaths,
    ];
    for (const path of candidates) {
        const value = readEnvFileValue(path, 'HAPPY_RELAY_URL');
        if (value) return value;
    }
    return undefined;
}

function installMacServices(): void {
    const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
    const variant = resolveVariant();
    const label = variant === 'dev' ? 'com.happy-cli.services.dev' : 'com.happy-cli.services';
    const plistFile = isRoot
        ? `/Library/LaunchDaemons/${label}.plist`
        : join(os.homedir(), 'Library', 'LaunchAgents', `${label}.plist`);
    const domain = isRoot ? 'system' : `gui/${process.getuid?.() ?? 0}`;
    const happyHomeDir = resolveHappyHomeDir(variant);
    const daemonIdentity = resolveDaemonIdentity(happyHomeDir);
    const relayUrl = resolveRelayUrl(happyHomeDir, variant, isRoot, [plistFile]);

    if (isRoot && daemonIdentity) {
        // A previous non-root install lives in the invoking user's GUI domain; stop and remove
        // it before bootstrapping the system LaunchDaemon so two instances never race.
        const userHome = macUserHome(daemonIdentity.user);
        const agentPlist = join(userHome, 'Library', 'LaunchAgents', `${label}.plist`);
        if (existsSync(agentPlist)) {
            try { execSync(`launchctl bootout gui/${daemonIdentity.uid} ${agentPlist}`, { stdio: 'ignore' }); } catch { /* not loaded */ }
            try { unlinkSync(agentPlist); } catch { /* best effort */ }
        }
    }
    mkdirSync(happyHomeDir, { recursive: true, mode: 0o700 });
    if (existsSync(plistFile)) {
        try { execSync(`launchctl bootout ${domain} ${plistFile}`, { stdio: 'ignore' }); } catch { /* not loaded */ }
    }
    const launchSpec = getHappyCliLaunchSpec('bun');
    const launchdPath = `${os.homedir()}/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`;
    const plist = trimIdent(`
        <?xml version="1.0" encoding="UTF-8"?>
        <!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
        <plist version="1.0">
        <dict>
            <key>Label</key>
            <string>${label}</string>
            ${daemonIdentity ? `<key>UserName</key>
            <string>${xmlEscape(daemonIdentity.user)}</string>
            <key>GroupName</key>
            <string>${xmlEscape(daemonIdentity.group)}</string>
            <key>ProcessType</key>
            <string>Interactive</string>
            <key>ThrottleInterval</key>
            <integer>10</integer>` : ''}
            <key>ProgramArguments</key>
            <array>
                <string>${xmlEscape(stableRuntimePath(launchSpec.executable))}</string>
                ${launchSpec.argsPrefix.map((arg) => `<string>${xmlEscape(arg)}</string>`).join('\n                ')}
                <string>services</string>
                <string>serve</string>
            </array>
            <key>EnvironmentVariables</key>
            <dict>
                <key>HAPPY_VARIANT</key>
                <string>${variant}</string>
                <key>HAPPY_HOME_DIR</key>
                <string>${xmlEscape(happyHomeDir)}</string>
                <key>HAPPY_PROJECT_ROOT</key>
                <string>${xmlEscape(process.env.HAPPY_PROJECT_ROOT ?? projectPath())}</string>
                <key>PATH</key>
                <string>${xmlEscape(launchdPath)}</string>
                ${relayUrl ? `<key>HAPPY_RELAY_URL</key>
                <string>${xmlEscape(relayUrl)}</string>` : ''}
            </dict>
            <key>RunAtLoad</key>
            <true/>
            <key>KeepAlive</key>
            <true/>
            <key>AbandonProcessGroup</key>
            <true/>
            <key>StandardErrorPath</key>
            <string>${xmlEscape(join(happyHomeDir, 'services.err'))}</string>
            <key>StandardOutPath</key>
            <string>${xmlEscape(join(happyHomeDir, 'services.log'))}</string>
            <key>WorkingDirectory</key>
            <string>/tmp</string>
        </dict>
        </plist>
    `);
    mkdirSync(dirname(plistFile), { recursive: true });
    writeFileSync(plistFile, plist, { mode: 0o600 });
    chmodSync(plistFile, 0o600);
    execSync(`launchctl bootstrap ${domain} ${plistFile}`, { stdio: 'inherit' });
    logger.info(`Installed and started ${label}`);
    logger.info(`Logs: ${join(happyHomeDir, 'services.log')} / services.err`);
}

function installLinuxServices(): void {
    const variant = resolveVariant();
    const homeDir = resolveHappyHomeDir(variant);
    const unitDir = join(os.homedir(), '.config', 'systemd', 'user');
    const unitPath = join(unitDir, 'happy-services.service');
    const envDir = join(os.homedir(), '.config', 'happy');
    const envPath = join(envDir, 'services.env');
    mkdirSync(unitDir, { recursive: true });
    mkdirSync(envDir, { recursive: true });

    const relayUrl = resolveRelayUrl(homeDir, variant, false, [envPath]);
    const launchSpec = getHappyCliLaunchSpec('bun');
    const execStart = [stableRuntimePath(launchSpec.executable), ...launchSpec.argsPrefix, 'services', 'serve']
        .map((part) => JSON.stringify(part))
        .join(' ');
    const unit = [
        '[Unit]',
        'Description=Happy Local Services (bridge, memory, proxy, ssh-agent, CLI proxy)',
        'After=network-online.target',
        '',
        '[Service]',
        'Type=simple',
        `ExecStart=${execStart}`,
        `WorkingDirectory=${projectPath()}`,
        `EnvironmentFile=-${envPath}`,
        'Restart=always',
        'RestartSec=2s',
        'KillMode=process',
        '',
        '[Install]',
        'WantedBy=default.target',
        '',
    ].join('\n');
    writeFileSync(unitPath, unit, { mode: 0o644 });
    if (!existsSync(envPath)) {
        const lines = [
            '# Environment for happy-services (bridge + memory).',
            `HOME=${os.homedir()}`,
            `HAPPY_HOME_DIR=${homeDir}`,
            `HAPPY_PROJECT_ROOT=${process.env.HAPPY_PROJECT_ROOT ?? projectPath()}`,
            ...(relayUrl ? [`HAPPY_RELAY_URL=${relayUrl}`] : []),
            `PATH=${process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin'}`,
            '',
        ];
        writeFileSync(envPath, lines.join('\n'), { mode: 0o600 });
    } else if (relayUrl && !readEnvFileValue(envPath, 'HAPPY_RELAY_URL')) {
        const existing = readFileSync(envPath, 'utf8');
        writeFileSync(envPath, `${existing.replace(/\n*$/, '\n')}HAPPY_RELAY_URL=${relayUrl}\n`, { mode: 0o600 });
    }
    execSync('systemctl --user daemon-reload', { stdio: 'inherit' });
    execSync('systemctl --user enable --now happy-services.service', { stdio: 'inherit' });
    logger.info('Installed and started happy-services.service');
}

export async function installServices(): Promise<void> {
    if (process.platform === 'darwin') {
        installMacServices();
        return;
    }
    if (process.platform === 'linux') {
        installLinuxServices();
        return;
    }
    throw new Error(`services installation is not supported on ${process.platform}`);
}

export async function uninstallServices(): Promise<void> {
    if (process.platform === 'darwin') {
        const isRoot = typeof process.getuid === 'function' && process.getuid() === 0;
        const variant = resolveVariant();
        const label = variant === 'dev' ? 'com.happy-cli.services.dev' : 'com.happy-cli.services';
        const plistFile = isRoot
            ? `/Library/LaunchDaemons/${label}.plist`
            : join(os.homedir(), 'Library', 'LaunchAgents', `${label}.plist`);
        const domain = isRoot ? 'system' : `gui/${process.getuid?.() ?? 0}`;
        try { execSync(`launchctl bootout ${domain} ${plistFile}`, { stdio: 'ignore' }); } catch { /* not loaded */ }
        if (existsSync(plistFile)) unlinkSync(plistFile);
        logger.info(`Uninstalled ${label}`);
        return;
    }
    if (process.platform === 'linux') {
        try { execSync('systemctl --user disable --now happy-services.service', { stdio: 'ignore' }); } catch { /* not installed */ }
        const unitPath = join(os.homedir(), '.config', 'systemd', 'user', 'happy-services.service');
        if (existsSync(unitPath)) unlinkSync(unitPath);
        try { execSync('systemctl --user daemon-reload', { stdio: 'ignore' }); } catch { /* ignore */ }
        logger.info('Uninstalled happy-services.service');
        return;
    }
    throw new Error(`services uninstallation is not supported on ${process.platform}`);
}
