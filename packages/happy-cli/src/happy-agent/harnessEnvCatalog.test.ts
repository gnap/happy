import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { resolveHappyHarnessCatalogRuntime } from './harnessEnv';
import { resolveHappyHarnessModel } from './modelTiers';

const dirs: string[] = [];

function tempDir(): string {
    const dir = mkdtempSync(join(tmpdir(), 'happy-catalog-runtime-'));
    dirs.push(dir);
    return dir;
}

afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe('resolveHappyHarnessCatalogRuntime', () => {
    it('projects provider families without creating credentials', async () => {
        const claude = await resolveHappyHarnessCatalogRuntime({
            ANTHROPIC_AUTH_TOKEN: 'token',
            ANTHROPIC_MODEL: 'claude-opus-4-6',
            ANTHROPIC_DEFAULT_SONNET_MODEL: 'claude-sonnet-4-6',
            CLAUDE_CONFIG_DIR: tempDir(),
        });
        expect(claude.kind).toBe('claude');
        expect(resolveHappyHarnessModel(claude, 'opus')).toBe('claude-opus-4-6');
        expect(resolveHappyHarnessModel(claude, 'sonnet')).toBe('claude-sonnet-4-6');

        const codex = await resolveHappyHarnessCatalogRuntime({
            CODEX_API_KEY: 'key',
            CODEX_MODEL_SOL: 'gpt-6.2-sol',
            CLAUDE_CONFIG_DIR: tempDir(),
        });
        expect(codex.kind).toBe('codex');
        expect(resolveHappyHarnessModel(codex, 'sol')).toBe('gpt-6.2-sol');

        const grok = await resolveHappyHarnessCatalogRuntime({
            XAI_API_KEY: 'key',
            XAI_MODEL: 'grok-4.5',
            CLAUDE_CONFIG_DIR: tempDir(),
        });
        expect(grok.kind).toBe('grok');
        expect(resolveHappyHarnessModel(grok, 'grok-4.5')).toBe('grok-4.5');

        const compatible = await resolveHappyHarnessCatalogRuntime({
            OPENAI_COMPATIBLE_BASE_URL: 'https://llm.example/v1',
            OPENAI_COMPATIBLE_API_KEY: 'key',
            OPENAI_COMPATIBLE_MODEL: 'vendor/model',
            CLAUDE_CONFIG_DIR: tempDir(),
        });
        expect(compatible.kind).toBe('openai_compatible');
        expect(resolveHappyHarnessModel(compatible, 'default')).toBe('vendor/model');
    });
});
