import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
    buildAgentsMdSupersedingNotice,
    buildHappyHarnessSystemPrompt,
    collectAgentsMdSnapshot,
} from './systemPrompt';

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
            skillRoots: [],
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
            skillRoots: [],
        });
        expect(prompt).toContain('You are an interactive agent that helps users with software engineering tasks.');
        expect(prompt).toContain('# Global AGENTS.md instructions');
        expect(prompt).toContain('global rule');
        expect(prompt).toContain('Read only: you may inspect files and use read-only tools.');
    });

    it('uses the Codex prompt and tool guidance for Codex providers', async () => {
        const root = await makeWorkspace();
        const prompt = await buildHappyHarnessSystemPrompt({
            providerKind: 'codex',
            providerId: 'happy',
            model: 'gpt-6.2-sol',
            permissionMode: 'auto',
            workspacePath: root,
            platform: 'darwin',
            shell: '/bin/zsh',
            osVersion: 'test-os',
            globalAgentsMdPath: join(root, 'missing-global.md'),
            skillRoots: [],
        });
        expect(prompt).toContain('You are Codex, a coding agent based on GPT-5.');
        expect(prompt).toContain('exec_command');
        expect(prompt).toContain('apply_patch');
        expect(prompt).toContain('write_stdin');
        expect(prompt).toContain('kill_session');
    });

    it('uses the captured Grok Build prompt and Grok tool names', async () => {
        const root = await makeWorkspace();
        const prompt = await buildHappyHarnessSystemPrompt({
            providerKind: 'grok',
            providerId: 'happy',
            model: 'grok-4.6',
            permissionMode: 'auto',
            workspacePath: root,
            platform: 'darwin',
            shell: '/bin/zsh',
            osVersion: 'test-os',
            globalAgentsMdPath: join(root, 'missing-global.md'),
            skillRoots: [],
        });
        expect(prompt).toContain('You are Grok 4.5 released by xAI.');
        expect(prompt).toContain('<user_query>');
        expect(prompt).toContain('Use todo_write for multi-step work');
        expect(prompt).not.toContain('You are Happy Agent, built by Happy, an interactive agent');
    });

    it('delivers changed AGENTS.md content as a superseding system notice', async () => {
        const root = await makeWorkspace();
        const options = {
            providerId: 'happy',
            permissionMode: 'auto' as const,
            workspacePath: root,
            platform: 'darwin',
            happyHomeDir: root,
            globalAgentsMdPath: join(root, 'missing-global.md'),
            skillRoots: [],
        };
        await writeFile(join(root, 'AGENTS.md'), 'first rule', 'utf8');
        const first = await collectAgentsMdSnapshot(options);
        await writeFile(join(root, 'AGENTS.md'), 'second rule', 'utf8');
        const second = await collectAgentsMdSnapshot(options);

        expect(buildAgentsMdSupersedingNotice(first, first)).toBeUndefined();
        const notice = buildAgentsMdSupersedingNotice(first, second);
        expect(notice?.role).toBe('system');
        const text = notice?.content
            .filter((block): block is { type: 'text'; text: string } => block.type === 'text')
            .map((block) => block.text)
            .join('\n') ?? '';
        expect(text).toContain('supersedes the earlier copy');
        expect(text).toContain('second rule');
        expect(text).not.toContain('first rule');

        await rm(join(root, 'AGENTS.md'));
        const removed = await collectAgentsMdSnapshot(options);
        const removal = buildAgentsMdSupersedingNotice(second, removed);
        expect(removal?.content[0]).toMatchObject({ type: 'text' });
        expect(JSON.stringify(removal)).toContain('was removed');
    });

    it('includes available models, sandbox boundaries, and installed skills', async () => {
        const root = await makeWorkspace();
        const skillsRoot = join(root, 'installed-skills');
        await mkdir(join(skillsRoot, 'code-review'), { recursive: true });
        await writeFile(
            join(skillsRoot, 'code-review', 'SKILL.md'),
            '---\nname: Code Review\ndescription: Review a diff for correctness\n---\n# Code Review\nRead the diff.',
            'utf8',
        );
        const prompt = await buildHappyHarnessSystemPrompt({
            providerKind: 'claude',
            providerId: 'happy',
            model: 'claude-sonnet-5',
            permissionMode: 'workspace_write',
            workspacePath: root,
            platform: 'darwin',
            shell: '/bin/zsh',
            osVersion: 'test-os',
            happyHomeDir: root,
            globalAgentsMdPath: join(root, 'missing-global.md'),
            skillRoots: [skillsRoot],
            availableModels: ['Sonnet', 'Opus', 'Sonnet'],
            sandbox: {
                enabled: true,
                sessionIsolation: 'workspace',
                customWritePaths: [],
                denyReadPaths: ['~/.ssh'],
                extraWritePaths: ['/tmp'],
                denyWritePaths: ['.env'],
                networkMode: 'custom',
                allowedDomains: ['api.anthropic.com'],
                deniedDomains: ['example.com'],
                allowLocalBinding: false,
            },
        });
        expect(prompt).toContain('Available models: Sonnet, Opus');
        expect(prompt).toContain('# Sandbox');
        expect(prompt).toContain('Filesystem isolation: workspace');
        expect(prompt).toContain('Network: custom (allowed domains: api.anthropic.com; denied domains: example.com)');
        expect(prompt).toContain('Denied write paths: .env');
        expect(prompt).toContain('# Skills');
        expect(prompt).toContain('Code Review — Review a diff for correctness');
        expect(prompt).toContain(join(skillsRoot, 'code-review', 'SKILL.md'));
    });
});
