import { describe, expect, it } from 'vitest';
import { claudeModelCodeForMetadata, claudeModelForSdk, normalizeClaudeModelForSdk } from './model';

describe('normalizeClaudeModelForSdk', () => {
    it('drops UI-only model selectors', () => {
        expect(normalizeClaudeModelForSdk('adaptiveUsage')).toBeUndefined();
        expect(normalizeClaudeModelForSdk('default')).toBeUndefined();
        expect(normalizeClaudeModelForSdk('auto')).toBeUndefined();
    });

    it('preserves concrete provider model names', () => {
        expect(normalizeClaudeModelForSdk('deepseek-v4-pro')).toBe('deepseek-v4-pro');
        expect(normalizeClaudeModelForSdk(' claude-sonnet-4-5 ')).toBe('claude-sonnet-4-5');
    });

    it('treats empty and nullish values as unset', () => {
        expect(normalizeClaudeModelForSdk(undefined)).toBeUndefined();
        expect(normalizeClaudeModelForSdk(null)).toBeUndefined();
        expect(normalizeClaudeModelForSdk('')).toBeUndefined();
        expect(normalizeClaudeModelForSdk('   ')).toBeUndefined();
    });
});

describe('claudeModelCodeForMetadata', () => {
    it('maps UI keys and resets to default', () => {
        expect(claudeModelCodeForMetadata('sonnet')).toBe('sonnet');
        expect(claudeModelCodeForMetadata('adaptiveUsage')).toBe('adaptiveUsage');
        expect(claudeModelCodeForMetadata(null)).toBe('default');
        expect(claudeModelCodeForMetadata('')).toBe('default');
        expect(claudeModelCodeForMetadata('   ')).toBe('default');
    });
});

describe('claudeModelForSdk', () => {
    it('pins default selectors so a resume cannot inherit another profile model', () => {
        expect(claudeModelForSdk('adaptiveUsage', {})).toBe('default');
        expect(claudeModelForSdk('default', { ANTHROPIC_DEFAULT_OPUS_MODEL: 'deepseek-flash[1m]' })).toBe('default');
        expect(claudeModelForSdk(null, {})).toBe('default');
    });

    it('keeps explicit models and lets a literal ANTHROPIC_MODEL win', () => {
        expect(claudeModelForSdk('opus', { ANTHROPIC_MODEL: 'foo' })).toBe('opus');
        expect(claudeModelForSdk('adaptiveUsage', { ANTHROPIC_MODEL: 'foo' })).toBeUndefined();
        expect(claudeModelForSdk('adaptiveUsage', { ANTHROPIC_MODEL: '  ' })).toBe('default');
    });
});
