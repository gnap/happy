import { describe, expect, it } from 'vitest';

import type { HappyHarnessRuntimeConfig } from './harnessEnv';
import { CLAUDE_MODEL_OPTIONS, claudeModelForEnv } from './modelTiers';
import { buildHappyHarnessDaemonConfig, emptyHappyHarnessDaemonConfig } from './daemonConfig';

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
