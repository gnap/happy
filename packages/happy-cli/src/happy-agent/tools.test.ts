import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import {
    withAgentConfig,
    withAgentPermissionMode,
    type AgentPermissionMode,
    type AnyAgentTool,
} from '@slopus/happy-agent-base';
import { createRootContext, withLifetime, type Context } from '@steve.kite/stdlib';
import { afterEach, describe, expect, it } from 'vitest';

import { createHappyHarnessTools, happyHarnessToolSurface } from './tools';
import { HappyHarnessProcessRegistry } from './backgroundProcesses';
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

    it('yields a timed-out pipeline to the background instead of hanging on its stdout', async () => {
        const root = await makeWorkspace();
        const ctx = ctxFor(root, 'full_access');
        const tools = createHappyHarnessTools();

        const startedAt = Date.now();
        const result = await run(toolNamed(tools, 'bash'), ctx, {
            command: 'sleep 30 | cat',
            timeout_ms: 1000,
        }) as { timed_out: boolean; backgroundTaskId?: string; status?: string };
        expect(result.timed_out).toBe(true);
        expect(result.backgroundTaskId).toBeTypeOf('string');
        expect(result.status).toBe('running');
        expect(Date.now() - startedAt).toBeLessThan(5000);

        try {
            const output = await run(toolNamed(tools, 'bash_output'), ctx, {
                task_id: result.backgroundTaskId,
                block: false,
            }) as { status: string; task_id: string };
            expect(output).toMatchObject({ task_id: result.backgroundTaskId, status: 'running' });
        } finally {
            const stopped = await run(toolNamed(tools, 'kill_bash'), ctx, {
                task_id: result.backgroundTaskId,
            }) as { stopped: boolean };
            expect(stopped.stopped).toBe(true);
        }
    });

    it('marks long-running shell and wait tools steerable', () => {
        const legacy = createHappyHarnessTools();
        expect(toolNamed(legacy, 'bash').steerable).toBe(true);
        expect(toolNamed(legacy, 'bash_output').steerable).toBe(true);
        expect(toolNamed(legacy, 'bash_input').steerable).toBe(true);
        const claude = createHappyHarnessTools({ surface: 'claude' });
        expect(toolNamed(claude, 'Bash').steerable).toBe(true);
        expect(toolNamed(claude, 'TaskOutput').steerable).toBe(true);
        expect(toolNamed(claude, 'BashInput').steerable).toBe(true);
        const codex = createHappyHarnessTools({ surface: 'codex' });
        expect(toolNamed(codex, 'exec_command').steerable).toBe(true);
        expect(toolNamed(codex, 'write_stdin').steerable).toBe(true);
    });

    it('aborts a running Claude Bash promptly when its lifetime is cancelled', async () => {
        const root = await makeWorkspace();
        const controller = new AbortController();
        const ctx = withLifetime(ctxFor(root, 'full_access'), controller.signal);
        const tools = createHappyHarnessTools({ surface: 'claude' });
        const startedAt = Date.now();
        const pending = run(toolNamed(tools, 'Bash'), ctx, {
            command: 'sleep 30',
            timeout: 60_000,
        }) as Promise<{ aborted: boolean; timed_out: boolean }>;
        setTimeout(() => controller.abort(), 50);
        const result = await pending;
        expect(result.aborted).toBe(true);
        expect(result.timed_out).toBe(false);
        expect(Date.now() - startedAt).toBeLessThan(5000);
    });

    it('stops a TaskOutput wait when steering cancels the tool lifetime', async () => {
        const root = await makeWorkspace();
        const tools = createHappyHarnessTools({ surface: 'claude' });
        const baseCtx = ctxFor(root, 'workspace_write');
        const started = await run(toolNamed(tools, 'Bash'), baseCtx, {
            command: 'sleep 30',
            run_in_background: true,
        }) as { backgroundTaskId: string };
        try {
            const controller = new AbortController();
            const waitCtx = withLifetime(baseCtx, controller.signal);
            const startedAt = Date.now();
            const pending = run(toolNamed(tools, 'TaskOutput'), waitCtx, {
                task_id: started.backgroundTaskId,
                block: true,
                timeout: 60_000,
            }) as Promise<{ status: string; task_id: string }>;
            setTimeout(() => controller.abort(), 50);
            const snapshot = await pending;
            expect(snapshot.status).toBe('running');
            expect(snapshot.task_id).toBe(started.backgroundTaskId);
            expect(Date.now() - startedAt).toBeLessThan(5000);
        } finally {
            await run(toolNamed(tools, 'TaskStop'), baseCtx, {
                task_id: started.backgroundTaskId,
            });
        }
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
        expect(tools.map((tool) => tool.name)).toEqual(['Bash', 'Read', 'Edit', 'Write', 'Glob', 'Grep', 'TaskOutput', 'BashInput', 'TaskStop']);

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

    it('returns a quick run_in_background command directly within the start grace', async () => {
        const root = await makeWorkspace();
        const ctx = ctxFor(root, 'workspace_write');
        const registry = new HappyHarnessProcessRegistry({ resolveAgentId: () => 'session-1' });
        const tools = createHappyHarnessTools({ surface: 'claude', processes: registry });
        const startedAt = Date.now();
        const result = await run(toolNamed(tools, 'Bash'), ctx, {
            command: 'printf quick-bg',
            run_in_background: true,
        }) as { backgroundTaskId?: string; status?: string; exit_code: number | null; stdout: string };
        expect(result.backgroundTaskId).toBeUndefined();
        expect(result.status).toBe('exited');
        expect(result.exit_code).toBe(0);
        expect(result.stdout).toBe('quick-bg');
        expect(Date.now() - startedAt).toBeLessThan(2500);
        expect(registry.list('session-1')).toEqual([]);
    });

    it('lets Claude BashInput write stdin to a backgrounded shell', async () => {
        const root = await makeWorkspace();
        const ctx = ctxFor(root, 'workspace_write');
        const tools = createHappyHarnessTools({ surface: 'claude' });
        const started = await run(toolNamed(tools, 'Bash'), ctx, {
            command: 'read line; printf "got:%s\\n" "$line"',
            timeout: 1000,
        }) as { backgroundTaskId?: string };
        expect(started.backgroundTaskId).toBeTypeOf('string');

        const inputResult = await run(toolNamed(tools, 'BashInput'), ctx, {
            bash_id: started.backgroundTaskId,
            input: 'hello\n',
            timeout: 2000,
        }) as { bash_id: string; output: string; status: string };
        expect(inputResult.bash_id).toBe(started.backgroundTaskId);
        expect(inputResult.output).toContain('got:hello');

        const output = await run(toolNamed(tools, 'TaskOutput'), ctx, {
            task_id: started.backgroundTaskId,
            block: true,
            timeout: 2000,
        }) as { status: string; exit_code: number | null; output: string };
        expect(output.status).toBe('exited');
        expect(output.exit_code).toBe(0);
        expect(output.output).toContain('got:hello');
    });

    it('lets legacy bash_input write stdin to a backgrounded shell', async () => {
        const root = await makeWorkspace();
        const ctx = ctxFor(root, 'workspace_write');
        const tools = createHappyHarnessTools();
        const started = await run(toolNamed(tools, 'bash'), ctx, {
            command: 'read line; printf "got:%s\\n" "$line"',
            timeout_ms: 1000,
        }) as { backgroundTaskId?: string };
        expect(started.backgroundTaskId).toBeTypeOf('string');

        const inputResult = await run(toolNamed(tools, 'bash_input'), ctx, {
            task_id: started.backgroundTaskId,
            input: 'hello\n',
            timeout: 2000,
        }) as { task_id: string; output: string };
        expect(inputResult.task_id).toBe(started.backgroundTaskId);
        expect(inputResult.output).toContain('got:hello');

        const output = await run(toolNamed(tools, 'bash_output'), ctx, {
            task_id: started.backgroundTaskId,
            block: true,
            timeout: 2000,
        }) as { status: string; exit_code: number | null; output: string };
        expect(output.status).toBe('exited');
        expect(output.exit_code).toBe(0);
        expect(output.output).toContain('got:hello');
    });

    it('runs Claude Bash in the background and exposes TaskOutput/TaskStop with the registry', async () => {
        const root = await makeWorkspace();
        const ctx = ctxFor(root, 'workspace_write');
        const registry = new HappyHarnessProcessRegistry({ resolveAgentId: () => 'session-1' });
        const tools = createHappyHarnessTools({ surface: 'claude', processes: registry });
        const started = await run(toolNamed(tools, 'Bash'), ctx, {
            command: 'printf claude-bg; sleep 30',
            run_in_background: true,
        }) as { backgroundTaskId?: string; process_id?: string; status?: string; exit_code: number | null };
        expect(started.backgroundTaskId).toBeTypeOf('string');
        expect(started.process_id).toBe(started.backgroundTaskId);
        expect(started.status).toBe('running');
        expect(started.exit_code).toBeNull();
        expect(registry.list('session-1')).toMatchObject([{
            id: started.backgroundTaskId,
            agentId: 'session-1',
            command: 'printf claude-bg; sleep 30',
            status: 'running',
        }]);

        let output: { task_id: string; status: string; stdout: string; output: string } | null = null;
        for (let attempt = 0; attempt < 40; attempt += 1) {
            output = await run(toolNamed(tools, 'TaskOutput'), ctx, {
                task_id: started.backgroundTaskId,
                block: false,
            }) as { task_id: string; status: string; stdout: string; output: string };
            if (output.stdout.includes('claude-bg')) break;
            await new Promise((resolve) => setTimeout(resolve, 50));
        }
        expect(output).toMatchObject({ task_id: started.backgroundTaskId, status: 'running' });
        expect(output?.stdout).toContain('claude-bg');
        expect(output?.output).toContain('claude-bg');

        const stopped = await run(toolNamed(tools, 'TaskStop'), ctx, {
            task_id: started.backgroundTaskId,
        }) as { task_id: string; stopped: boolean; status: string };
        expect(stopped).toMatchObject({
            task_id: started.backgroundTaskId,
            stopped: true,
            status: 'exited',
        });
        expect(registry.list('session-1')[0]).toMatchObject({
            id: started.backgroundTaskId,
            status: 'exited',
            endedAt: expect.any(Number),
        });
    });

    it('runs legacy bash in the background and exposes bash_output/kill_bash with the registry', async () => {
        const root = await makeWorkspace();
        const ctx = ctxFor(root, 'workspace_write');
        const registry = new HappyHarnessProcessRegistry({ resolveAgentId: () => 'session-1' });
        const tools = createHappyHarnessTools({ processes: registry });
        const started = await run(toolNamed(tools, 'bash'), ctx, {
            command: 'printf legacy-bg; sleep 30',
            run_in_background: true,
        }) as { backgroundTaskId?: string; process_id?: string; status?: string; exit_code: number | null };
        expect(started.backgroundTaskId).toBeTypeOf('string');
        expect(started.process_id).toBe(started.backgroundTaskId);
        expect(started.status).toBe('running');
        expect(started.exit_code).toBeNull();
        expect(registry.list('session-1')).toMatchObject([{
            id: started.backgroundTaskId,
            agentId: 'session-1',
            command: 'printf legacy-bg; sleep 30',
            status: 'running',
        }]);

        let output: { task_id: string; status: string; stdout: string; output: string } | null = null;
        for (let attempt = 0; attempt < 40; attempt += 1) {
            output = await run(toolNamed(tools, 'bash_output'), ctx, {
                task_id: started.backgroundTaskId,
                block: false,
            }) as { task_id: string; status: string; stdout: string; output: string };
            if (output.stdout.includes('legacy-bg')) break;
            await new Promise((resolve) => setTimeout(resolve, 50));
        }
        expect(output).toMatchObject({ task_id: started.backgroundTaskId, status: 'running' });
        expect(output?.stdout).toContain('legacy-bg');
        expect(output?.output).toContain('legacy-bg');

        const stopped = await run(toolNamed(tools, 'kill_bash'), ctx, {
            task_id: started.backgroundTaskId,
        }) as { task_id: string; stopped: boolean; status: string };
        expect(stopped).toMatchObject({ task_id: started.backgroundTaskId, stopped: true, status: 'exited' });
        expect(registry.list('session-1')[0]).toMatchObject({
            id: started.backgroundTaskId,
            status: 'exited',
            endedAt: expect.any(Number),
        });
    });

    it('classifies provider kinds to their native tool surface', () => {
        expect(happyHarnessToolSurface('claude')).toBe('claude');
        expect(happyHarnessToolSurface('openai_compatible')).toBe('claude');
        expect(happyHarnessToolSurface('codex')).toBe('codex');
        expect(happyHarnessToolSurface('grok')).toBe('grok');
    });

    it('exposes the Grok-native tool surface with server search and shared executors', async () => {
        const root = await makeWorkspace();
        const ctx = ctxFor(root, 'workspace_write');
        const tools = createHappyHarnessTools({ surface: 'grok' });
        expect(tools.map((tool) => tool.name)).toEqual([
            'run_terminal_command',
            'read_file',
            'search_replace',
            'list_dir',
            'grep',
            'write',
            'get_command_or_subagent_output',
            'kill_command_or_subagent',
            'web_search',
            'x_search',
        ]);
        expect(toolNamed(tools, 'web_search').server).toEqual({ type: 'web_search' });
        expect(toolNamed(tools, 'x_search').server).toEqual({ type: 'x_search' });

        await run(toolNamed(tools, 'write'), ctx, { file_path: 'src/grok.ts', content: 'const value = 1;\n// needle\n' });
        expect(await readFile(join(root, 'src/grok.ts'), 'utf8')).toContain('needle');
        const read = await run(toolNamed(tools, 'read_file'), ctx, { target_file: 'src/grok.ts' }) as {
            content: string;
        };
        expect(read.content).toContain('// needle');
        const replaced = await run(toolNamed(tools, 'search_replace'), ctx, {
            file_path: 'src/grok.ts',
            old_string: 'value = 1',
            new_string: 'value = 2',
        }) as { replacements: number };
        expect(replaced.replacements).toBe(1);
        const listed = await run(toolNamed(tools, 'list_dir'), ctx, { target_directory: 'src' }) as {
            entries: string[];
        };
        expect(listed.entries).toContain('grok.ts');
        const searched = await run(toolNamed(tools, 'grep'), ctx, { pattern: 'value = \\d', path: 'src' }) as {
            matches: string[];
        };
        expect(searched.matches.join('\n')).toContain('grok.ts');
        const terminal = await run(toolNamed(tools, 'run_terminal_command'), ctx, {
            command: 'printf grok-ok',
            description: 'Print a marker',
            timeout: 2000,
        }) as { stdout: string; exit_code: number };
        expect(terminal.exit_code).toBe(0);
        expect(terminal.stdout).toContain('grok-ok');
    });

    it('exposes the Codex-native tool surface with exec sessions and patch grammar', async () => {
        const root = await makeWorkspace();
        const ctx = ctxFor(root, 'workspace_write');
        const tools = createHappyHarnessTools({ surface: 'codex' });
        expect(tools.map((tool) => tool.name)).toEqual([
            'exec_command',
            'apply_patch',
            'write_stdin',
            'kill_session',
            'view_image',
        ]);

        const applyPatch = toolNamed(tools, 'apply_patch');
        expect(applyPatch.grammar).toMatchObject({ type: 'lark' });
        const patch = [
            '*** Begin Patch',
            '*** Add File: note.txt',
            '+hello',
            '+world',
            '*** End Patch',
        ].join('\n');
        const patched = await run(applyPatch, ctx, { input: patch }) as {
            files: Array<{ path: string; action: string }>;
        };
        expect(patched.files).toEqual([{ path: 'note.txt', action: 'add' }]);
        expect(await readFile(join(root, 'note.txt'), 'utf8')).toBe('hello\nworld\n');

        await writeFile(join(root, 'old.txt'), 'keep\nold\nkeep\n', 'utf8');
        await writeFile(join(root, 'remove.txt'), 'gone\n', 'utf8');
        const updatePatch = [
            '*** Begin Patch',
            '*** Update File: old.txt',
            '@@',
            ' keep',
            '-old',
            '+new',
            ' keep',
            '*** Delete File: remove.txt',
            '*** End Patch',
        ].join('\n');
        const updated = await run(applyPatch, ctx, { input: updatePatch }) as {
            files: Array<{ path: string; action: string }>;
        };
        expect(updated.files.map((file) => file.action)).toEqual(['update', 'delete']);
        expect(await readFile(join(root, 'old.txt'), 'utf8')).toBe('keep\nnew\nkeep\n');
        await expect(readFile(join(root, 'remove.txt'), 'utf8')).rejects.toThrow();

        const foreground = await run(toolNamed(tools, 'exec_command'), ctx, {
            cmd: 'printf codex-ok',
            yield_time_ms: 2000,
        }) as { output: string; exit_code: number; session_id?: number };
        expect(foreground.output).toContain('codex-ok');
        expect(foreground.exit_code).toBe(0);
        expect(foreground.session_id).toBeUndefined();

        const background = await run(toolNamed(tools, 'exec_command'), ctx, {
            cmd: 'printf ready; sleep 5',
            yield_time_ms: 200,
        }) as { output: string; session_id: number };
        expect(background.session_id).toBeTypeOf('number');
        expect(background.output).toContain('ready');

        const poll = await run(toolNamed(tools, 'write_stdin'), ctx, {
            session_id: background.session_id,
            yield_time_ms: 100,
        }) as { session_id?: number };
        expect(poll.session_id).toBe(background.session_id);

        const killed = await run(toolNamed(tools, 'kill_session'), ctx, {
            session_id: background.session_id,
        }) as { killed: boolean };
        expect(killed.killed).toBe(true);

        const inputSession = await run(toolNamed(tools, 'exec_command'), ctx, {
            cmd: 'read line; printf "got:%s\\n" "$line"',
            yield_time_ms: 200,
        }) as { session_id?: number };
        expect(inputSession.session_id).toBeTypeOf('number');
        const reply = await run(toolNamed(tools, 'write_stdin'), ctx, {
            session_id: inputSession.session_id!,
            chars: 'hello\n',
            yield_time_ms: 2000,
        }) as { output: string; exit_code?: number };
        expect(reply.output).toContain('got:hello');
        expect(reply.exit_code).toBe(0);

        const png = Buffer.from(
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
            'base64',
        );
        await writeFile(join(root, 'pixel.png'), png);
        const imageTool = toolNamed(tools, 'view_image');
        const viewed = await run(imageTool, ctx, { path: 'pixel.png' }) as {
            path: string;
            mime_type: string;
            data: string;
            bytes: number;
        };
        expect(viewed.path).toBe('pixel.png');
        expect(viewed.mime_type).toBe('image/png');
        expect(viewed.data).toBe(png.toString('base64'));
        expect(imageTool.toLLM(viewed).some((block) => block.type === 'image')).toBe(true);
    });

    it('registers yielded Codex exec sessions as background processes and settles them on stop', async () => {
        const root = await makeWorkspace();
        const ctx = ctxFor(root, 'workspace_write');
        const registry = new HappyHarnessProcessRegistry({
            resolveAgentId: () => 'session-1',
        });
        const tools = createHappyHarnessTools({ surface: 'codex', processes: registry });
        const foreground = await run(toolNamed(tools, 'exec_command'), ctx, {
            cmd: 'printf foreground',
            yield_time_ms: 1000,
        }) as { output: string; session_id?: number };
        expect(foreground.output).toContain('foreground');
        expect(foreground.session_id).toBeUndefined();
        expect(registry.list('session-1')).toEqual([]);

        const background = await run(toolNamed(tools, 'exec_command'), ctx, {
            cmd: 'printf background; sleep 35',
            yield_time_ms: 200,
        }) as { output: string; session_id: number };
        expect(background.session_id).toBeTypeOf('number');
        expect(background.output).toContain('background');
        const listed = registry.list('session-1');
        expect(listed).toHaveLength(1);
        expect(listed[0]).toMatchObject({
            id: String(background.session_id),
            agentId: 'session-1',
            command: 'printf background; sleep 35',
            status: 'running',
            exitCode: null,
            endedAt: null,
        });

        const stopped = await registry.stop(String(background.session_id), 'session-1');
        expect(stopped).toMatchObject({
            id: String(background.session_id),
            status: 'exited',
            endedAt: expect.any(Number),
        });
        expect(registry.runningCount('session-1')).toBe(0);
        expect(registry.list('session-1')).toHaveLength(1);
    });

    it('does not create sessions for read_only Codex tools', async () => {
        const root = await makeWorkspace();
        const ctx = ctxFor(root, 'read_only');
        const tools = createHappyHarnessTools({ surface: 'codex' });
        await expect(run(toolNamed(tools, 'exec_command'), ctx, { cmd: 'pwd' }))
            .rejects.toThrow(/read-only/);
        await expect(run(toolNamed(tools, 'apply_patch'), ctx, {
            input: '*** Begin Patch\n*** Add File: x.txt\n+x\n*** End Patch',
        })).rejects.toThrow(/read-only/);
    });
});
