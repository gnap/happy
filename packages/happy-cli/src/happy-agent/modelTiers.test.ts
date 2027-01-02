import { describe, expect, it } from 'vitest';

import {
    CLAUDE_MODEL_OPTIONS,
    claudeModelForEnv,
    codexDefaultModelCode,
    codexModelForEnv,
    codexModelOptionsForApp,
    grokModelDefinition,
    grokModelOptions,
    resolveHappyHarnessModel,
    selectHappyModelCode,
} from './modelTiers';

describe('Happy Harness model tiers', () => {
    it('maps Claude tiers to the profile environment', () => {
        const env: NodeJS.ProcessEnv = {
            ANTHROPIC_MODEL: 'deepseek-reasoner',
            ANTHROPIC_DEFAULT_OPUS_MODEL: 'deepseek-opus',
            ANTHROPIC_DEFAULT_SONNET_MODEL: 'deepseek-sonnet',
            ANTHROPIC_DEFAULT_FABLE_MODEL: 'deepseek-fable',
        };
        expect(claudeModelForEnv(env, 'default')).toBe('deepseek-reasoner');
        expect(claudeModelForEnv(env, 'adaptiveUsage')).toBe('deepseek-reasoner');
        expect(claudeModelForEnv(env, 'sonnet')).toBe('deepseek-sonnet');
        expect(claudeModelForEnv(env, 'opus')).toBe('deepseek-opus');
        expect(claudeModelForEnv(env, 'fable')).toBe('deepseek-fable');
        expect(claudeModelForEnv({ ANTHROPIC_MODEL: 'only-primary' }, 'opus')).toBe('only-primary');
    });

    it('passes native Claude tier aliases through when the profile has no model override', () => {
        const env: NodeJS.ProcessEnv = {
            CLAUDE_CODE_OAUTH_TOKEN: 'oauth-token',
            HAPPY_PROXY_ROUTE: 'Luo Yang Anthropic',
        };
        expect(claudeModelForEnv(env, 'default')).toBe('anthropic/sonnet-5');
        expect(claudeModelForEnv(env, 'opus')).toBe('opus');
        expect(claudeModelForEnv(env, 'sonnet')).toBe('sonnet');
        expect(claudeModelForEnv(env, 'fable')).toBe('fable');
        const runtime = {
            kind: 'claude' as const,
            env,
            model: 'anthropic/sonnet-5',
            modelOptions: CLAUDE_MODEL_OPTIONS,
            defaultModelCode: 'default',
        };
        expect(resolveHappyHarnessModel(runtime, 'opus')).toBe('opus');
        expect(selectHappyModelCode(runtime, 'opus', 'default')).toBe('opus');
    });

    it('keeps profile overrides authoritative even when a tier has no explicit mapping', () => {
        const env: NodeJS.ProcessEnv = {
            ANTHROPIC_BASE_URL: 'https://gateway.example/anthropic',
            ANTHROPIC_AUTH_TOKEN: 'token',
            ANTHROPIC_DEFAULT_SONNET_MODEL: 'gateway-sonnet',
            ANTHROPIC_DEFAULT_OPUS_MODEL: 'gateway-opus',
        };
        expect(claudeModelForEnv(env, 'opus')).toBe('gateway-opus');
        expect(claudeModelForEnv(env, 'fable')).toBe('gateway-sonnet');
        expect(claudeModelForEnv({ ANTHROPIC_MODEL: 'gateway-primary' }, 'opus')).toBe('gateway-primary');
    });

    it('resolves an ANTHROPIC_MODEL tier alias through the profile default model', () => {
        const env: NodeJS.ProcessEnv = {
            ANTHROPIC_MODEL: 'opus',
            ANTHROPIC_DEFAULT_OPUS_MODEL: 'glm-5.3-mb[1m]',
            ANTHROPIC_DEFAULT_SONNET_MODEL: 'glm-5.3-mb[1m]',
        };
        expect(claudeModelForEnv(env, 'default')).toBe('glm-5.3-mb[1m]');
        expect(claudeModelForEnv(env, 'opus')).toBe('glm-5.3-mb[1m]');
        expect(claudeModelForEnv(env, 'sonnet')).toBe('glm-5.3-mb[1m]');
        expect(resolveHappyHarnessModel({
            kind: 'claude',
            env,
            model: 'glm-5.3-mb[1m]',
            modelOptions: CLAUDE_MODEL_OPTIONS,
            defaultModelCode: 'default',
        }, 'default')).toBe('glm-5.3-mb[1m]');
    });

    it('maps Codex tiers through CODEX_MODEL_<TIER>, preserving a single concrete default', () => {
        expect(codexDefaultModelCode({ CODEX_MODEL: 'astra' })).toBe('astra');
        expect(codexDefaultModelCode({ OPENAI_MODEL: 'gpt-6.2-sol' })).toBe('sol');
        expect(codexModelForEnv({
            OPENAI_MODEL: 'vendor/sol',
            CODEX_MODEL_ASTRA: 'vendor/astra',
        }, 'sol')).toBe('vendor/sol');
        expect(codexModelForEnv({
            OPENAI_MODEL: 'vendor/sol',
            CODEX_MODEL_ASTRA: 'vendor/astra',
        }, 'astra')).toBe('vendor/astra');
        expect(codexModelForEnv({ CODEX_MODEL: 'astra' }, 'sol')).toBe('gpt-6.2-sol');
        expect(codexModelOptionsForApp().map((model) => model.code)).toEqual(['sol', 'astra', 'terra', 'luna']);
    });

    it('keeps the selected abstract tier across profiles and falls back on a family switch', () => {
        const claude = {
            kind: 'claude' as const,
            env: {},
            model: 'anthropic/sonnet-5',
            modelOptions: CLAUDE_MODEL_OPTIONS,
            defaultModelCode: 'default',
        };
        const codex = {
            kind: 'codex' as const,
            env: {},
            model: 'openai/gpt-6.2-sol',
            modelOptions: codexModelOptionsForApp(),
            defaultModelCode: 'sol',
        };
        expect(selectHappyModelCode(claude, 'opus', 'default')).toBe('opus');
        expect(selectHappyModelCode(claude, null, 'opus')).toBe('opus');
        expect(selectHappyModelCode(codex, 'opus', 'opus')).toBe('sol');
        expect(selectHappyModelCode(codex, 'Astra', 'sol')).toBe('astra');
        expect(selectHappyModelCode(claude, 'unknown-concrete', 'sonnet')).toBe('sonnet');
    });

    it('selects the matching tier from a concrete /v0/config model id or context spelling', () => {
        const env: NodeJS.ProcessEnv = {
            ANTHROPIC_MODEL: 'deepseek-flash[1m]',
            ANTHROPIC_DEFAULT_OPUS_MODEL: 'deepseek-flash[1m]',
            ANTHROPIC_DEFAULT_SONNET_MODEL: 'deepseek-flash[1m]',
        };
        const runtime = {
            kind: 'claude' as const,
            env,
            model: 'deepseek-flash',
            modelOptions: CLAUDE_MODEL_OPTIONS,
            defaultModelCode: 'default',
            resolveModel: (requested?: string | null) => claudeModelForEnv(env, requested).replace(/\[1m\]$/, ''),
            contextModelFor: (requested?: string | null) => claudeModelForEnv(env, requested),
        };
        expect(resolveHappyHarnessModel(runtime, 'default')).toBe('deepseek-flash');
        expect(selectHappyModelCode(runtime, 'deepseek-flash', 'opus')).toBe('opus');
        expect(selectHappyModelCode(runtime, 'deepseek-flash[1m]', 'sonnet')).toBe('sonnet');
        expect(selectHappyModelCode(runtime, 'deepseek-flash', 'default')).toBe('default');
    });

    it('exposes per-model Grok effort metadata and accepts xai/ model spellings', () => {
        expect(grokModelDefinition('grok-4.6')).toMatchObject({
            name: 'Grok 4.6',
            effortLevels: ['low', 'medium', 'high', 'xhigh'],
            defaultEffort: 'medium',
            contextWindow: 500_000,
        });
        expect(grokModelDefinition('xai/grok-4.5')).toMatchObject({
            name: 'Grok 4.5',
            effortLevels: ['low', 'medium', 'high'],
            defaultEffort: 'high',
        });
        expect(grokModelOptions('grok-4.5').map((option) => option.code)).toEqual([
            'grok-4.5',
            'grok-4.7',
            'grok-4.6',
            'grok-build',
            'grok-composer-2.5-fast',
        ]);
        const runtime = {
            kind: 'grok' as const,
            env: {},
            model: 'grok-4.5',
            modelOptions: grokModelOptions('grok-4.5'),
            defaultModelCode: 'grok-4.5',
        };
        expect(resolveHappyHarnessModel(runtime, 'xai/grok-4.6')).toBe('grok-4.6');
        expect(selectHappyModelCode(runtime, 'xai/grok-4.7', 'grok-4.5')).toBe('grok-4.7');
    });

    it('resolves runtime model selection for Claude and Codex families', () => {
        const claudeRuntime = {
            kind: 'claude' as const,
            env: { ANTHROPIC_MODEL: 'primary', ANTHROPIC_DEFAULT_OPUS_MODEL: 'opus-model' },
            model: 'primary',
            modelOptions: CLAUDE_MODEL_OPTIONS,
            defaultModelCode: 'default',
        };
        expect(resolveHappyHarnessModel(claudeRuntime, 'opus')).toBe('opus-model');
        expect(resolveHappyHarnessModel(claudeRuntime, 'default')).toBe('primary');

        const codexRuntime = {
            kind: 'codex' as const,
            env: { CODEX_MODEL_SOL: 'custom-sol', CODEX_MODEL_ASTRA: 'custom-astra' },
            model: 'custom-sol',
            modelOptions: codexModelOptionsForApp(),
            defaultModelCode: 'sol',
        };
        expect(resolveHappyHarnessModel(codexRuntime, 'sol')).toBe('custom-sol');
        expect(resolveHappyHarnessModel(codexRuntime, 'astra')).toBe('custom-astra');
    });
});
