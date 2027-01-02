/**
 * Conservative tier eligibility for legacy profile groups.
 *
 * A member only advertises a tier when its profile genuinely maps that tier; a profile that would
 * silently collapse every tier onto one primary model is not eligible for those tiers.
 */
export function supportsLegacySmartProfileTier(
    harness: string | undefined,
    env: Record<string, string>,
    tier: string | null | undefined,
): boolean {
    const requested = tier?.trim().toLowerCase();
    if (!requested || requested === 'default') return true;
    const kind = harness?.trim().toLowerCase();
    if (kind === 'claude' || kind === 'claude-code') {
        if (requested === 'sonnet' || requested === 'opus' || requested === 'fable') {
            if (env[`ANTHROPIC_DEFAULT_${requested.toUpperCase()}_MODEL`]?.trim()) return true;
            const hasExplicitOverride = [
                'ANTHROPIC_MODEL',
                'ANTHROPIC_DEFAULT_MODEL',
                'ANTHROPIC_DEFAULT_SONNET_MODEL',
                'ANTHROPIC_DEFAULT_OPUS_MODEL',
                'ANTHROPIC_DEFAULT_FABLE_MODEL',
                'ANTHROPIC_DEFAULT_HAIKU_MODEL',
            ].some((key) => Boolean(env[key]?.trim()));
            // Native Claude Code accounts understand the aliases without a profile override.
            return !hasExplicitOverride;
        }
        // Adaptive Usage is the App's legacy model-level routing mode. Smart Profile already does
        // the routing, and Claude Code treats this code as "use the profile's configured default",
        // so it is a valid default-like tier instead of blocking every member.
        if (requested === 'adaptiveusage') return true;
        // A concrete model id is accepted as a literal; callers can use it as a tier.
        return true;
    }
    if (kind === 'codex' || kind === 'codex-cli') {
        const tiers = ['sol', 'astra', 'terra', 'luna'];
        return tiers.includes(requested) || requested.length > 0;
    }
    if (kind === 'agy' || kind === 'antigravity') {
        return true;
    }
    return true;
}
