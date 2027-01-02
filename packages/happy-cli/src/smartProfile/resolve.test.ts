import { describe, expect, it } from 'vitest';
import {
    builtInSmartProfileGroupId,
    normalizeSmartProfileHarness,
    resolveSmartProfileFromVault,
    resolveSmartProfileGroupForRequest,
    SMART_PROFILE_ID_PREFIX,
    type SmartProfileVaultProfile,
} from './resolve';

function resolve(overrides: Partial<Parameters<typeof resolveSmartProfileFromVault>[0]> = {}) {
    const profiles = new Map<string, SmartProfileVaultProfile>([
        ['a', {
            id: 'a',
            environmentVariables: { ANTHROPIC_AUTH_TOKEN: 'a' },
        }],
        ['b', {
            id: 'b',
            environmentVariables: { ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus', ANTHROPIC_AUTH_TOKEN: 'b' },
        }],
    ]);
    return resolveSmartProfileFromVault({
        group: { id: 'g1', name: 'Claude subscription', harness: 'claude', memberProfileIds: ['a', 'b'] },
        lookupProfile: (id): SmartProfileVaultProfile | null => profiles.get(id) ?? null,
        expandEnvironment: (profile) => ({ ...(profile.environmentVariables ?? {}) }),
        usageFor: () => ({ windows: [{ usedPercent: 10 }] }),
        harness: 'claude',
        ...overrides,
    });
}

describe('normalizeSmartProfileHarness', () => {
    it('normalizes legacy harness aliases', () => {
        expect(normalizeSmartProfileHarness('Claude-Code')).toBe('claude');
        expect(normalizeSmartProfileHarness('codex-cli')).toBe('codex');
        expect(normalizeSmartProfileHarness('antigravity')).toBe('agy');
        expect(normalizeSmartProfileHarness('  ')).toBeUndefined();
    });
});

describe('resolveSmartProfileFromVault', () => {
    it('selects the first eligible profile when usage is unknown', () => {
        const result = resolve();
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.profile.id).toBe('a');
        expect(result.environmentVariables).toEqual({ ANTHROPIC_AUTH_TOKEN: 'a' });
    });

    it('skips a hard-blocked profile and reports the blocker', () => {
        const result = resolve({
            now: 1_000,
            usageFor: (profileId) => profileId === 'a'
                ? { windows: [{ usedPercent: 100, resetsAt: 2_000 }] }
                : { windows: [{ usedPercent: 50 }] },
        });
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.profile.id).toBe('b');
        expect(result.selection.blocked).toContainEqual({
            profileId: 'a',
            reason: 'usage_limit',
            detail: undefined,
        });
    });

    it('skips a member that cannot genuinely serve the requested tier', () => {
        const result = resolve({
            tier: 'opus',
            lookupProfile: (id): SmartProfileVaultProfile | null => id === 'a'
                ? { id: 'a', environmentVariables: { ANTHROPIC_MODEL: 'deepseek-reasoner' } }
                : id === 'b'
                    ? { id: 'b', environmentVariables: { ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus' } }
                    : null,
        });
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.profile.id).toBe('b');
        expect(result.selection.blocked).toContainEqual({
            profileId: 'a',
            reason: 'tier_unsupported',
            detail: undefined,
        });
    });

    it('normalizes group harness aliases and rejects a mismatched group', () => {
        const normalized = resolve({
            group: { id: 'g1', name: 'g1', harness: 'claude-code', memberProfileIds: ['a'] },
            harness: 'claude',
        });
        expect(normalized.ok).toBe(true);

        const mismatch = resolve({
            group: { id: 'g2', name: 'g2', harness: 'codex', memberProfileIds: ['a'] },
            harness: 'claude',
        });
        expect(mismatch).toMatchObject({ ok: false, error: 'smart profile group harness mismatch' });
    });

    it('treats an incompatible member as unavailable', () => {
        const result = resolve({
            usageFor: () => ({ windows: [{ usedPercent: 10 }] }),
            lookupProfile: (id): SmartProfileVaultProfile | null => id === 'a'
                ? { id: 'a', compatibility: { claude: false }, environmentVariables: {} }
                : id === 'b'
                    ? { id: 'b', compatibility: { claude: true }, environmentVariables: { ANTHROPIC_AUTH_TOKEN: 'b' } }
                    : null,
        });
        expect(result.ok).toBe(true);
        if (!result.ok) return;
        expect(result.profile.id).toBe('b');
    });

    it('reports every blocked member when no candidate is usable', () => {
        const result = resolve({
            group: { id: 'g1', name: 'g1', harness: 'claude', memberProfileIds: ['a', 'b', 'missing'] },
            now: 1_000,
            usageFor: () => ({ exhausted: true }),
            lookupProfile: (id): SmartProfileVaultProfile | null => id === 'a' || id === 'b' ? { id, environmentVariables: {} } : null,
        });
        expect(result.ok).toBe(false);
        if (result.ok) return;
        expect(result.blocked?.map((member) => `${member.profileId}:${member.reason}`)).toEqual([
            'a:usage_limit',
            'b:usage_limit',
            'missing:missing',
        ]);
    });

    it('rejects disabled or empty groups', () => {
        expect(resolve({ group: { id: 'g', name: 'g', memberProfileIds: ['a'], enabled: false } }))
            .toMatchObject({ ok: false, error: 'smart profile group is disabled' });
        expect(resolve({ group: { id: 'g', name: 'g', memberProfileIds: [] } }))
            .toMatchObject({ ok: false, error: 'smart profile group has no members' });
    });
});

describe('built-in Smart Profile groups', () => {
    const profiles: SmartProfileVaultProfile[] = [
        { id: 'claude-a', compatibility: { claude: true, codex: false } },
        { id: 'claude-b', compatibility: { claude: true } },
        { id: 'codex-a', compatibility: { codex: true } },
    ];

    it('builds a group from every vault profile for the harness', () => {
        const group = resolveSmartProfileGroupForRequest({
            groupId: builtInSmartProfileGroupId('claude'),
            harness: 'claude',
            profiles,
        });
        expect(group).toMatchObject({
            id: `${SMART_PROFILE_ID_PREFIX}claude`,
            harness: 'claude',
            memberProfileIds: ['claude-a', 'claude-b', 'codex-a'],
        });
    });

    it('rejects a built-in id for a different harness', () => {
        expect(resolveSmartProfileGroupForRequest({
            groupId: builtInSmartProfileGroupId('codex'),
            harness: 'claude',
            profiles,
        })).toBeNull();
    });

    it('still resolves legacy explicit groups', () => {
        const explicit = {
            id: 'smart-claude-live',
            name: 'live',
            harness: 'claude' as const,
            memberProfileIds: ['claude-a'],
        };
        expect(resolveSmartProfileGroupForRequest({
            groupId: explicit.id,
            harness: 'claude',
            profiles,
            explicitGroups: [explicit],
        })).toBe(explicit);
    });
});
