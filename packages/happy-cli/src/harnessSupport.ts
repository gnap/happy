/**
 * Daemon-side harness availability and profile compatibility detection.
 *
 * The composer asks one machine RPC before spawning so it can explain, at the point the user is
 * choosing a harness and a profile, why an option cannot run on this machine. The checks mirror
 * what the corresponding runner will actually do: the binary and version gates live here once,
 * and a profile is evaluated from the environment the daemon would expand for the child.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { statSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';

import {
    antigravityVersionIsSupported,
    MIN_ANTIGRAVITY_VERSION,
    parseAntigravityVersion,
} from '@/agent/acp/antigravityVersion';
import {
    grokVersionIsSupported,
    MIN_GROK_VERSION,
    parseGrokVersion,
} from '@/agent/acp/grokVersion';
import { configuration } from '@/configuration';
import { detectHappyHarnessEnvSupport } from '@/happy-agent/harnessEnv';
import { expandEnvironmentVariables } from '@/utils/expandEnvVars';

export const HARNESS_IDS = [
    'claude',
    'codex',
    'cursor',
    'gemini',
    'agy',
    'grok',
    'happy-agent',
] as const;

export type HarnessId = typeof HARNESS_IDS[number];

export type HarnessIssueCode =
    | 'missing-cli'
    | 'cli-outdated'
    | 'cli-error'
    | 'profile-incompatible'
    | 'profile-missing-credentials'
    | 'profile-missing-env'
    | 'profile-config-error';

export type HarnessAvailability = {
    available: boolean;
    reasonCode?: HarnessIssueCode;
    reason?: string;
    version?: string;
    requiredVersion?: string;
    binary?: string;
};

export type ProfileHarnessSupport = {
    supported: boolean;
    reasonCode?: HarnessIssueCode;
    reason?: string;
    /** A harness this profile is configured for, when the selected one is incompatible. */
    suggestedHarness?: HarnessId;
};

export type HarnessSupportProfile = {
    profileId: string;
    name?: string;
    environmentVariables: Record<string, string>;
    compatibility?: Record<string, boolean>;
    isBuiltIn?: boolean;
};

export type HarnessSupportRequest = {
    profiles?: HarnessSupportProfile[];
    /** Re-probe binaries instead of using the short-lived daemon cache. */
    refresh?: boolean;
};

export type HarnessSupportResponse = {
    detectedAt: number;
    harnesses: Record<HarnessId, HarnessAvailability>;
    /** Profile support keyed by profileId, then harness id. */
    profiles: Record<string, Partial<Record<HarnessId, ProfileHarnessSupport>>>;
};

export type VersionProbe =
    | { ok: true; stdout: string; stderr: string }
    | { ok: false; error: string; status?: number | null; stdout: string; stderr: string };

export type HarnessSupportDeps = {
    env?: NodeJS.ProcessEnv;
    isExecutable?: (path: string) => boolean;
    findOnPath?: (command: string, env: NodeJS.ProcessEnv) => string | null;
    runVersion?: (binary: string, env: NodeJS.ProcessEnv) => Promise<VersionProbe>;
    now?: () => number;
    cliVersion?: string;
    probeLocalClaudeLogin?: boolean;
};

const HARNESS_LABELS: Record<HarnessId, string> = {
    claude: 'Claude Code',
    codex: 'Codex',
    cursor: 'Cursor',
    gemini: 'Gemini',
    agy: 'Antigravity',
    grok: 'Grok',
    'happy-agent': 'Happy Agent',
};

const PROFILE_AGENT_KEYS = ['claude', 'codex', 'cursor', 'gemini', 'agy', 'grok'] as const;
type ProfileAgent = typeof PROFILE_AGENT_KEYS[number];

const MIN_CODEX_VERSION = '0.153.0';
const MIN_CODEX_MINOR = 153;
const MACHINE_CACHE_MS = 15_000;

type MachineHarnessMap = Record<HarnessId, HarnessAvailability>;

let machineCache: { at: number; value: MachineHarnessMap } | null = null;
const profileSupportCache = new Map<string, {
    at: number;
    value: Partial<Record<HarnessId, ProfileHarnessSupport>>;
}>();

export function resetHarnessSupportCacheForTest(): void {
    machineCache = null;
    profileSupportCache.clear();
}

function nonEmpty(value: string | undefined): string | undefined {
    const trimmed = value?.trim();
    return trimmed && trimmed.length > 0 ? trimmed : undefined;
}

