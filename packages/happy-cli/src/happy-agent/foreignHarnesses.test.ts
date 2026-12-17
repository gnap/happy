import { existsSync } from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { AcpProvider } from '@slopus/happy-providers';
import { afterEach, describe, expect, it } from 'vitest';

import { profileCodexHomeDir } from '@/codex/profileCodexHome';
import { createForeignHarnesses } from './foreignHarnesses';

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
        expect(harnesses[0].createProvider({ ANTHROPIC_AUTH_TOKEN: 'token' })).toBeInstanceOf(AcpProvider);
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
        expect(harnesses[0].defaultModel).toBe('antigravity/gemini-4-carbon');
    });

    it('offers nothing without provider env', async () => {
        const dir = await root();
        expect(createForeignHarnesses(dir, {})).toEqual([]);
    });
});
