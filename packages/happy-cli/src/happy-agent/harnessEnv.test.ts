import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
    AnthropicProvider,
    CodexProvider,
    GrokProvider,
    OpenAICompatibleProvider,
    type ProviderUsage,
} from '@slopus/happy-providers';
import { afterEach, describe, expect, it } from 'vitest';

import { HAPPY_AGENT_PROVIDER_ID, detectHappyHarnessEnvSupport, resolveHappyHarnessRuntime } from './harnessEnv';
import { resolveHappyHarnessModel } from './modelTiers';

const roots: string[] = [];

function tempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'happy-harness-env-'));
    roots.push(dir);
    return dir;
}

function claudeSettingsDir(env: Record<string, string>): string {
    const dir = tempDir();
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ env }));
    return dir;
}

afterEach(() => {
    for (const root of roots.splice(0)) {
        rmSync(root, { recursive: true, force: true });
    }
});

describe('resolveHappyHarnessRuntime', () => {
    it('builds a Claude provider from App-supplied Anthropic profile env', async () => {
        const runtime = await resolveHappyHarnessRuntime({
            ANTHROPIC_BASE_URL: 'https://llm.example/anthropic',
            ANTHROPIC_AUTH_TOKEN: 'token',
            ANTHROPIC_MODEL: 'claude-opus-4-6',
        });
        expect(runtime.kind).toBe('claude');
        expect(runtime.provider).toBeInstanceOf(AnthropicProvider);
        expect(runtime.model).toBe('claude-opus-4-6');
        expect(runtime.models).toEqual([
            expect.objectContaining({ providerId: HAPPY_AGENT_PROVIDER_ID, id: 'claude-opus-4-6' }),
        ]);
        expect(runtime.modelOptions.map((model) => model.code)).toEqual([
            'default',
            'adaptiveUsage',
            'sonnet',
            'opus',
            'fable',
        ]);
        expect(runtime.defaultModelCode).toBe('default');
    });

    it('maps abstract Claude tiers through the profile environment', async () => {
        const runtime = await resolveHappyHarnessRuntime({
            ANTHROPIC_AUTH_TOKEN: 'token',
            ANTHROPIC_MODEL: 'deepseek-reasoner',
            ANTHROPIC_DEFAULT_OPUS_MODEL: 'deepseek-opus',
            ANTHROPIC_DEFAULT_SONNET_MODEL: 'deepseek-sonnet',
            ANTHROPIC_DEFAULT_FABLE_MODEL: 'deepseek-fable',
        });
        expect(runtime.model).toBe('deepseek-reasoner');
        expect(resolveHappyHarnessModel(runtime, 'default')).toBe('deepseek-reasoner');
        expect(resolveHappyHarnessModel(runtime, 'adaptiveUsage')).toBe('deepseek-reasoner');
        expect(resolveHappyHarnessModel(runtime, 'opus')).toBe('deepseek-opus');
        expect(resolveHappyHarnessModel(runtime, 'sonnet')).toBe('deepseek-sonnet');
        expect(resolveHappyHarnessModel(runtime, 'fable')).toBe('deepseek-fable');
    });

    it('builds a Codex provider from App-supplied OpenAI profile env', async () => {
        const runtime = await resolveHappyHarnessRuntime({
            OPENAI_API_KEY: 'key',
            OPENAI_BASE_URL: 'https://llm.example/v1',
            OPENAI_MODEL: 'gpt-6.2-sol',
        });
        expect(runtime.kind).toBe('codex');
        expect(runtime.provider).toBeInstanceOf(CodexProvider);
        expect(runtime.model).toBe('gpt-6.2-sol');
        expect(runtime.modelOptions.map((model) => model.code)).toEqual(['sol', 'astra', 'terra', 'luna']);
        expect(runtime.defaultModelCode).toBe('sol');
    });

    it('maps abstract Codex tiers through the profile environment', async () => {
        const runtime = await resolveHappyHarnessRuntime({
            OPENAI_API_KEY: 'key',
            OPENAI_BASE_URL: 'https://llm.example/v1',
            OPENAI_MODEL: 'gpt-6.2-sol',
            CODEX_MODEL_ASTRA: 'gpt-6.9-astra',
        });
        expect(resolveHappyHarnessModel(runtime, 'sol')).toBe('gpt-6.2-sol');
        expect(resolveHappyHarnessModel(runtime, 'astra')).toBe('gpt-6.9-astra');
        expect(resolveHappyHarnessModel(runtime, 'terra')).toBe('gpt-6.1-terra');
    });

    it('provides a model-bound Codex provider for a selected tier', async () => {
        const runtime = await resolveHappyHarnessRuntime({
            OPENAI_API_KEY: 'key',
            OPENAI_BASE_URL: 'https://llm.example/v1',
            OPENAI_MODEL: 'gpt-6.2-sol',
            CODEX_MODEL_ASTRA: 'gpt-6.3-astra',
        });
        const astra = runtime.providerForModel?.('gpt-6.3-astra');
        expect(astra).toBeInstanceOf(CodexProvider);
        expect((astra as CodexProvider).model).toBe('gpt-6.3-astra');
        expect(runtime.provider).toBeInstanceOf(CodexProvider);
        expect((runtime.provider as CodexProvider).model).toBe('gpt-6.2-sol');
    });

    it('builds a Codex session credential from a profile ChatGPT login', async () => {
        const root = mkdtempSync(join(tmpdir(), 'happy-agent-codex-login-'));
        roots.push(root);
        const authJson = JSON.stringify({
            auth_mode: 'chatgpt',
            OPENAI_API_KEY: null,
            tokens: {
                access_token: 'access-token',
                account_id: 'account-1',
            },
        });
        const runtime = await resolveHappyHarnessRuntime({
            CODEX_AUTH_JSON: Buffer.from(authJson, 'utf8').toString('base64'),
            CODEX_MODEL: 'gpt-6.2-sol',
        }, { happyHomeDir: root, sessionKey: 'session-1' });
        expect(runtime.kind).toBe('codex');
        expect(runtime.provider).toBeInstanceOf(CodexProvider);
        expect((runtime.provider as CodexProvider).credential.name).toBe('codex-session');
        expect(runtime.model).toBe('gpt-6.2-sol');
    });

    it('builds a Grok provider from XAI profile env', async () => {
        const runtime = await resolveHappyHarnessRuntime({
            XAI_API_KEY: 'xai-key',
            GROK_MODEL: 'grok-4.6',
        });
        expect(runtime.kind).toBe('grok');
        expect(runtime.provider).toBeInstanceOf(GrokProvider);
        expect(runtime.model).toBe('grok-4.6');
        expect(runtime.models.map((model) => model.id)).toContain('grok-4.5');
        expect(runtime.models.find((model) => model.id === 'grok-4.6')).toMatchObject({
            name: 'Grok 4.6',
            effortLevels: ['low', 'medium', 'high', 'xhigh'],
            defaultEffort: 'medium',
        });
        expect(runtime.models.find((model) => model.id === 'grok-build')).toMatchObject({
            name: 'Grok Build',
            effortLevels: ['high'],
            defaultEffort: 'high',
        });
        expect(runtime.models.find((model) => model.id === 'grok-composer-2.5-fast')).toMatchObject({
            name: 'Composer 2.5',
            effortLevels: ['off'],
            defaultEffort: 'off',
        });
        expect(runtime.models.find((model) => model.id === 'grok-4.5')).toMatchObject({
            name: 'Grok 4.5',
            effortLevels: ['low', 'medium', 'high'],
            defaultEffort: 'high',
        });
        expect(runtime.defaultEffort).toBe('medium');
        expect(runtime.modelOptions.find((option) => option.code === 'grok-4.6')).toMatchObject({
            name: 'Grok 4.6',
            effortLevels: ['low', 'medium', 'high', 'xhigh'],
            defaultEffort: 'medium',
        });
    });

    it('uses the default Grok model metadata for its effort', async () => {
        const runtime = await resolveHappyHarnessRuntime({ XAI_API_KEY: 'xai-key' });
        expect(runtime.model).toBe('grok-4.5');
        expect(runtime.defaultEffort).toBe('high');
        expect(runtime.models[0]).toMatchObject({ id: 'grok-4.5', name: 'Grok 4.5', defaultEffort: 'high' });
    });

    it('builds an OpenAI-compatible provider for Together AI profile env', async () => {
        const runtime = await resolveHappyHarnessRuntime({
            TOGETHER_API_KEY: 'together-key',
            TOGETHER_MODEL: 'meta-llama/Llama-4-Maverick',
        });
        expect(runtime.kind).toBe('openai_compatible');
        expect(runtime.provider).toBeInstanceOf(OpenAICompatibleProvider);
        expect(runtime.model).toBe('meta-llama/Llama-4-Maverick');
    });

    it('builds a generic OpenAI-compatible provider from explicit endpoint env', async () => {
        const runtime = await resolveHappyHarnessRuntime({
            OPENAI_COMPATIBLE_BASE_URL: 'https://gateway.example/v1',
            OPENAI_COMPATIBLE_API_KEY: 'gateway-key',
            OPENAI_COMPATIBLE_MODEL: 'vendor/model',
            OPENAI_COMPATIBLE_VENDOR: 'Gateway',
        });
        expect(runtime.kind).toBe('openai_compatible');
        expect(runtime.provider).toBeInstanceOf(OpenAICompatibleProvider);
        expect(runtime.model).toBe('vendor/model');
    });

    it('routes a DeepSeek Anthropic profile through OpenAI-compatible Chat Completions', async () => {
        const runtime = await resolveHappyHarnessRuntime({
            ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic',
            ANTHROPIC_AUTH_TOKEN: 'token',
            ANTHROPIC_MODEL: 'deepseek-reasoner',
            ANTHROPIC_DEFAULT_SONNET_MODEL: 'deepseek-flash[1m]',
            ANTHROPIC_DEFAULT_OPUS_MODEL: 'deepseek-flash[1m]',
        });
        expect(runtime.kind).toBe('openai_compatible');
        expect(runtime.provider).toBeInstanceOf(OpenAICompatibleProvider);
        expect((runtime.provider as any).options.endpoint).toBe('https://api.deepseek.com/v1');
        expect((runtime.provider as any).options.reasoningField).toBe('reasoning_content');
        expect(runtime.model).toBe('deepseek-reasoner');
        expect(resolveHappyHarnessModel(runtime, 'default')).toBe('deepseek-reasoner');
        expect(resolveHappyHarnessModel(runtime, 'sonnet')).toBe('deepseek-flash');
        expect(resolveHappyHarnessModel(runtime, 'opus')).toBe('deepseek-flash');
        expect(runtime.contextModelFor?.('default')).toBe('deepseek-reasoner');
        expect(runtime.contextModelFor?.('sonnet')).toBe('deepseek-flash[1m]');
        expect(runtime.contextModelFor?.('opus')).toBe('deepseek-flash[1m]');

        const selected = runtime.providerForModel?.('deepseek-flash');
        expect(selected).toBeInstanceOf(OpenAICompatibleProvider);
        expect((selected as any).options.model).toBe('deepseek-flash');
        expect((selected as any).options.reasoningField).toBe('reasoning_content');
    });

    it('builds a standalone DeepSeek route from DEEPSEEK_API_KEY and model env', async () => {
        const runtime = await resolveHappyHarnessRuntime({
            DEEPSEEK_API_KEY: 'deepseek-key',
            DEEPSEEK_BASE_URL: 'https://api.deepseek.com/anthropic',
            DEEPSEEK_MODEL: 'deepseek-chat',
        });
        expect(runtime.kind).toBe('openai_compatible');
        expect(runtime.provider).toBeInstanceOf(OpenAICompatibleProvider);
        expect((runtime.provider as any).options.endpoint).toBe('https://api.deepseek.com/v1');
        expect((runtime.provider as any).options.reasoningField).toBe('reasoning_content');
        expect(runtime.model).toBe('deepseek-chat');
        expect(runtime.contextModelFor?.('default')).toBe('deepseek-chat');

        const optIn = await resolveHappyHarnessRuntime({
            DEEPSEEK_API_KEY: 'deepseek-key',
            DEEPSEEK_MODEL: 'deepseek-flash[1m]',
        });
        expect(optIn.model).toBe('deepseek-flash');
        expect(optIn.contextModelFor?.('default')).toBe('deepseek-flash[1m]');
    });

    it('sets DeepSeek reasoning replay on an explicit OpenAI-compatible DeepSeek endpoint', async () => {
        const runtime = await resolveHappyHarnessRuntime({
            OPENAI_COMPATIBLE_BASE_URL: 'https://api.deepseek.com/v1',
            OPENAI_COMPATIBLE_API_KEY: 'deepseek-key',
            OPENAI_COMPATIBLE_MODEL: 'deepseek-reasoner',
        });
        expect(runtime.kind).toBe('openai_compatible');
        expect((runtime.provider as any).options.reasoningField).toBe('reasoning_content');
    });

    it('keeps a non-DeepSeek Anthropic-compatible endpoint on the Claude provider', async () => {
        const runtime = await resolveHappyHarnessRuntime({
            ANTHROPIC_BASE_URL: 'https://llm-center.example/llm',
            ANTHROPIC_AUTH_TOKEN: 'token',
            ANTHROPIC_MODEL: 'deepseek-v4.1-flash-mb[1m]',
        });
        expect(runtime.kind).toBe('claude');
        expect(runtime.provider).toBeInstanceOf(AnthropicProvider);
        expect(runtime.model).toBe('deepseek-v4.1-flash-mb[1m]');
    });

    it('forwards account usage reports from Claude and Codex providers', async () => {
        const onAccountUsage = (_usage: ProviderUsage) => {};
        const claude = await resolveHappyHarnessRuntime({
            ANTHROPIC_AUTH_TOKEN: 'token',
            ANTHROPIC_MODEL: 'claude-opus-4-6',
        }, { onAccountUsage });
        expect(claude.provider).toBeInstanceOf(AnthropicProvider);

        const codex = await resolveHappyHarnessRuntime({
            OPENAI_API_KEY: 'key',
            OPENAI_MODEL: 'gpt-6.2-sol',
        }, { onAccountUsage });
        expect((codex.provider as CodexProvider).onAccountUsage).toBe(onAccountUsage);
        const astra = codex.providerForModel?.('gpt-6.2-astra') as CodexProvider;
        expect(astra).toBeInstanceOf(CodexProvider);
        expect(astra.onAccountUsage).toBe(onAccountUsage);
    });

    it('falls back to Claude Code settings env for a native Claude gateway', async () => {
        const dir = claudeSettingsDir({
            ANTHROPIC_BASE_URL: 'https://settings.example/anthropic',
            ANTHROPIC_AUTH_TOKEN: 'settings-token',
            ANTHROPIC_MODEL: 'settings-model',
        });
        const runtime = await resolveHappyHarnessRuntime({
            CLAUDE_CONFIG_DIR: dir,
            HAPPY_PROFILE_ENV_KEYS: '',
        });
        expect(runtime.kind).toBe('claude');
        expect(runtime.provider).toBeInstanceOf(AnthropicProvider);
        expect(runtime.model).toBe('settings-model');
        expect(runtime.env.ANTHROPIC_BASE_URL).toBe('https://settings.example/anthropic');
        expect(runtime.env.ANTHROPIC_AUTH_TOKEN).toBe('settings-token');
    });

    it('keeps profile Claude env above Claude Code settings env', async () => {
        const dir = claudeSettingsDir({
            ANTHROPIC_BASE_URL: 'https://settings.example/anthropic',
            ANTHROPIC_AUTH_TOKEN: 'settings-token',
            ANTHROPIC_MODEL: 'settings-model',
            ANTHROPIC_SMALL_FAST_MODEL: 'settings-small',
        });
        const runtime = await resolveHappyHarnessRuntime({
            CLAUDE_CONFIG_DIR: dir,
            HAPPY_PROFILE_ENV_KEYS: 'ANTHROPIC_AUTH_TOKEN,ANTHROPIC_MODEL',
            ANTHROPIC_AUTH_TOKEN: 'profile-token',
            ANTHROPIC_MODEL: 'profile-model',
        });
        expect(runtime.kind).toBe('claude');
        expect(runtime.model).toBe('profile-model');
        expect(runtime.env.ANTHROPIC_AUTH_TOKEN).toBe('profile-token');
        expect(runtime.env.ANTHROPIC_MODEL).toBe('profile-model');
        expect(runtime.env.ANTHROPIC_BASE_URL).toBe('https://settings.example/anthropic');
        expect(runtime.env.ANTHROPIC_SMALL_FAST_MODEL).toBe('settings-small');
    });

    it('honors explicit profileEnvKeys for a profile-backed child runtime', async () => {
        const dir = claudeSettingsDir({
            ANTHROPIC_BASE_URL: 'https://settings.example/anthropic',
            ANTHROPIC_AUTH_TOKEN: 'settings-token',
            ANTHROPIC_MODEL: 'settings-model',
        });
        const runtime = await resolveHappyHarnessRuntime({
            CLAUDE_CONFIG_DIR: dir,
            ANTHROPIC_AUTH_TOKEN: 'child-profile-token',
            ANTHROPIC_MODEL: 'child-profile-model',
        }, {
            profileEnvKeys: ['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_MODEL'],
        });
        expect(runtime.kind).toBe('claude');
        expect(runtime.model).toBe('child-profile-model');
        expect(runtime.env.ANTHROPIC_AUTH_TOKEN).toBe('child-profile-token');
        expect(runtime.env.ANTHROPIC_MODEL).toBe('child-profile-model');
        expect(runtime.env.ANTHROPIC_BASE_URL).toBe('https://settings.example/anthropic');
    });

    it('does not apply Claude settings env to a non-Claude profile', async () => {
        const dir = claudeSettingsDir({
            ANTHROPIC_BASE_URL: 'https://settings.example/anthropic',
            ANTHROPIC_AUTH_TOKEN: 'settings-token',
        });
        const runtime = await resolveHappyHarnessRuntime({
            CLAUDE_CONFIG_DIR: dir,
            HAPPY_PROFILE_ENV_KEYS: 'OPENAI_API_KEY,OPENAI_MODEL',
            OPENAI_API_KEY: 'key',
            OPENAI_MODEL: 'gpt-6.2-sol',
        });
        expect(runtime.kind).toBe('codex');
        expect(runtime.model).toBe('gpt-6.2-sol');
        expect(runtime.env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
        expect(runtime.env.ANTHROPIC_BASE_URL).toBeUndefined();
    });

    it('fails clearly when the profile carries no provider credentials', async () => {
        const dir = tempDir();
        await expect(resolveHappyHarnessRuntime({ CLAUDE_CONFIG_DIR: dir }))
            .rejects.toThrow(/needs an App profile/);
    });

    it('names the supported families when a Gemini-only profile cannot run inline', async () => {
        await expect(resolveHappyHarnessRuntime({ GEMINI_API_KEY: 'key' }))
            .rejects.toThrow(/Claude.*Codex.*Grok.*Together.*OpenAI-compatible/);
    });
});


describe('detectHappyHarnessEnvSupport', () => {
    it('recognises each provider family Happy Agent can run', async () => {
        await expect(detectHappyHarnessEnvSupport({
            ANTHROPIC_AUTH_TOKEN: 'token',
            CLAUDE_CONFIG_DIR: tempDir(),
        }, { probeLocalClaudeLogin: false })).resolves.toMatchObject({ supported: true, kind: 'claude' });

        await expect(detectHappyHarnessEnvSupport({
            CODEX_AUTH_ACCOUNT_ID: 'account@example.test',
        }, { probeLocalClaudeLogin: false })).resolves.toMatchObject({ supported: true, kind: 'codex' });

        await expect(detectHappyHarnessEnvSupport({
            ANTHROPIC_BASE_URL: 'https://api.deepseek.com/anthropic',
            ANTHROPIC_AUTH_TOKEN: 'token',
        }, { probeLocalClaudeLogin: false })).resolves.toMatchObject({ supported: true, kind: 'openai_compatible' });

        await expect(detectHappyHarnessEnvSupport({
            XAI_API_KEY: 'xai',
        }, { probeLocalClaudeLogin: false })).resolves.toMatchObject({ supported: true, kind: 'grok' });
    });

    it('names the missing variables for an incomplete OpenAI-compatible profile', async () => {
        const support = await detectHappyHarnessEnvSupport({
            OPENAI_COMPATIBLE_BASE_URL: 'https://llm.example/v1',
            CLAUDE_CONFIG_DIR: tempDir(),
        }, { probeLocalClaudeLogin: false });
        expect(support).toMatchObject({ supported: false });
        if (support.supported) throw new Error('expected unsupported');
        expect(support.reason).toContain('OPENAI_COMPATIBLE_API_KEY');
        expect(support.reason).toContain('OPENAI_COMPATIBLE_MODEL');
        expect(support.reason).not.toContain('https://llm.example/v1');
    });

    it('points an Antigravity profile at the antigravity harness instead of inventing an inline provider', async () => {
        const support = await detectHappyHarnessEnvSupport({
            AGY_AUTH_ACCOUNT_ID: 'luo@example.test',
            CLAUDE_CONFIG_DIR: tempDir(),
        }, { probeLocalClaudeLogin: false });
        expect(support).toMatchObject({ supported: false, suggestedHarness: 'agy' });
        if (support.supported) throw new Error('expected unsupported');
        expect(support.reason).toMatch(/Antigravity|Gemini/);
        expect(support.reason).toMatch(/antigravity harness/i);
        expect(support.reason).toMatch(/not Happy Agent/);
    });

    it('reports missing Together fields and missing Claude credentials specifically', async () => {
        const together = await detectHappyHarnessEnvSupport({
            TOGETHER_API_KEY: 'key',
            CLAUDE_CONFIG_DIR: tempDir(),
        }, { probeLocalClaudeLogin: false });
        expect(together).toMatchObject({ supported: false });
        if (together.supported) throw new Error('expected unsupported');
        expect(together.reason).toContain('TOGETHER_MODEL');

        const claude = await detectHappyHarnessEnvSupport({
            ANTHROPIC_BASE_URL: 'https://llm.example/anthropic',
            CLAUDE_CONFIG_DIR: tempDir(),
        }, { probeLocalClaudeLogin: false });
        expect(claude).toMatchObject({ supported: false });
        if (claude.supported) throw new Error('expected unsupported');
        expect(claude.reason).toContain('ANTHROPIC_AUTH_TOKEN');
    });
});
