/**
 * Smart Profile control-plane types shared by the daemon resolver and legacy runner adapters.
 *
 * A group is a virtual provider over profiles of the same harness. The session picks a group and
 * a model tier; the daemon decides which member account should run the next turn.
 */

export type SmartProfileStrategy = 'priority';

export type SmartProfileSelectionMode = 'human' | 'auto';

export interface SmartProfileGroup {
    id: string;
    name: string;
    /** Legacy harness family this group belongs to: claude, codex, agy, ... */
    harness?: string;
    /** Priority order. */
    memberProfileIds: string[];
    strategy?: SmartProfileStrategy;
    enabled?: boolean;
}

export interface SmartProfileUsageWindowLike {
    usedPercent: number;
    resetsAt?: number | null;
}

export interface SmartProfileUsageLike {
    windows?: readonly SmartProfileUsageWindowLike[];
    credits?: {
        hasCredits?: boolean;
        unlimited?: boolean;
    } | null;
    exhausted?: boolean;
}

export interface SmartProfileCandidate {
    profileId: string;
    /** Profile resolves and its runtime/auth are usable on this machine. */
    available: boolean;
    unavailableReason?: string;
    /** False when the profile cannot genuinely serve the requested model tier. */
    supportsTier?: boolean;
    usage?: SmartProfileUsageLike | null;
}

export interface SmartProfileBlockedMember {
    profileId: string;
    reason:
        | 'missing'
        | 'unavailable'
        | 'tier_unsupported'
        | 'usage_limit'
        | 'usage_unknown'
        | 'signin_missing';
    detail?: string;
}

export interface SmartProfileSelectionResult {
    profileId: string;
    /** Why this member was chosen. */
    reason: 'current' | 'usage';
    /** Members considered and why they were skipped (selected member excluded). */
    blocked: SmartProfileBlockedMember[];
}

export interface SmartProfileSelectionInput {
    group: Pick<SmartProfileGroup, 'id' | 'memberProfileIds' | 'strategy' | 'enabled'>;
    candidates: readonly SmartProfileCandidate[];
    currentProfileId?: string | null;
    mode?: SmartProfileSelectionMode;
    now?: number;
}
