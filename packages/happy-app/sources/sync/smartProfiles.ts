import type { Session } from './storageTypes';
import type { AIBackendProfile } from './settings';
import { validateProfileForAgent } from './settings';
import { agentKindFromFlavor, getProfilesForAgent } from './profileUtils';
import type { ProviderUsageEntry } from './providerUsage';

export type SmartProfileHarness = 'claude' | 'codex' | 'agy';

export const SMART_PROFILE_ID_PREFIX = 'happy-smart:';

/** The built-in Smart Profile id for a supported legacy harness. */
export function builtInSmartProfileId(harness: SmartProfileHarness): string {
    return `${SMART_PROFILE_ID_PREFIX}${harness}`;
}

export function smartProfileHarnessFromId(smartProfileId: string | null | undefined): SmartProfileHarness | undefined {
    if (!smartProfileId?.startsWith(SMART_PROFILE_ID_PREFIX)) return undefined;
    return smartProfileHarnessForAgent(smartProfileId.slice(SMART_PROFILE_ID_PREFIX.length));
}

/** The Smart Profile harness for a session/agent kind, or undefined when it is out of scope. */
export function smartProfileHarnessForAgent(agent: string | null | undefined): SmartProfileHarness | undefined {
    switch (agent) {
        case 'claude':
            return 'claude';
        case 'codex':
            return 'codex';
        case 'agy':
        case 'antigravity':
            return 'agy';
        default:
            return undefined;
    }
}

/** All profiles the Smart Profile for this agent may schedule between. */
export function smartProfileMembersForAgent(
    agent: string | null | undefined,
    customProfiles: readonly AIBackendProfile[],
): AIBackendProfile[] {
    if (!agent || !smartProfileHarnessForAgent(agent)) return [];
    return getProfilesForAgent([...customProfiles], agent as Parameters<typeof validateProfileForAgent>[1])
        .filter((profile) => profile.id !== 'no-profile');
}

export type SmartProfileChoice = {
    id: string;
    harness: SmartProfileHarness;
    members: AIBackendProfile[];
};

/**
 * Smart Profile is built in per supported harness: one choice over every compatible profile,
 * shown once a harness has more than one usable account to switch between.
 */
export function getSmartProfileChoices(
    agent: string | null | undefined,
    customProfiles: readonly AIBackendProfile[],
): SmartProfileChoice[] {
    const harness = smartProfileHarnessForAgent(agent);
    if (!harness || !agent) return [];
    const members = smartProfileMembersForAgent(agent, customProfiles);
    if (members.length < 2) return [];
    return [{ id: builtInSmartProfileId(harness), harness, members }];
}

export function findSmartProfileChoice(
    smartProfileId: string | null | undefined,
    agent: string | null | undefined,
    customProfiles: readonly AIBackendProfile[],
): SmartProfileChoice | null {
    if (!smartProfileId) return null;
    const harness = smartProfileHarnessFromId(smartProfileId);
    if (!harness || !agent || smartProfileHarnessForAgent(agent) !== harness) return null;
    const members = smartProfileMembersForAgent(agent, customProfiles);
    if (members.length === 0) return null;
    return { id: smartProfileId, harness, members };
}

/** Whether a Smart Profile id can route for an agent right now (at least one compatible profile). */
export function isSmartProfileIdValidForAgent(
    smartProfileId: string | null | undefined,
    agent: string | null | undefined,
    customProfiles: readonly AIBackendProfile[],
): boolean {
    if (!smartProfileId) return false;
    const harness = smartProfileHarnessFromId(smartProfileId);
    if (!harness || !agent || smartProfileHarnessForAgent(agent) !== harness) return false;
    return smartProfileMembersForAgent(agent, customProfiles).length > 0;
}

/**
 * The Smart Profile id a message should carry, or null when the session is not currently using
 * Smart Profile for its harness. A stale or mismatched id stops routing instead of being sent.
 */
export function resolveMessageSmartProfileId(
    session: Pick<Session, 'smartProfileId'> & {
        metadata?: { flavor?: string | null; currentSmartProfileId?: string | null } | null;
    },
    customProfiles: readonly AIBackendProfile[],
): string | null {
    const candidate = session.smartProfileId !== undefined
        ? session.smartProfileId
        : (session.metadata?.currentSmartProfileId ?? null);
    const agent = agentKindFromFlavor(session.metadata?.flavor);
    if (!isSmartProfileIdValidForAgent(candidate, agent, customProfiles)) return null;
    return candidate;
}

/**
 * Remaining plan percentage for one cached usage reading. Mirrors the daemon's Smart Profile
 * scoring: the narrowest remaining window wins; a passed reset counts as fresh; credits only
 * apply when no plan window exists.
 */
export function smartProfileUsageRemainingPercent(
    entry: ProviderUsageEntry,
    now: number = Date.now(),
): number | null {
    let remaining: number | null = null;
    for (const window of entry.windows) {
        if (!Number.isFinite(window.usedPercent)) continue;
        const resetPassed = typeof window.resetsAt === 'number' && window.resetsAt <= now;
        const used = resetPassed ? 0 : Math.max(0, Math.min(100, window.usedPercent));
        const left = 100 - used;
        remaining = remaining === null ? left : Math.min(remaining, left);
    }
    if (remaining !== null) return remaining;
    if (entry.credits?.unlimited === true || entry.credits?.hasCredits === true) return 100;
    return null;
}

export function isSmartProfileUsageEntryBlocked(
    entry: ProviderUsageEntry,
    now: number = Date.now(),
): boolean {
    if (entry.windows.length === 0
        && entry.credits
        && entry.credits.hasCredits === false
        && entry.credits.unlimited !== true) {
        return true;
    }
    for (const window of entry.windows) {
        if (!Number.isFinite(window.usedPercent) || window.usedPercent < 100) continue;
        if (typeof window.resetsAt === 'number' && window.resetsAt > now) return true;
    }
    return false;
}

/**
 * The member the App would rank first from its cached usage snapshot. Used only as a menu
 * subtitle hint until the CLI reports the concrete active member.
 */
export function mostConfidentSmartProfileMember(
    members: readonly AIBackendProfile[],
    usageEntries: readonly ProviderUsageEntry[],
    now: number = Date.now(),
): AIBackendProfile | null {
    const byProfileId = new Map<string, ProviderUsageEntry>();
    for (const entry of usageEntries) {
        if (!entry.profileId) continue;
        const existing = byProfileId.get(entry.profileId);
        if (!existing || entry.refreshedAt >= existing.refreshedAt) {
            byProfileId.set(entry.profileId, entry);
        }
    }
    let best: AIBackendProfile | null = null;
    let bestScore = -1;
    let bestRefreshed = -1;
    for (const member of members) {
        const entry = byProfileId.get(member.id);
        if (!entry || isSmartProfileUsageEntryBlocked(entry, now)) continue;
        const score = smartProfileUsageRemainingPercent(entry, now);
        if (score === null) continue;
        if (score > bestScore || (score === bestScore && entry.refreshedAt > bestRefreshed)) {
            best = member;
            bestScore = score;
            bestRefreshed = entry.refreshedAt;
        }
    }
    return best;
}
