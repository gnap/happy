import { describe, expect, it } from 'vitest';

import {
    areHappyHarnessRoutesCompatible,
    buildHappyHarnessProviderCatalog,
    buildSmartProfileCatalogInputs,
    classifyHappyHarnessProviderId,
    happyCredentialRevision,
    happyProfileProviderId,
    happyRouteCompatibilityIdentity,
    happySmartProfileProviderId,
    isHappyHarnessMultiProviderEnabled,
    parseHappyProfileProviderId,
    parseHappySmartProfileProviderId,
    providerModelsForRuntime,
    type HappyHarnessCatalogRuntime,
} from './providerCatalog';
import { CLAUDE_MODEL_OPTIONS, DEFAULT_MODEL_OPTION, claudeModelForEnv, grokModelOptions } from './modelTiers';

function claudeRuntime(env: NodeJS.ProcessEnv): HappyHarnessCatalogRuntime {
    return {
        kind: 'claude',
        model: claudeModelForEnv(env, 'default'),
        modelOptions: CLAUDE_MODEL_OPTIONS,
        defaultModelCode: 'default',
        defaultEffort: 'medium',
        env,
    };
}

function codexRuntime(env: NodeJS.ProcessEnv): HappyHarnessCatalogRuntime {
    return {
        kind: 'codex',
        model: 'gpt-6.2-sol',
        modelOptions: [
            { code: 'sol', name: 'Sol' },
            { code: 'astra', name: 'Astra' },
        ],
        defaultModelCode: 'sol',
        defaultEffort: 'medium',
        env,
        resolveModel: (requested: string | null | undefined) => requested === 'astra' ? 'gpt-6.3-astra' : 'gpt-6.2-sol',
    };
}

