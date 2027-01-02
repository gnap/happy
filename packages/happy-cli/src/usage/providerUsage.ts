/**
 * Provider plan usage for authenticated harness accounts.
 *
 * The App asks a daemon for the authenticated profiles it knows about; the daemon reads each
 * harness's own account plan rather than scraping errors or inventing limits:
 *
 * - Codex: `codex app-server` account/rateLimits/read + account/usage/read.
 * - Antigravity (`agy`): `agy usage --output-format json` through the profile's managed gemini dir.
 * - Claude: the official Claude usage endpoint (or the one-token rate-limit-header probe for an
 *   inference-only setup token) through `@slopus/happy-providers`.
 *
 * API-key and third-party profiles have no subscription plan and are simply skipped. Failures are
 * logged and omitted: the usage screen shows what can be shown, never an error card per account.
 */

import { createHash } from 'node:crypto';
import https from 'node:https';
import { execSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { createInterface, type Interface as ReadlineInterface } from 'node:readline';
import type { ChildProcess } from 'node:child_process';
import { spawn as crossSpawn } from 'cross-spawn';
import { expandEnvironmentVariables } from '@/utils/expandEnvVars';
import { logger } from '@/ui/logger';
import { readProfileCodexConfig, writeProfileCodexHome } from '@/codex/profileCodexHome';
import { ensureFreshCodexAuth } from '@/codex/codexAuthStore';
import { profileAgyGeminiDir, readProfileAgyAuth, readProfileAgyAuthAccountId, writeProfileAgyAuth } from '@/agent/acp/profileAgyAuth';
import {
    ensureFreshAgyAuth,
    materializeAgyAuthForSession,
    readAgyAuthAccountToken,
    syncAgyAuthFileToAccount,
} from '@/agent/acp/agyAuthStore';
import { ensureFreshGrokAuth, materializeGrokAuthForSession, syncGrokAuthFileToAccount } from '@/agent/acp/grokAuthStore';
import { readProfileGrokAuthAccountId } from '@/agent/acp/profileGrokAuth';
import { resolveAntigravityPath } from '@/agent/acp/acpAgentConfig';
import { loadLocalRoutes } from '@/daemon/proxy/routes';
import { configuration } from '@/configuration';
import { fetchClaudeProviderUsage, fetchGrokProviderUsage, type ProviderUsage as HappyProviderUsage } from '@slopus/happy-providers';
import { HttpsProxyAgent } from 'https-proxy-agent';

export type ProviderHarness = 'codex' | 'agy' | 'claude' | 'grok';

export type ProviderUsageWindowKind = 'session' | 'week' | 'month' | 'other';

export type ProviderUsageWindow = {
    id: string;
    kind: ProviderUsageWindowKind;
    label?: string;
    scope?: string;
    usedPercent: number;
    resetsAt?: number;
    windowDurationMins?: number;
    capturedAt?: number;
};

export type ProviderUsageCredits = {
    hasCredits: boolean;
    unlimited: boolean;
    balance?: string | null;
};

export type ProviderDailyUsage = {
    date: string;
    tokens: number;
};

export type ProviderUsageEntry = {
    providerId: string;
    profileId?: string;
    harness: ProviderHarness;
    accountName?: string;
    planName?: string;
    /** The vendor is refusing further work on this account right now. */
    exhausted?: boolean;
    windows: ProviderUsageWindow[];
    credits?: ProviderUsageCredits;
    dailyUsage?: ProviderDailyUsage[];
    refreshedAt: number;
};

/**
 * A live rate-limit reading reported by a running provider session (`onAccountUsage`). Only the
 * account's usage shape travels over the local socket: no profile env, token or prompt.
 */
export type ProviderUsageObservation = {
    profileId: string;
    harness: ProviderHarness;
    usage: HappyProviderUsage;
};

export type ProviderUsageProfile = {
    profileId: string;
    harness: ProviderHarness;
    environmentVariables: Record<string, string>;
};

export type ProviderUsageRequest = {
    profiles?: ProviderUsageProfile[];
};

export type ProviderUsageResponse = {
    providers: ProviderUsageEntry[];
};

export type ProviderUsageContext = {
    happyHomeDir: string;
    relayUrl?: string | null;
    machineKey?: Uint8Array;
    accountSigningPublicKey?: Uint8Array;
    /** The account content public key, used to wrap a shared usage document for the App. */
    accountContentPublicKey?: Uint8Array;
    /** The daemon's machine id, recorded as the owner of readings it refreshed. */
    machineId?: string;
    /** Environment used to expand `${VAR}` references in profile values; defaults to process.env. */
    env?: Record<string, string | undefined>;
};

const MAX_PROFILES = 16;
const PROBE_TIMEOUT_MS = 30_000;
/** The account probe may traverse the profile's model route; a relay hop can take tens of seconds. */
const AGY_PROBE_TIMEOUT_MS = 45_000;
/** Codex's daily-token read is optional detail and is slow upstream; don't hold the windows on it. */
const CODEX_USAGE_READ_TIMEOUT_MS = 8_000;
/** Across all callers, at most this many usage probes run at once; the rest wait their turn. */
const PROBE_MAX_CONCURRENCY = 4;
let activeProbes = 0;
const probeSlotWaiters: Array<() => void> = [];

function acquireProbeSlot(): Promise<() => void> {
    return new Promise((resolve) => {
        const grant = () => {
            activeProbes += 1;
            let released = false;
            resolve(() => {
                if (released) return;
                released = true;
                activeProbes -= 1;
                const next = probeSlotWaiters.shift();
                if (next) next();
            });
        };
        if (activeProbes < PROBE_MAX_CONCURRENCY) grant();
        else probeSlotWaiters.push(grant);
    });
}

/**
 * One daemon-owned reading per authenticated profile. The App's usage screen is a trigger, not a
 * second fetcher: concurrent callers share the in-flight probe, repeat calls inside the TTL are
 * answered from the cache, and a recent failure keeps serving the last good reading while retrying
 * at most once per failure window. This is what makes the daemon the single owner of harness
 * usage refreshes without needing a background poller or a new profile credential store.
 */
const PROVIDER_USAGE_TTL_MS = 55_000;
const PROVIDER_USAGE_FAILURE_RETRY_MS = 15_000;
const PROVIDER_USAGE_STALE_MS = 10 * 60_000;
const PROVIDER_USAGE_MAX_CACHE_ENTRIES = 128;
/** A 403/404 from Claude's usage endpoint is not retried on every App refresh. */
const CLAUDE_USAGE_ENDPOINT_REFUSAL_BACKOFF_MS = 10 * 60_000;
const PROVIDER_USAGE_MAX_ENDPOINT_REFUSALS = 128;

const PROXY_ENV_KEYS = [
    'ALL_PROXY', 'all_proxy', 'HTTPS_PROXY', 'https_proxy', 'HTTP_PROXY', 'http_proxy',
] as const;
const NO_PROXY_ENV_KEYS = ['NO_PROXY', 'no_proxy'] as const;

type ProbeCacheRecord = {
    entry: ProviderUsageEntry | null;
    freshUntil: number;
    retryAfter: number;
    staleUntil: number;
    updatedAt: number;
};

function providerUsageRetryAt(error: unknown): number | undefined {
    if (!error || typeof error !== 'object') return undefined;
    const value = (error as { retryAt?: unknown }).retryAt;
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

export type ProviderUsageProbeCacheOptions = {
    ttlMs?: number;
    failureRetryMs?: number;
    staleMaxAgeMs?: number;
    maxEntries?: number;
    now?: () => number;
};

export class ProviderUsageProbeCache {
    private readonly records = new Map<string, ProbeCacheRecord>();
    private readonly inFlight = new Map<string, Promise<ProviderUsageEntry | null>>();
    private readonly ttlMs: number;
    private readonly failureRetryMs: number;
    private readonly staleMaxAgeMs: number;
    private readonly maxEntries: number;
    private readonly now: () => number;

    constructor(options: ProviderUsageProbeCacheOptions = {}) {
        this.ttlMs = options.ttlMs ?? PROVIDER_USAGE_TTL_MS;
        this.failureRetryMs = options.failureRetryMs ?? PROVIDER_USAGE_FAILURE_RETRY_MS;
        this.staleMaxAgeMs = options.staleMaxAgeMs ?? PROVIDER_USAGE_STALE_MS;
        this.maxEntries = options.maxEntries ?? PROVIDER_USAGE_MAX_CACHE_ENTRIES;
        this.now = options.now ?? Date.now;
    }

    async read(key: string, load: () => Promise<ProviderUsageEntry | null>): Promise<ProviderUsageEntry | null> {
        const now = this.now();
        const held = this.records.get(key);
        if (held) {
            if (held.entry !== null && now < held.freshUntil) return held.entry;
            if (held.entry === null && now < held.retryAfter) return null;
            if (held.entry !== null && now < held.retryAfter) return held.entry;
        }
        const running = this.inFlight.get(key);
        if (running) return running;

        const task = (async () => {
            try {
                const entry = await load();
                const at = this.now();
                if (entry) {
                    this.remember(key, {
                        entry,
                        freshUntil: at + this.ttlMs,
                        retryAfter: 0,
                        staleUntil: at + this.staleMaxAgeMs,
                        updatedAt: at,
                    });
                    return entry;
                }
                if (held?.entry && at < held.staleUntil) {
                    this.remember(key, { ...held, retryAfter: at + this.failureRetryMs, updatedAt: at });
                    return held.entry;
                }
                this.remember(key, {
                    entry: null,
                    freshUntil: 0,
                    retryAfter: at + this.failureRetryMs,
                    staleUntil: 0,
                    updatedAt: at,
                });
                return null;
            } catch (error) {
                const at = this.now();
                const retryAt = providerUsageRetryAt(error);
                const retryDelay = retryAt !== undefined && retryAt > at
                    ? Math.max(this.failureRetryMs, retryAt - at)
                    : this.failureRetryMs;
                if (held?.entry && at < held.staleUntil) {
                    this.remember(key, { ...held, retryAfter: at + retryDelay, updatedAt: at });
                    return held.entry;
                }
                this.remember(key, {
                    entry: null,
                    freshUntil: 0,
                    retryAfter: at + retryDelay,
                    staleUntil: 0,
                    updatedAt: at,
                });
                return null;
            } finally {
                this.inFlight.delete(key);
            }
        })();
        this.inFlight.set(key, task);
        return task;
    }

    /**
     * Records a reading reported live by a running session. The endpoint probe and the live
     * `rate_limit_event` streams observe the same account; merging keeps a partial live report
     * (for example only the five-hour window) from erasing plan/credits or the other window.
     */
    observe(key: string, entry: ProviderUsageEntry): void {
        const at = this.now();
        const held = this.records.get(key);
        const merged = held?.entry ? mergeProviderUsageEntries(held.entry, entry) : entry;
        this.remember(key, {
            entry: merged,
            freshUntil: at + this.ttlMs,
            retryAfter: 0,
            staleUntil: at + this.staleMaxAgeMs,
            updatedAt: at,
        });
    }

    /**
     * Seeds a reading another daemon checked at `checkedAt`. Unlike `observe`, it keeps the
     * reading's age: a several-minute-old reading still answers (and survives a failed probe until
     * it is stale) but does not count as fresh, so the next read still probes. Ignored when this
     * cache already holds a reading checked later, or when the reading is already past stale.
     */
    seed(key: string, entry: ProviderUsageEntry, checkedAt: number): void {
        const at = this.now();
        const staleUntil = checkedAt + this.staleMaxAgeMs;
        if (staleUntil <= at) return;
        const held = this.records.get(key);
        if (held?.entry && held.freshUntil - this.ttlMs >= checkedAt) return;
        const merged = held?.entry ? mergeProviderUsageEntries(held.entry, entry) : entry;
        this.remember(key, {
            entry: merged,
            freshUntil: checkedAt + this.ttlMs,
            retryAfter: held?.retryAfter ?? 0,
            staleUntil,
            updatedAt: at,
        });
    }

    clear(): void {
        this.records.clear();
        this.inFlight.clear();
    }

    /** Latest cached reading for a profile, without starting a probe. */
    /** Latest reading for a profile that is still inside its stale window, without probing. */
    peekUsableByProfileId(profileId: string): ProviderUsageEntry | null {
        const at = this.now();
        let best: ProviderUsageEntry | null = null;
        for (const record of this.records.values()) {
            const entry = record.entry;
            if (!entry || entry.profileId !== profileId || record.staleUntil <= at) continue;
            if (!best || entry.refreshedAt > best.refreshedAt) best = entry;
        }
        return best;
    }

    peekByProfileId(profileId: string): ProviderUsageEntry | null {
        let best: ProviderUsageEntry | null = null;
        for (const record of this.records.values()) {
            const entry = record.entry;
            if (!entry || entry.profileId !== profileId) continue;
            if (!best || entry.refreshedAt > best.refreshedAt) best = entry;
        }
        return best;
    }

    private remember(key: string, record: ProbeCacheRecord): void {
        this.records.delete(key);
        this.records.set(key, record);
        if (this.records.size <= this.maxEntries) return;
        const oldest = [...this.records.entries()]
            .sort((a, b) => a[1].updatedAt - b[1].updatedAt)
            .slice(0, this.records.size - this.maxEntries);
        for (const [oldKey] of oldest) this.records.delete(oldKey);
    }
}

const providerUsageCache = new ProviderUsageProbeCache();

type ClaudeUsageEndpointRefusalState = {
    status: number;
    until: number;
};
const claudeUsageEndpointRefusals = new Map<string, ClaudeUsageEndpointRefusalState>();

function rememberClaudeUsageEndpointRefusal(
    key: string,
    refusal: { status: number; retryAt?: number },
    now = Date.now(),
): void {
    const until = refusal.status === 429 && typeof refusal.retryAt === 'number' && refusal.retryAt > now
        ? refusal.retryAt
        : now + CLAUDE_USAGE_ENDPOINT_REFUSAL_BACKOFF_MS;
    claudeUsageEndpointRefusals.delete(key);
    claudeUsageEndpointRefusals.set(key, { status: refusal.status, until });
    if (claudeUsageEndpointRefusals.size <= PROVIDER_USAGE_MAX_ENDPOINT_REFUSALS) return;
    const oldest = [...claudeUsageEndpointRefusals.entries()]
        .sort((a, b) => a[1].until - b[1].until)
        .slice(0, claudeUsageEndpointRefusals.size - PROVIDER_USAGE_MAX_ENDPOINT_REFUSALS);
    for (const [oldKey] of oldest) claudeUsageEndpointRefusals.delete(oldKey);
}

function claudeUsageEndpointBlocked(key: string, now = Date.now()): boolean {
    const refusal = claudeUsageEndpointRefusals.get(key);
    if (!refusal) return false;
    if (now < refusal.until) return true;
    claudeUsageEndpointRefusals.delete(key);
    return false;
}

export function mergeProviderUsageEntries(
    existing: ProviderUsageEntry,
    incoming: ProviderUsageEntry,
): ProviderUsageEntry {
    const windows = new Map<string, ProviderUsageWindow>();
    for (const window of existing.windows) windows.set(window.id, window);
    for (const window of incoming.windows) {
        const previous = windows.get(window.id);
        const previousCapturedAt = previous?.capturedAt ?? existing.refreshedAt;
        const nextCapturedAt = window.capturedAt ?? incoming.refreshedAt;
        if (!previous || nextCapturedAt >= previousCapturedAt) {
            windows.set(window.id, window);
        }
    }
    return {
        ...existing,
        ...incoming,
        ...(incoming.planName === undefined && existing.planName !== undefined ? { planName: existing.planName } : {}),
        ...(incoming.accountName === undefined && existing.accountName !== undefined ? { accountName: existing.accountName } : {}),
        ...(incoming.exhausted === undefined && existing.exhausted !== undefined ? { exhausted: existing.exhausted } : {}),
        ...(incoming.credits === undefined && existing.credits !== undefined ? { credits: existing.credits } : {}),
        ...(incoming.dailyUsage === undefined && existing.dailyUsage !== undefined ? { dailyUsage: existing.dailyUsage } : {}),
        windows: [...windows.values()],
    };
}

function hashProviderValue(input: string): string {
    let first = 0x811c9dc5;
    let second = 0x9e3779b9;
    for (let i = 0; i < input.length; i++) {
        const code = input.charCodeAt(i);
        first ^= code;
        first = Math.imul(first, 0x01000193);
        second ^= code;
        second = Math.imul(second, 0x85ebca6b);
    }
    return `${(first >>> 0).toString(36)}${(second >>> 0).toString(36)}`;
}

/** Must match `providerProfileSignature` in the App: one profile's auth/config identity. */
export function providerProfileSignature(profile: ProviderUsageProfile): string {
    const env = Object.entries(profile.environmentVariables)
        .sort(([left], [right]) => left.localeCompare(right));
    return `${profile.profileId}:${profile.harness}:${hashProviderValue(JSON.stringify(env))}`;
}

function providerUsageCacheKey(profile: ProviderUsageProfile, context: ProviderUsageContext): string {
    const entries = Object.entries(profile.environmentVariables).sort(([a], [b]) => a.localeCompare(b));
    const digest = createHash('sha256')
        .update(JSON.stringify({ harness: profile.harness, profileId: profile.profileId, env: entries }))
        .digest('hex')
        .slice(0, 32);
    const account = context.accountSigningPublicKey ?? context.machineKey;
    const accountKey = account
        ? createHash('sha256').update(account).digest('hex').slice(0, 32)
        : '';
    return `${context.happyHomeDir}\0${accountKey}\0${profile.harness}\0${profile.profileId}\0${digest}`;
}

/**
 * Builds the child process environment for a one-off harness probe, resolving the profile's own
 * named route the same way a session's network proxy policy does. The daemon itself must not be
 * mutated: its HTTP clients still use the machine's direct path while a probe runs.
 */
export function buildProviderChildEnv(
    profileEnv: Record<string, string>,
    baseEnv: Record<string, string>,
    happyHomeDir: string,
): Record<string, string> {
    const env: Record<string, string> = { ...baseEnv, ...profileEnv };
    const routeName = (profileEnv.HAPPY_PROXY_ROUTE ?? '').trim();
    delete env.HAPPY_PROXY_ROUTE;
    delete env.HAPPY_PROXY_ONLY;

    const stripProxies = () => {
        for (const key of PROXY_ENV_KEYS) delete env[key];
    };
    if (!routeName) return env;
    if (routeName === 'direct') {
        stripProxies();
        return env;
    }

    const route = loadLocalRoutes(join(happyHomeDir, 'proxy-routes.json')).find((item) => item.name === routeName);
    if (!route) {
        // Fail closed like the session policy: a profile that chose a route must not silently fall
        // back to the machine's direct egress if the route is not served here.
        stripProxies();
        return env;
    }

    const routeUrl = `http://127.0.0.1:${route.port}`;
    for (const key of PROXY_ENV_KEYS) env[key] = routeUrl;
    const noProxyEntries = new Set(
        (env.NO_PROXY ?? env.no_proxy ?? '')
            .split(',')
            .map((item) => item.trim())
            .filter(Boolean),
    );
    for (const host of ['localhost', '127.0.0.1', '::1']) noProxyEntries.add(host);
    try {
        noProxyEntries.add(new URL(configuration.serverUrl).hostname);
    } catch {
        // Leave the local entries as written if the server URL is malformed.
    }
    const noProxy = [...noProxyEntries].join(',');
    for (const key of NO_PROXY_ENV_KEYS) env[key] = noProxy;
    return env;
}

const CODEX_PLAN_LABELS: Record<string, string> = {
    free: 'Free',
    go: 'Go',
    plus: 'Plus',
    pro: 'Pro',
    prolite: 'Pro Lite',
    promax: 'Pro Max',
    team: 'Team',
    self_serve_business_prolite: 'Business Lite',
    self_serve_business_usage_based: 'Business Usage',
    business: 'Business',
    ent26: 'Business',
    hc_consumption: 'Enterprise',
    law: 'Enterprise',
    finserv: 'Enterprise',
    enterprise_cbp_automation: 'Enterprise',
    enterprise_cbp_usage_based: 'Enterprise',
    enterprise: 'Enterprise',
    edu: 'Edu',
    edu_plus: 'Edu Plus',
    edu_pro: 'Edu Pro',
    sci: 'Science',
    sci_plus: 'Science Plus',
};

function normalizeProfileList(request: ProviderUsageRequest | null | undefined): ProviderUsageProfile[] {
    const raw = request?.profiles;
    if (!Array.isArray(raw)) return [];
    const profiles: ProviderUsageProfile[] = [];
    for (const item of raw.slice(0, MAX_PROFILES)) {
        if (!item || typeof item !== 'object') continue;
        const record = item as Record<string, unknown>;
        if (record.harness !== 'codex' && record.harness !== 'agy' && record.harness !== 'claude' && record.harness !== 'grok') continue;
        if (typeof record.profileId !== 'string' || record.profileId.length === 0 || record.profileId.length > 128) continue;
        const rawEnv = record.environmentVariables;
        if (!rawEnv || typeof rawEnv !== 'object' || Array.isArray(rawEnv)) continue;
        const environmentVariables: Record<string, string> = {};
        for (const [key, value] of Object.entries(rawEnv)) {
            if (typeof value === 'string' && key.length <= 256 && value.length <= 1024 * 1024) {
                environmentVariables[key] = value;
            }
        }
        profiles.push({ profileId: record.profileId, harness: record.harness, environmentVariables });
    }
    return profiles;
}

function safeSessionKey(kind: string, profileId: string): string {
    const safe = profileId.replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 64) || 'profile';
    return `usage-${kind}-${safe}`;
}

function resolveCodexPath(env: Record<string, string | undefined>): string {
    const configured = env.CODEX_PATH?.trim();
    if (configured) return configured;
    const preferred = [
        '/opt/homebrew/bin/codex',
        '/usr/local/bin/codex',
        join(homedir(), '.local/bin/codex'),
        join(homedir(), '.bun/bin/codex'),
    ];
    const found = preferred.find((candidate) => existsSync(candidate));
    if (found) return found;
    try {
        const fromWhich = execSync('which codex', { encoding: 'utf8', env: env as NodeJS.ProcessEnv }).trim();
        if (fromWhich) return fromWhich;
    } catch {
        // Not on PATH; spawn will report the real error if it cannot start.
    }
    return 'codex';
}

function baseProcessEnv(): Record<string, string> {
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries(process.env)) {
        if (typeof value === 'string') env[key] = value;
    }
    return env;
}

