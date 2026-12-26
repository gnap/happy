import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { buildHappyHarnessSystemPrompt } from './systemPrompt';

const roots: string[] = [];

async function makeWorkspace(): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), 'happy-agent-prompt-'));
    roots.push(root);
    return root;
}

afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('buildHappyHarnessSystemPrompt', () => {
    it('composes the OpenAI-compatible lean prompt, environment, permissions, and AGENTS.md', async () => {
        const root = await makeWorkspace();
        await mkdir(join(root, '.git'), { recursive: true });
        await mkdir(join(root, 'src'), { recursive: true });
        await writeFile(join(root, 'AGENTS.md'), 'root rule', 'utf8');
        await writeFile(join(root, 'src', 'AGENTS.md'), 'nested rule', 'utf8');
        const prompt = await buildHappyHarnessSystemPrompt({
            providerKind: 'openai_compatible',
            providerId: 'happy',
            model: 'deepseek-reasoner',
            permissionMode: 'auto',
            workspacePath: join(root, 'src'),
            platform: 'darwin',
            shell: '/bin/zsh',
            osVersion: 'test-os',
            happyHomeDir: root,
            globalAgentsMdPath: join(root, 'missing-global.md'),
        });
        expect(prompt).toContain('You are Happy Agent, built by Happy, an interactive agent');
        expect(prompt).toContain('By default the user sees only the last message you send before stopping');
        expect(prompt).toContain(`Primary working directory: ${join(root, 'src')}`);
        expect(prompt).toContain('Current model: `deepseek-reasoner`');
        expect(prompt).toContain('Current provider: `happy`');
        expect(prompt).toContain('Auto: routine work runs inside the workspace.');
        expect(prompt).toContain('call change_title');
        expect(prompt).toContain('root rule');
        expect(prompt).toContain('nested rule');
        expect(prompt.indexOf('root rule')).toBeLessThan(prompt.indexOf('nested rule'));
    });

    it('uses the Claude prompt for Claude providers and reads a global AGENTS.md', async () => {
        const root = await makeWorkspace();
        const global = join(root, 'global-AGENTS.md');
        await writeFile(global, 'global rule', 'utf8');
        const prompt = await buildHappyHarnessSystemPrompt({
            providerKind: 'claude',
            providerId: 'happy',
            model: 'claude-opus-5',
            permissionMode: 'read_only',
            workspacePath: root,
            platform: 'darwin',
            shell: '/bin/zsh',
            osVersion: 'test-os',
            globalAgentsMdPath: global,
        });
        expect(prompt).toContain('You are an interactive agent that helps users with software engineering tasks.');
        expect(prompt).toContain('# Global AGENTS.md instructions');
        expect(prompt).toContain('global rule');
        expect(prompt).toContain('Read only: only read tools are available.');
    });
});