describe('provider catalog', () => {
    const claudeAEnv: NodeJS.ProcessEnv = {
        ANTHROPIC_AUTH_TOKEN: 'secret-a',
        ANTHROPIC_MODEL: 'claude-opus-4-6',
        ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-sonnet-4-6',
    };

    it('projects stable profile provider ids and secret-free entries', () => {
        const catalog = buildHappyHarnessProviderCatalog({
            activeRuntime: claudeRuntime(claudeAEnv),
            activeProfileId: 'profile-a',
            includeProfiles: true,
            capabilities: ['route-switch'],
            profiles: [
                { id: 'profile-a', name: 'Work Claude' },
                { id: 'profile-b', name: 'Personal Claude', runtime: claudeRuntime({ ANTHROPIC_AUTH_TOKEN: 'secret-b', ANTHROPIC_MODEL: 'claude-sonnet-4-6' }) },
                { id: 'profile-broken', name: 'Broken', providerKind: 'claude', unavailableReason: 'Missing credential.' },
                { id: 'profile-cursor', name: 'Cursor', providerKind: 'openai_compatible', unavailableReason: 'Profile is not available.' },
            ],
        });
        expect(catalog.byId.happy).toMatchObject({
            id: 'happy',
            name: 'Happy Agent',
            compatibility: 'claude',
            harness: 'happy',
            capabilities: ['route-switch'],
            availability: { available: true },
        });
        const active = catalog.byId[happyProfileProviderId('profile-a')];
        expect(active).toMatchObject({
            id: 'happy-profile:profile-a',
            profileId: 'profile-a',
            providerType: 'claude',
            compatibility: 'claude',
            legacyAliases: ['happy'],
            availability: { available: true },
            capabilities: ['route-switch'],
        });
        const other = catalog.byId[happyProfileProviderId('profile-b')];
        expect(other).toMatchObject({
            id: 'happy-profile:profile-b',
            profileId: 'profile-b',
            providerType: 'claude',
            compatibility: 'claude',
        });
        expect(other?.models.map((model) => model.id)).toContain('claude-sonnet-4-6');
        expect(catalog.byId[happyProfileProviderId('profile-broken')]).toMatchObject({
            compatibility: 'claude',
            availability: { available: false, reason: 'Missing credential.' },
            models: [],
        });
        expect(catalog.byId[happyProfileProviderId('profile-cursor')]).toMatchObject({
            compatibility: 'openai_compatible',
            availability: { available: false, reason: 'Profile is not available.' },
        });
        expect(JSON.stringify(catalog.entries)).not.toContain('secret-a');
        expect(JSON.stringify(catalog.entries)).not.toContain('secret-b');
    });

    it('projects Grok model labels, per-model efforts and defaults', () => {
        const runtime: HappyHarnessCatalogRuntime = {
            kind: 'grok',
            model: 'grok-4.5',
            modelOptions: grokModelOptions('grok-4.5'),
            defaultModelCode: 'grok-4.5',
            defaultEffort: 'high',
            env: { XAI_API_KEY: 'secret-grok' },
        };
        const models = providerModelsForRuntime(runtime);
        expect(models.find((model) => model.id === 'grok-4.7')).toEqual({
            id: 'grok-4.7',
            label: 'Grok 4.7',
            defaultEffort: 'medium',
            supportedEfforts: ['low', 'medium', 'high', 'xhigh'],
        });
        expect(models.find((model) => model.id === 'grok-4.5')).toEqual({
            id: 'grok-4.5',
            label: 'Grok 4.5',
            defaultEffort: 'high',
            supportedEfforts: ['low', 'medium', 'high'],
        });
        expect(models.find((model) => model.id === 'grok-composer-2.5-fast')).toEqual({
            id: 'grok-composer-2.5-fast',
            label: 'Composer 2.5',
            defaultEffort: 'off',
            supportedEfforts: ['off'],
        });
        expect(JSON.stringify(models)).not.toContain('secret-grok');
    });

    it('builds a reserved smart profile virtual provider shape', () => {
        const catalog = buildHappyHarnessProviderCatalog({
            activeRuntime: claudeRuntime(claudeAEnv),
            activeProfileId: 'profile-a',
            includeProfiles: true,
            profiles: [{ id: 'profile-a', name: 'Work Claude' }],
            smartProfiles: [{
                harness: 'claude',
                memberProfileIds: ['profile-a', 'profile-b'],
                compatibility: 'claude',
                models: [{ id: 'claude-opus-4-6', label: 'Opus', defaultEffort: 'medium', supportedEfforts: ['medium', 'high'] }],
            }],
        });
        expect(catalog.byId[happySmartProfileProviderId('claude')]).toMatchObject({
            id: 'happy-smart:claude',
            kind: 'smart_profile',
            harness: 'claude',
            compatibility: 'claude',
            memberProfileIds: ['profile-a', 'profile-b'],
            memberProviderIds: ['happy-profile:profile-a', 'happy-profile:profile-b'],
            strategy: 'priority',
            availability: { available: true },
        });
    });

    it('publishes stable Smart Profile tiers filtered by member support', () => {
        const customEnv = (token: string, primary: string, sonnet: string) => ({
            ANTHROPIC_AUTH_TOKEN: token,
            ANTHROPIC_MODEL: primary,
            ANTHROPIC_DEFAULT_SONNET_MODEL: sonnet,
        });
        const smart = buildSmartProfileCatalogInputs([
            { id: 'a', name: 'A', runtime: claudeRuntime(customEnv('secret-a', 'model-a', 'sonnet-a')) },
            { id: 'b', name: 'B', runtime: claudeRuntime(customEnv('secret-b', 'model-b', 'sonnet-b')) },
        ]);
        expect(smart).toHaveLength(1);
        expect(smart[0]).toMatchObject({
            harness: 'claude',
            memberProfileIds: ['a', 'b'],
            compatibility: 'claude',
            available: true,
        });
        expect(smart[0]!.models.map((model) => [model.id, model.label])).toEqual([
            ['default', 'Default'],
            ['sonnet', 'Sonnet'],
        ]);
        const native = buildSmartProfileCatalogInputs([
            { id: 'native-a', name: 'Native A', runtime: claudeRuntime({ ANTHROPIC_AUTH_TOKEN: 'secret-a' }) },
            { id: 'native-b', name: 'Native B', runtime: claudeRuntime({ ANTHROPIC_AUTH_TOKEN: 'secret-b' }) },
        ]);
        expect(native[0]!.models.map((model) => model.id)).toEqual(['default', 'sonnet', 'opus', 'fable']);
        const codex = buildSmartProfileCatalogInputs([
            { id: 'cx-a', name: 'CX A', runtime: codexRuntime({ OPENAI_API_KEY: 'secret-c' }) },
            { id: 'cx-b', name: 'CX B', runtime: codexRuntime({ OPENAI_API_KEY: 'secret-d' }) },
        ]);
        expect(codex[0]!.models.map((model) => model.id)).toEqual(['sol', 'astra', 'terra', 'luna']);
    });

    it('parses provider ids without guessing unknown ids', () => {
        expect(parseHappyProfileProviderId('happy-profile:abc')).toBe('abc');
        expect(parseHappyProfileProviderId('happy')).toBeNull();
        expect(parseHappySmartProfileProviderId('happy-smart:claude')).toBe('claude');
        expect(classifyHappyHarnessProviderId('happy')).toEqual({ kind: 'legacy', providerId: 'happy' });
        expect(classifyHappyHarnessProviderId('happy-profile:abc')).toEqual({
            kind: 'profile', providerId: 'happy-profile:abc', profileId: 'abc',
        });
        expect(classifyHappyHarnessProviderId('happy-smart:codex')).toEqual({
            kind: 'smart_profile', providerId: 'happy-smart:codex', harness: 'codex',
        });
        expect(classifyHappyHarnessProviderId('something-else')).toEqual({
            kind: 'unknown', providerId: 'something-else',
        });
    });

    it('decides route compatibility from the provider matrix fail-closed', () => {
        const route = (providerId: string, compatibility: 'claude' | 'codex' | 'grok' | 'openai_compatible', modelId: string) => ({
            providerId,
            compatibility,
            modelId,
        });
        expect(areHappyHarnessRoutesCompatible(
            route('happy-profile:a', 'claude', 'claude-opus-4-6'),
            route('happy-profile:b', 'claude', 'claude-sonnet-4-6'),
        )).toBe(true);
        expect(areHappyHarnessRoutesCompatible(
            route('happy-profile:a', 'claude', 'claude-opus-4-6'),
            route('happy-profile:c', 'codex', 'gpt-6.2-sol'),
        )).toBe(false);
        expect(areHappyHarnessRoutesCompatible(
            route('happy-profile:a', 'openai_compatible', 'vendor/model'),
            route('happy-profile:a', 'openai_compatible', 'vendor/model'),
        )).toBe(false);
    });

    it('keeps native route identity compatible across accounts and credentials, but resets moved compatible endpoints', () => {
        const base = { ANTHROPIC_BASE_URL: 'https://claude.example', ANTHROPIC_AUTH_TOKEN: 'secret-1', ANTHROPIC_MODEL: 'claude-opus-4-6' };
        const rotated = { ...base, ANTHROPIC_AUTH_TOKEN: 'secret-2' };
        const moved = { ...base, ANTHROPIC_BASE_URL: 'https://other.example' };
        const compatibleBase = { OPENAI_COMPATIBLE_BASE_URL: 'https://vendor.example', OPENAI_COMPATIBLE_API_KEY: 'secret-1' };
        const compatibleMoved = { ...compatibleBase, OPENAI_COMPATIBLE_BASE_URL: 'https://other.example' };
        expect(happyRouteCompatibilityIdentity('claude', rotated)).toBe(happyRouteCompatibilityIdentity('claude', base));
        expect(happyRouteCompatibilityIdentity('claude', moved)).toBe(happyRouteCompatibilityIdentity('claude', base));
        expect(happyRouteCompatibilityIdentity('codex', moved)).toBe('codex');
        expect(happyRouteCompatibilityIdentity('openai_compatible', compatibleMoved))
            .not.toBe(happyRouteCompatibilityIdentity('openai_compatible', compatibleBase));
        expect(happyCredentialRevision(rotated)).not.toBe(happyCredentialRevision(base));
        expect(happyCredentialRevision({ ...base, ANTHROPIC_MODEL: 'claude-sonnet-4-6' }))
            .toBe(happyCredentialRevision(base));
    });

    it('projects model options with stable defaults and reads the feature flag', () => {
        const models = providerModelsForRuntime(codexRuntime({}));
        expect(models).toEqual([
            { id: 'gpt-6.2-sol', label: 'Sol', defaultEffort: 'medium', supportedEfforts: expect.any(Array) },
            { id: 'gpt-6.3-astra', label: 'Astra', defaultEffort: 'medium', supportedEfforts: expect.any(Array) },
        ]);
        expect(providerModelsForRuntime({
            kind: 'openai_compatible',
            model: 'vendor/model',
            modelOptions: [DEFAULT_MODEL_OPTION],
            defaultModelCode: 'default',
            defaultEffort: 'medium',
            env: {},
            resolveModel: () => 'vendor/model',
        })[0]?.id).toBe('vendor/model');
        expect(isHappyHarnessMultiProviderEnabled({ HAPPY_HARNESS_MULTI_PROVIDER: '1' })).toBe(true);
        expect(isHappyHarnessMultiProviderEnabled({})).toBe(true);
        expect(isHappyHarnessMultiProviderEnabled({ HAPPY_HARNESS_MULTI_PROVIDER: '0' })).toBe(false);
        expect(isHappyHarnessMultiProviderEnabled({ HAPPY_HARNESS_MULTI_PROVIDER: 'off' })).toBe(false);
    });
});