function expandedProfileEnv(
    profileEnv: Record<string, string>,
    sourceEnv: Record<string, string | undefined>,
): Record<string, string> {
    return expandEnvironmentVariables(profileEnv, sourceEnv as NodeJS.ProcessEnv);
}

function clampPercent(value: number): number {
    if (!Number.isFinite(value)) return 0;
    return Math.max(0, Math.min(100, Math.round(value * 10) / 10));
}

function windowKindFromMinutes(minutes: number | undefined): ProviderUsageWindowKind {
    if (typeof minutes !== 'number' || !Number.isFinite(minutes) || minutes <= 0) return 'other';
    if (minutes <= 6 * 60) return 'session';
    if (minutes >= 6 * 24 * 60 && minutes <= 8 * 24 * 60) return 'week';
    if (minutes >= 28 * 24 * 60) return 'month';
    return 'other';
}

function windowLabelFromMinutes(minutes: number | undefined): string | undefined {
    if (typeof minutes !== 'number' || !Number.isFinite(minutes) || minutes <= 0) return undefined;
    if (minutes % (24 * 60) === 0) {
        const days = minutes / (24 * 60);
        return days === 1 ? 'Day' : `${days} days`;
    }
    if (minutes % 60 === 0) {
        const hours = minutes / 60;
        return hours === 1 ? 'Hour' : `${hours} hours`;
    }
    return `${minutes} min`;
}