function defaultIsExecutable(path: string): boolean {
    try {
        const stat = statSync(path);
        if (!stat.isFile()) return false;
        if (process.platform === 'win32') return true;
        return (stat.mode & 0o111) !== 0;
    } catch {
        return false;
    }
}

function defaultFindOnPath(
    command: string,
    env: NodeJS.ProcessEnv,
    isExecutable: (path: string) => boolean,
): string | null {
    if (isAbsolute(command) || command.includes('/') || command.includes('\\')) {
        return isExecutable(command) ? command : null;
    }
    const extensions = process.platform === 'win32'
        ? (env.PATHEXT ?? '.EXE;.CMD;.BAT;.COM').split(';').filter(Boolean)
        : [''];
    const dirs = (env.PATH ?? '').split(delimiter).filter((dir) => dir.length > 0);
    for (const dir of dirs) {
        for (const extension of extensions) {
            const candidate = join(dir, `${command}${extension}`);
            if (isExecutable(candidate)) return candidate;
        }
    }
    return null;
}

function runVersionCommand(binary: string, env: NodeJS.ProcessEnv): Promise<VersionProbe> {
    return new Promise((resolve) => {
        execFile(binary, ['--version'], { encoding: 'utf8', timeout: 3_000, env, windowsHide: true }, (error, stdout, stderr) => {
            if (error) {
                resolve({
                    ok: false,
                    error: error.message,
                    status: typeof (error as NodeJS.ErrnoException).code === 'number'
                        ? (error as unknown as { code: number }).code
                        : null,
                    stdout: String(stdout ?? ''),
                    stderr: String(stderr ?? ''),
                });
                return;
            }
            resolve({ ok: true, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
        });
    });
}

function resolveHome(env: NodeJS.ProcessEnv): string {
    return nonEmpty(env.HOME) ?? homedir();
}

function findBinary(
    harness: Exclude<HarnessId, 'happy-agent'>,
    env: NodeJS.ProcessEnv,
    isExecutable: (path: string) => boolean,
    findOnPath: (command: string, env: NodeJS.ProcessEnv) => string | null,
): string | null {
    const home = resolveHome(env);
    const firstExecutable = (candidates: string[]): string | null => {
        for (const candidate of candidates) {
            if (isExecutable(candidate)) return candidate;
        }
        return null;
    };

    if (harness === 'claude') {
        const explicit = nonEmpty(env.HAPPY_CLAUDE_PATH);
        if (explicit) return isExecutable(explicit) ? explicit : null;
        return findOnPath('claude', env) ?? firstExecutable([
            '/home/linuxbrew/.linuxbrew/bin/claude',
            '/opt/homebrew/bin/claude',
            '/usr/local/bin/claude',
            join(home, '.local/bin/claude'),
        ]);
    }
    if (harness === 'cursor') {
        const explicit = nonEmpty(env.CURSOR_AGENT_PATH);
        if (explicit) return isExecutable(explicit) ? explicit : null;
        return firstExecutable([
            join(home, '.local/bin/cursor-agent'),
            '/opt/homebrew/bin/cursor-agent',
            '/usr/local/bin/cursor-agent',
            '/usr/bin/cursor-agent',
        ]) ?? findOnPath('cursor-agent', env);
    }
    if (harness === 'agy') {
        const explicit = nonEmpty(env.ANTIGRAVITY_CLI_PATH);
        if (explicit) return isExecutable(explicit) ? explicit : null;
        return firstExecutable([
            join(home, '.local/bin/agy'),
            '/opt/homebrew/bin/agy',
            '/usr/local/bin/agy',
        ]) ?? findOnPath('agy', env);
    }
    if (harness === 'grok') {
        const explicit = nonEmpty(env.GROK_CLI_PATH);
        if (explicit) return isExecutable(explicit) ? explicit : null;
        return firstExecutable([
            join(home, '.local/bin/grok'),
            '/opt/homebrew/bin/grok',
            '/usr/local/bin/grok',
        ]) ?? findOnPath('grok', env);
    }
    if (harness === 'codex') {
        return findOnPath('codex', env);
    }
    if (harness === 'gemini') {
        return findOnPath('gemini', env);
    }
    return null;
}

function unavailable(
    reasonCode: HarnessIssueCode,
    reason: string,
    extra: { version?: string; requiredVersion?: string; binary?: string } = {},
): HarnessAvailability {
    return { available: false, reasonCode, reason, ...extra };
}

function available(extra: { version?: string; binary?: string } = {}): HarnessAvailability {
    return { available: true, ...extra };
}

function parseCodexVersion(text: string): { major: number; minor: number; patch: number } | null {
    const match = text.match(/codex-cli\s+(\d+)\.(\d+)\.(\d+)/);
    if (!match) return null;
    const major = Number(match[1]);
    const minor = Number(match[2]);
    const patch = Number(match[3]);
    if (!Number.isFinite(major) || !Number.isFinite(minor) || !Number.isFinite(patch)) return null;
    return { major, minor, patch };
}

function codexVersionSupported(version: { major: number; minor: number }): boolean {
    return version.major > 0 || version.minor >= MIN_CODEX_MINOR;
}

async function probeCodex(
    binary: string | null,
    env: NodeJS.ProcessEnv,
    runVersion: (binary: string, env: NodeJS.ProcessEnv) => Promise<VersionProbe>,
): Promise<HarnessAvailability> {
    if (!binary) {
        return unavailable(
            'missing-cli',
            'Codex CLI not found. Install Codex CLI 0.153.0+.',
            { requiredVersion: MIN_CODEX_VERSION },
        );
    }
    const probe = await runVersion(binary, env);
    if (!probe.ok) {
        return unavailable(
            'cli-error',
            `Could not run Codex CLI: ${probe.error}. Install or update Codex CLI 0.153.0+.`,
            { binary, requiredVersion: MIN_CODEX_VERSION },
        );
    }
    const output = `${probe.stdout}\n${probe.stderr}`.trim();
    const version = parseCodexVersion(output);
    if (!version) {
        return unavailable(
            'cli-error',
            'Could not read a Codex CLI version from codex --version.',
            { binary, requiredVersion: MIN_CODEX_VERSION },
        );
    }
    const versionLabel = `${version.major}.${version.minor}.${version.patch}`;
    if (!codexVersionSupported(version)) {
        return unavailable(
            'cli-outdated',
            `Codex CLI ${versionLabel} is older than ${MIN_CODEX_VERSION}; update it.`,
            { binary, version: versionLabel, requiredVersion: MIN_CODEX_VERSION },
        );
    }
    return available({ binary, version: versionLabel });
}

async function probeGrok(
    binary: string | null,
    env: NodeJS.ProcessEnv,
    runVersion: (binary: string, env: NodeJS.ProcessEnv) => Promise<VersionProbe>,
): Promise<HarnessAvailability> {
    const requiredVersion = MIN_GROK_VERSION.join('.');
    if (!binary) {
        return unavailable(
            'missing-cli',
            `Grok CLI not found. Install Grok CLI ${requiredVersion}+.`,
            { requiredVersion },
        );
    }
    const probe = await runVersion(binary, env);
    if (!probe.ok) {
        return unavailable(
            'cli-error',
            `Could not run Grok CLI: ${probe.error}. Install or update Grok CLI ${requiredVersion}+.`,
            { binary, requiredVersion },
        );
    }
    const output = `${probe.stdout}\n${probe.stderr}`.trim();
    const parsed = parseGrokVersion(output);
    if (!parsed) {
        return unavailable(
            'cli-error',
            'Could not read a version from grok --version.',
            { binary, requiredVersion },
        );
    }
    const version = parsed.join('.');
    if (!grokVersionIsSupported(output)) {
        return unavailable(
            'cli-outdated',
            `Grok CLI ${version} is older than ${requiredVersion}; update it.`,
            { binary, version, requiredVersion },
        );
    }
    return available({ binary, version });
}

async function probeAntigravity(
    binary: string | null,
    env: NodeJS.ProcessEnv,
    runVersion: (binary: string, env: NodeJS.ProcessEnv) => Promise<VersionProbe>,
): Promise<HarnessAvailability> {
    const requiredVersion = MIN_ANTIGRAVITY_VERSION.join('.');
    if (!binary) {
        return unavailable(
            'missing-cli',
            `Antigravity CLI not found. Install Antigravity CLI ${requiredVersion}+.`,
            { requiredVersion },
        );
    }
    const probe = await runVersion(binary, env);
    if (!probe.ok) {
        const status = probe.status === undefined || probe.status === null ? 'unknown' : String(probe.status);
        const output = `${probe.stdout}\n${probe.stderr}`.trim();
        const detail = probe.status !== undefined && probe.status !== null
            ? `Antigravity CLI check failed (exit ${status}): ${output.slice(0, 160) || 'no output'}.`
            : `Unable to run Antigravity CLI: ${probe.error}. Install Antigravity CLI ${requiredVersion}+.`;
        return unavailable('cli-error', detail, { binary, requiredVersion });
    }
    const output = `${probe.stdout}\n${probe.stderr}`.trim();
    const parsed = parseAntigravityVersion(output);
    if (!parsed) {
        return unavailable(
            'cli-error',
            'Could not read a version from agy --version.',
            { binary, requiredVersion },
        );
    }
    const version = parsed.join('.');
    if (!antigravityVersionIsSupported(output)) {
        return unavailable(
            'cli-outdated',
            `Antigravity CLI ${version} is older than ${requiredVersion}; update it.`,
            { binary, version, requiredVersion },
        );
    }
    return available({ binary, version });
}

export async function detectHarnessAvailability(deps: HarnessSupportDeps = {}): Promise<MachineHarnessMap> {
    const env = deps.env ?? process.env;
    const isExecutable = deps.isExecutable ?? defaultIsExecutable;
    const findOnPath = deps.findOnPath ?? ((command, commandEnv) => defaultFindOnPath(command, commandEnv, isExecutable));
    const runVersion = deps.runVersion ?? runVersionCommand;

    const resolve = (harness: Exclude<HarnessId, 'happy-agent'>) => findBinary(harness, env, isExecutable, findOnPath);
    const claudeBinary = resolve('claude');
    const codexBinary = resolve('codex');
    const cursorBinary = resolve('cursor');
    const geminiBinary = resolve('gemini');
    const agyBinary = resolve('agy');
    const grokBinary = resolve('grok');

    const [codex, agy, grok] = await Promise.all([
        probeCodex(codexBinary, env, runVersion),
        probeAntigravity(agyBinary, env, runVersion),
        probeGrok(grokBinary, env, runVersion),
    ]);

    const cursorAvailability: HarnessAvailability = cursorBinary
        ? available({ binary: cursorBinary })
        : unavailable('missing-cli', 'Cursor Agent CLI (cursor-agent) not found. Install it or set CURSOR_AGENT_PATH.');
    const claudeAvailability: HarnessAvailability = claudeBinary
        ? available({ binary: claudeBinary })
        : unavailable('missing-cli', 'Claude Code CLI not found. Install it to use this harness.');
    const geminiAvailability: HarnessAvailability = geminiBinary
        ? available({ binary: geminiBinary })
        : unavailable('missing-cli', 'Gemini CLI not found in the daemon PATH.');
    const happyAgentAvailability: HarnessAvailability = available({
        ...(deps.cliVersion ?? configuration.currentCliVersion
            ? { version: deps.cliVersion ?? configuration.currentCliVersion }
            : {}),
    });

    return {
        claude: claudeAvailability,
        codex,
        cursor: cursorAvailability,
        gemini: geminiAvailability,
        agy,
        grok,
        'happy-agent': happyAgentAvailability,
    };
}

function compatibilityOf(profile: HarnessSupportProfile): Record<string, boolean> {
    return profile.compatibility ?? { claude: true, codex: true, cursor: true, gemini: true };
}

function inferProfileAgentFromEnv(env: Record<string, string>): ProfileAgent | undefined {
    let anthropic = 0;
    let codex = 0;
    let agy = 0;
    let grok = 0;
    for (const [key, value] of Object.entries(env)) {
        if (typeof value !== 'string') continue;
        if (key.startsWith('ANTHROPIC_') || key.startsWith('CLAUDE_CODE_')) {
            anthropic += 1;
        } else if (key.startsWith('CODEX_') || key.startsWith('OPENAI_') || key.startsWith('AZURE_OPENAI_')) {
            codex += 1;
        } else if (key.startsWith('AGY_') || key.startsWith('GEMINI_') || key.startsWith('GOOGLE_GEMINI_')) {
            agy += 1;
        } else if (key.startsWith('XAI_') || key.startsWith('GROK_')) {
            grok += 1;
        }
    }
    if (anthropic === 0 && codex === 0 && agy === 0 && grok === 0) return undefined;
    if (grok > anthropic && grok > codex && grok > agy) return 'grok';
    if (agy > anthropic && agy > codex) return 'agy';
    return codex > anthropic ? 'codex' : 'claude';
}

function profileAgentInfo(profile: HarnessSupportProfile, env: Record<string, string>): {
    enabled: ProfileAgent[];
    inferred: ProfileAgent | undefined;
} {
    const compatibility = compatibilityOf(profile);
    return {
        enabled: PROFILE_AGENT_KEYS.filter((agent) => compatibility[agent] === true),
        inferred: profile.isBuiltIn ? undefined : inferProfileAgentFromEnv(env),
    };
}

function profileSupportsDirectHarness(
    profile: HarnessSupportProfile,
    env: Record<string, string>,
    harness: Exclude<HarnessId, 'happy-agent'>,
): boolean {
    const compatibility = compatibilityOf(profile);
    const { enabled, inferred } = profileAgentInfo(profile, env);
    const agent = harness;

    if (agent === 'agy') {
        if (enabled.length === 1) return enabled[0] === 'agy' || enabled[0] === 'gemini';
        if (profile.isBuiltIn) return compatibility.agy === true || compatibility.gemini === true;
        if (inferred !== undefined) return inferred === 'agy' || inferred === 'gemini';
        return compatibility.agy === true || compatibility.gemini === true;
    }
    if (enabled.length === 1) return enabled[0] === agent;
    if (profile.isBuiltIn) return compatibility[agent] === true;
    if (inferred !== undefined) return inferred === agent;
    return compatibility[agent] === true;
}

function agentToHarness(agent: ProfileAgent): HarnessId {
    return agent === 'gemini' ? 'agy' : agent;
}

function suggestedHarnessForProfile(profile: HarnessSupportProfile, env: Record<string, string>): HarnessId | undefined {
    const compatibility = compatibilityOf(profile);
    const { enabled, inferred } = profileAgentInfo(profile, env);
    if (enabled.length === 1) return agentToHarness(enabled[0]!);
    if (profile.isBuiltIn) {
        const first = PROFILE_AGENT_KEYS.find((agent) => compatibility[agent] === true);
        return first ? agentToHarness(first) : undefined;
    }
    if (inferred !== undefined) return agentToHarness(inferred);
    const first = PROFILE_AGENT_KEYS.find((agent) => compatibility[agent] === true);
    return first ? agentToHarness(first) : undefined;
}

function profileLabelForReason(profile: HarnessSupportProfile, env: Record<string, string>): string | undefined {
    const suggested = suggestedHarnessForProfile(profile, env);
    return suggested ? HARNESS_LABELS[suggested] : undefined;
}

async function evaluateProfileSupport(
    profile: HarnessSupportProfile,
    env: Record<string, string>,
    machine: MachineHarnessMap,
    deps: HarnessSupportDeps,
): Promise<Partial<Record<HarnessId, ProfileHarnessSupport>>> {
    const support: Partial<Record<HarnessId, ProfileHarnessSupport>> = {};
    for (const harness of HARNESS_IDS) {
        if (harness === 'happy-agent') {
            const happy = await detectHappyHarnessEnvSupport(env, {
                probeLocalClaudeLogin: deps.probeLocalClaudeLogin !== false,
            });
            if (happy.supported) {
                support[harness] = { supported: true };
            } else {
                const suggested = happy.suggestedHarness
                    ?? suggestedHarnessForProfile(profile, env);
                support[harness] = {
                    supported: false,
                    reasonCode: happy.suggestedHarness ? 'profile-incompatible' : 'profile-missing-credentials',
                    reason: happy.reason,
                    ...(suggested ? { suggestedHarness: suggested } : {}),
                };
            }
            continue;
        }

        if (!profileSupportsDirectHarness(profile, env, harness)) {
            const suggested = suggestedHarnessForProfile(profile, env);
            const profileLabel = profileLabelForReason(profile, env);
            support[harness] = {
                supported: false,
                reasonCode: 'profile-incompatible',
                reason: profileLabel
                    ? `This profile is for ${profileLabel}; switch to the ${profileLabel} harness or choose another profile.`
                    : `This profile is not compatible with ${HARNESS_LABELS[harness]}; choose a compatible profile.`,
                ...(suggested ? { suggestedHarness: suggested } : {}),
            };
            continue;
        }

        const availability = machine[harness];
        if (!availability.available) {
            support[harness] = {
                supported: false,
                ...(availability.reasonCode ? { reasonCode: availability.reasonCode } : {}),
                ...(availability.reason ? { reason: availability.reason } : {}),
            };
            continue;
        }
        support[harness] = { supported: true };
    }
    return support;
}

const PROVIDER_ENV_PREFIXES = [
    'ANTHROPIC_',
    'CLAUDE_CODE_',
    'OPENAI_',
    'CODEX_',
    'AZURE_OPENAI_',
    'DEEPSEEK_',
    'GEMINI_',
    'GOOGLE_GEMINI_',
    'AGY_',
    'TOGETHER_',
    'XAI_',
    'GROK_',
    'HAPPY_PROXY_',
] as const;

function unresolvedEnvReferences(env: Record<string, string>): string[] {
    const missing = new Set<string>();
    for (const [key, value] of Object.entries(env)) {
        if (!PROVIDER_ENV_PREFIXES.some((prefix) => key.startsWith(prefix))) continue;
        for (const match of value.matchAll(/\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-[^}]*)?\}/g)) {
            if (match[1]) missing.add(match[1]);
        }
    }
    return [...missing].sort();
}

