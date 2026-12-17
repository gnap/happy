import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
    AnthropicProvider,
    CodexProvider,
    GrokProvider,
    OpenAICompatibleProvider,
} from '@slopus/happy-providers';
import { afterEach, describe, expect, it } from 'vitest';

import { HAPPY_AGENT_PROVIDER_ID, resolveHappyHarnessRuntime } from './harnessEnv';

const roots: string[] = [];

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

    it('fails clearly when the profile carries no provider credentials', async () => {
        await expect(resolveHappyHarnessRuntime({})).rejects.toThrow(/needs an App profile/);
    });

    it('names the supported families when a Gemini-only profile cannot run inline', async () => {
        await expect(resolveHappyHarnessRuntime({ GEMINI_API_KEY: 'key' }))
            .rejects.toThrow(/Claude.*Codex.*Grok.*Together.*OpenAI-compatible/);
    });
});