function kindFromWindowString(window: string | undefined): ProviderUsageWindowKind {
    const value = (window ?? '').toLowerCase();
    if (value.includes('week')) return 'week';
    if (value.includes('month')) return 'month';
    if (value.includes('hour') || value.includes('session') || value.includes('5h')) return 'session';
    return 'other';
}

/**
 * A tiny newline-delimited JSON-RPC client for the few account reads we need from `codex app-server`.
 * It never starts a thread or sends a prompt.
 */
async function probeCodexAccount(
    homeDir: string,
    env: Record<string, string>,
): Promise<{
    account: Record<string, unknown> | null;
    rateLimits: Record<string, unknown> | null;
    usage: Record<string, unknown> | null;
}> {
    const child = crossSpawn(resolveCodexPath(env), ['app-server', '--listen', 'stdio://'], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: { ...env, CODEX_HOME: homeDir, RUST_LOG: env.RUST_LOG ?? 'codex_core::rollout::list=off' },
        windowsHide: true,
    });

    let stderr = '';
    child.stderr?.on('data', (chunk: Buffer) => {
        if (stderr.length < 8_000) stderr += chunk.toString();
    });

    const rl: ReadlineInterface = createInterface({ input: child.stdout! });
    let nextId = 1;
    const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void; method: string }>();

    rl.on('line', (line) => {
        let message: Record<string, unknown>;
        try {
            message = JSON.parse(line) as Record<string, unknown>;
        } catch {
            return;
        }
        const id = typeof message.id === 'number' ? message.id : null;
        if (id === null || !pending.has(id)) return;
        const request = pending.get(id)!;
        pending.delete(id);
        if (message.error) {
            request.reject(new Error(`${request.method}: ${JSON.stringify(message.error)}`));
        } else {
            request.resolve(message.result);
        }
    });

    const exitError = new Promise<never>((_, reject) => {
        child.once('error', (error) => reject(error instanceof Error ? error : new Error(String(error))));
        child.once('exit', (code, signal) => {
            if (pending.size > 0) {
                for (const request of pending.values()) {
                    request.reject(new Error(`${request.method}: Codex exited (${code ?? signal ?? 'unknown'})`));
                }
                pending.clear();
            }
        });
    });
    // Prevent unhandled rejection if the process dies after all requests have settled.
    exitError.catch(() => undefined);

    const request = (method: string, params?: unknown, timeoutMs: number = PROBE_TIMEOUT_MS): Promise<unknown> => {
        return new Promise((resolve, reject) => {
            const id = nextId++;
            const timer = setTimeout(() => {
                if (pending.delete(id)) {
                    reject(new Error(`${method}: timed out after ${timeoutMs}ms`));
                }
            }, timeoutMs);
            pending.set(id, {
                method,
                resolve: (value) => {
                    clearTimeout(timer);
                    resolve(value);
                },
                reject: (error) => {
                    clearTimeout(timer);
                    reject(error);
                },
            });
            child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
        });
    };

    const notify = (method: string): void => {
        child.stdin?.write(`${JSON.stringify({ jsonrpc: '2.0', method })}\n`);
    };

    try {
        await Promise.race([
            request('initialize', {
                clientInfo: { name: 'happy-usage', title: 'Happy Usage', version: '0.0.1' },
                capabilities: { experimentalApi: true },
            }),
            exitError,
        ]);
        notify('initialized');

        // Send all three reads at once: each has its own timeout, and a slow optional read
        // (daily tokens takes ~10s or times out upstream) must not add to the windows read.
        const [accountResult, limitsResult, usageResult] = await Promise.allSettled([
            Promise.race([request('account/read', { refreshToken: false }), exitError]),
            Promise.race([request('account/rateLimits/read', { excludeResetCreditDetails: true }), exitError]),
            Promise.race([request('account/usage/read', {}, CODEX_USAGE_READ_TIMEOUT_MS), exitError]),
        ]);
        if (accountResult.status === 'rejected') {
            throw accountResult.reason;
        }
        const account = accountResult.value && typeof accountResult.value === 'object'
            ? accountResult.value as Record<string, unknown>
            : null;
        // Rate limits and account usage are the optional halves; an older app-server or a
        // failed read should not hide the account identity if another read worked.
        let rateLimits: Record<string, unknown> | null = null;
        if (limitsResult.status === 'fulfilled' && limitsResult.value && typeof limitsResult.value === 'object') {
            rateLimits = limitsResult.value as Record<string, unknown>;
        } else if (limitsResult.status === 'rejected') {
            logger.debug('[provider-usage] Codex rate limits read failed:', limitsResult.reason instanceof Error ? limitsResult.reason.message : String(limitsResult.reason));
        }
        let usage: Record<string, unknown> | null = null;
        if (usageResult.status === 'fulfilled' && usageResult.value && typeof usageResult.value === 'object') {
            usage = usageResult.value as Record<string, unknown>;
        } else if (usageResult.status === 'rejected') {
            logger.debug('[provider-usage] Codex account usage read failed:', usageResult.reason instanceof Error ? usageResult.reason.message : String(usageResult.reason));
        }
        return { account, rateLimits, usage };
    } catch (error) {
        if (stderr.trim()) {
            logger.debug(`[provider-usage] Codex app-server stderr: ${stderr.trim().slice(-1_000)}`);
        }
        throw error;
    } finally {
        rl.close();
        try {
            child.stdin?.end();
        } catch {
            // Child already gone.
        }
        try {
            child.kill('SIGTERM');
        } catch {
            // Child already gone.
        }
        const killTimer = setTimeout(() => {
            try {
                child.kill('SIGKILL');
            } catch {
                // Already gone.
            }
        }, 2_000);
        killTimer.unref?.();
    }
}

