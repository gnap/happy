import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { AcpProvider } from '@slopus/happy-providers';
import { afterEach, describe, expect, it } from 'vitest';

import { profileCodexHomeDir } from '@/codex/profileCodexHome';
import { claudeCodeChildEnv, createForeignHarnesses } from './foreignHarnesses';

const roots: string[] = [];

async function root(): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'happy-agent-harnesses-'));
    roots.push(dir);
    return dir;
}

afterEach(async () => {
    await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe('createForeignHarnesses', () => {
    it('offers claude-code only when Claude profile env is present', async () => {
        const dir = await root();
        const harnesses = createForeignHarnesses(dir, { ANTHROPIC_AUTH_TOKEN: 'token' });
        expect(harnesses.map((harness) => harness.id)).toEqual(['claude-code']);
        expect(harnesses[0].models[0]).toMatchObject({ providerId: 'claude-code' });
        expect(harnesses[0].models).toEqual(expect.arrayContaining([
            expect.objectContaining({ id: 'claude-code/opus', contextWindow: 1_000_000 }),
            expect.objectContaining({ id: 'claude-code/haiku', contextWindow: 200_000 }),
        ]));
        expect(harnesses[0].createProvider({ ANTHROPIC_AUTH_TOKEN: 'token' })).toBeInstanceOf(AcpProvider);
    });

    it('clears inherited Claude model aliases for an OAuth claude-code child', () => {
        const env = claudeCodeChildEnv({
            CLAUDE_CODE_OAUTH_TOKEN: 'profile-oauth',
            ANTHROPIC_BASE_URL: undefined,
            ANTHROPIC_MODEL: 'opus',
            ANTHROPIC_DEFAULT_OPUS_MODEL: 'glm-5.3-mb[1m]',
            ANTHROPIC_DEFAULT_SONNET_MODEL: 'glm-5.3-mb[1m]',
            PATH: '/bin',
        });
        expect(env.CLAUDE_CODE_OAUTH_TOKEN).toBe('profile-oauth');
        expect(env.PATH).toBe('/bin');
        expect(env.ANTHROPIC_MODEL).toBeUndefined();
        expect(env.ANTHROPIC_DEFAULT_OPUS_MODEL).toBeUndefined();
        expect(env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBeUndefined();
        expect(Object.prototype.hasOwnProperty.call(env, 'ANTHROPIC_DEFAULT_OPUS_MODEL')).toBe(true);

        const apiToken = claudeCodeChildEnv({
            ANTHROPIC_AUTH_TOKEN: 'profile-token',
            ANTHROPIC_MODEL: 'glm-5.3-mb[1m]',
        });
        expect(apiToken.ANTHROPIC_MODEL).toBe('glm-5.3-mb[1m]');
    });

    it('offers claude-code and codex-cli when both env families are present', async () => {
        const dir = await root();
        const harnesses = createForeignHarnesses(dir, {
            ANTHROPIC_AUTH_TOKEN: 'token',
            OPENAI_API_KEY: 'key',
        });
        expect(harnesses.map((harness) => harness.id)).toEqual(['claude-code', 'codex-cli', 'opencode']);
        expect(harnesses.filter((harness) => harness.id !== 'opencode').every((harness) => harness.models.length > 0)).toBe(true);
    });

    it('offers each Codex tier current build, including GPT-6.3 Astra, and accepts tier names', async () => {
        const dir = await root();
        const harnesses = createForeignHarnesses(dir, { OPENAI_API_KEY: 'key' });
        const codex = harnesses.find((harness) => harness.id === 'codex-cli')!;
        const ids = codex.models.map((model) => model.id);
        // Default (Sol) first, then the other tiers' current builds, then the shipped slugs.
        expect(ids.slice(0, 4)).toEqual([
            'codex-cli/gpt-6.2-sol',
            'codex-cli/gpt-6.3-astra',
            'codex-cli/gpt-6.1-terra',
            'codex-cli/gpt-6-luna',
        ]);
        expect(ids).toContain('codex-cli/gpt-6.2-astra');
        expect(new Set(ids).size).toBe(ids.length);
        expect(codex.defaultModel).toBe('codex-cli/gpt-6.2-sol');
        expect(codex.models.find((model) => model.id === 'codex-cli/gpt-6.3-astra')).toMatchObject({
            providerId: 'codex-cli',
            defaultEffort: 'high',
            contextWindow: 272_000,
        });
        expect(codex.resolveModelAlias?.('astra')).toBe('codex-cli/gpt-6.3-astra');
        expect(codex.resolveModelAlias?.('Sol')).toBe('codex-cli/gpt-6.2-sol');
        expect(codex.resolveModelAlias?.('gpt-6.3-astra')).toBeUndefined();
    });

    it('follows the profile tier map and default for the Codex CLI catalog', async () => {
        const dir = await root();
        const harnesses = createForeignHarnesses(dir, {
            OPENAI_API_KEY: 'key',
            CODEX_MODEL_ASTRA: 'gpt-6.4-astra',
            CODEX_MODEL: 'astra',
        });
        const codex = harnesses.find((harness) => harness.id === 'codex-cli')!;
        expect(codex.defaultModel).toBe('codex-cli/gpt-6.4-astra');
        expect(codex.models[0]!.id).toBe('codex-cli/gpt-6.4-astra');
        expect(codex.resolveModelAlias?.('astra')).toBe('codex-cli/gpt-6.4-astra');
    });

    it('materialises a Codex profile login into a managed home per session key', async () => {
        const dir = await root();
        const authJson = JSON.stringify({ auth_mode: 'chatgpt', tokens: { access_token: 'a', refresh_token: 'r', account_id: 'acct-1' } });
        const env = { CODEX_AUTH_JSON: Buffer.from(authJson).toString('base64') };
        const harnesses = createForeignHarnesses(dir, env, undefined, {
            happyHomeDir: dir,
            sessionKey: 'session-1-profile-p1',
        });
        const codex = harnesses.find((harness) => harness.id === 'codex-cli');
        expect(codex).toBeDefined();
        codex!.createProvider(env);
        expect(existsSync(profileCodexHomeDir(dir, 'session-1-profile-p1-codex-cli'))).toBe(true);
    });

    it('offers antigravity when Gemini/Agy env is present', async () => {
        const dir = await root();
        const harnesses = createForeignHarnesses(dir, { GEMINI_API_KEY: 'key' });
        expect(harnesses.map((harness) => harness.id)).toEqual(['antigravity', 'opencode']);
        expect(harnesses[0].defaultModel).toBe('antigravity/gemini-4-neon');
        expect(harnesses[0].models).toEqual(expect.arrayContaining([
            expect.objectContaining({ id: 'antigravity/gemini-4-neon', effortLevels: ['low', 'medium', 'high', 'xhigh'] }),
            expect.objectContaining({ id: 'antigravity/gemini-helium' }),
            expect.objectContaining({ id: 'antigravity/gemini-4-hydrogen' }),
        ]));
    });

    it('offers antigravity for an account-scoped Antigravity profile', async () => {
        const dir = await root();
        const harnesses = createForeignHarnesses(dir, { AGY_AUTH_ACCOUNT_ID: 'luo@example.test' });
        expect(harnesses.map((harness) => harness.id)).toEqual(['antigravity']);
        expect(harnesses[0].defaultModel).toBe('antigravity/gemini-4-neon');
        expect(harnesses[0].models.map((model) => model.id)).toContain('antigravity/gemini-4-neon');
    });

    it('offers Grok when XAI/GROK env or a local grok login is present', async () => {
        const dir = await root();
        const env = { XAI_API_KEY: 'xai-key', PATH: '/bin' };
        const harnesses = createForeignHarnesses(dir, env);
        const grok = harnesses.find((harness) => harness.id === 'grok');
        expect(grok).toBeDefined();
        expect(grok).toMatchObject({
            id: 'grok',
            type: 'acp',
            label: 'Grok',
            defaultModel: 'acp/grok/grok-4.5',
            modelPrefix: 'acp/grok',
        });
        expect(grok!.models.map((model) => model.id)).toEqual([
            'acp/grok/grok-4.5',
            'acp/grok/grok-4.7',
            'acp/grok/grok-4.6',
            'acp/grok/grok-build',
            'acp/grok/grok-composer-2.5-fast',
        ]);
        expect(grok!.createProvider({ ...env, GROK_CLI_PATH: '/opt/grok' })).toBeInstanceOf(AcpProvider);

        const home = await root();
        mkdirSync(join(home, '.grok'), { recursive: true });
        writeFileSync(join(home, '.grok', 'auth.json'), '{}');
        const local = createForeignHarnesses(await root(), { HOME: home, PATH: '/bin' });
        expect(local.map((harness) => harness.id)).toEqual(['grok']);
    });

    it('offers nothing without provider env', async () => {
        const dir = await root();
        expect(createForeignHarnesses(dir, {})).toEqual([]);
    });
});
