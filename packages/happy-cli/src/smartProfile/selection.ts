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
    if (usage.credits && usage.credits.hasCredits === false && usage.credits.unlimited !== true) {
        return true;
    }
    for (const window of usage.windows ?? []) {
        if (!Number.isFinite(window.usedPercent) || window.usedPercent < 100) continue;
        if (typeof window.resetsAt === 'number' && window.resetsAt > now) {
            return true;
        }
    }
    return false;
}

/**
 * Select one member for this turn.
 *
 * - Human submissions scan priority order from the top (skipping hard-blocked members), so a
 *   member whose window reset can become preferred again.
 * - Automatic/background turns keep the current member while it remains usable and only fall back
 *   to priority order when it does not.
 */
export function selectSmartProfileMember(
    input: SmartProfileSelectionInput,
): SmartProfileSelectionResult | null {
    const mode = input.mode ?? 'human';
    const now = input.now ?? Date.now();
    const candidates = new Map(input.candidates.map((candidate) => [candidate.profileId, candidate]));
    const blocked: SmartProfileBlockedMember[] = [];

    const isEligible = (profileId: string): boolean => {
        const candidate = candidates.get(profileId);
        if (!candidate || !candidate.available) return false;
        if (candidate.supportsTier === false) return false;
        return !isSmartProfileUsageBlocked(candidate.usage, now);
    };

    // Automatic turns prefer staying on the current member to avoid churn and provider session
    // recreation. A hard-blocked current member still falls through to priority order.
    if (
        mode === 'auto'
        && typeof input.currentProfileId === 'string'
        && input.group.memberProfileIds.includes(input.currentProfileId)
        && isEligible(input.currentProfileId)
    ) {
        // Record the members we skipped before the current one for diagnostics.
        for (const profileId of input.group.memberProfileIds) {
            if (profileId === input.currentProfileId) break;
            const candidate = candidates.get(profileId);
            if (!candidate) {
                blocked.push({ profileId, reason: 'missing' });
            } else if (!candidate.available) {
                blocked.push({ profileId, reason: 'unavailable', detail: candidate.unavailableReason });
            } else if (candidate.supportsTier === false) {
                blocked.push({ profileId, reason: 'tier_unsupported' });
            } else if (isSmartProfileUsageBlocked(candidate.usage, now)) {
                blocked.push({ profileId, reason: 'usage_limit' });
            }
        }
        return { profileId: input.currentProfileId, reason: 'current', blocked };
    }

    for (const profileId of input.group.memberProfileIds) {
        const candidate = candidates.get(profileId);
        if (!candidate) {
            blocked.push({ profileId, reason: 'missing' });
            continue;
        }
        if (!candidate.available) {
            blocked.push({ profileId, reason: 'unavailable', detail: candidate.unavailableReason });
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
        return {
            profileId,
            reason: profileId === input.currentProfileId ? 'current' : 'priority',
            blocked,
        };
    }

    return null;
}