function codexWindows(
    rateLimits: Record<string, unknown> | null,
    refreshedAt: number,
): ProviderUsageWindow[] {
    if (!rateLimits) return [];
    const snapshots = rateLimits.rateLimitsByLimitId;
    let snapshot: Record<string, unknown> | null = null;
    if (snapshots && typeof snapshots === 'object' && !Array.isArray(snapshots)) {
        const record = snapshots as Record<string, unknown>;
        const preferred = record.codex;
        snapshot = preferred && typeof preferred === 'object'
            ? preferred as Record<string, unknown>
            : Object.values(record).find((value) => value && typeof value === 'object') as Record<string, unknown> | undefined ?? null;
    }
    if (!snapshot && rateLimits.rateLimits && typeof rateLimits.rateLimits === 'object') {
        snapshot = rateLimits.rateLimits as Record<string, unknown>;
    }
    if (!snapshot) return [];

    const windows: ProviderUsageWindow[] = [];
    for (const key of ['primary', 'secondary'] as const) {
        const raw = snapshot[key];
        if (!raw || typeof raw !== 'object') continue;
        const record = raw as Record<string, unknown>;
        const usedPercent = typeof record.usedPercent === 'number' ? record.usedPercent : null;
        if (usedPercent === null) continue;
        const windowDurationMins = typeof record.windowDurationMins === 'number' ? record.windowDurationMins : undefined;
        const kind = windowKindFromMinutes(windowDurationMins);
        const resetsAt = typeof record.resetsAt === 'number' && Number.isFinite(record.resetsAt)
            ? (record.resetsAt < 1e12 ? Math.round(record.resetsAt * 1000) : Math.round(record.resetsAt))
            : undefined;
        windows.push({
            id: key,
            kind,
            ...(kind === 'other' && windowLabelFromMinutes(windowDurationMins) ? { label: windowLabelFromMinutes(windowDurationMins) } : {}),
            usedPercent: clampPercent(usedPercent),
            ...(resetsAt !== undefined ? { resetsAt } : {}),
            ...(windowDurationMins !== undefined ? { windowDurationMins } : {}),
            capturedAt: refreshedAt,
        });
    }
    return windows;
}

function codexDailyUsage(usage: Record<string, unknown> | null): ProviderDailyUsage[] | undefined {
    const raw = usage?.dailyUsageBuckets;
    if (!Array.isArray(raw)) return undefined;
    const buckets: ProviderDailyUsage[] = [];
    for (const item of raw) {
        if (!item || typeof item !== 'object') continue;
        const record = item as Record<string, unknown>;
        if (typeof record.startDate !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(record.startDate)) continue;
        if (typeof record.tokens !== 'number' || !Number.isFinite(record.tokens) || record.tokens < 0) continue;
        buckets.push({ date: record.startDate, tokens: Math.round(record.tokens) });
    }
    return buckets.length > 0 ? buckets.sort((a, b) => a.date.localeCompare(b.date)) : undefined;
}

async function fetchCodexProviderUsage(
    profile: ProviderUsageProfile,
    context: ProviderUsageContext,
): Promise<ProviderUsageEntry | null> {
    const sourceEnv = context.env ?? process.env;
    const expanded = expandedProfileEnv(profile.environmentVariables, sourceEnv);
    const profileConfig = readProfileCodexConfig({ ...sourceEnv, ...expanded } as Record<string, string | undefined>);
    if (!profileConfig || (!profileConfig.auth && !profileConfig.authAccountId)) {
        return null;
    }

    if (profileConfig.authAccountId) {
        if (!context.machineKey || !context.accountSigningPublicKey) {
            logger.debug('[provider-usage] Codex account reference needs data-key credentials; skipping');
            return null;
        }
        await ensureFreshCodexAuth({
            accountId: profileConfig.authAccountId,
            happyHomeDir: context.happyHomeDir,
            relayUrl: context.relayUrl ?? null,
            machineKey: context.machineKey,
            accountSigningPublicKey: context.accountSigningPublicKey,
        });
    }

    const homeDir = writeProfileCodexHome(
        context.happyHomeDir,
        safeSessionKey('codex', profile.profileId),
        profileConfig,
    );

    const childEnv = buildProviderChildEnv(expanded, baseProcessEnv(), context.happyHomeDir);
    delete childEnv.CODEX_API_KEY;
    delete childEnv.CODEX_BASE_URL;
    delete childEnv.CODEX_AUTH_JSON;
    delete childEnv.CODEX_AUTH_SAVED_AT;
    delete childEnv.CODEX_AUTH_ACCOUNT_ID;

    const result = await probeCodexAccount(homeDir, childEnv);
    const account = result.account?.account && typeof result.account.account === 'object'
        ? result.account.account as Record<string, unknown>
        : null;
    if (!account || account.type !== 'chatgpt') {
        return null;
    }

    const refreshedAt = Date.now();
    const windows = codexWindows(result.rateLimits, refreshedAt);
    const dailyUsage = codexDailyUsage(result.usage);
    if (windows.length === 0 && !dailyUsage?.some((day) => day.tokens > 0)) {
        return null;
    }

    const planType = typeof account.planType === 'string' ? account.planType : undefined;
    const accountId = typeof account.email === 'string' && account.email.length > 0 ? account.email : undefined;
    const rawLimits = result.rateLimits?.rateLimits && typeof result.rateLimits.rateLimits === 'object'
        ? result.rateLimits.rateLimits as Record<string, unknown>
        : null;
    const creditsRaw = rawLimits?.credits && typeof rawLimits.credits === 'object'
        ? rawLimits.credits as Record<string, unknown>
        : null;
    const credits = creditsRaw
        ? {
            hasCredits: creditsRaw.hasCredits === true,
            unlimited: creditsRaw.unlimited === true,
            balance: typeof creditsRaw.balance === 'string' ? creditsRaw.balance : null,
        }
        : undefined;

    return {
        providerId: `codex:${profile.profileId}`,
        profileId: profile.profileId,
        harness: 'codex',
        ...(accountId ? { accountName: accountId } : {}),
        ...(planType ? { planName: CODEX_PLAN_LABELS[planType] ?? planType } : {}),
        windows,
        ...(credits ? { credits } : {}),
        ...(dailyUsage ? { dailyUsage } : {}),
        refreshedAt,
    };
}

