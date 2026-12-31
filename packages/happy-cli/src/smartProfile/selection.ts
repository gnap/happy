import type {
    SmartProfileBlockedMember,
    SmartProfileCandidate,
    SmartProfileSelectionInput,
    SmartProfileSelectionResult,
    SmartProfileUsageLike,
} from './types';

/**
 * Hard usage limits only. Unknown readings and stale windows whose reset time has passed never
 * block a member; an exhausted window with no reset timestamp is treated as unknown rather than
 * blocking forever.
 */
export function isSmartProfileUsageBlocked(
    usage: SmartProfileUsageLike | null | undefined,
    now: number = Date.now(),
): boolean {
    if (!usage) return false;
    if (usage.exhausted === true) return true;
    const windows = usage.windows ?? [];
    // Credits only decide the account when there are no plan windows (for example a pure
    // credit balance). Subscription readings can report no extra credits while their five-hour
    // and weekly windows still have plenty left; those windows are the quota that matters.
    if (windows.length === 0
        && usage.credits
        && usage.credits.hasCredits === false
        && usage.credits.unlimited !== true) {
        return true;
    }
    for (const window of windows) {
        if (!Number.isFinite(window.usedPercent) || window.usedPercent < 100) continue;
        if (typeof window.resetsAt === 'number' && window.resetsAt > now) {
            return true;
        }
    }
    return false;
}

/**
 * Remaining quota score for a member: the narrowest remaining percentage among its windows.
 * A window whose reset time has passed counts as fresh; unknown readings return null and are
 * not eligible for Smart Profile selection because there is no quota signal to switch on.
 */
export function smartProfileUsageRemaining(
    usage: SmartProfileUsageLike | null | undefined,
    now: number = Date.now(),
): number | null {
    if (!usage) return null;
    let remaining: number | null = null;
    for (const window of usage.windows ?? []) {
        if (!Number.isFinite(window.usedPercent)) continue;
        const resetPassed = typeof window.resetsAt === 'number' && window.resetsAt <= now;
        const used = resetPassed ? 0 : Math.max(0, Math.min(100, window.usedPercent));
        const left = 100 - used;
        remaining = remaining === null ? left : Math.min(remaining, left);
    }
    if (remaining !== null) return remaining;
    if (usage.credits?.unlimited === true || usage.credits?.hasCredits === true) return 100;
    return null;
}

/**
 * Select one member for this turn.
 *
 * Human submissions choose the eligible member with the most remaining quota. Members without a
 * usage reading are blocked as `usage_unknown` rather than guessed. Automatic/background turns
 * keep the current member while it remains usable and only re-rank when it is blocked.
 */
export function selectSmartProfileMember(
    input: SmartProfileSelectionInput,
): SmartProfileSelectionResult | null {
    const mode = input.mode ?? 'human';
    const now = input.now ?? Date.now();
    const candidates = new Map(input.candidates.map((candidate) => [candidate.profileId, candidate]));
    const blocked: SmartProfileBlockedMember[] = [];
    const eligible: string[] = [];

    for (const profileId of input.group.memberProfileIds) {
        const candidate = candidates.get(profileId);
        if (!candidate) {
            blocked.push({ profileId, reason: 'missing' });
            continue;
        }
        if (!candidate.available) {
            blocked.push({
                profileId,
                reason: 'unavailable',
                ...(candidate.unavailableReason ? { detail: candidate.unavailableReason } : {}),
            });
            continue;
        }
        if (candidate.supportsTier === false) {
            blocked.push({ profileId, reason: 'tier_unsupported' });
            continue;
        }
        if (isSmartProfileUsageBlocked(candidate.usage, now)) {
            blocked.push({ profileId, reason: 'usage_limit' });
            continue;
        }
        if (smartProfileUsageRemaining(candidate.usage, now) === null) {
            blocked.push({ profileId, reason: 'usage_unknown' });
            continue;
        }
        eligible.push(profileId);
    }

    if (eligible.length === 0) return null;

    if (
        mode === 'auto'
        && typeof input.currentProfileId === 'string'
        && eligible.includes(input.currentProfileId)
    ) {
        return {
            profileId: input.currentProfileId,
            reason: 'current',
            blocked: blocked.filter((member) => member.profileId !== input.currentProfileId),
        };
    }

    let selected: string | null = null;
    let selectedScore: number | null = null;
    for (const profileId of eligible) {
        const score = smartProfileUsageRemaining(candidates.get(profileId)?.usage, now);
        if (selected === null) {
            selected = profileId;
            selectedScore = score;
            continue;
        }
        const better = score !== null && (selectedScore === null || score > selectedScore);
        const tiedWithCurrent = score !== null && score === selectedScore && profileId === input.currentProfileId;
        if (better || tiedWithCurrent) {
            selected = profileId;
            selectedScore = score;
        }
    }

    if (selected === null) return null;
    return {
        profileId: selected,
        reason: selected === input.currentProfileId ? 'current' : 'usage',
        blocked: blocked.filter((member) => member.profileId !== selected),
    };
}
