import { describe, expect, it } from 'vitest';
import { supportsLegacySmartProfileTier } from './tiers';

describe('supportsLegacySmartProfileTier', () => {
    it('allows Claude tiers that a profile maps or that native Claude aliases can resolve', () => {
        expect(supportsLegacySmartProfileTier('claude', { ANTHROPIC_DEFAULT_OPUS_MODEL: 'claude-opus' }, 'opus')).toBe(true);
        expect(supportsLegacySmartProfileTier('claude', {}, 'opus')).toBe(true);
        expect(supportsLegacySmartProfileTier('claude', { ANTHROPIC_MODEL: 'deepseek-reasoner' }, 'opus')).toBe(false);
        expect(supportsLegacySmartProfileTier('claude', { ANTHROPIC_MODEL: 'deepseek-reasoner' }, 'default')).toBe(true);
        expect(supportsLegacySmartProfileTier('claude', { ANTHROPIC_MODEL: 'deepseek-reasoner' }, 'adaptiveUsage')).toBe(true);
    });
});
