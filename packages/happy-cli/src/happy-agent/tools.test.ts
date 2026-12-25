import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
    withAgentConfig,
    withAgentPermissionMode,
    type AgentPermissionMode,
    type AnyAgentTool,
} from '@slopus/happy-agent-base';
import { createRootContext, type Context } from '@steve.kite/stdlib';
import { afterEach, describe, expect, it } from 'vitest';

import { createHappyHarnessTools, happyHarnessToolSurface } from './tools';
import { createHappyToolSandbox } from './toolSandbox';

const roots: string[] = [];

async function makeWorkspace() {
    const root = await mkdtemp(join(tmpdir(), 'happy-agent-tools-'));
    roots.push(root);
    return root;
}

function ctxFor(root: string, mode: AgentPermissionMode): Context {
    const base = withAgentConfig(createRootContext(), {
        environment: {
            osVersion: 'test',
            platform: 'darwin',
            workingDirectory: root,
            shell: '/bin/bash',
        },
    });
    return withAgentPermissionMode(base, mode);
}

function toolNamed(tools: AnyAgentTool[], name: string): AnyAgentTool {
    const tool = tools.find((candidate) => candidate.name === name);
    if (!tool) throw new Error(`missing tool ${name}`);
    return tool;
}

async function run(tool: AnyAgentTool, ctx: Context, args: unknown): Promise<unknown> {
    return await tool.execute(ctx, args as never, {
        id: 'call-1',
        kv: {} as never,
        commit: async (value: unknown) => value,
    } as never);
}

afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('Happy harness tools', () => {
    it('writes, reads, edits, lists, and searches files inside the workspace', async () => {
        const root = await makeWorkspace();
        const ctx = ctxFor(root, 'workspace_write');
        const tools = createHappyHarnessTools();

        const writeResult = await run(toolNamed(tools, 'write_file'), ctx, {
            path: 'src/hello.ts',
            content: 'export const value = 1;\n// needle\n',
        }) as { bytes: number; created: boolean };
        expect(writeResult.created).toBe(true);
        expect(await readFile(join(root, 'src/hello.ts'), 'utf8')).toContain('needle');

        const readResult = await run(toolNamed(tools, 'read_file'), ctx, {
            path: 'src/hello.ts',
            offset: 2,
            limit: 1,
        }) as { content: string; total_lines: number };
        expect(readResult.content).toBe('// needle');
        expect(readResult.total_lines).toBe(3);

        const editResult = await run(toolNamed(tools, 'edit_file'), ctx, {
            path: 'src/hello.ts',
            old_string: 'value = 1',
            new_string: 'value = 2',
        }) as { replacements: number };
        expect(editResult.replacements).toBe(1);
        expect(await readFile(join(root, 'src/hello.ts'), 'utf8')).toContain('value = 2');

        const listResult = await run(toolNamed(tools, 'list_files'), ctx, { depth: 2 }) as { entries: string[] };
        expect(listResult.entries).toContain('src/');
        expect(listResult.entries).toContain('src/hello.ts');

        const searchResult = await run(toolNamed(tools, 'search_files'), ctx, { pattern: 'value = \\d' }) as { matches: string[] };
        expect(searchResult.matches).toEqual(['src/hello.ts:1:export const value = 2;']);
    });

    it('refuses writes outside the workspace in workspace_write mode', async () => {
        const root = await makeWorkspace();
        const outside = await makeWorkspace();
        const ctx = ctxFor(root, 'workspace_write');
        const tools = createHappyHarnessTools();
        await expect(run(toolNamed(tools, 'write_file'), ctx, {
            path: join(outside, 'escape.txt'),
            content: 'nope',
        })).rejects.toThrow(/outside the workspace/);
    });

    it('runs bash in the workspace and reports its output and exit code', async () => {
        const root = await makeWorkspace();
        await writeFile(join(root, 'note.txt'), 'hello', 'utf8');
        const ctx = ctxFor(root, 'full_access');
        const tools = createHappyHarnessTools();

        const ok = await run(toolNamed(tools, 'bash'), ctx, { command: 'cat note.txt' }) as {
            stdout: string;
            exit_code: number;
        };
        expect(ok.exit_code).toBe(0);
        expect(ok.stdout.trim()).toBe('hello');

        const failed = await run(toolNamed(tools, 'bash'), ctx, { command: 'exit 3' }) as { exit_code: number };
        expect(failed.exit_code).toBe(3);
    });

    it('refuses bash and edits in read_only mode', async () => {
        const root = await makeWorkspace();
        const ctx = ctxFor(root, 'read_only');
        const tools = createHappyHarnessTools();
        await expect(run(toolNamed(tools, 'bash'), ctx, { command: 'pwd' })).rejects.toThrow(/read-only/);
        await expect(run(toolNamed(tools, 'write_file'), ctx, { path: 'x', content: 'y' })).rejects.toThrow(/read-only/);
    });

    it('enforces sandbox read/write restrictions and wraps bash commands', async () => {
        const root = await makeWorkspace();
        const sandboxRoot = await makeWorkspace();
        await writeFile(join(root, 'visible.txt'), 'visible', 'utf8');
        await writeFile(join(root, '.env'), 'SECRET=1', 'utf8');
        await writeFile(join(root, 'secret.txt'), 'hidden', 'utf8');
        const ctx = ctxFor(root, 'full_access');
        let wrappedCommand = '';
        const sandboxConfig = {
            enabled: true,
            workspaceRoot: root,
            sessionIsolation: 'workspace' as const,
            customWritePaths: [],
            denyReadPaths: [join(root, 'secret.txt')],
            extraWritePaths: [sandboxRoot],
            denyWritePaths: ['.env'],
            networkMode: 'allowed' as const,
            allowedDomains: [],
            deniedDomains: [],
            allowLocalBinding: true,
        };
        const sandbox = createHappyToolSandbox(sandboxConfig, root, async (command) => {
            wrappedCommand = command;
            return `printf sandboxed`;
        });
        const tools = createHappyHarnessTools({ sandbox });

        expect(await run(toolNamed(tools, 'read_file'), ctx, { path: 'visible.txt' })).toMatchObject({
            content: 'visible',
        });
        await expect(run(toolNamed(tools, 'read_file'), ctx, { path: 'secret.txt' }))
            .rejects.toThrow(/not readable in the sandbox/);
        await expect(run(toolNamed(tools, 'write_file'), ctx, { path: '.env', content: 'NOPE=1' }))
            .rejects.toThrow(/not writable in the sandbox/);
        expect(await readFile(join(root, '.env'), 'utf8')).toBe('SECRET=1');

        const list = await run(toolNamed(tools, 'list_files'), ctx, { depth: 2 }) as { entries: string[] };
        expect(list.entries).toContain('visible.txt');
        expect(list.entries).not.toContain('secret.txt');
        const search = await run(toolNamed(tools, 'search_files'), ctx, { pattern: 'hidden' }) as { matches: string[] };
        expect(search.matches).toEqual([]);

        const bash = await run(toolNamed(tools, 'bash'), ctx, { command: 'cat visible.txt' }) as { stdout: string };
        expect(wrappedCommand).toBe('cat visible.txt');
        expect(bash.stdout).toBe('sandboxed');
    });

    it('exposes the Claude Code-shaped native tool surface for Claude and DeepSeek models', async () => {
        const root = await makeWorkspace();
        const ctx = ctxFor(root, 'workspace_write');
        const tools = createHappyHarnessTools({ surface: 'claude' });
        expect(tools.map((tool) => tool.name)).toEqual(['Bash', 'Read', 'Edit', 'Write', 'Glob', 'Grep']);

        const writeResult = await run(toolNamed(tools, 'Write'), ctx, {
            file_path: 'src/hello.ts',
            content: 'export const value = 1;\n// needle\n',
        }) as { created: boolean };
        expect(writeResult.created).toBe(true);
        await writeFile(join(root, 'src', 'other.ts'), 'export const other = 3;\n', 'utf8');

        const readResult = await run(toolNamed(tools, 'Read'), ctx, {
            file_path: join(root, 'src', 'hello.ts'),
            offset: 2,
            limit: 1,
        }) as { content: string; start_line: number; total_lines: number; returned_lines: number };
        expect(readResult.content).toBe('// needle');
        expect(readResult.start_line).toBe(2);
        expect(readResult.total_lines).toBe(2);
        expect(readResult.returned_lines).toBe(1);

        const editResult = await run(toolNamed(tools, 'Edit'), ctx, {
            file_path: 'src/hello.ts',
            old_string: 'value = 1',
            new_string: 'value = 2',
        }) as { replacements: number };
        expect(editResult.replacements).toBe(1);
        expect(await readFile(join(root, 'src', 'hello.ts'), 'utf8')).toContain('value = 2');

        const globResult = await run(toolNamed(tools, 'Glob'), ctx, { pattern: '**/*.ts' }) as { files: string[] };
        expect(globResult.files).toEqual(expect.arrayContaining([
            join(root, 'src', 'hello.ts'),
            join(root, 'src', 'other.ts'),
        ]));

        const grepResult = await run(toolNamed(tools, 'Grep'), ctx, {
            pattern: 'value = \\d',
            path: 'src',
            output_mode: 'content',
        }) as { text: string; matched_files: number; match_count: number };
        expect(grepResult.matched_files).toBe(1);
        expect(grepResult.match_count).toBe(1);
        expect(grepResult.text).toContain('hello.ts:1:export const value = 2;');

        const bash = await run(toolNamed(tools, 'Bash'), ctx, { command: 'cat src/hello.ts', timeout: 5000 }) as {
            stdout: string;
            exit_code: number;
        };
        expect(bash.exit_code).toBe(0);
        expect(bash.stdout).toContain('value = 2');
    });

    it('classifies provider kinds to the native Claude tool surface', () => {
        expect(happyHarnessToolSurface('claude')).toBe('claude');
        expect(happyHarnessToolSurface('openai_compatible')).toBe('claude');
        expect(happyHarnessToolSurface('codex')).toBe('legacy');
        expect(happyHarnessToolSurface('grok')).toBe('legacy');
    });
});