function parseAgyUsageJson(stdout: string): Record<string, unknown> | null {
    const lines = stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);
    const candidates = [...lines].reverse();
    const whole = stdout.trim();
    if (whole.startsWith('{')) candidates.unshift(whole);
    for (const candidate of candidates) {
        try {
            const parsed = JSON.parse(candidate) as Record<string, unknown>;
            if (parsed && typeof parsed === 'object') return parsed;
        } catch {
            // Keep looking for the JSON line.
        }
    }
    return null;
}

function agyTokenMetadata(tokenJson: string): { email?: string; planName?: string } {
    try {
        const parsed = JSON.parse(tokenJson) as Record<string, unknown>;
        const email = typeof parsed.id_token_email === 'string'
            ? parsed.id_token_email
            : typeof parsed.email === 'string'
                ? parsed.email
                : undefined;
        const tier = typeof parsed.tier_display_name === 'string'
            ? parsed.tier_display_name
            : typeof parsed.user_tier === 'string'
                ? parsed.user_tier
                : undefined;
        return { ...(email ? { email } : {}), ...(tier ? { planName: tier } : {}) };
    } catch {
        return {};
    }
}

function agyWindows(data: Record<string, unknown>, refreshedAt: number): ProviderUsageWindow[] {
    const groups = Array.isArray(data.groups) ? data.groups : [];
    const windows: ProviderUsageWindow[] = [];
    for (const groupRaw of groups) {
        if (!groupRaw || typeof groupRaw !== 'object') continue;
        const group = groupRaw as Record<string, unknown>;
        const groupName = typeof group.name === 'string' ? group.name : undefined;
        const buckets = Array.isArray(group.buckets) ? group.buckets : [];
        for (const bucketRaw of buckets) {
            if (!bucketRaw || typeof bucketRaw !== 'object') continue;
            const bucket = bucketRaw as Record<string, unknown>;
            const remaining = typeof bucket.remaining_fraction === 'number' && Number.isFinite(bucket.remaining_fraction)
                ? bucket.remaining_fraction
                : null;
            if (remaining === null) continue;
            const kind = kindFromWindowString(typeof bucket.window === 'string' ? bucket.window : undefined);
            const resetRaw = typeof bucket.reset_time === 'string' ? Date.parse(bucket.reset_time) : NaN;
            const id = typeof bucket.id === 'string' && bucket.id.length > 0
                ? `${groupName ?? 'quota'}:${bucket.id}`
                : `${groupName ?? 'quota'}:${typeof bucket.name === 'string' ? bucket.name : windows.length}`;
            windows.push({
                id,
                kind,
                ...(kind === 'other' && typeof bucket.name === 'string' ? { label: bucket.name } : {}),
                ...(groupName ? { scope: groupName } : {}),
                usedPercent: clampPercent((1 - remaining) * 100),
                ...(Number.isFinite(resetRaw) ? { resetsAt: Math.round(resetRaw) } : {}),
                capturedAt: refreshedAt,
            });
        }
    }
    return windows;
}

async function runAgyUsage(
    command: string,
    args: string[],
    env: Record<string, string>,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
        const child: ChildProcess = crossSpawn(command, args, {
            env,
            stdio: ['ignore', 'pipe', 'pipe'],
            windowsHide: true,
        });
        let stdout = '';
        let stderr = '';
        let settled = false;
        const timer = setTimeout(() => {
            if (settled) return;
            settled = true;
            try {
                child.kill('SIGKILL');
            } catch {
                // Already gone.
            }
            reject(new Error(`agy usage timed out after ${AGY_PROBE_TIMEOUT_MS}ms`));
        }, AGY_PROBE_TIMEOUT_MS);
        child.stdout?.on('data', (chunk: Buffer) => {
            if (stdout.length < 2 * 1024 * 1024) stdout += chunk.toString();
        });
        child.stderr?.on('data', (chunk: Buffer) => {
            if (stderr.length < 64 * 1024) stderr += chunk.toString();
        });
        child.once('error', (error) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            reject(error);
        });
        child.once('exit', (code) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            resolve({ code, stdout, stderr });
        });
    });
}

