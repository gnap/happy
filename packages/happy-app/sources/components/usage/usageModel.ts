/**
 * Pure projection from the provider-usage RPC and the server's usage points into the Settings ›
 * Usage view model (the same Activity → service → account shape as the new iOS/desktop page).
 */
import type { AIBackendProfile } from '@/sync/settings';
import type { UsageDataPoint } from '@/sync/apiUsage';
import { SNAPSHOT_KEYS } from '@/sync/usageSnapshotKeys';
import type {
    ProviderDailyUsage,
    ProviderHarness,
    ProviderUsageEntry,
    ProviderUsageWindow,
    ProviderUsageWindowKind,
} from '@/sync/providerUsage';

export interface UsageActivityDayModel {
    date: string;
    tokens: number;
    models?: readonly { id: string; tokens: number }[];
}

export interface UsageActivitySummaryModel {
    days: UsageActivityDayModel[];
    tokens: number;
    since?: string;
}

export interface UsageWindowModel {
    id: string;
    kind: ProviderUsageWindowKind;
    label?: string;
    scope?: string;
    usedPercent: number;
    left: number;
    resetsAt?: number;
    capturedAt?: number;
    windowDurationMins?: number;
    blocking: boolean;
}

export interface UsageAccountModel {
    id: string;
    profileId?: string;
    name: string;
    accountName?: string;
    planName?: string;
    harness: ProviderHarness;
    windows: UsageWindowModel[];
    strip?: UsageActivityDayModel[];
    tokens: number;
    refreshedAt?: number;
}

export interface UsageVendorModel {
    id: ProviderHarness;
    name: string;
    accounts: UsageAccountModel[];
}

export interface UsageOverviewModel {
    activity?: UsageActivitySummaryModel;
    vendors: UsageVendorModel[];
}

const YEAR_DAYS = 364;
const STRIP_DAYS = 30;

const SERVICE_NAMES: Record<ProviderHarness, string> = {
    claude: 'Claude',
    codex: 'Codex',
    agy: 'Antigravity',
    grok: 'Grok',
};

const SERVICE_ORDER: Record<ProviderHarness, number> = {
    codex: 0,
    claude: 1,
    agy: 2,
    grok: 3,
};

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

