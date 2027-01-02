import { describe, expect, it } from 'vitest';

import { resolveHappyHarnessRuntime, type HappyHarnessRuntimeConfig } from './harnessEnv';
import { CLAUDE_MODEL_OPTIONS, claudeModelForEnv } from './modelTiers';
import { buildHappyHarnessDaemonConfig, emptyHappyHarnessDaemonConfig, HappyHarnessConfigPatchStore } from './daemonConfig';

function deepSeekRuntime(env: NodeJS.ProcessEnv): HappyHarnessRuntimeConfig {
    return {
        kind: 'claude',
        provider: {} as HappyHarnessRuntimeConfig['provider'],
        model: 'deepseek-flash',
        modelName: 'deepseek-flash',
        models: [{
            providerId: 'happy',
            id: 'deepseek-flash',
            name: 'deepseek-flash',
            effortLevels: ['low', 'medium', 'high'],
            defaultEffort: 'medium',
        }],
        modelOptions: CLAUDE_MODEL_OPTIONS,
        defaultModelCode: 'default',
        env,
        defaultEffort: 'medium',
        resolveModel: (requested) => claudeModelForEnv(env, requested).replace(/\[1m\]$/, ''),
        contextModelFor: (requested) => claudeModelForEnv(env, requested),
    };
}

describe('Happy Harness daemon config', () => {
    it('publishes the active runtime models with their context and auto-compact windows', () => {
        const env: NodeJS.ProcessEnv = {
            ANTHROPIC_MODEL: 'deepseek-flash[1m]',
            ANTHROPIC_DEFAULT_OPUS_MODEL: 'deepseek-opus[1m]',
            ANTHROPIC_DEFAULT_SONNET_MODEL: 'deepseek-flash[1m]',
            CLAUDE_CODE_AUTO_COMPACT_WINDOW: '900000',
        };
        const { config } = buildHappyHarnessDaemonConfig(deepSeekRuntime(env));
        expect(config.defaults).toEqual({
            effort: 'medium',
            modelId: 'deepseek-flash',
            permissionMode: 'auto',
            providerId: 'happy',
        });
        expect(Object.keys(config.models).sort()).toEqual(['deepseek-flash', 'deepseek-opus']);
        expect(config.models['deepseek-flash']).toEqual({
            autoCompactWindow: 900_000,
            contextWindow: 1_000_000,
            defaultEffort: 'medium',
            efforts: ['low', 'medium', 'high'],
            name: 'deepseek-flash[1m]',
            serviceTiers: [],
            serviceTierOptions: [{ id: null, label: 'Regular' }],
        });
        expect(config.models['deepseek-opus']).toMatchObject({
            autoCompactWindow: 900_000,
            contextWindow: 1_000_000,
            name: 'deepseek-opus[1m]',
        });
        expect(config.providers.happy).toMatchObject({
            enabled: true,
            name: 'Happy Agent',
            type: 'claude',
            models: [
                { enabled: true, id: 'deepseek-flash', name: 'deepseek-flash[1m]', defaultEffort: 'medium' },
                { enabled: true, id: 'deepseek-opus', name: 'deepseek-opus[1m]', defaultEffort: 'medium' },
            ],
        });
    });

    it('publishes Grok model labels, context windows and per-model efforts', async () => {
        const runtime = await resolveHappyHarnessRuntime({
            XAI_API_KEY: 'secret-key',
            GROK_MODEL: 'grok-4.6',
        });
        const { config } = buildHappyHarnessDaemonConfig(runtime);
        expect(config.models['grok-4.6']).toEqual({
            autoCompactWindow: 375_000,
            contextWindow: 500_000,
            defaultEffort: 'medium',
            efforts: ['low', 'medium', 'high', 'xhigh'],
            name: 'Grok 4.6',
            serviceTiers: [],
            serviceTierOptions: [{ id: null, label: 'Regular' }],
        });
        expect(config.models['grok-composer-2.5-fast']).toMatchObject({
            contextWindow: 200_000,
            efforts: ['off'],
            defaultEffort: 'off',
            name: 'Composer 2.5',
        });
        expect(config.providers.happy?.models.find((model) => model.id === 'grok-4.6')).toMatchObject({
            name: 'Grok 4.6',
            efforts: ['low', 'medium', 'high', 'xhigh'],
            defaultEffort: 'medium',
        });
        expect(JSON.stringify(config)).not.toContain('secret-key');
    });

    it('falls back to 200k context and 75% auto-compaction when no larger window is declared', () => {
        const env: NodeJS.ProcessEnv = { ANTHROPIC_MODEL: 'claude-custom' };
        const { config } = buildHappyHarnessDaemonConfig(deepSeekRuntime(env));
        expect(config.models['claude-custom']).toMatchObject({
            autoCompactWindow: 150_000,
            contextWindow: 200_000,
        });
    });

    it('serves a valid disabled provider before any Happy Harness runtime is live', () => {
        const { config } = emptyHappyHarnessDaemonConfig();
        expect(config.defaults).toMatchObject({ providerId: 'happy', modelId: '', permissionMode: 'auto' });
        expect(config.models).toEqual({});
        expect(config.providers.happy).toMatchObject({ enabled: false, models: [], type: 'happy' });
        expect(config.features.workspaces).toBe(true);
        expect(config.settings.toolResultRetentionDays).toBe(30);
    });
});