function profileCacheKey(profile: HarnessSupportProfile, env: Record<string, string>): string {
    const sortedEnv = Object.fromEntries(Object.entries(env).sort(([a], [b]) => a.localeCompare(b)));
    return createHash('sha256').update(JSON.stringify({
        profileId: profile.profileId,
        compatibility: profile.compatibility ?? null,
        isBuiltIn: profile.isBuiltIn === true,
        environmentVariables: sortedEnv,
    })).digest('hex');
}

/**
 * Report machine harness availability plus, when profiles are supplied, whether each profile can
 * run each harness. Results omit credential values; reasons name only missing variables/CLIs.
 */
export async function getHarnessSupport(
    request: HarnessSupportRequest = {},
    deps?: HarnessSupportDeps,
): Promise<HarnessSupportResponse> {
    const now = deps?.now?.() ?? Date.now();
    const refresh = request.refresh === true;
    const storeCache = deps === undefined;
    let machine: MachineHarnessMap;

    if (!storeCache || refresh || !machineCache || now - machineCache.at > MACHINE_CACHE_MS) {
        machine = await detectHarnessAvailability(deps);
        if (storeCache) {
            machineCache = { at: now, value: machine };
            profileSupportCache.clear();
        }
    } else {
        machine = machineCache!.value;
    }

    const profiles: HarnessSupportResponse['profiles'] = {};
    for (const profile of request.profiles ?? []) {
        if (!profile || typeof profile.profileId !== 'string' || profile.profileId.length === 0) continue;
        const rawEnv = profile.environmentVariables && typeof profile.environmentVariables === 'object'
            ? Object.fromEntries(
                Object.entries(profile.environmentVariables)
                    .filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
            )
            : {};
        let env: Record<string, string>;
        try {
            env = expandEnvironmentVariables(rawEnv, process.env);
        } catch {
            profiles[profile.profileId] = Object.fromEntries(
                HARNESS_IDS.map((harness) => [harness, {
                    supported: false,
                    reasonCode: 'profile-config-error' as const,
                    reason: 'Profile environment variables could not be expanded on this machine.',
                }]),
            ) as Record<HarnessId, ProfileHarnessSupport>;
            continue;
        }

        const key = profileCacheKey(profile, env);
        const cached = storeCache && !refresh ? profileSupportCache.get(key) : undefined;
        if (cached && now - cached.at <= MACHINE_CACHE_MS) {
            profiles[profile.profileId] = cached.value;
            continue;
        }
        const unresolved = unresolvedEnvReferences(env);
        let value: Record<HarnessId, ProfileHarnessSupport>;
        try {
            value = unresolved.length > 0
                ? Object.fromEntries(HARNESS_IDS.map((harness) => [harness, {
                    supported: false,
                    reasonCode: 'profile-missing-env' as const,
                    reason: `Profile references undefined daemon environment variables: ${unresolved.join(', ')}. Set them in the daemon environment and retry.`,
                }])) as Record<HarnessId, ProfileHarnessSupport>
                : await evaluateProfileSupport(profile, env, machine, deps ?? {}) as Record<HarnessId, ProfileHarnessSupport>;
        } catch {
            value = Object.fromEntries(HARNESS_IDS.map((harness) => [harness, {
                supported: false,
                reasonCode: 'profile-config-error' as const,
                reason: 'This profile could not be evaluated on this machine.',
            }])) as Record<HarnessId, ProfileHarnessSupport>;
        }
        if (storeCache) {
            profileSupportCache.set(key, { at: now, value });
        }
        profiles[profile.profileId] = value;
    }

    return {
        detectedAt: storeCache && machineCache ? machineCache.at : now,
        harnesses: machine,
        profiles,
    };
}
