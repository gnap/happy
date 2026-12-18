import { areProviderModelsCompatible } from '@slopus/happy-providers';
import { describe, expect, it } from 'vitest';

function selection(
    providerType: 'claude' | 'codex' | 'grok' | 'openai_compatible' | 'bedrock',
    modelId: string,
) {
    return { providerId: providerType, providerType, modelId };
}

describe('happy-agent provider model compatibility', () => {
    it('keeps Codex context across raw model ids when the profile has no family prefix', () => {
        expect(areProviderModelsCompatible(
            selection('codex', 'gpt-6.2-sol'),
            selection('codex', 'gpt-6.3-astra'),
        )).toBe(true);
        expect(areProviderModelsCompatible(
            selection('codex', 'vendor/sol'),
            selection('codex', 'vendor/astra'),
        )).toBe(true);
    });

    it('keeps Claude context across raw and custom Anthropic-compatible model ids', () => {
        expect(areProviderModelsCompatible(
            selection('claude', 'claude-opus-4-6'),
            selection('claude', 'claude-sonnet-4-6'),
        )).toBe(true);
        expect(areProviderModelsCompatible(
            selection('claude', 'deepseek-flash[1m]'),
            selection('claude', 'deepseek-reasoner'),
        )).toBe(true);
    });

    it('keeps Grok context across raw model ids', () => {
        expect(areProviderModelsCompatible(
            selection('grok', 'grok-4.6'),
            selection('grok', 'grok-4.5'),
        )).toBe(true);
    });

    it('still resets across different native families and for fail-closed provider types', () => {
        expect(areProviderModelsCompatible(
            selection('claude', 'claude-opus-4-6'),
            selection('codex', 'gpt-6.2-sol'),
        )).toBe(false);
        expect(areProviderModelsCompatible(
            selection('codex', 'gpt-6.2-sol'),
            selection('codex', 'anthropic/claude-opus-4-6'),
        )).toBe(false);
        expect(areProviderModelsCompatible(
            selection('openai_compatible', 'vendor/model-a'),
            selection('openai_compatible', 'vendor/model-a'),
        )).toBe(false);
        expect(areProviderModelsCompatible(
            selection('bedrock', 'vendor/model-a'),
            selection('bedrock', 'vendor/model-b'),
        )).toBe(false);
    });
});