async function fetchAgyProviderUsage(
    profile: ProviderUsageProfile,
    context: ProviderUsageContext,
): Promise<ProviderUsageEntry | null> {
    const sourceEnv = context.env ?? process.env;
    const expanded = expandedProfileEnv(profile.environmentVariables, sourceEnv);
    const mergedEnv = { ...sourceEnv, ...expanded } as Record<string, string | undefined>;
    const accountId = readProfileAgyAuthAccountId(mergedEnv);
    const auth = accountId ? undefined : readProfileAgyAuth(mergedEnv);
    const usesApiCredentials = Boolean(
        (expanded.GEMINI_API_KEY ?? '').trim()
        || (expanded.GOOGLE_GEMINI_BASE_URL ?? '').trim()
        || (expanded.AGY_ADC_AUTH ?? '').trim(),
    );
    if (!accountId && !auth && usesApiCredentials) return null;

    // Follow the profile's route: the account probe leaves from the same egress the profile
    // chose. The relay hop can take tens of seconds, hence the dedicated Agy timeout.
    const childEnv = buildProviderChildEnv(expanded, baseProcessEnv(), context.happyHomeDir);
    delete childEnv.GEMINI_API_KEY;
    delete childEnv.GOOGLE_GEMINI_BASE_URL;
    delete childEnv.AGY_ADC_AUTH;
    delete childEnv.AGY_AUTH_JSON;
    delete childEnv.AGY_AUTH_SAVED_AT;
    delete childEnv.AGY_AUTH_ACCOUNT_ID;

    const attempts: Array<{ args: string[]; env: Record<string, string> }> = [];
    let tokenJsonForMetadata: string | undefined = auth?.tokenJson;
    let usageGeminiDir: string | null = null;
    let stopAgyWatch: (() => void) | null = null;
    if (accountId) {
        let tokenJson: string | null = null;
        if (context.relayUrl && context.machineKey && context.accountSigningPublicKey) {
            try {
                const ensured = await ensureFreshAgyAuth({
                    accountId,
                    happyHomeDir: context.happyHomeDir,
                    relayUrl: context.relayUrl,
                    machineKey: context.machineKey,
                    accountSigningPublicKey: context.accountSigningPublicKey,
                });
                tokenJson = ensured.tokenJson;
            } catch (error) {
                logger.debug('[provider-usage] agy account login unavailable:', error instanceof Error ? error.message : String(error));
            }
        }
        if (!tokenJson) tokenJson = readAgyAuthAccountToken(context.happyHomeDir, accountId);
        if (!tokenJson) {
            logger.debug('[provider-usage] agy account login is missing; sign in again in the profile editor');
            return null;
        }
        tokenJsonForMetadata = tokenJson;
        const materialized = materializeAgyAuthForSession({
            happyHomeDir: context.happyHomeDir,
            sessionKey: safeSessionKey('agy', profile.profileId),
            accountId,
            tokenJson,
            relayUrl: context.relayUrl,
            machineKey: context.machineKey,
            accountSigningPublicKey: context.accountSigningPublicKey,
        });
        usageGeminiDir = materialized.geminiDir;
        stopAgyWatch = materialized.stop;
        attempts.push({
            args: [`--gemini_dir=${usageGeminiDir}`, 'usage', '--output-format', 'json'],
            env: { ...childEnv, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' },
        });
    } else if (auth) {
        const geminiDir = writeProfileAgyAuth(
            context.happyHomeDir,
            safeSessionKey('agy', profile.profileId),
            auth,
        );
        attempts.push({
            args: [`--gemini_dir=${geminiDir}`, 'usage', '--output-format', 'json'],
            env: { ...childEnv, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' },
        });
    } else {
        // A profile without a packaged login uses the machine's native Antigravity login, the
        // same path an Agy session takes when it runs without --gemini_dir. A daemon started by
        // launchd may not see the desktop keyring, so also try the per-profile managed Gemini
        // directory left by an earlier login (and prefer it when it holds a token file).
        const savedGeminiDir = profileAgyGeminiDir(
            context.happyHomeDir,
            safeSessionKey('agy', profile.profileId),
        );
        const savedTokenFile = join(savedGeminiDir, 'antigravity-cli', 'antigravity-oauth-token-unified');
        if (existsSync(savedTokenFile)) {
            try {
                tokenJsonForMetadata = readFileSync(savedTokenFile, 'utf8');
            } catch {
                // A missing/unreadable token file just leaves metadata empty.
            }
            attempts.push({
                args: [`--gemini_dir=${savedGeminiDir}`, 'usage', '--output-format', 'json'],
                env: { ...childEnv, AGY_CLI_FORCE_FILE_TOKEN_STORAGE: '1' },
            });
        }
        const localEnv = { ...childEnv };
        delete localEnv.AGY_CLI_FORCE_FILE_TOKEN_STORAGE;
        delete localEnv.AGY_AUTH_JSON;
        delete localEnv.AGY_AUTH_SAVED_AT;
        attempts.push({
            args: ['usage', '--output-format', 'json'],
            env: localEnv,
        });
    }

    let parsed: Record<string, unknown> | null = null;
    let lastFailure: string | null = null;
    try {
        for (const attempt of attempts) {
            let result: { code: number | null; stdout: string; stderr: string };
            try {
                result = await runAgyUsage(resolveAntigravityPath(), attempt.args, attempt.env);
            } catch (error) {
                lastFailure = error instanceof Error ? error.message : String(error);
                continue;
            }
            if (result.code !== 0) {
                lastFailure = `code=${result.code ?? 'null'}: ${result.stderr.trim().slice(-300)}`;
                continue;
            }
            const candidate = parseAgyUsageJson(result.stdout);
            if (candidate && candidate.status === 'SUCCESS') {
                parsed = candidate;
                break;
            }
            lastFailure = candidate ? `status=${String(candidate.status)}` : 'no JSON';
        }
    } finally {
        if (accountId && usageGeminiDir) {
            try {
                await syncAgyAuthFileToAccount({
                    happyHomeDir: context.happyHomeDir,
                    accountId,
                    geminiDir: usageGeminiDir,
                    relayUrl: context.relayUrl,
                    machineKey: context.machineKey,
                    accountSigningPublicKey: context.accountSigningPublicKey,
                });
                const latest = readAgyAuthAccountToken(context.happyHomeDir, accountId);
                if (latest) tokenJsonForMetadata = latest;
            } catch (error) {
                logger.debug('[provider-usage] could not sync refreshed agy login:', error instanceof Error ? error.message : String(error));
            }
        }
        stopAgyWatch?.();
    }
    if (!parsed) {
        logger.debug(`[provider-usage] agy usage failed: ${lastFailure ?? 'no usable response'}`);
        return null;
    }
    const command = parsed.command && typeof parsed.command === 'object'
        ? parsed.command as Record<string, unknown>
        : null;
    const data = command?.data && typeof command.data === 'object'
        ? command.data as Record<string, unknown>
        : null;
    if (!data) {
        logger.debug('[provider-usage] agy usage response had no command data');
        return null;
    }

    const refreshedAt = Date.now();
    const windows = agyWindows(data, refreshedAt);
    if (windows.length === 0) {
        logger.debug('[provider-usage] agy usage response had no windows');
        return null;
    }
    const metadata = tokenJsonForMetadata ? agyTokenMetadata(tokenJsonForMetadata) : {};

    return {
        providerId: `agy:${profile.profileId}`,
        profileId: profile.profileId,
        harness: 'agy',
        ...(metadata.email ? { accountName: metadata.email } : {}),
        ...(metadata.planName ? { planName: metadata.planName } : {}),
        windows,
        refreshedAt,
    };
}

function proxyFetchForEnv(env: Record<string, string>): typeof fetch | undefined {
    const proxyUrl = ['HTTPS_PROXY', 'https_proxy', 'ALL_PROXY', 'all_proxy']
        .map((key) => env[key]?.trim())
        .find((value): value is string => !!value && /^http:\/\//i.test(value));
    if (!proxyUrl) return undefined;
    const agent = new HttpsProxyAgent(proxyUrl);
    return (async (input: Parameters<typeof fetch>[0], init?: RequestInit): Promise<Response> => {
        const url = typeof input === 'string'
            ? input
            : input instanceof URL
                ? input.toString()
                : input.url;
        if (!url.startsWith('https://')) return await fetch(input, init);
        const target = new URL(url);
        return await new Promise<Response>((resolve, reject) => {
            const request = https.request({
                hostname: target.hostname,
                port: target.port || 443,
                path: `${target.pathname}${target.search}`,
                method: init?.method ?? 'GET',
                headers: init?.headers as Record<string, string | string[] | undefined> | undefined,
                agent,
            }, (response) => {
                const chunks: Buffer[] = [];
                response.on('data', (chunk) => chunks.push(Buffer.from(chunk)));
                response.on('end', () => {
                    const headers = new Headers();
                    for (const [key, value] of Object.entries(response.headers)) {
                        if (Array.isArray(value)) {
                            for (const item of value) headers.append(key, item);
                        } else if (value !== undefined) {
                            headers.set(key, value);
                        }
                    }
                    resolve(new Response(Buffer.concat(chunks), { status: response.statusCode ?? 0, headers }));
                });
                response.on('error', reject);
            });
            const abort = () => request.destroy(new Error('request aborted'));
            if (init?.signal) {
                if (init.signal.aborted) {
                    abort();
                    return;
                }
                init.signal.addEventListener('abort', abort, { once: true });
            }
            request.on('error', reject);
            const body = init?.body;
            if (typeof body === 'string') request.write(body);
            else if (body instanceof Uint8Array) request.write(Buffer.from(body));
            request.end();
        });
    }) as typeof fetch;
}

function claudeWindows(usage: HappyProviderUsage, refreshedAt: number): ProviderUsageWindow[] {
    const windows: ProviderUsageWindow[] = [];
    const add = (id: string, kind: ProviderUsageWindowKind, window: HappyProviderUsage['windows']['fiveHour'] | undefined, label?: string) => {
        if (!window) return;
        const capturedAt = typeof window.capturedAt === 'number' && Number.isFinite(window.capturedAt)
            ? window.capturedAt
            : refreshedAt;
        windows.push({
            id,
            kind,
            ...(label ? { label } : {}),
            usedPercent: clampPercent(window.usedPercent),
            ...(typeof window.resetsAt === 'number' && Number.isFinite(window.resetsAt)
                ? { resetsAt: Math.round(window.resetsAt) }
                : {}),
            ...(typeof window.durationMs === 'number' && window.durationMs > 0
                ? { windowDurationMins: Math.round(window.durationMs / 60_000) }
                : {}),
            capturedAt,
        });
    };
    add('five-hour', 'session', usage.windows.fiveHour);
    add('weekly', 'week', usage.windows.weekly);
    add('fable-weekly', 'week', usage.windows.fableWeekly, 'Fable');
    return windows;
}

function numericOrNull(value: unknown): number | null {
    return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function sanitizeHappyUsageWindow(value: unknown): HappyProviderUsage['windows']['fiveHour'] {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const record = value as Record<string, unknown>;
    if (typeof record.usedPercent !== 'number' || !Number.isFinite(record.usedPercent)) return null;
    const capturedAt = numericOrNull(record.capturedAt);
    return {
        usedPercent: record.usedPercent,
        resetsAt: numericOrNull(record.resetsAt),
        startsAt: numericOrNull(record.startsAt),
        durationMs: numericOrNull(record.durationMs),
        ...(capturedAt !== null ? { capturedAt } : {}),
    };
}

/** Validates a usage object received over IPC; a malformed live report is ignored, never trusted. */
function sanitizeHappyProviderUsage(raw: unknown): HappyProviderUsage | null {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    const record = raw as Record<string, unknown>;
    if (record.vendor !== 'claude' && record.vendor !== 'codex' && record.vendor !== 'grok') return null;
    if (typeof record.capturedAt !== 'number' || !Number.isFinite(record.capturedAt)) return null;
    if (!record.windows || typeof record.windows !== 'object' || Array.isArray(record.windows)) return null;
    const windows = record.windows as Record<string, unknown>;
    const creditsRaw = record.credits && typeof record.credits === 'object' && !Array.isArray(record.credits)
        ? record.credits as Record<string, unknown>
        : null;
    return {
        providerId: typeof record.providerId === 'string' ? record.providerId.slice(0, 128) : 'unknown',
        vendor: record.vendor,
        capturedAt: record.capturedAt,
        planName: typeof record.planName === 'string' ? record.planName.slice(0, 128) : null,
        exhausted: record.exhausted === true,
        windows: {
            fiveHour: sanitizeHappyUsageWindow(windows.fiveHour),
            weekly: sanitizeHappyUsageWindow(windows.weekly),
            monthly: sanitizeHappyUsageWindow(windows.monthly),
            fableWeekly: sanitizeHappyUsageWindow(windows.fableWeekly),
        },
        credits: creditsRaw
            ? {
                available: creditsRaw.available === true,
                remainingCents: numericOrNull(creditsRaw.remainingCents),
                unlimited: creditsRaw.unlimited === true,
                usedPercent: numericOrNull(creditsRaw.usedPercent),
            }
            : null,
    };
}

function creditsFromHappyUsage(credits: HappyProviderUsage['credits']): ProviderUsageCredits | undefined {
    if (!credits) return undefined;
    return {
        hasCredits: credits.available === true,
        unlimited: credits.unlimited === true,
        balance: typeof credits.remainingCents === 'number' && Number.isFinite(credits.remainingCents)
            ? (credits.remainingCents / 100).toFixed(2)
            : null,
    };
}

function codexLiveWindows(usage: HappyProviderUsage, refreshedAt: number): ProviderUsageWindow[] {
    const windows: ProviderUsageWindow[] = [];
    const add = (
        id: string,
        kind: ProviderUsageWindowKind,
        window: HappyProviderUsage['windows']['fiveHour'] | undefined,
        label?: string,
    ) => {
        if (!window) return;
        const capturedAt = typeof window.capturedAt === 'number' && Number.isFinite(window.capturedAt)
            ? window.capturedAt
            : refreshedAt;
        windows.push({
            id,
            kind,
            ...(label ? { label } : {}),
            usedPercent: clampPercent(window.usedPercent),
            ...(typeof window.resetsAt === 'number' && Number.isFinite(window.resetsAt)
                ? { resetsAt: Math.round(window.resetsAt) }
                : {}),
            ...(typeof window.durationMs === 'number' && window.durationMs > 0
                ? { windowDurationMins: Math.round(window.durationMs / 60_000) }
                : {}),
            capturedAt,
        });
    };
    // Match the probe's ids: Codex's primary window is weekly and its secondary is five-hour.
    add('primary', 'week', usage.windows.weekly);
    add('secondary', 'session', usage.windows.fiveHour);
    add('monthly', 'month', usage.windows.monthly);
    add('fable-weekly', 'week', usage.windows.fableWeekly, 'Fable');
    return windows;
}

function grokWindows(usage: HappyProviderUsage, refreshedAt: number): ProviderUsageWindow[] {
    const windows: ProviderUsageWindow[] = [];
    const add = (
        id: string,
        kind: ProviderUsageWindowKind,
        window: HappyProviderUsage['windows']['fiveHour'] | undefined,
    ) => {
        if (!window) return;
        const capturedAt = typeof window.capturedAt === 'number' && Number.isFinite(window.capturedAt)
            ? window.capturedAt
            : refreshedAt;
        windows.push({
            id,
            kind,
            usedPercent: clampPercent(window.usedPercent),
            ...(typeof window.resetsAt === 'number' && Number.isFinite(window.resetsAt)
                ? { resetsAt: Math.round(window.resetsAt) }
                : {}),
            ...(typeof window.durationMs === 'number' && window.durationMs > 0
                ? { windowDurationMins: Math.round(window.durationMs / 60_000) }
                : {}),
            capturedAt,
        });
    };
    add('five-hour', 'session', usage.windows.fiveHour);
    add('weekly', 'week', usage.windows.weekly);
    add('monthly', 'month', usage.windows.monthly);
    return windows;
}

function providerUsageEntryFromHappyUsage(
    profile: Pick<ProviderUsageProfile, 'profileId' | 'harness'>,
    rawUsage: unknown,
): ProviderUsageEntry | null {
    if (profile.harness !== 'claude' && profile.harness !== 'codex' && profile.harness !== 'grok') return null;
    const usage = sanitizeHappyProviderUsage(rawUsage);
    if (!usage) return null;
    if (profile.harness === 'claude' && usage.vendor !== 'claude') return null;
    if (profile.harness === 'codex' && usage.vendor !== 'codex') return null;
    if (profile.harness === 'grok' && usage.vendor !== 'grok') return null;
    const refreshedAt = usage.capturedAt;
    const windows = profile.harness === 'claude'
        ? claudeWindows(usage, refreshedAt)
        : profile.harness === 'grok'
            ? grokWindows(usage, refreshedAt)
            : codexLiveWindows(usage, refreshedAt);
    if (windows.length === 0) return null;
    const credits = creditsFromHappyUsage(usage.credits);
    return {
        providerId: `${profile.harness}:${profile.profileId}`,
        profileId: profile.profileId,
        harness: profile.harness,
        ...(usage.planName ? { planName: usage.planName } : {}),
        ...(credits ? { credits } : {}),
        exhausted: usage.exhausted,
        windows,
        refreshedAt,
    };
}

/**
 * Stores a live account-usage reading from a session process. The daemon is the owner of the
 * usage cache, so sessions report the rate-limit events they already receive instead of making
 * the App wait for (or spend tokens on) a separate probe.
 */
export function observeProviderUsage(
    observation: ProviderUsageObservation,
    context: ProviderUsageContext,
    profileEnvironmentVariables?: Record<string, string>,
): ProviderUsageEntry | null {
    if (!observation || typeof observation !== 'object') return null;
    const profileId = typeof observation.profileId === 'string' ? observation.profileId.trim() : '';
    if (profileId.length === 0 || profileId.length > 128) return null;
    if (observation.harness !== 'claude' && observation.harness !== 'codex' && observation.harness !== 'grok') return null;
    const profile: ProviderUsageProfile = {
        profileId,
        harness: observation.harness,
        environmentVariables: profileEnvironmentVariables ?? {},
    };
    const entry = providerUsageEntryFromHappyUsage(profile, observation.usage);
    if (!entry) return null;
    providerUsageCache.observe(providerUsageCacheKey(profile, context), entry);
    return entry;
}

function shouldProbeClaudeSubscription(expanded: Record<string, string>): boolean {
    const oauthToken = (expanded.CLAUDE_CODE_OAUTH_TOKEN ?? '').trim();
    const hasApiKey = !!((expanded.ANTHROPIC_API_KEY ?? '').trim() || (expanded.ANTHROPIC_AUTH_TOKEN ?? '').trim());
    const customBaseUrl = (expanded.ANTHROPIC_BASE_URL ?? '').trim();
    if (!oauthToken && (hasApiKey || customBaseUrl)) return false;
    if (oauthToken && customBaseUrl) return false;
    return true;
}

async function fetchClaudeSubscriptionUsage(
    profile: ProviderUsageProfile,
    context: ProviderUsageContext,
): Promise<ProviderUsageEntry | null> {
    const sourceEnv = context.env ?? process.env;
    const expanded = expandedProfileEnv(profile.environmentVariables, sourceEnv);
    const oauthToken = (expanded.CLAUDE_CODE_OAUTH_TOKEN ?? '').trim();
    if (!shouldProbeClaudeSubscription(expanded)) return null;

    const childEnv = buildProviderChildEnv(expanded, baseProcessEnv(), context.happyHomeDir);
    if (!oauthToken) {
        // Local Claude Code login: do not let an inherited API key or token from the daemon env
        // select a different credential source.
        delete childEnv.ANTHROPIC_API_KEY;
        delete childEnv.ANTHROPIC_AUTH_TOKEN;
        delete childEnv.ANTHROPIC_BASE_URL;
        delete childEnv.CLAUDE_CODE_OAUTH_TOKEN;
    }
    const cacheKey = providerUsageCacheKey(profile, context);
    const endpointBlocked = claudeUsageEndpointBlocked(cacheKey);
    const proxyFetch = proxyFetchForEnv(childEnv);
    const usage = await fetchClaudeProviderUsage({
        // Leave the token in `env` rather than passing `oauthToken`: the provider helper then
        // recognises it as a CLAUDE_CODE_OAUTH_TOKEN (inference-only) and measures the
        // rate-limit headers directly instead of first hitting the profile-scoped usage endpoint.
        env: childEnv as NodeJS.ProcessEnv,
        providerId: `claude:${profile.profileId}`,
        timeoutMs: PROBE_TIMEOUT_MS,
        ...(proxyFetch ? { fetch: proxyFetch } : {}),
        ...(endpointBlocked ? { usageEndpoint: false } : {}),
        onUsageEndpointRefused: (refusal) => {
            rememberClaudeUsageEndpointRefusal(cacheKey, refusal);
            logger.debug(
                `[provider-usage] Claude usage endpoint refused status=${refusal.status}`
                + (refusal.retryAt !== undefined ? ` retryAt=${new Date(refusal.retryAt).toISOString()}` : ''),
            );
        },
    });
    if (!usage) return null;
    return providerUsageEntryFromHappyUsage(profile, usage);
}

async function fetchGrokSubscriptionUsage(
    profile: ProviderUsageProfile,
    context: ProviderUsageContext,
): Promise<ProviderUsageEntry | null> {
    const sourceEnv = context.env ?? process.env;
    const expanded = expandedProfileEnv(profile.environmentVariables, sourceEnv);
    const accountId = readProfileGrokAuthAccountId(expanded);
    const inProductAuth = (expanded.XAI_API_KEY ?? '').trim() || (expanded.GROK_API_KEY ?? '').trim();
    // The API-key path has no subscription plan; an explicit account reference takes precedence.
    if (!accountId && inProductAuth) return null;
    const childEnv = buildProviderChildEnv(expanded, baseProcessEnv(), context.happyHomeDir);
    const routeName = (expanded.HAPPY_PROXY_ROUTE ?? '').trim();
    if (routeName && routeName !== 'direct' && !childEnv.HTTPS_PROXY && !childEnv.https_proxy) {
        // buildProviderChildEnv strips proxies when the named route is not served; fail closed.
        logger.debug(`[provider-usage] grok route "${routeName}" is not served; skipping probe`);
        return null;
    }
    delete childEnv.XAI_API_KEY;
    delete childEnv.GROK_API_KEY;

    if (accountId) {
        try {
            const ensured = await ensureFreshGrokAuth({
                accountId,
                happyHomeDir: context.happyHomeDir,
                relayUrl: context.relayUrl,
                machineKey: context.machineKey,
                accountSigningPublicKey: context.accountSigningPublicKey,
                ...(routeName ? { routeName } : {}),
            });
            const relayOptions = {
                ...(context.relayUrl !== undefined ? { relayUrl: context.relayUrl } : {}),
                ...(context.machineKey !== undefined ? { machineKey: context.machineKey } : {}),
                ...(context.accountSigningPublicKey !== undefined
                    ? { accountSigningPublicKey: context.accountSigningPublicKey }
                    : {}),
            };
            const materialized = materializeGrokAuthForSession({
                accountId,
                happyHomeDir: context.happyHomeDir,
                sessionKey: safeSessionKey('grok', profile.profileId),
                record: ensured.record,
                ...relayOptions,
            });
            childEnv.GROK_HOME = materialized.grokHome;
            delete childEnv.GROK_AUTH_ACCOUNT_ID;
            delete childEnv.GROK_AUTH_JSON;
            delete childEnv.GROK_AUTH_SAVED_AT;
            const proxyFetch = proxyFetchForEnv(childEnv);
            const usage = await fetchGrokProviderUsage({
                env: childEnv as NodeJS.ProcessEnv,
                providerId: `grok:${profile.profileId}`,
                timeoutMs: PROBE_TIMEOUT_MS,
                ...(proxyFetch ? { fetch: proxyFetch } : {}),
            });
            materialized.stop();
            await syncGrokAuthFileToAccount({
                accountId,
                happyHomeDir: context.happyHomeDir,
                sessionKey: safeSessionKey('grok', profile.profileId),
                ...relayOptions,
            }).catch((error) => logger.debug('[provider-usage] grok refreshed token sync failed:', error));
            if (!usage) return null;
            return providerUsageEntryFromHappyUsage(profile, usage);
        } catch (error) {
            logger.debug('[provider-usage] grok account login unavailable:', error instanceof Error ? error.message : String(error));
            return null;
        }
    }

    const proxyFetch = proxyFetchForEnv(childEnv);
    const usage = await fetchGrokProviderUsage({
        env: childEnv as NodeJS.ProcessEnv,
        providerId: `grok:${profile.profileId}`,
        timeoutMs: PROBE_TIMEOUT_MS,
        ...(proxyFetch ? { fetch: proxyFetch } : {}),
    });
    if (!usage) return null;
    return providerUsageEntryFromHappyUsage(profile, usage);
}

async function fetchOneProviderUsage(
    profile: ProviderUsageProfile,
    context: ProviderUsageContext,
): Promise<ProviderUsageEntry | null> {
    try {
        if (profile.harness === 'codex') {
            return await fetchCodexProviderUsage(profile, context);
        }
        if (profile.harness === 'agy') {
            return await fetchAgyProviderUsage(profile, context);
        }
        if (profile.harness === 'claude') {
            return await fetchClaudeSubscriptionUsage(profile, context);
        }
        if (profile.harness === 'grok') {
            return await fetchGrokSubscriptionUsage(profile, context);
        }
        return null;
    } catch (error) {
        // Preserve a provider retry boundary so the cache does not ask again before `retryAt`.
        if (providerUsageRetryAt(error) !== undefined) throw error;
        logger.debug(
            `[provider-usage] ${profile.harness} profile=${profile.profileId.slice(0, 8)} failed:`,
            error instanceof Error ? error.message : String(error),
        );
        return null;
    }
}

/**
 * Reads provider plan windows for each authenticated profile with bounded concurrency: one slow
 * harness must not multiply the App's RPC wait by the number of accounts, and the daemon should
 * not launch an unbounded number of harness processes at once. A failed profile is omitted rather
 * than failing the whole response. The daemon is the single fetcher and cache owner: every caller
 * (one or many App windows/devices) reaches the same per-profile probe.
 */
export async function getProviderUsage(
    request: ProviderUsageRequest | undefined,
    context: ProviderUsageContext,
): Promise<ProviderUsageResponse> {
    const profiles = normalizeProfileList(request);
    if (profiles.length > 0) {
        logger.debug(`[provider-usage] request ${profiles.map((p) => `${p.harness}:${p.profileId.slice(0, 8)}`).join(',')}`);
    }
    const providers: (ProviderUsageEntry | null)[] = new Array(profiles.length).fill(null);
    let next = 0;
    const workers = Array.from({ length: Math.min(4, profiles.length) }, async () => {
        while (true) {
            const index = next++;
            if (index >= profiles.length) return;
            const profile = profiles[index]!;
            providers[index] = await providerUsageCache.read(
                providerUsageCacheKey(profile, context),
                async () => {
                    const releaseSlot = await acquireProbeSlot();
                    try {
                        return await fetchOneProviderUsage(profile, context);
                    } finally {
                        releaseSlot();
                    }
                },
            );
        }
    });
    await Promise.all(workers);
    const ready = providers.filter((entry): entry is ProviderUsageEntry => entry !== null);
    if (profiles.length > 0) {
        logger.debug(`[provider-usage] served ${ready.map((entry) => `${entry.harness}:${(entry.profileId ?? '').slice(0, 8)}`).join(',') || '(none)'}`);
    }
    return { providers: ready };
}

/** Cache-only lookup used by Smart Profile selection; never starts a probe. */
export function peekCachedProviderUsage(profileId: string): ProviderUsageEntry | null {
    return providerUsageCache.peekByProfileId(profileId);
}

/** Test hook: forget every cached reading, as a fresh daemon process would. */
export function resetProviderUsageCacheForTest(): void {
    providerUsageCache.clear();
}

/** A cached reading recent enough to act on (inside the stale window), or null. */
export function peekUsableProviderUsage(profileId: string): ProviderUsageEntry | null {
    return providerUsageCache.peekUsableByProfileId(profileId);
}

/** Seed the daemon cache with a reading pulled from the shared relay document. */
export function seedProviderUsageEntry(
    profile: ProviderUsageProfile,
    context: ProviderUsageContext,
    entry: ProviderUsageEntry,
    checkedAt?: number,
): void {
    const key = providerUsageCacheKey(profile, context);
    if (checkedAt === undefined) providerUsageCache.observe(key, entry);
    else providerUsageCache.seed(key, entry, checkedAt);
}

// Exported for unit tests of the pure normalizers (no harness processes needed).
export const __providerUsageTest = {
    acquireProbeSlot,
    probeConcurrency: () => ({ active: activeProbes, waiting: probeSlotWaiters.length }),
    clampPercent,
    windowKindFromMinutes,
    kindFromWindowString,
    codexWindows,
    codexDailyUsage,
    parseAgyUsageJson,
    agyWindows,
    grokWindows,
    agyTokenMetadata,
    buildProviderChildEnv,
    claudeWindows,
    creditsFromHappyUsage,
    providerUsageEntryFromHappyUsage,
    shouldProbeClaudeSubscription,
    mergeProviderUsageEntries,
    rememberClaudeUsageEndpointRefusal,
    claudeUsageEndpointBlocked,
    resetClaudeUsageEndpointRefusals: () => claudeUsageEndpointRefusals.clear(),
    providerUsageCacheKey,
};
