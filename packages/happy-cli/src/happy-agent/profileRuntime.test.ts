import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { AgentProviders } from '@slopus/happy-agent-base';
import { AnthropicProvider, CodexProvider } from '@slopus/happy-providers';
import { afterEach, describe, expect, it } from 'vitest';

import { createForeignHarnesses } from './foreignHarnesses';
import { HAPPY_AGENT_PROVIDER_ID, resolveHappyHarnessRuntime } from './harnessEnv';
import {
    happyProfileSignature,
    registerForeignHarnessProviders,
    registerHappyProvider,
    switchHappyHarnessProfile,
} from './profileRuntime';

const roots: string[] = [];

async function harnessRoot(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'happy-profile-runtime-'));
    roots.push(dir);
    return dir;
}

afterEach(async () => {
    await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('Happy profile runtime', () => {
    it('rebuilds the provider and adds newly available foreign harnesses when the profile env switches', async () => {
        const root = await harnessRoot();
        const claudeEnv: NodeJS.ProcessEnv = {
            PATH: '/bin',
            ANTHROPIC_AUTH_TOKEN: 'claude-token',
            ANTHROPIC_MODEL: 'claude-opus-4-6',
        };
        const runtime = await resolveHappyHarnessRuntime(claudeEnv);
        const providers = new AgentProviders();
        registerHappyProvider(providers, runtime);
        const registeredHarnessIds = new Set<string>();
        const foreignHarnesses = createForeignHarnesses(root, claudeEnv);
        registerForeignHarnessProviders(providers, registeredHarnessIds, foreignHarnesses, () => claudeEnv);

        expect(providers.typeOf(HAPPY_AGENT_PROVIDER_ID)).toBe('claude');
        expect(await providers.resolve(HAPPY_AGENT_PROVIDER_ID, runtime.model)).toBeInstanceOf(AnthropicProvider);
        expect(providers.ids).toEqual([HAPPY_AGENT_PROVIDER_ID, 'claude-code']);

        const previousSignature = happyProfileSignature(claudeEnv);
        const codexEnv: NodeJS.ProcessEnv = {
            PATH: '/bin',
            OPENAI_API_KEY: 'codex-key',
            OPENAI_MODEL: 'gpt-6.2-sol',
        };
        const switched = await switchHappyHarnessProfile({
            providers,
            harnessStateRoot: root,
            registeredHarnessIds,
            currentForeignHarnesses: foreignHarnesses,
        }, codexEnv, previousSignature);

        expect(switched.changed).toBe(true);
        if (!switched.changed) throw new Error('expected profile switch');
        expect(switched.signature).toBe(happyProfileSignature(codexEnv));
        expect(switched.runtime.kind).toBe('codex');
        expect(switched.runtime.model).toBe('gpt-6.2-sol');
        expect(switched.foreignHarnesses.map((harness) => harness.id)).toEqual(['codex-cli', 'opencode']);
        expect(providers.typeOf(HAPPY_AGENT_PROVIDER_ID)).toBe('codex');
        expect(await providers.resolve(HAPPY_AGENT_PROVIDER_ID, switched.runtime.model)).toBeInstanceOf(CodexProvider);
        const astra = await providers.resolve(HAPPY_AGENT_PROVIDER_ID, 'gpt-6.3-astra');
        expect(astra).toBeInstanceOf(CodexProvider);
        expect((astra as CodexProvider).model).toBe('gpt-6.3-astra');
        // The previously registered harness stays registered; the new one is added once.
        expect([...providers.ids].sort()).toEqual([HAPPY_AGENT_PROVIDER_ID, 'claude-code', 'codex-cli', 'opencode'].sort());
        expect([...registeredHarnessIds]).toEqual(['claude-code', 'codex-cli', 'opencode']);

        // Re-applying the same env is a no-op (and does not throw on duplicate registration).
        const repeat = await switchHappyHarnessProfile({
            providers,
            harnessStateRoot: root,
            registeredHarnessIds,
            currentForeignHarnesses: switched.foreignHarnesses,
        }, codexEnv, switched.signature);
        expect(repeat.changed).toBe(false);
        expect(repeat.foreignHarnesses.map((harness) => harness.id)).toEqual(['codex-cli', 'opencode']);
    });

    it('keeps the previous provider when the new profile env is unusable', async () => {
        const root = await harnessRoot();
        const env: NodeJS.ProcessEnv = { ANTHROPIC_AUTH_TOKEN: 'claude-token', ANTHROPIC_MODEL: 'claude-opus-4-6' };
        const runtime = await resolveHappyHarnessRuntime(env);
        const providers = new AgentProviders();
        registerHappyProvider(providers, runtime);
        const foreignHarnesses = createForeignHarnesses(root, env);
        const signature = happyProfileSignature(env);

        const failed = await switchHappyHarnessProfile({
            providers,
            harnessStateRoot: root,
            registeredHarnessIds: new Set(['claude-code']),
            currentForeignHarnesses: foreignHarnesses,
        }, { PATH: '/bin' }, signature);

        expect(failed.changed).toBe(false);
        if (failed.changed) throw new Error('expected failed switch');
        expect(failed.signature).toBe(signature);
        expect(failed.error).toMatch(/needs an App profile/);
        expect(providers.typeOf(HAPPY_AGENT_PROVIDER_ID)).toBe('claude');
    });

    it('ignores unrelated env changes but notices provider credential or endpoint changes', () => {
        const base = { PATH: '/bin', ANTHROPIC_AUTH_TOKEN: 'token', ANTHROPIC_MODEL: 'm' };
        expect(happyProfileSignature({ ...base, PATH: '/usr/bin', HOME: '/tmp' }))
            .toBe(happyProfileSignature(base));
        expect(happyProfileSignature({ ...base, ANTHROPIC_AUTH_TOKEN: 'other' }))
            .not.toBe(happyProfileSignature(base));
        expect(happyProfileSignature({ ...base, OPENAI_API_KEY: 'key' }))
            .not.toBe(happyProfileSignature(base));
        expect(happyProfileSignature({ ...base, XAI_API_KEY: 'xai' }))
            .not.toBe(happyProfileSignature(base));
        expect(happyProfileSignature({ ...base, TOGETHER_API_KEY: 't', TOGETHER_MODEL: 'm' }))
            .not.toBe(happyProfileSignature(base));
        expect(happyProfileSignature({ ...base, GEMINI_API_KEY: 'g' }))
            .not.toBe(happyProfileSignature(base));
    });
});
