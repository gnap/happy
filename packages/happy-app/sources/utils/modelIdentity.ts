/**
 * Model names compared the way the UI reasons about them.
 *
 * A launch target can be an alias (`sonnet`), carry a provider prefix, a dated suffix, or the
 * optional `[1m]` tag from the provider's reported name. Those spellings describe the same
 * model; anything else — a real version switch such as Opus 5.5 to Opus 4.8 — does not.
 */
export function modelBaseName(name: string): string {
    let normalized = name.trim().toLowerCase().replace(/\[[^\]]*\]$/, '');
    const slash = normalized.lastIndexOf('/');
    if (slash >= 0) {
        normalized = normalized.slice(slash + 1);
    }
    return normalized.replace(/-\d{8}$/, '');
}

const MODEL_TIER_ALIASES = new Set([
    'default', 'adaptiveusage', 'sonnet', 'opus', 'haiku', 'fable',
    'sol', 'astra', 'terra', 'luna',
]);

/**
 * A launch target that names a profile tier rather than a provider model. The configured tier
 * resolves through the profile's environment to whatever concrete model that profile serves
 * (an operator may map `opus` to a non-Anthropic endpoint), so a difference from the reported
 * model is an alias, not a downgrade.
 */
export function isModelTierAlias(name: string): boolean {
    return MODEL_TIER_ALIASES.has(name.trim().toLowerCase());
}

export function sameModelName(a: string, b: string): boolean {
    const left = modelBaseName(a);
    const right = modelBaseName(b);
    if (left.length === 0 || right.length === 0) {
        return true;
    }
    if (left === right) {
        return true;
    }
    for (const family of ['sonnet', 'opus', 'haiku', 'fable']) {
        if ((left === family && right.includes(family)) || (right === family && left.includes(family))) {
            return true;
        }
    }
    return false;
}