function localDate(ms: number): string {
    const date = new Date(ms);
    const pad = (value: number) => String(value).padStart(2, '0');
    return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`;
}

function dayDate(day: string): Date {
    return new Date(`${day}T00:00:00Z`);
}

function addDays(day: string, delta: number): string {
    const date = dayDate(day);
    date.setUTCDate(date.getUTCDate() + delta);
    return `${String(date.getUTCFullYear()).padStart(4, '0')}-${String(date.getUTCMonth() + 1).padStart(2, '0')}-${String(date.getUTCDate()).padStart(2, '0')}`;
}

function dateSpan(from: string, through: string): string[] {
    if (from > through) return [];
    const days: string[] = [];
    let day = from;
    while (day <= through && days.length < 4_000) {
        days.push(day);
        day = addDays(day, 1);
    }
    return days;
}

/** Tokens as the new Usage page writes them: 980, 162.3K, 5.7M, 1.4B. */
export function formatUsageCompact(count: number): string {
    const value = Math.max(0, count);
    if (value < 1000) return String(Math.round(value));
    const units: [number, string][] = [
        [1e3, 'K'],
        [1e6, 'M'],
        [1e9, 'B'],
        [1e12, 'T'],
    ];
    let index = 0;
    for (let i = units.length - 1; i >= 0; i -= 1) {
        if (value >= units[i][0]) {
            index = i;
            break;
        }
    }
    let scaled = Math.round((value / units[index][0]) * 10) / 10;
    if (scaled >= 1000 && index < units.length - 1) {
        index += 1;
        scaled = Math.round((value / units[index][0]) * 10) / 10;
    }
    const text = Number.isInteger(scaled) ? String(scaled) : scaled.toFixed(1);
    return `${text}${units[index][1]}`;
}

function countedTokens(tokens: Record<string, number>): number {
    let total = 0;
    for (const [key, value] of Object.entries(tokens)) {
        if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) continue;
        if (key === 'total' || key === 'cache_read' || SNAPSHOT_KEYS.has(key)) continue;
        total += value;
    }
    return total;
}

export function buildActivityDays(points: readonly UsageDataPoint[], nowMs: number): UsageActivityDayModel[] {
    const today = localDate(nowMs);
    const first = addDays(today, -YEAR_DAYS);
    const byDate = new Map<string, number>();
    for (const point of points) {
        if (!point || typeof point.timestamp !== 'number') continue;
        const date = localDate(point.timestamp * 1000);
        if (date < first || date > today) continue;
        const tokens = countedTokens(point.tokens ?? {});
        if (tokens <= 0) continue;
        byDate.set(date, (byDate.get(date) ?? 0) + tokens);
    }
    return dateSpan(first, today).map((date) => ({ date, tokens: byDate.get(date) ?? 0 }));
}

function buildAccountStrip(dailyUsage: readonly ProviderDailyUsage[] | undefined, nowMs: number): UsageActivityDayModel[] | undefined {
    if (!dailyUsage || dailyUsage.length === 0) return undefined;
    const today = localDate(nowMs);
    const first = addDays(today, -(STRIP_DAYS - 1));
    const byDate = new Map<string, number>();
    for (const day of dailyUsage) {
        if (!day || typeof day.date !== 'string' || typeof day.tokens !== 'number') continue;
        if (day.date < first || day.date > today) continue;
        byDate.set(day.date, (byDate.get(day.date) ?? 0) + Math.max(0, day.tokens));
    }
    if (![...byDate.values()].some((tokens) => tokens > 0)) return undefined;
    return dateSpan(first, today).map((date) => ({ date, tokens: byDate.get(date) ?? 0 }));
}

function normalizeResetsAt(value: number | undefined): number | undefined {
    if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) return undefined;
    return value < 1e12 ? Math.round(value * 1000) : Math.round(value);
}

function windowToneOrder(kind: ProviderUsageWindowKind): number {
    switch (kind) {
        case 'week':
            return 0;
        case 'session':
            return 1;
        case 'month':
            return 2;
        default:
            return 3;
    }
}

function normalizeWindows(windows: readonly ProviderUsageWindow[] | undefined): UsageWindowModel[] {
    if (!windows) return [];
    return windows
        .map((window, index) => ({ window, index }))
        .filter(({ window }) => window && typeof window.usedPercent === 'number' && Number.isFinite(window.usedPercent))
        .sort((left, right) => {
            const byKind = windowToneOrder(left.window.kind) - windowToneOrder(right.window.kind);
            return byKind !== 0 ? byKind : left.index - right.index;
        })
        .map(({ window }) => {
            const usedPercent = Math.max(0, Math.min(100, window.usedPercent));
            const resetsAt = normalizeResetsAt(window.resetsAt);
            return {
                id: window.id,
                kind: window.kind,
                ...(window.label ? { label: window.label } : {}),
                ...(window.scope ? { scope: window.scope } : {}),
                usedPercent,
                left: Math.round(100 - usedPercent),
                ...(resetsAt !== undefined ? { resetsAt } : {}),
                ...(typeof window.capturedAt === 'number' ? { capturedAt: window.capturedAt } : {}),
                ...(typeof window.windowDurationMins === 'number' ? { windowDurationMins: window.windowDurationMins } : {}),
                blocking: usedPercent >= 100,
            };
        });
}

function profilePlanName(profile: AIBackendProfile | undefined, entry: ProviderUsageEntry): string | undefined {
    if (entry.planName) return entry.planName;
    if (entry.harness === 'codex') {
        const planType = profile?.codexConfig?.auth?.planType;
        return planType ? CODEX_PLAN_LABELS[planType] ?? planType : undefined;
    }
    if (entry.harness === 'agy') {
        return profile?.agyConfig?.auth?.tier;
    }
    return undefined;
}

export function buildUsageOverview(params: {
    providerEntries: readonly ProviderUsageEntry[];
    profiles: readonly AIBackendProfile[];
    usagePoints: readonly UsageDataPoint[];
    nowMs: number;
}): UsageOverviewModel {
    const { providerEntries, profiles, usagePoints, nowMs } = params;
    const profileById = new Map(profiles.map((profile) => [profile.id, profile]));

    const days = buildActivityDays(usagePoints, nowMs);
    const total = days.reduce((sum, day) => sum + day.tokens, 0);
    const activity: UsageActivitySummaryModel | undefined = total > 0
        ? { days, tokens: total }
        : undefined;

    const seen = new Set<string>();
    const grouped = new Map<ProviderHarness, UsageAccountModel[]>();
    for (const entry of providerEntries) {
        if (seen.has(entry.providerId)) continue;
        seen.add(entry.providerId);
        const profile = entry.profileId ? profileById.get(entry.profileId) : undefined;
        const windows = normalizeWindows(entry.windows);
        const strip = buildAccountStrip(entry.dailyUsage, nowMs);
        const tokens = (entry.dailyUsage ?? []).reduce((sum, day) => sum + Math.max(0, day.tokens || 0), 0);
        if (windows.length === 0 && !strip && tokens === 0) continue;
        const account: UsageAccountModel = {
            id: entry.providerId,
            ...(entry.profileId ? { profileId: entry.profileId } : {}),
            name: profile?.name || entry.accountName || entry.providerId,
            ...(entry.accountName ? { accountName: entry.accountName } : {}),
            ...(profilePlanName(profile, entry) ? { planName: profilePlanName(profile, entry) } : {}),
            harness: entry.harness,
            windows,
            ...(strip ? { strip } : {}),
            tokens,
            ...(typeof entry.refreshedAt === 'number' ? { refreshedAt: entry.refreshedAt } : {}),
        };
        const list = grouped.get(entry.harness) ?? [];
        list.push(account);
        grouped.set(entry.harness, list);
    }

    const vendors: UsageVendorModel[] = [...grouped.entries()].map(([harness, accounts]) => {
        accounts.sort((left, right) => {
            if (right.tokens !== left.tokens) return right.tokens - left.tokens;
            return left.name.localeCompare(right.name);
        });
        return {
            id: harness,
            name: SERVICE_NAMES[harness],
            accounts,
        };
    });
    vendors.sort((left, right) => {
        const leftTokens = left.accounts.reduce((sum, account) => sum + account.tokens, 0);
        const rightTokens = right.accounts.reduce((sum, account) => sum + account.tokens, 0);
        if (leftTokens !== rightTokens) return rightTokens - leftTokens;
        return SERVICE_ORDER[left.id] - SERVICE_ORDER[right.id];
    });

    return { ...(activity ? { activity } : {}), vendors };
}

export function usageAgeLabel(refreshedAt: number, nowMs: number): { kind: 'justNow' } | { kind: 'minutes'; count: number } | { kind: 'hours'; count: number } | { kind: 'days'; count: number } {
    const elapsed = Math.max(0, nowMs - refreshedAt);
    if (elapsed < 60_000) return { kind: 'justNow' };
    const minutes = Math.floor(elapsed / 60_000);
    if (minutes < 60) return { kind: 'minutes', count: minutes };
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return { kind: 'hours', count: hours };
    return { kind: 'days', count: Math.floor(hours / 24) };
}

export function formatUsageResetTime(resetsAt: number, nowMs: number): string {
    const date = new Date(resetsAt);
    const now = new Date(nowMs);
    const time = date.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
    const sameDay = date.getFullYear() === now.getFullYear() && date.getMonth() === now.getMonth() && date.getDate() === now.getDate();
    return sameDay ? time : `${date.toLocaleDateString(undefined, { month: 'short', day: 'numeric' })} ${time}`;
}

export function formatUsageDayCallout(date: string): string {
    const parsed = dayDate(date);
    return parsed.toLocaleDateString(undefined, {
        weekday: 'short',
        month: 'short',
        day: 'numeric',
        year: 'numeric',
        timeZone: 'UTC',
    });
}

export const __usageModelTest = {
    addDays,
    dateSpan,
    countedTokens,
    normalizeWindows,
};
