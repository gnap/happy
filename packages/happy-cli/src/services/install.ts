/**
 * Installs the merged local services process as an OS service unit:
 * - macOS: LaunchDaemon when run as root (or user LaunchAgent otherwise)
 * - Linux: systemd user service `happy-services.service`
 *
 * The unit is independent of the daemon; daemon restarts never stop or replace it.
 */
import { chmodSync, existsSync, mkdirSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import os from 'node:os';
import { execFileSync, execSync } from 'node:child_process';
import { logger } from '@/ui/logger';
import { trimIdent } from '@/utils/trimIdent';
import { getHappyCliLaunchSpec } from '@/utils/spawnHappyCLI';
import { projectPath } from '@/projectPath';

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
    const group = process.env.HAPPY_DAEMON_GROUP
        ?? execFileSync('id', ['-gn', String(gid)], { encoding: 'utf8' }).trim();
    return { user, group, uid };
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
                <string>${xmlEscape(launchSpec.executable)}</string>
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
                ${process.env.HAPPY_RELAY_URL ? `<key>HAPPY_RELAY_URL</key>
                <string>${xmlEscape(process.env.HAPPY_RELAY_URL)}</string>` : ''}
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

    const launchSpec = getHappyCliLaunchSpec('bun');
    const execStart = [launchSpec.executable, ...launchSpec.argsPrefix, 'services', 'serve']
        .map((part) => JSON.stringify(part))
        .join(' ');
    const unit = [
        '[Unit]',
        'Description=Happy Local Services (bridge + memory)',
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
            ...(process.env.HAPPY_RELAY_URL ? [`HAPPY_RELAY_URL=${process.env.HAPPY_RELAY_URL}`] : []),
            `PATH=${process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin'}`,
            '',
        ];
        writeFileSync(envPath, lines.join('\n'), { mode: 0o600 });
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
