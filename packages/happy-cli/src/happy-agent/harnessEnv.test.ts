import { AnthropicProvider, CodexProvider } from '@slopus/happy-providers';
import { describe, expect, it } from 'vitest';

import { HAPPY_AGENT_PROVIDER_ID, resolveHappyHarnessRuntime } from './harnessEnv';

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

    it('fails clearly when the profile carries no provider credentials', async () => {
        await expect(resolveHappyHarnessRuntime({})).rejects.toThrow(/needs an App profile/);
    });
});
