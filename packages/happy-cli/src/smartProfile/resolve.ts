import type {
    SmartProfileBlockedMember,
    SmartProfileCandidate,
    SmartProfileGroup,
    SmartProfileSelectionResult,
    SmartProfileUsageLike,
} from './types';
import { isSmartProfileUsageBlocked, selectSmartProfileMember, smartProfileUsageRemaining } from './selection';
import { supportsLegacySmartProfileTier } from './tiers';


export const SMART_PROFILE_ID_PREFIX = 'happy-smart:';

export function builtInSmartProfileGroupId(harness: string): string {
    return `${SMART_PROFILE_ID_PREFIX}${normalizeSmartProfileHarness(harness) ?? harness}`;
}

/**
 * Resolve the group a caller names. Smart Profile is built in per supported harness: its members
 * are every vault profile for that harness. Explicit groups remain readable for older callers.
 */
export function resolveSmartProfileGroupForRequest(input: {
    groupId: string;
    harness: string;
    profiles: readonly SmartProfileVaultProfile[];
    explicitGroups?: readonly SmartProfileGroup[];
}): SmartProfileGroup | null {
    const id = input.groupId.trim();
    const requestedHarness = normalizeSmartProfileHarness(input.harness);
    if (id.startsWith(SMART_PROFILE_ID_PREFIX)) {
        const groupHarness = normalizeSmartProfileHarness(id.slice(SMART_PROFILE_ID_PREFIX.length));
        if (!groupHarness || (requestedHarness && groupHarness !== requestedHarness)) return null;
        return {
            id,
            name: 'Smart Profile',
            harness: groupHarness,
            memberProfileIds: input.profiles.map((profile) => profile.id),
            strategy: 'priority',
            enabled: true,
        };
    }
    return input.explicitGroups?.find((group) => group.id === id) ?? null;
}

export interface SmartProfileVaultProfile {
    id: string;
    environmentVariables?: Record<string, string>;
    proxyRoute?: string;
    proxyViaRelay?: boolean;
    compatibility?: Record<string, boolean>;
}

export type SmartProfileResolutionFailure = {
    ok: false;
    error: string;
    blocked?: SmartProfileBlockedMember[];
};

export type SmartProfileResolutionSuccess<TProfile extends SmartProfileVaultProfile = SmartProfileVaultProfile> = {
    ok: true;
    group: SmartProfileGroup;
    harness: string;
    tier: string | null;
    selection: SmartProfileSelectionResult;
    profile: TProfile;
    environmentVariables: Record<string, string>;
};

export type SmartProfileResolution<TProfile extends SmartProfileVaultProfile = SmartProfileVaultProfile> =
    | SmartProfileResolutionSuccess<TProfile>
    | SmartProfileResolutionFailure;

/** Canonical harness key used to match a Smart Profile group with its runner. */
export function normalizeSmartProfileHarness(value: string | null | undefined): string | undefined {
    const normalized = value?.trim().toLowerCase();
    if (!normalized) return undefined;
    if (normalized === 'antigravity') return 'agy';
    if (normalized === 'claude-code') return 'claude';
    if (normalized === 'codex-cli') return 'codex';
    return normalized;
}

/**
 * Resolve a legacy Smart Profile group from the daemon vault.
 *
 * Selection is pure: callers supply already-expanded profile environments and cached usage.
 * The selected profile is returned with its raw vault environment; the caller decides whether
 * to expand it for the runner or expose the raw map.
 */