describe('Happy Harness config patch store', () => {
    it('applies mutable groups, preserves them across runtime rebuilds, and refuses unsupported fields', () => {
        let env: NodeJS.ProcessEnv = {
            ANTHROPIC_MODEL: 'deepseek-flash[1m]',
            ANTHROPIC_DEFAULT_OPUS_MODEL: 'deepseek-opus[1m]',
            ANTHROPIC_DEFAULT_SONNET_MODEL: 'deepseek-flash[1m]',
            CLAUDE_CODE_AUTO_COMPACT_WINDOW: '900000',
        };
        const store = new HappyHarnessConfigPatchStore(() => buildHappyHarnessDaemonConfig(deepSeekRuntime(env)));
        const patched = store.patch({
            defaults: { modelId: 'deepseek-flash', permissionMode: 'workspace_write' },
            features: { workflows: true },
            network: { allowedDomains: ['example.com'], allowedPorts: [443], allowLocalBinding: false },
            node: { name: 'Harness Box' },
            permissions: { protectedPaths: ['secrets/'] },
            providers: { happy: { enabled: false } },
            settings: { showReasoning: false, toolResultRetentionDays: 14 },
            theme: { accent: '#123456', primary: '#654321' },
            workspace: { sync: ['.env'], keepWorktreesOnArchive: true },
            mutationId: 'm1',
        });
        expect(patched.ok).toBe(true);
        if (!patched.ok) return;
        expect(patched.config.defaults).toMatchObject({
            modelId: 'deepseek-flash',
            permissionMode: 'workspace_write',
        });
        expect(patched.config.features.workflows).toBe(true);
        expect(patched.config.network.allowedDomains).toEqual(['example.com']);
        expect(patched.config.node).toEqual({ avatar: null, name: 'Harness Box' });
        expect(patched.config.permissions.protectedPaths).toEqual(['secrets/']);
        expect(patched.config.providers.happy.enabled).toBe(false);
        expect(patched.config.settings).toMatchObject({ showReasoning: false, toolResultRetentionDays: 14 });
        expect(patched.config.theme).toMatchObject({ accent: '#123456', primary: '#654321' });
        expect(patched.config.workspace.sync).toEqual(['.env']);
        expect(store.current().config).toMatchObject({
            node: { name: 'Harness Box', avatar: null },
            providers: { happy: { enabled: false } },
            settings: { showReasoning: false },
        });

        // A profile switch rebuilds models from the new runtime; runtime overrides remain.
        env = { ...env, ANTHROPIC_DEFAULT_OPUS_MODEL: 'deepseek-next[1m]' };
        expect(store.current().config.models['deepseek-next']).toBeDefined();
        expect(store.current().config.settings.showReasoning).toBe(false);
        expect(store.current().config.node?.name).toBe('Harness Box');

        expect(store.patch({ voice: { systemPrompt: 'x' } })).toMatchObject({
            ok: false,
            reason: 'conflict',
        });
        expect(store.patch({ defaults: { modelId: 'missing-model' } })).toMatchObject({
            ok: false,
            reason: 'invalid',
        });
        expect(store.patch({ settings: { showReasoning: 'no' } })).toMatchObject({
            ok: false,
            reason: 'invalid',
        });
        expect(store.patch({ unknownGroup: {} })).toMatchObject({ ok: false, reason: 'invalid' });
    });
});

describe('Happy Harness daemon config provider catalog', () => {
    it('publishes profile provider entries only when the projection enables them', () => {
        const env: NodeJS.ProcessEnv = {
            ANTHROPIC_MODEL: 'deepseek-flash[1m]',
            ANTHROPIC_AUTH_TOKEN: 'secret-token',
        };
        const runtime = deepSeekRuntime(env);
        const legacy = buildHappyHarnessDaemonConfig(runtime);
        expect(Object.keys(legacy.config.providers)).toEqual(['happy']);
        expect(legacy.config.capabilities).toEqual([]);

        const projected = buildHappyHarnessDaemonConfig(runtime, {
            includeProfiles: true,
            activeProfileId: 'profile-a',
            capabilities: ['route-switch'],
            profiles: [
                { id: 'profile-a', name: 'Work' },
                { id: 'profile-b', name: 'Broken Claude', providerKind: 'claude', unavailableReason: 'Missing credential.' },
            ],
        });
        expect(projected.config.capabilities).toEqual(['route-switch']);
        expect(Object.keys(projected.config.providers).sort()).toEqual([
            'happy',
            'happy-profile:profile-a',
            'happy-profile:profile-b',
        ]);
        expect(projected.config.providers['happy-profile:profile-a']).toMatchObject({
            enabled: true,
            name: 'Work',
            type: 'claude',
            compatibility: 'claude',
            profileId: 'profile-a',
            kind: 'profile',
            legacyAliases: ['happy'],
            availability: { available: true },
            capabilities: ['route-switch'],
        });
        expect(projected.config.providers['happy-profile:profile-b']).toMatchObject({
            enabled: false,
            availability: { available: false, reason: 'Missing credential.' },
            models: [],
        });
        expect(JSON.stringify(projected)).not.toContain('secret-token');
    });
});