export function resolveSmartProfileFromVault<TProfile extends SmartProfileVaultProfile>(input: {
    group: SmartProfileGroup;
    lookupProfile: (profileId: string) => TProfile | null;
    expandEnvironment: (profile: TProfile) => Record<string, string>;
    usageFor: (profileId: string) => SmartProfileUsageLike | null;
    harness: string;
    tier?: string | null;
    currentProfileId?: string | null;
    mode?: 'human' | 'auto';
    now?: number;
}): SmartProfileResolution<TProfile> {
    const requestedHarness = normalizeSmartProfileHarness(input.harness);
    if (!requestedHarness) {
        return { ok: false, error: 'smart profile harness is required' };
    }
    if (input.group.enabled === false) {
        return { ok: false, error: 'smart profile group is disabled' };
    }
    const groupHarness = normalizeSmartProfileHarness(input.group.harness);
    if (groupHarness && groupHarness !== requestedHarness) {
        return { ok: false, error: 'smart profile group harness mismatch' };
    }

    const rawMemberProfileIds = Array.isArray(input.group.memberProfileIds) ? input.group.memberProfileIds : [];
    const memberProfileIds = Array.from(new Set(rawMemberProfileIds.filter((id) => typeof id === 'string' && id.trim())));
    if (memberProfileIds.length === 0) {
        return { ok: false, error: 'smart profile group has no members', blocked: [] };
    }

    const tier = typeof input.tier === 'string' && input.tier.trim() ? input.tier.trim() : null;
    const candidates: SmartProfileCandidate[] = memberProfileIds.map((profileId) => {
        const profile = input.lookupProfile(profileId);
        if (!profile) {
            return { profileId, available: false, unavailableReason: 'profile not found' };
        }
        const env = input.expandEnvironment(profile);
        const compatible = isSmartProfileCompatibleWithHarness(profile, requestedHarness);
        const usage = input.usageFor(profileId);
        return {
            profileId,
            available: compatible,
            ...(compatible ? {} : { unavailableReason: `profile is not compatible with ${requestedHarness}` }),
            supportsTier: supportsLegacySmartProfileTier(requestedHarness, env, tier),
            usage,
        };
    });

    const selection = selectSmartProfileMember({
        group: {
            ...input.group,
            memberProfileIds,
        },
        candidates,
        currentProfileId: input.currentProfileId ?? null,
        mode: input.mode ?? 'human',
        now: input.now,
    });
    if (!selection) {
        const blocked = candidates.flatMap((candidate): SmartProfileBlockedMember[] => {
            if (!candidate.available) {
                return [{
                    profileId: candidate.profileId,
                    reason: candidate.unavailableReason === 'profile not found' ? 'missing' : 'unavailable',
                    ...(candidate.unavailableReason ? { detail: candidate.unavailableReason } : {}),
                }];
            }
            if (candidate.supportsTier === false) {
                return [{ profileId: candidate.profileId, reason: 'tier_unsupported' }];
            }
            if (isSmartProfileUsageBlocked(candidate.usage, input.now)) {
                return [{ profileId: candidate.profileId, reason: 'usage_limit' }];
            }
            if (smartProfileUsageRemaining(candidate.usage, input.now) === null) {
                return [{ profileId: candidate.profileId, reason: 'usage_unknown' }];
            }
            return [];
        });
        return {
            ok: false,
            error: `smart profile group ${input.group.id} has no available member${tier ? ` for tier ${tier}` : ''}`,
            blocked,
        };
    }

    const selected = input.lookupProfile(selection.profileId);
    if (!selected) {
        return { ok: false, error: 'selected smart profile member is not available', blocked: selection.blocked };
    }
    return {
        ok: true,
        group: input.group,
        harness: requestedHarness,
        tier,
        selection,
        profile: selected,
        environmentVariables: input.expandEnvironment(selected),
    };
}

export function isSmartProfileCompatibleWithHarness(profile: SmartProfileVaultProfile, harness: string): boolean {
    const compatibility = profile.compatibility;
    if (!compatibility || typeof compatibility !== 'object') return true;
    const keys = harness === 'claude'
        ? ['claude']
        : harness === 'codex'
            ? ['codex']
            : harness === 'agy'
                ? ['agy', 'gemini']
                : [harness];
    for (const key of keys) {
        if (typeof compatibility[key] === 'boolean') {
            return compatibility[key] === true;
        }
    }
    // Older profiles may not carry the field; keep them eligible and let the runner report auth.
    return true;
}
