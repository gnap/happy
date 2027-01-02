import { spawn, type ChildProcess, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { mkdir, readdir, readFile, stat, unlink, writeFile } from 'node:fs/promises';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';

import { createId } from '@paralleldrive/cuid2';
import { agentEnvironment, agentId, agentPermissionMode, defineAgentTool, type AnyAgentTool } from '@slopus/happy-agent-base';
import { grok_4_5_tools, grok_server_tools, type SessionTool } from '@slopus/happy-providers';
import { Type } from '@sinclair/typebox';
import type { Context } from '@steve.kite/stdlib';
import type { HappyToolSandbox } from './toolSandbox';
import type { HappyHarnessBackgroundProcesses } from './backgroundProcesses';
import { expandUserPath, normalizeWorkspaceDirectory } from '@/utils/userPath';

const MAX_READ_CHARS = 200_000;
const MAX_TOOL_OUTPUT_CHARS = 30_000;
const MAX_LIST_ENTRIES = 500;
const MAX_SEARCH_MATCHES = 200;
const DEFAULT_BASH_TIMEOUT_MS = 120_000;
const MAX_BASH_TIMEOUT_MS = 600_000;
const SKIPPED_DIRS = new Set(['node_modules', '.git', 'dist', 'build', '.next', '.turbo']);
const BINARY_EXTENSIONS = new Set([
    '.png', '.jpg', '.jpeg', '.gif', '.webp', '.ico', '.pdf', '.zip', '.gz', '.tar',
    '.mp3', '.mp4', '.mov', '.woff', '.woff2', '.ttf', '.otf', '.wasm', '.sqlite',
]);

function workspaceRoot(ctx: Context): string {
    return normalizeWorkspaceDirectory(agentEnvironment(ctx)?.workingDirectory ?? process.cwd());
}

function resolveInputPath(ctx: Context, input: string): string {
    return resolve(workspaceRoot(ctx), expandUserPath(input));
}

function isInside(root: string, target: string): boolean {
    return target === root || target.startsWith(root.endsWith(sep) ? root : root + sep);
}

function requireWritablePath(ctx: Context, input: string): string {
    const mode = agentPermissionMode(ctx);
    if (mode === 'read_only') {
        throw new Error('This session is read-only.');
    }
    const target = resolveInputPath(ctx, input);
    if (mode === 'workspace_write' && !isInside(workspaceRoot(ctx), target)) {
        throw new Error(`Path is outside the workspace: ${target}`);
    }
    return target;
}

function truncate(text: string, max = MAX_TOOL_OUTPUT_CHARS): string {
    if (text.length <= max) return text;
    return `${text.slice(0, max)}\n…[truncated ${text.length - max} chars]`;
}

function displayPath(ctx: Context, target: string): string {
    const rel = relative(workspaceRoot(ctx), target);
    return rel && !rel.startsWith('..') ? rel : target;
}

async function listFiles(
    root: string,
    depth: number,
    entries: string[],
    sandbox: HappyToolSandbox | undefined,
    prefix = '',
): Promise<void> {
    if (entries.length >= MAX_LIST_ENTRIES) return;
    const current = prefix ? join(root, prefix) : root;
    let children;
    try {
        children = await readdir(current, { withFileTypes: true });
    } catch {
        return;
    }
    for (const child of children) {
        if (entries.length >= MAX_LIST_ENTRIES) return;
        if (child.name.startsWith('.') && child.name !== '.') {
            if (child.name === '.git' || child.name === '.expo') continue;
        }
        const rel = prefix ? `${prefix}/${child.name}` : child.name;
        if (sandbox && !sandbox.allowsRead(join(current, child.name))) continue;
        if (child.isDirectory()) {
            entries.push(`${rel}/`);
            if (depth > 1 && !SKIPPED_DIRS.has(child.name)) {
                await listFiles(root, depth - 1, entries, sandbox, rel);
            }
        } else if (child.isFile()) {
            entries.push(rel);
        }
    }
}

async function searchDirectory(
    root: string,
    regex: RegExp,
    matches: string[],
    maxMatches: number,
    sandbox: HappyToolSandbox | undefined,
    prefix = '',
): Promise<void> {
    if (matches.length >= maxMatches) return;
    const current = prefix ? join(root, prefix) : root;
    let children;
    try {
        children = await readdir(current, { withFileTypes: true });
    } catch {
        return;
    }
    for (const child of children) {
        if (matches.length >= maxMatches) return;
        if (SKIPPED_DIRS.has(child.name)) continue;
        if (child.name.startsWith('.') && child.name !== '.') continue;
        const rel = prefix ? `${prefix}/${child.name}` : child.name;
        const childPath = join(current, child.name);
        if (sandbox && !sandbox.allowsRead(childPath)) continue;
        if (child.isDirectory()) {
            await searchDirectory(root, regex, matches, maxMatches, sandbox, rel);
        } else if (child.isFile() && !BINARY_EXTENSIONS.has(extname(child.name).toLowerCase())) {
            try {
                const content = await readFile(childPath, 'utf8');
                if (content.includes('\u0000')) continue;
                const lines = content.split(/\r?\n/);
                for (let index = 0; index < lines.length; index += 1) {
                    if (matches.length >= maxMatches) return;
                    if (regex.test(lines[index])) {
                        matches.push(`${rel}:${index + 1}:${lines[index].slice(0, 240)}`);
                    }
                }
            } catch {
                // Unreadable files are skipped rather than failing the whole search.
            }
        }
    }
}

const MAX_GLOB_RESULTS = 100;
const MAX_GLOB_WALK_FILES = 20_000;
const MAX_GREP_FILE_CHARS = 1_000_000;
const MAX_GREP_RESULTS = 10_000;
const MAX_GREP_OUTPUT_CHARS = 40_000;
const MAX_GREP_LINE_CHARS = 400;

function escapeGlobLiteral(value: string): string {
    return [...value]
        .map((character) => (/[.+^$()|[\]\\]/.test(character) ? `\\${character}` : character))
        .join('');
}

/** The small glob dialect models use: `**`, `*`, `?`, and `{a,b}`. */
function globToRegExp(pattern: string, options: { ignoreCase?: boolean } = {}): RegExp {
    const normalized = pattern.replaceAll('\\', '/');
    let expression = '';
    for (let index = 0; index < normalized.length; index += 1) {
        const character = normalized[index] ?? '';
        if (character === '*') {
            if (normalized[index + 1] === '*') {
                index += normalized[index + 2] === '/' ? 2 : 1;
                expression += normalized[index] === '/' ? '(?:[^/]*/)*' : '.*';
                continue;
            }
            expression += '[^/]*';
            continue;
        }
        if (character === '?') {
            expression += '[^/]';
            continue;
        }
        if (character === '{') {
            const close = normalized.indexOf('}', index);
            if (close > index) {
                const alternatives = normalized.slice(index + 1, close).split(',');
                expression += `(?:${alternatives.map(escapeGlobLiteral).join('|')})`;
                index = close;
                continue;
            }
        }
        expression += escapeGlobLiteral(character);
    }
    return new RegExp(`^${expression}$`, options.ignoreCase === true ? 'i' : '');
}

async function walkWorkspaceFiles(
    root: string,
    sandbox: HappyToolSandbox | undefined,
    out: string[] = [],
): Promise<string[]> {
    if (out.length >= MAX_GLOB_WALK_FILES) return out;
    let children;
    try {
        children = await readdir(root, { withFileTypes: true });
    } catch {
        return out;
    }
    children.sort((left, right) => left.name.localeCompare(right.name));
    for (const child of children) {
        if (out.length >= MAX_GLOB_WALK_FILES) break;
        if (SKIPPED_DIRS.has(child.name)) continue;
        const fullPath = join(root, child.name);
        if (sandbox && !sandbox.allowsRead(fullPath)) continue;
        if (child.isDirectory()) {
            await walkWorkspaceFiles(fullPath, sandbox, out);
        } else if (child.isFile()) {
            out.push(fullPath);
        }
    }
    return out;
}

function grepTypeMatcher(type: string | undefined): RegExp | undefined {
    if (!type) return undefined;
    const extensions: Record<string, readonly string[]> = {
        js: ['js', 'mjs', 'cjs', 'jsx'],
        ts: ['ts', 'mts', 'cts', 'tsx'],
        py: ['py', 'pyi'],
        rust: ['rs'],
        go: ['go'],
        java: ['java'],
        json: ['json', 'jsonc'],
        md: ['md', 'mdx'],
        yaml: ['yaml', 'yml'],
        sh: ['sh', 'bash', 'zsh'],
    };
    const wanted = extensions[type.toLowerCase()];
    if (!wanted) return undefined;
    return new RegExp(`\\.(${wanted.join('|')})$`, 'i');
}

export type HappyHarnessToolSurface = 'legacy' | 'claude' | 'codex' | 'grok';

/** Model families get the native tool names and shapes their providers were trained on. */
export function happyHarnessToolSurface(providerKind: string | undefined): HappyHarnessToolSurface {
    if (providerKind === 'claude' || providerKind === 'openai_compatible' || providerKind === 'bedrock') {
        return 'claude';
    }
    if (providerKind === 'codex') return 'codex';
    if (providerKind === 'grok') return 'grok';
    return 'legacy';
}

export interface HappyHarnessToolsOptions {
    sandbox?: HappyToolSandbox;
    surface?: HappyHarnessToolSurface;
    processes?: HappyHarnessBackgroundProcesses;
}

export function createHappyHarnessTools(options: HappyHarnessToolsOptions = {}): AnyAgentTool[] {
    if (options.surface === 'claude') {
        return createClaudeSurfaceTools(options.sandbox, options.processes);
    }
    if (options.surface === 'codex') {
        return createCodexSurfaceTools(options.sandbox, options.processes);
    }
    if (options.surface === 'grok') {
        return createGrokSurfaceTools(options.sandbox, options.processes);
    }
    const sandbox = options.sandbox;
    const background = createBackgroundBashManager(options.processes);
    const bash = defineAgentTool({
        name: 'bash',
        steerable: true,
        description: 'Run a shell command in the workspace. Use this for commands, tests, and inspecting the environment. timeout_ms is how long to wait, not how long the command may live: a command still running when the wait ends keeps running in the background and returns a process id. Set run_in_background=true to start it in the background; a command that exits within a short grace period returns its output directly.',
        parameters: Type.Object({
            command: Type.String({ description: 'The shell command to run with bash -lc.' }),
            timeout_ms: Type.Optional(Type.Number({ description: 'Foreground wait in milliseconds; defaults to 120000, maximum 600000. The command keeps running if the wait ends.' })),
            run_in_background: Type.Optional(Type.Boolean({ description: 'Run the command in the background. Quick commands that finish during the start grace return their output directly; longer ones return a process id.' })),
        }),
        returnType: Type.Object({
            stdout: Type.String(),
            stderr: Type.String(),
            exit_code: Type.Union([Type.Number(), Type.Null()]),
            timed_out: Type.Boolean(),
            aborted: Type.Boolean(),
            backgroundTaskId: Type.Optional(Type.String()),
            process_id: Type.Optional(Type.String()),
            status: Type.Optional(Type.Union([Type.Literal('running'), Type.Literal('exited')])),
        }),
        shouldReviewInAutoMode: () => true,
        async execute(ctx, args) {
            const timeoutMs = Math.max(1000, Math.min(MAX_BASH_TIMEOUT_MS, args.timeout_ms ?? DEFAULT_BASH_TIMEOUT_MS));
            if (agentPermissionMode(ctx) === 'read_only') {
                throw new Error('This session is read-only.');
            }
            if (args.run_in_background === true) {
                const started = await background.start(ctx, args.command, sandbox);
                await background.waitForExit(started.session, COMPUTE_BACKGROUND_GRACE_MS, ctx.lifetime);
                if (ctx.lifetime?.aborted) {
                    await background.stop(started.session);
                    const aborted = background.snapshot(started.session);
                    return {
                        stdout: aborted.stdout,
                        stderr: aborted.stderr,
                        exit_code: aborted.exit_code,
                        timed_out: false,
                        aborted: true,
                        status: 'exited' as const,
                    };
                }
                const snapshot = background.snapshot(started.session);
                if (snapshot.status === 'running') {
                    background.advertise(started.session);
                    return {
                        stdout: snapshot.stdout,
                        stderr: snapshot.stderr,
                        exit_code: null,
                        timed_out: false,
                        aborted: false,
                        backgroundTaskId: started.session.id,
                        process_id: started.session.id,
                        status: 'running' as const,
                    };
                }
                return {
                    stdout: snapshot.stdout,
                    stderr: snapshot.stderr,
                    exit_code: snapshot.exit_code,
                    timed_out: false,
                    aborted: false,
                    status: 'exited' as const,
                };
            }
            const result = await background.runForeground(ctx, args.command, timeoutMs, sandbox);
            return {
                stdout: result.stdout,
                stderr: result.stderr,
                exit_code: result.exitCode,
                timed_out: result.timedOut,
                aborted: result.aborted,
                ...(result.backgroundTaskId !== undefined
                    ? { backgroundTaskId: result.backgroundTaskId, process_id: result.processId, status: result.status }
                    : {}),
            };
        },
        toLLM(result) {
            if (result.backgroundTaskId) {
                const output = [result.stdout, result.stderr ? `[stderr]\n${result.stderr}` : '']
                    .filter(Boolean)
                    .join('\n');
                return [{
                    type: 'text',
                    text: `${output ? `${truncate(output)}\n` : ''}Command is still running as background process ${result.backgroundTaskId}. Use bash_output to read its output or kill_bash to stop it.`,
                }];
            }
            const parts: string[] = [];
            if (result.stdout) parts.push(result.stdout);
            if (result.stderr) parts.push(`[stderr]\n${result.stderr}`);
            if (result.timed_out) parts.push('[command timed out]');
            if (result.aborted) parts.push('[command aborted]');
            if (parts.length === 0) parts.push(`[exit ${result.exit_code ?? 'none'}]`);
            return [{ type: 'text', text: truncate(parts.join('\n')) }];
        },
        isError: (result) => result.backgroundTaskId === undefined && (result.exit_code !== 0 || result.timed_out || result.aborted),
    });

    const bashOutput = defineAgentTool({
        name: 'bash_output',
        steerable: true,
        description: 'Read output from a running or completed background bash process started with run_in_background=true.',
        parameters: Type.Object({
            task_id: Type.String({ description: 'The background process id returned by bash.' }),
            block: Type.Optional(Type.Boolean({ description: 'Wait for the process to exit; defaults to true.' })),
            timeout: Type.Optional(Type.Number({ description: 'Maximum wait in milliseconds; defaults to 30000.' })),
        }),
        returnType: Type.Object({
            task_id: Type.String(),
            status: Type.Union([Type.Literal('running'), Type.Literal('exited')]),
            exit_code: Type.Union([Type.Number(), Type.Null()]),
            stdout: Type.String(),
            stderr: Type.String(),
            output: Type.String(),
            started_at: Type.Number(),
            ended_at: Type.Union([Type.Number(), Type.Null()]),
        }),
        shouldReviewInAutoMode: () => false,
        async execute(ctx, args) {
            const session = background.get(ctx, args.task_id);
            if (args.block !== false) {
                const timeout = Math.min(600_000, Math.max(0, args.timeout ?? 30_000));
                await background.waitForExit(session, timeout, ctx.lifetime);
            }
            return background.snapshot(session);
        },
        toLLM(result) {
            const parts: string[] = [];
            if (result.output) parts.push(result.output);
            parts.push(`[status ${result.status}${result.exit_code === null ? '' : ` exit ${result.exit_code}`}]`);
            return [{ type: 'text', text: truncate(parts.join('\n')) }];
        },
    });

    const bashInput = defineAgentTool({
        name: 'bash_input',
        steerable: true,
        description: 'Type into a running background bash process and return the new output. Use the task_id returned by bash; send "\\u0003" for Ctrl-C.',
        parameters: Type.Object({
            task_id: Type.String({ description: 'The background process id returned by bash.' }),
            input: Type.String({ description: 'Characters to write. End with a newline when the process expects a line.' }),
            timeout: Type.Optional(Type.Number({
                description: 'How long to wait for output in milliseconds; default 250, maximum 30000.',
                minimum: 0,
                maximum: 30_000,
            })),
        }),
        returnType: Type.Object({
            task_id: Type.String(),
            command: Type.String(),
            status: Type.Union([Type.Literal('running'), Type.Literal('exited')]),
            exit_code: Type.Union([Type.Number(), Type.Null()]),
            stdout: Type.String(),
            stderr: Type.String(),
            output: Type.String(),
        }),
        shouldReviewInAutoMode: () => true,
        async execute(ctx, args) {
            const timeout = Math.max(0, Math.min(30_000, args.timeout ?? 250));
            const result = await background.writeInput(ctx, args.task_id, args.input, timeout, ctx.lifetime);
            return {
                task_id: result.bash_id,
                command: result.command,
                status: result.status,
                exit_code: result.exit_code,
                stdout: result.stdout,
                stderr: result.stderr,
                output: result.output,
            };
        },
        toLLM(result) {
            return [{
                type: 'text',
                text: `${result.output || '(no new output)'}\n[status ${result.status}${result.exit_code === null ? '' : ` exit ${result.exit_code}`}]`,
            }];
        },
    });

    const killBash = defineAgentTool({
        name: 'kill_bash',
        description: 'Stop a running background bash process started with run_in_background=true.',
        parameters: Type.Object({
            task_id: Type.String({ description: 'The background process id returned by bash.' }),
        }),
        returnType: Type.Object({
            task_id: Type.String(),
            stopped: Type.Boolean(),
            status: Type.Literal('exited'),
            exit_code: Type.Union([Type.Number(), Type.Null()]),
            ended_at: Type.Union([Type.Number(), Type.Null()]),
        }),
        shouldReviewInAutoMode: () => true,
        async execute(ctx, args) {
            const session = background.get(ctx, args.task_id);
            const stopped = await background.stop(session);
            return {
                task_id: session.id,
                stopped: session.ended,
                status: 'exited' as const,
                exit_code: stopped.exitCode,
                ended_at: stopped.endedAt,
            };
        },
        toLLM(result) {
            return [{
                type: 'text',
                text: result.stopped
                    ? `Stopped background process ${result.task_id}.`
                    : `Could not confirm background process ${result.task_id} stopped.`,
            }];
        },
        isError: (result) => !result.stopped,
    });

    const readFileTool = defineAgentTool({
        name: 'read_file',
        description: 'Read a UTF-8 text file from the workspace. Returns numbered lines.',
        parameters: Type.Object({
            path: Type.String({ description: 'File path, relative to the workspace or absolute.' }),
            offset: Type.Optional(Type.Number({ description: '1-based line number to start reading from.' })),
            limit: Type.Optional(Type.Number({ description: 'Maximum number of lines to read.' })),
        }),
        returnType: Type.Object({
            path: Type.String(),
            content: Type.String(),
            total_lines: Type.Number(),
            truncated: Type.Boolean(),
        }),
        shouldReviewInAutoMode: () => false,
        async execute(ctx, args) {
            const target = resolveInputPath(ctx, args.path);
            if (sandbox && !sandbox.allowsRead(target)) {
                throw new Error(`Path is not readable in the sandbox: ${target}`);
            }
            const raw = await readFile(target, 'utf8');
            const lines = raw.split(/\r?\n/);
            const start = Math.max(0, (args.offset ?? 1) - 1);
            const limit = args.limit === undefined ? lines.length : Math.max(1, args.limit);
            let selected = lines.slice(start, start + limit);
            let content = selected.join('\n');
            let truncated = false;
            if (content.length > MAX_READ_CHARS) {
                content = content.slice(0, MAX_READ_CHARS);
                truncated = true;
            }
            return { path: displayPath(ctx, target), content, total_lines: lines.length, truncated };
        },
        toLLM(result) {
            const numbered = result.content
                .split('\n')
                .map((line, index) => `${index + 1}|${line}`)
                .join('\n');
            return [{
                type: 'text',
                text: `${result.path} (${result.total_lines} lines${result.truncated ? ', truncated' : ''})\n${numbered}`,
            }];
        },
    });

    const writeFileTool = defineAgentTool({
        name: 'write_file',
        description: 'Write a UTF-8 text file. Creates parent directories as needed.',
        parameters: Type.Object({
            path: Type.String({ description: 'File path, relative to the workspace or absolute.' }),
            content: Type.String({ description: 'Complete file content to write.' }),
        }),
        returnType: Type.Object({
            path: Type.String(),
            bytes: Type.Number(),
            created: Type.Boolean(),
        }),
        shouldReviewInAutoMode: () => true,
        async execute(ctx, args) {
            const target = requireWritablePath(ctx, args.path);
            if (sandbox && !sandbox.allowsWrite(target)) {
                throw new Error(`Path is not writable in the sandbox: ${target}`);
            }
            let created = true;
            try {
                await readFile(target, 'utf8');
                created = false;
            } catch {
                created = true;
            }
            await mkdir(dirname(target), { recursive: true });
            await writeFile(target, args.content, 'utf8');
            return {
                path: displayPath(ctx, target),
                bytes: Buffer.byteLength(args.content, 'utf8'),
                created,
            };
        },
        toLLM(result) {
            return [{ type: 'text', text: `${result.created ? 'Created' : 'Wrote'} ${result.path} (${result.bytes} bytes).` }];
        },
    });

    const editFileTool = defineAgentTool({
        name: 'edit_file',
        description: 'Replace an exact string in a UTF-8 text file. Fails if old_string is missing or not unique unless replace_all is true.',
        parameters: Type.Object({
            path: Type.String({ description: 'File path, relative to the workspace or absolute.' }),
            old_string: Type.String({ description: 'Exact text to find.' }),
            new_string: Type.String({ description: 'Replacement text.' }),
            replace_all: Type.Optional(Type.Boolean({ description: 'Replace every occurrence instead of requiring a unique match.' })),
        }),
        returnType: Type.Object({
            path: Type.String(),
            replacements: Type.Number(),
        }),
        shouldReviewInAutoMode: () => true,
        async execute(ctx, args) {
            if (args.old_string.length === 0) {
                throw new Error('old_string must not be empty.');
            }
            const target = requireWritablePath(ctx, args.path);
            if (sandbox && !sandbox.allowsRead(target)) {
                throw new Error(`Path is not readable in the sandbox: ${target}`);
            }
            if (sandbox && !sandbox.allowsWrite(target)) {
                throw new Error(`Path is not writable in the sandbox: ${target}`);
            }
            const current = await readFile(target, 'utf8');
            const occurrences = current.split(args.old_string).length - 1;
            if (occurrences === 0) {
                throw new Error(`old_string was not found in ${displayPath(ctx, target)}.`);
            }
            if (!args.replace_all && occurrences > 1) {
                throw new Error(`old_string appears ${occurrences} times in ${displayPath(ctx, target)}; provide more context or set replace_all.`);
            }
            const next = args.replace_all
                ? current.split(args.old_string).join(args.new_string)
                : current.replace(args.old_string, args.new_string);
            await writeFile(target, next, 'utf8');
            return { path: displayPath(ctx, target), replacements: args.replace_all ? occurrences : 1 };
        },
        toLLM(result) {
            return [{ type: 'text', text: `Edited ${result.path} (${result.replacements} replacement${result.replacements === 1 ? '' : 's'}).` }];
        },
    });

    const listFilesTool = defineAgentTool({
        name: 'list_files',
        description: 'List files and directories under the workspace or a subdirectory.',
        parameters: Type.Object({
            path: Type.Optional(Type.String({ description: 'Directory path relative to the workspace; defaults to the workspace root.' })),
            depth: Type.Optional(Type.Number({ description: 'How many directory levels to descend; defaults to 2.' })),
        }),
        returnType: Type.Object({
            path: Type.String(),
            entries: Type.Array(Type.String()),
            truncated: Type.Boolean(),
        }),
        shouldReviewInAutoMode: () => false,
        async execute(ctx, args) {
            const target = args.path ? resolveInputPath(ctx, args.path) : workspaceRoot(ctx);
            if (sandbox && !sandbox.allowsRead(target)) {
                throw new Error(`Path is not readable in the sandbox: ${target}`);
            }
            const depth = Math.max(1, Math.min(8, Math.floor(args.depth ?? 2)));
            const entries: string[] = [];
            await listFiles(target, depth, entries, sandbox);
            return {
                path: displayPath(ctx, target),
                entries,
                truncated: entries.length >= MAX_LIST_ENTRIES,
            };
        },
        toLLM(result: { path: string; entries: string[]; truncated: boolean }) {
            return [{
                type: 'text',
                text: `${result.path}\n${result.entries.join('\n')}${result.truncated ? '\n…[list truncated]' : ''}`,
            }];
        },
    });

    const searchFilesTool = defineAgentTool({
        name: 'search_files',
        description: 'Search text files in the workspace with a JavaScript regular expression.',
        parameters: Type.Object({
            pattern: Type.String({ description: 'Regular expression to search for.' }),
            path: Type.Optional(Type.String({ description: 'Directory path to search; defaults to the workspace root.' })),
        }),
        returnType: Type.Object({
            pattern: Type.String(),
            matches: Type.Array(Type.String()),
            truncated: Type.Boolean(),
        }),
        shouldReviewInAutoMode: () => false,
        async execute(ctx, args) {
            const regex = new RegExp(args.pattern);
            const root = args.path ? resolveInputPath(ctx, args.path) : workspaceRoot(ctx);
            if (sandbox && !sandbox.allowsRead(root)) {
                throw new Error(`Path is not readable in the sandbox: ${root}`);
            }
            const matches: string[] = [];
            await searchDirectory(root, regex, matches, MAX_SEARCH_MATCHES, sandbox);
            return {
                pattern: args.pattern,
                matches,
                truncated: matches.length >= MAX_SEARCH_MATCHES,
            };
        },
        toLLM(result) {
            return [{
                type: 'text',
                text: result.matches.length === 0
                    ? 'No matches.'
                    : `${result.matches.join('\n')}${result.truncated ? '\n…[matches truncated]' : ''}`,
            }];
        },
    });

    return [bash, readFileTool, writeFileTool, editFileTool, listFilesTool, searchFilesTool, bashOutput, bashInput, killBash];
}

function grokToolDefinition(name: string): SessionTool {
    const definition = grok_4_5_tools.find((tool) => tool.name === name);
    if (!definition) throw new Error(`Missing Grok tool definition: ${name}`);
    return definition;
}

/**
 * Reuse one Happy executor behind the Grok tool descriptor the model was trained on.
 * The captured descriptor owns the name, description and JSON schema; execution stays in the
 * shared sandbox/permission path.
 */
function adaptGrokTool(
    source: AnyAgentTool,
    name: string,
    mapArgs: (args: Record<string, unknown>) => Record<string, unknown>,
    options: {
        toLLM?: (result: any) => readonly { type: 'text'; text: string }[];
        isError?: (result: any) => boolean;
        shouldReviewInAutoMode?: (args: any, ctx: Context) => boolean | Promise<boolean>;
    } = {},
): AnyAgentTool {
    const definition = grokToolDefinition(name);
    const adapted = {
        ...source,
        name: definition.name,
        description: definition.description ?? source.description,
        parameters: definition.parameters,
        async execute(ctx: Context, args: unknown, call: unknown) {
            return await source.execute(ctx, mapArgs((args ?? {}) as Record<string, unknown>), call as any);
        },
        ...(options.toLLM ? { toLLM: options.toLLM } : {}),
        ...(options.isError ? { isError: options.isError } : {}),
        ...(options.shouldReviewInAutoMode ? { shouldReviewInAutoMode: options.shouldReviewInAutoMode } : {}),
    } as AnyAgentTool;
    return defineAgentTool(adapted as any) as AnyAgentTool;
}

function createGrokServerTool(definition: SessionTool): AnyAgentTool {
    return defineAgentTool({
        name: definition.name,
        ...(definition.server ? { server: definition.server } : {}),
        description: definition.description ?? '',
        parameters: definition.parameters ?? Type.Object({}),
        returnType: Type.Object({}),
        shouldReviewInAutoMode: () => false,
        async execute() {
            throw new Error(`${definition.name} is a provider-owned server tool and cannot execute locally.`);
        },
        toLLM() {
            return [];
        },
    } as any) as AnyAgentTool;
}

/**
 * Grok Build's native tool surface.
 *
 * The model-facing names/schemas come from the captured Grok 4.5 definitions, while each
 * executable tool delegates to the same sandboxed Happy harness implementation as the other
 * surfaces. Server web_search/x_search run on Grok's backend. CLI-only surfaces (scheduler,
 * workflow, plan mode, media generation) are intentionally not exposed.
 */
function createGrokSurfaceTools(
    sandbox?: HappyToolSandbox,
    processes?: HappyHarnessBackgroundProcesses,
): AnyAgentTool[] {
    const claudeTools = createClaudeSurfaceTools(sandbox, processes);
    const claudeTool = (name: string): AnyAgentTool => {
        const tool = claudeTools.find((candidate) => candidate.name === name);
        if (!tool) throw new Error(`Missing base tool: ${name}`);
        return tool;
    };

    const runTerminal = adaptGrokTool(
        claudeTool('Bash'),
        'run_terminal_command',
        (args) => ({
            command: typeof args.command === 'string' ? args.command : '',
            timeout: typeof args.timeout === 'number' ? args.timeout : undefined,
            description: typeof args.description === 'string' ? args.description : undefined,
            run_in_background: args.background === true,
        }),
        {
            shouldReviewInAutoMode: () => true,
            toLLM(result: any) {
                if (result.backgroundTaskId) {
                    const output = [result.stdout, result.stderr].filter(Boolean).join('\n');
                    return [{
                        type: 'text',
                        text: `${output ? `${truncate(output)}\n` : ''}The command is still running as background task ${result.backgroundTaskId}. Read its output with get_command_or_subagent_output(task_ids=["${result.backgroundTaskId}"]) or stop it with kill_command_or_subagent(task_id="${result.backgroundTaskId}").`,
                    }];
                }
                const parts: string[] = [];
                if (result.stdout) parts.push(result.stdout);
                if (result.stderr) parts.push(result.stderr);
                if (result.timed_out) parts.push('[command timed out]');
                if (result.aborted) parts.push('[command aborted]');
                if (result.exit_code !== null && result.exit_code !== 0) {
                    parts.push(`The command exited with code ${String(result.exit_code)}.`);
                }
                return [{ type: 'text', text: parts.length > 0 ? truncate(parts.join('\n')) : '(no output)' }];
            },
        },
    );

    const readFile = adaptGrokTool(
        claudeTool('Read'),
        'read_file',
        (args) => ({
            file_path: typeof args.target_file === 'string' ? args.target_file : '',
            offset: typeof args.offset === 'number' ? args.offset : undefined,
            limit: typeof args.limit === 'number' ? args.limit : undefined,
        }),
        {
            shouldReviewInAutoMode: () => false,
            toLLM(result: any) {
                if (result.returned_lines === 0) {
                    return [{
                        type: 'text',
                        text: result.total_lines === 0
                            ? '(empty file)'
                            : `(no lines there; the file has ${String(result.total_lines)} lines)`,
                    }];
                }
                const numbered = result.content
                    .split('\n')
                    .map((line: string, index: number) => `${String(result.start_line + index)}→${line}`)
                    .join('\n');
                return [{
                    type: 'text',
                    text: result.truncated
                        ? `${numbered}\n[Showing lines ${String(result.start_line)} to ${String(result.start_line + result.returned_lines - 1)} of ${String(result.total_lines)}. Read on with offset.]`
                        : numbered,
                }];
            },
        },
    );

    const searchReplace = adaptGrokTool(
        claudeTool('Edit'),
        'search_replace',
        (args) => ({
            file_path: typeof args.file_path === 'string' ? args.file_path : '',
            old_string: typeof args.old_string === 'string' ? args.old_string : '',
            new_string: typeof args.new_string === 'string' ? args.new_string : '',
            replace_all: args.replace_all === true,
        }),
        { shouldReviewInAutoMode: () => true },
    );

    const listDirDefinition = grokToolDefinition('list_dir');
    const listDir = defineAgentTool({
        name: listDirDefinition.name,
        description: listDirDefinition.description ?? 'List files and directories.',
        parameters: listDirDefinition.parameters as any,
        returnType: Type.Object({
            path: Type.String(),
            entries: Type.Array(Type.String()),
            truncated: Type.Boolean(),
        }),
        shouldReviewInAutoMode: () => false,
        async execute(ctx: Context, args: { target_directory?: unknown }) {
            const target = resolveInputPath(ctx, typeof args.target_directory === 'string' ? args.target_directory : '.');
            if (sandbox && !sandbox.allowsRead(target)) {
                throw new Error(`Path is not readable in the sandbox: ${target}`);
            }
            const entries: string[] = [];
            await listFiles(target, 1, entries, sandbox);
            return {
                path: displayPath(ctx, target),
                entries,
                truncated: entries.length >= MAX_LIST_ENTRIES,
            };
        },
        toLLM(result: { path: string; entries: string[]; truncated: boolean }) {
            return [{
                type: 'text',
                text: `${result.path}\n${result.entries.join('\n')}${result.truncated ? '\n…[list truncated]' : ''}`,
            }];
        },
    } as any) as AnyAgentTool;

    const grep = adaptGrokTool(
        claudeTool('Grep'),
        'grep',
        (args) => ({
            ...args,
            output_mode: 'content',
            path: typeof args.path === 'string' ? args.path : undefined,
            glob: typeof args.glob === 'string' ? args.glob : undefined,
            type: typeof args.type === 'string' ? args.type : undefined,
        }),
        { shouldReviewInAutoMode: () => false },
    );

    const write = adaptGrokTool(
        claudeTool('Write'),
        'write',
        (args) => ({
            file_path: typeof args.file_path === 'string' ? args.file_path : '',
            content: typeof args.content === 'string' ? args.content : '',
        }),
        { shouldReviewInAutoMode: () => true },
    );

    const getOutput = adaptGrokTool(
        claudeTool('TaskOutput'),
        'get_command_or_subagent_output',
        (args) => {
            const ids = Array.isArray(args.task_ids)
                ? args.task_ids.filter((value): value is string => typeof value === 'string' && value.length > 0)
                : [];
            const timeout = typeof args.timeout_ms === 'number' ? args.timeout_ms : 0;
            return {
                task_id: ids[0] ?? '',
                block: timeout > 0,
                timeout: Math.max(0, timeout),
            };
        },
        { shouldReviewInAutoMode: () => false },
    );

    const killTask = adaptGrokTool(
        claudeTool('TaskStop'),
        'kill_command_or_subagent',
        (args) => ({ task_id: typeof args.task_id === 'string' ? args.task_id : '' }),
        { shouldReviewInAutoMode: () => true },
    );

    return [
        runTerminal,
        readFile,
        searchReplace,
        listDir,
        grep,
        write,
        getOutput,
        killTask,
        ...grok_server_tools.map(createGrokServerTool),
    ];
}

/**
 * Aliases that map Happy's shared runtime/platform tools onto Grok's native names. They are
 * added only to the Grok surface, after the runtime and platform tools exist.
 */
export function createGrokToolAliases(options: {
    createAgentTool?: AnyAgentTool;
    runtimeTools?: readonly AnyAgentTool[];
    platformTools?: readonly AnyAgentTool[];
}): AnyAgentTool[] {
    const aliases: AnyAgentTool[] = [];
    const runtimeTool = (name: string) => options.runtimeTools?.find((tool) => tool.name === name);
    const platformTool = (name: string) => options.platformTools?.find((tool) => tool.name === name);

    const todoSource = runtimeTool('TodoWrite');
    if (todoSource) {
        const definition = grokToolDefinition('todo_write');
        const current = new Map<string, { id: string; content: string; status: 'pending' | 'in_progress' | 'completed'; priority: 'high' | 'medium' | 'low' }>();
        aliases.push(defineAgentTool({
            name: definition.name,
            description: definition.description,
            parameters: definition.parameters as any,
            returnType: todoSource.returnType as any,
            shouldReviewInAutoMode: todoSource.shouldReviewInAutoMode,
            async execute(ctx: Context, args: { merge?: boolean; todos?: Array<{ id?: string; content?: string | null; status?: string | null }> }, call: any) {
                const merge = args.merge !== false;
                if (!merge) current.clear();
                for (const item of args.todos ?? []) {
                    const id = typeof item.id === 'string' && item.id.length > 0 ? item.id : `todo-${current.size + 1}`;
                    const previous = current.get(id);
                    const content = typeof item.content === 'string' && item.content.trim().length > 0
                        ? item.content
                        : previous?.content ?? id;
                    const status = item.status === 'in_progress'
                        ? 'in_progress' as const
                        : item.status === 'completed' || item.status === 'cancelled'
                            ? 'completed' as const
                            : 'pending' as const;
                    current.set(id, {
                        id,
                        content,
                        status,
                        priority: previous?.priority ?? 'medium',
                    });
                }
                const result = await todoSource.execute(ctx, { todos: [...current.values()] }, call);
                const updated = (result as any)?.data?.newTodos;
                if (Array.isArray(updated)) {
                    current.clear();
                    for (const item of updated) {
                        if (typeof item?.id === 'string') current.set(item.id, item);
                    }
                }
                return result;
            },
            toLLM: todoSource.toLLM as any,
            isError: todoSource.isError as any,
        } as any) as AnyAgentTool);
    }

    const askSource = platformTool('AskUserQuestion');
    if (askSource) {
        aliases.push(adaptGrokTool(
            askSource,
            'ask_user_question',
            (args) => {
                const questions = Array.isArray(args.questions) ? args.questions : [];
                return {
                    questions: questions.flatMap((raw) => {
                        if (!raw || typeof raw !== 'object') return [];
                        const question = raw as Record<string, unknown>;
                        if (typeof question.question !== 'string') return [];
                        const options = Array.isArray(question.options)
                            ? question.options.flatMap((rawOption) => {
                                if (!rawOption || typeof rawOption !== 'object') return [];
                                const option = rawOption as Record<string, unknown>;
                                if (typeof option.label !== 'string') return [];
                                return [{
                                    label: option.label,
                                    ...(typeof option.description === 'string' ? { description: option.description } : {}),
                                }];
                            })
                            : [];
                        if (options.length === 0) return [];
                        return [{
                            question: question.question,
                            ...(typeof question.header === 'string' ? { header: question.header } : {}),
                            options,
                            ...(question.multi_select === true || question.multiSelect === true ? { multiSelect: true } : {}),
                        }];
                    }),
                };
            },
            { shouldReviewInAutoMode: () => false },
        ));
    }

    if (options.createAgentTool) {
        aliases.push(adaptGrokTool(
            options.createAgentTool,
            'spawn_subagent',
            (args) => ({
                prompt: typeof args.prompt === 'string' ? args.prompt : '',
                ...(typeof args.description === 'string' ? { description: args.description } : {}),
            }),
            { shouldReviewInAutoMode: () => true },
        ));
    }

    return aliases;
}

/**
 * The Claude Code-shaped tool surface official Happy Agent gives Claude and OpenAI-compatible
 * models (including DeepSeek). Names and argument shapes follow the models' native tool
 * descriptors; execution still goes through this harness's sandbox and permission path.
 */
function createClaudeSurfaceTools(
    sandbox?: HappyToolSandbox,
    processes?: HappyHarnessBackgroundProcesses,
): AnyAgentTool[] {
    const background = createBackgroundBashManager(processes);
    const bash = defineAgentTool({
        name: 'Bash',
        steerable: true,
        description: `Executes a command using the Unix shell listed in the environment and returns its output.

- Every Bash call starts in the primary working directory. A directory change affects only that call.
- Environment variables and shell functions do not carry over between commands.
- Prefer the dedicated file and search tools over shell equivalents when one fits.
- \`timeout\` is in milliseconds: default ${String(DEFAULT_BASH_TIMEOUT_MS)}, max ${String(MAX_BASH_TIMEOUT_MS)}. It is how long you wait, not how long the command may live: a command still running when the wait ends keeps running in the background and comes back with a task id.
- \`run_in_background\` runs the command detached: it keeps running across turns and returns a background task id. A command that exits within the short start grace returns its output directly.
- Read a background shell with TaskOutput and stop it with TaskStop.

# Git
- Interactive flags such as \`git rebase -i\` and \`git add -i\` are not supported.
- Use the \`gh\` CLI for GitHub operations.
- Commit or push only when the user asks.`,
        parameters: Type.Object({
            command: Type.String({ description: 'The command to execute' }),
            timeout: Type.Optional(Type.Number({
                description: `Optional foreground wait in milliseconds (max ${String(MAX_BASH_TIMEOUT_MS)}); a command still running when the wait ends keeps running in the background.`,
                minimum: 0,
                maximum: MAX_BASH_TIMEOUT_MS,
            })),
            timeout_ms: Type.Optional(Type.Number({ description: 'Legacy alias for timeout.' })),
            description: Type.Optional(Type.String({
                description: 'Clear, concise description of what this command does in active voice.',
            })),
            run_in_background: Type.Optional(Type.Boolean({
                description: 'Set to true to run this command in the background. Quick commands that finish during the start grace return their output directly; longer ones return a task id.',
            })),
            dangerouslyDisableSandbox: Type.Optional(Type.Boolean({
                description: 'Request reviewed execution outside the workspace sandbox in Auto mode when the sandbox blocks necessary work.',
            })),
        }),
        returnType: Type.Object({
            command: Type.String(),
            stdout: Type.String(),
            stderr: Type.String(),
            exit_code: Type.Union([Type.Number(), Type.Null()]),
            exitCode: Type.Optional(Type.Union([Type.Number(), Type.Null()])),
            timed_out: Type.Boolean(),
            aborted: Type.Boolean(),
            wallTimeSeconds: Type.Number(),
            backgroundTaskId: Type.Optional(Type.String()),
            process_id: Type.Optional(Type.String()),
            status: Type.Optional(Type.Union([Type.Literal('running'), Type.Literal('exited')])),
        }),
        shouldReviewInAutoMode: () => true,
        async execute(ctx, args) {
            const timeoutMs = Math.max(1000, Math.min(
                MAX_BASH_TIMEOUT_MS,
                args.timeout ?? args.timeout_ms ?? DEFAULT_BASH_TIMEOUT_MS,
            ));
            if (agentPermissionMode(ctx) === 'read_only') {
                throw new Error('This session is read-only.');
            }
            const startedAt = Date.now();
            if (args.run_in_background === true) {
                const started = await background.start(ctx, args.command, sandbox);
                await background.waitForExit(started.session, COMPUTE_BACKGROUND_GRACE_MS, ctx.lifetime);
                if (ctx.lifetime?.aborted) {
                    await background.stop(started.session);
                    const aborted = background.snapshot(started.session);
                    return {
                        command: args.command,
                        stdout: aborted.stdout,
                        stderr: aborted.stderr,
                        exit_code: aborted.exit_code,
                        exitCode: aborted.exit_code,
                        timed_out: false,
                        aborted: true,
                        wallTimeSeconds: Number(((Date.now() - startedAt) / 1000).toFixed(3)),
                        status: 'exited' as const,
                    };
                }
                const snapshot = background.snapshot(started.session);
                if (snapshot.status === 'running') {
                    background.advertise(started.session);
                    return {
                        command: args.command,
                        stdout: snapshot.stdout,
                        stderr: snapshot.stderr,
                        exit_code: null,
                        exitCode: null,
                        timed_out: false,
                        aborted: false,
                        wallTimeSeconds: Number(((Date.now() - startedAt) / 1000).toFixed(3)),
                        backgroundTaskId: started.session.id,
                        process_id: started.session.id,
                        status: 'running' as const,
                    };
                }
                return {
                    command: args.command,
                    stdout: snapshot.stdout,
                    stderr: snapshot.stderr,
                    exit_code: snapshot.exit_code,
                    exitCode: snapshot.exit_code,
                    timed_out: false,
                    aborted: false,
                    wallTimeSeconds: Number(((Date.now() - startedAt) / 1000).toFixed(3)),
                    status: 'exited' as const,
                };
            }
            const result = await background.runForeground(ctx, args.command, timeoutMs, sandbox);
            return {
                command: args.command,
                stdout: result.stdout,
                stderr: result.stderr,
                exit_code: result.exitCode,
                exitCode: result.exitCode,
                timed_out: result.timedOut,
                aborted: result.aborted,
                wallTimeSeconds: Number(((Date.now() - startedAt) / 1000).toFixed(3)),
                ...(result.backgroundTaskId !== undefined
                    ? { backgroundTaskId: result.backgroundTaskId, process_id: result.processId, status: result.status }
                    : {}),
            };
        },
        toLLM(result) {
            if (result.backgroundTaskId) {
                const output = [result.stdout, result.stderr].filter(Boolean).join('\n');
                return [{
                    type: 'text',
                    text: `${output ? `${truncate(output)}\n` : ''}The command is still running as background task ${result.backgroundTaskId}. Read its output with TaskOutput or stop it with TaskStop.`,
                }];
            }
            const parts: string[] = [];
            if (result.stdout) parts.push(result.stdout);
            if (result.stderr) parts.push(result.stderr);
            if (result.timed_out) parts.push('[command timed out]');
            if (result.aborted) parts.push('[command aborted]');
            if (result.exit_code !== null && result.exit_code !== 0) {
                parts.push(`The command exited with code ${String(result.exit_code)}.`);
            }
            return [{ type: 'text', text: parts.length > 0 ? truncate(parts.join('\n')) : '(no output)' }];
        },
        isError: (result) => result.backgroundTaskId === undefined && (result.exit_code !== 0 || result.timed_out || result.aborted),
    });

    const readTool = defineAgentTool({
        name: 'Read',
        description: `Reads a file from the local filesystem. Paths outside the active workspace may require permission or be blocked by the selected permission mode.
If the user provides a path to a file, assume the path is valid. It is okay to read a file that does not exist; an error will be returned.

Usage:
- The file_path parameter must be an absolute path, not a relative path
- By default, it reads up to 2000 lines starting from the beginning of the file
- You can optionally specify a line offset and limit (especially handy for long files), but it's recommended to read the whole file by not providing these parameters
- Results are returned using line number + tab format, with line numbers starting at 1
- This tool reads text files. Image input is not supported by the current model.
- Jupyter notebooks (.ipynb) are not supported. Ask the user to export the notebook to a plain-text format before reading it.
- This tool can only read files, not directories. To read a directory, use a Glob or Grep search, or a command via the Bash tool.
- Empty files are returned as \`(empty file)\`.`,
        parameters: Type.Object({
            file_path: Type.String({ description: 'The absolute path to the file to read' }),
            offset: Type.Optional(Type.Integer({
                description: 'The line number to start reading from. Only provide if the file is too large to read at once',
                minimum: 0,
            })),
            limit: Type.Optional(Type.Integer({
                description: 'The number of lines to read. Only provide if the file is too large to read at once.',
                exclusiveMinimum: 0,
            })),
        }),
        returnType: Type.Object({
            path: Type.String(),
            content: Type.String(),
            start_line: Type.Integer(),
            returned_lines: Type.Integer(),
            total_lines: Type.Integer(),
            truncated: Type.Boolean(),
        }),
        shouldReviewInAutoMode: () => false,
        async execute(ctx, args) {
            const target = resolveInputPath(ctx, args.file_path);
            if (sandbox && !sandbox.allowsRead(target)) {
                throw new Error(`Path is not readable in the sandbox: ${target}`);
            }
            const raw = await readFile(target, 'utf8');
            if (raw.includes('\u0000')) {
                throw new Error(`Read supports text files only: ${displayPath(ctx, target)} looks binary.`);
            }
            const empty = raw.length === 0;
            const lines = empty ? [] : raw.split(/\r?\n/);
            if (!empty && lines.at(-1) === '') lines.pop();
            const start = Math.max(0, (args.offset ?? 1) - 1);
            const limit = args.limit ?? 2000;
            const selected = lines.slice(start, start + limit);
            let content = selected.join('\n');
            let truncated = start + selected.length < lines.length;
            if (content.length > MAX_READ_CHARS) {
                content = content.slice(0, MAX_READ_CHARS);
                truncated = true;
            }
            return {
                path: displayPath(ctx, target),
                content,
                start_line: start + 1,
                returned_lines: selected.length,
                total_lines: lines.length,
                truncated,
            };
        },
        toLLM(result) {
            if (result.returned_lines === 0) {
                return [{
                    type: 'text',
                    text: result.total_lines === 0
                        ? '(empty file)'
                        : `(no lines there; the file has ${String(result.total_lines)} lines)`,
                }];
            }
            const numbered = result.content
                .split('\n')
                .map((line, index) => `${String(result.start_line + index)}\t${line}`)
                .join('\n');
            return [{
                type: 'text',
                text: result.truncated
                    ? `${numbered}\n[Showing lines ${String(result.start_line)} to ${String(result.start_line + result.returned_lines - 1)} of ${String(result.total_lines)}. Read on with offset.]`
                    : numbered,
            }];
        },
    });

    const editTool = defineAgentTool({
        name: 'Edit',
        description: `Performs exact string replacements in files.

Usage:
- When editing text from Read tool output, ensure you preserve the exact indentation (tabs/spaces) as it appears AFTER the line number prefix. The line number prefix format is: line number + tab. Everything after that is the actual file content to match. Never include any part of the line number prefix in the old_string or new_string.
- ALWAYS prefer editing existing files in the codebase. NEVER write new files unless explicitly required.
- The edit will FAIL if \`old_string\` is not unique in the file. Either provide a larger string with more surrounding context to make it unique or use \`replace_all\` to change every instance of \`old_string\`.
- Use \`replace_all\` for replacing and renaming strings across the file. This parameter is useful if you want to rename a variable for instance.`,
        parameters: Type.Object({
            file_path: Type.String({ description: 'The absolute path to the file to modify' }),
            old_string: Type.String({ description: 'The text to replace' }),
            new_string: Type.String({ description: 'The text to replace it with (must be different from old_string)' }),
            replace_all: Type.Optional(Type.Boolean({
                description: 'Replace all occurrences of old_string (default false)',
                default: false,
            })),
        }),
        returnType: Type.Object({
            path: Type.String(),
            replacements: Type.Integer(),
        }),
        shouldReviewInAutoMode: () => true,
        async execute(ctx, args) {
            if (args.old_string.length === 0) {
                throw new Error('old_string must not be empty.');
            }
            if (args.old_string === args.new_string) {
                throw new Error('new_string must be different from old_string.');
            }
            const target = requireWritablePath(ctx, args.file_path);
            if (sandbox && !sandbox.allowsRead(target)) {
                throw new Error(`Path is not readable in the sandbox: ${target}`);
            }
            if (sandbox && !sandbox.allowsWrite(target)) {
                throw new Error(`Path is not writable in the sandbox: ${target}`);
            }
            const current = await readFile(target, 'utf8');
            const occurrences = current.split(args.old_string).length - 1;
            if (occurrences === 0) {
                throw new Error(`old_string was not found in ${displayPath(ctx, target)}.`);
            }
            if (!args.replace_all && occurrences > 1) {
                throw new Error(`old_string appears ${occurrences} times in ${displayPath(ctx, target)}; provide more context or set replace_all.`);
            }
            const next = args.replace_all
                ? current.split(args.old_string).join(args.new_string)
                : current.replace(args.old_string, args.new_string);
            await writeFile(target, next, 'utf8');
            return { path: displayPath(ctx, target), replacements: args.replace_all ? occurrences : 1 };
        },
        toLLM(result) {
            return [{ type: 'text', text: `The file ${result.path} has been updated.` }];
        },
    });

    const writeTool = defineAgentTool({
        name: 'Write',
        description: `Writes a file to the local filesystem.

Usage:
- This tool will overwrite the existing file if there is one at the provided path.
- Prefer the Edit tool for modifying existing files -- it only sends the diff. Only use this tool to create new files or for complete rewrites.
- NEVER create documentation files (*.md) or README files unless explicitly requested by the User.`,
        parameters: Type.Object({
            file_path: Type.String({ description: 'The absolute path to the file to write (must be absolute, not relative)' }),
            content: Type.String({ description: 'The content to write to the file' }),
        }),
        returnType: Type.Object({
            path: Type.String(),
            bytes: Type.Integer(),
            created: Type.Boolean(),
            characters: Type.Integer(),
        }),
        shouldReviewInAutoMode: () => true,
        async execute(ctx, args) {
            const target = requireWritablePath(ctx, args.file_path);
            if (sandbox && !sandbox.allowsWrite(target)) {
                throw new Error(`Path is not writable in the sandbox: ${target}`);
            }
            let created = true;
            try {
                await readFile(target, 'utf8');
                created = false;
            } catch {
                created = true;
            }
            await mkdir(dirname(target), { recursive: true });
            await writeFile(target, args.content, 'utf8');
            return {
                path: displayPath(ctx, target),
                bytes: Buffer.byteLength(args.content, 'utf8'),
                created,
                characters: args.content.length,
            };
        },
        toLLM(result) {
            return [{ type: 'text', text: `File ${result.created ? 'created' : 'updated'} successfully at: ${result.path}` }];
        },
    });

    const globTool = defineAgentTool({
        name: 'Glob',
        description: `- Fast file pattern matching tool that works with any codebase size
- Supports glob patterns like "**/*.js" or "src/**/*.ts"
- Returns matching file paths sorted by modification time
- Use this tool when you need to find files by name patterns`,
        parameters: Type.Object({
            pattern: Type.String({ description: 'The glob pattern to match files against' }),
            path: Type.Optional(Type.String({
                description: 'The directory to search in. If not specified, the current working directory will be used.',
            })),
        }),
        returnType: Type.Object({
            text: Type.String(),
            numFiles: Type.Integer(),
            truncated: Type.Boolean(),
            files: Type.Array(Type.String()),
        }),
        shouldReviewInAutoMode: () => false,
        async execute(ctx, args) {
            const root = args.path ? resolveInputPath(ctx, args.path) : workspaceRoot(ctx);
            if (sandbox && !sandbox.allowsRead(root)) {
                throw new Error(`Path is not readable in the sandbox: ${root}`);
            }
            const expression = globToRegExp(args.pattern);
            const allFiles = await walkWorkspaceFiles(root, sandbox);
            const matched: Array<{ file: string; mtimeMs: number }> = [];
            for (const file of allFiles) {
                const rel = relative(root, file).split(sep).join('/');
                if (!expression.test(rel)) continue;
                const info = await stat(file).catch(() => undefined);
                matched.push({ file, mtimeMs: info?.mtimeMs ?? 0 });
            }
            matched.sort((left, right) => right.mtimeMs - left.mtimeMs);
            const shown = matched.slice(0, MAX_GLOB_RESULTS);
            const truncated = matched.length > shown.length || allFiles.length >= MAX_GLOB_WALK_FILES;
            const files = shown.map((entry) => entry.file);
            const notice = '(Results are truncated. Consider using a more specific path or pattern.)';
            return {
                text: files.length === 0
                    ? 'No files found'
                    : [...files, ...(truncated ? [notice] : [])].join('\n'),
                numFiles: files.length,
                truncated,
                files,
            };
        },
        toLLM(result) {
            return [{ type: 'text', text: result.text }];
        },
    });

    const grepTool = defineAgentTool({
        name: 'Grep',
        description: `A powerful search tool for file contents

  Usage:
  - ALWAYS use Grep for search tasks. NEVER invoke \`grep\` or \`rg\` as a Bash command. The Grep tool has been optimized for correct permissions and access.
  - Supports full regex syntax (e.g., "log.*Error", "function\\\\s+\\\\w+")
  - Filter files with glob parameter (e.g., "*.js", "*.{ts,tsx}") or type parameter (e.g., "js", "py", "rust")
  - Output modes: "content" shows matching lines, "files_with_matches" shows only file paths (default), "count" shows match counts
  - Multiline matching: By default patterns match within single lines only. For cross-line patterns like \`struct \\\\{[\\\\s\\\\S]*?field\`, use \`multiline: true\`
  - Output is capped at 100 entries by default or ${String(MAX_GREP_OUTPUT_CHARS)} characters, and lines are capped at ${String(MAX_GREP_LINE_CHARS)} characters`,
        parameters: Type.Object({
            pattern: Type.String({ description: 'The regular expression pattern to search for in file contents' }),
            path: Type.Optional(Type.String({ description: 'File or directory to search in. Defaults to current working directory.' })),
            glob: Type.Optional(Type.String({ description: 'Glob pattern to filter files (e.g. "*.js", "*.{ts,tsx}")' })),
            output_mode: Type.Optional(Type.Union([
                Type.Literal('content'),
                Type.Literal('files_with_matches'),
                Type.Literal('count'),
            ], {
                description: 'Output mode: "content" shows matching lines, "files_with_matches" shows file paths (default), "count" shows match counts.',
            })),
            '-B': Type.Optional(Type.Number({ description: 'Number of lines to show before each match. Requires output_mode: "content".' })),
            '-A': Type.Optional(Type.Number({ description: 'Number of lines to show after each match. Requires output_mode: "content".' })),
            '-C': Type.Optional(Type.Number({ description: 'Alias for context.' })),
            context: Type.Optional(Type.Number({ description: 'Number of lines to show before and after each match. Requires output_mode: "content".' })),
            '-n': Type.Optional(Type.Boolean({ description: 'Show line numbers in output. Requires output_mode: "content". Defaults to true.' })),
            '-i': Type.Optional(Type.Boolean({ description: 'Case insensitive search' })),
            type: Type.Optional(Type.String({ description: 'File type to search. Common types: js, ts, py, rust, go, java, json, md, yaml, sh.' })),
            head_limit: Type.Optional(Type.Number({ description: 'Limit output to first N lines/entries. Defaults to 100 when unspecified. Pass 0 to remove the entry limit.' })),
            offset: Type.Optional(Type.Number({ description: 'Skip first N lines/entries before applying head_limit. Defaults to 0.' })),
            multiline: Type.Optional(Type.Boolean({ description: 'Enable multiline mode where . matches newlines and patterns can span lines. Default: false.' })),
        }),
        returnType: Type.Object({
            text: Type.String(),
            matched_files: Type.Integer(),
            match_count: Type.Integer(),
            truncated: Type.Boolean(),
            matches: Type.Array(Type.String()),
        }),
        shouldReviewInAutoMode: () => false,
        async execute(ctx, args) {
            const root = args.path ? resolveInputPath(ctx, args.path) : workspaceRoot(ctx);
            if (sandbox && !sandbox.allowsRead(root)) {
                throw new Error(`Path is not readable in the sandbox: ${root}`);
            }
            const flags = `${args['-i'] ? 'i' : ''}${args.multiline ? 'ms' : ''}`;
            let expression: RegExp;
            try {
                expression = new RegExp(args.pattern, flags);
            } catch (error) {
                throw new Error(`Invalid regular expression: ${error instanceof Error ? error.message : String(error)}`);
            }
            const fileFilter = args.glob ? globToRegExp(args.glob) : undefined;
            const typeFilter = grepTypeMatcher(args.type);
            const outputMode = args.output_mode ?? 'files_with_matches';
            const contextLines = args.context ?? args['-C'];
            const before = Math.max(0, Math.min(20, Math.floor(args['-B'] ?? contextLines ?? 0)));
            const after = Math.max(0, Math.min(20, Math.floor(args['-A'] ?? contextLines ?? 0)));
            const lineNumbers = args['-n'] !== false;
            const requestedLimit = args.head_limit ?? 100;
            const limit = requestedLimit <= 0 ? MAX_GREP_RESULTS : Math.min(MAX_GREP_RESULTS, Math.floor(requestedLimit));
            const offset = Math.max(0, Math.floor(args.offset ?? 0));
            const collectLimit = Math.min(MAX_GREP_RESULTS, offset + limit);
            const files = await walkWorkspaceFiles(root, sandbox);
            const entries: string[] = [];
            let matchedFiles = 0;
            let matchCount = 0;
            let truncated = files.length >= MAX_GLOB_WALK_FILES;
            for (const file of files) {
                if (entries.length >= collectLimit) {
                    truncated = true;
                    break;
                }
                const rel = relative(root, file).split(sep).join('/');
                if (fileFilter && !fileFilter.test(rel)) continue;
                if (typeFilter && !typeFilter.test(file)) continue;
                const info = await stat(file).catch(() => undefined);
                if (!info || info.size > MAX_GREP_FILE_CHARS) {
                    if (info && info.size > MAX_GREP_FILE_CHARS) truncated = true;
                    continue;
                }
                let content: string;
                try {
                    content = await readFile(file, 'utf8');
                } catch {
                    continue;
                }
                if (content.length > MAX_GREP_FILE_CHARS || content.includes('\u0000')) continue;
                const lines = content.split(/\r?\n/);
                if (lines.at(-1) === '') lines.pop();
                const matchingLines: number[] = [];
                if (args.multiline) {
                    const every = new RegExp(expression.source, expression.flags.includes('g') ? expression.flags : `${expression.flags}g`);
                    for (const match of content.matchAll(every)) {
                        if (match.index === undefined) continue;
                        const line = content.slice(0, match.index).split('\n').length - 1;
                        if (!matchingLines.includes(line)) matchingLines.push(line);
                    }
                } else {
                    for (const [index, line] of lines.entries()) {
                        expression.lastIndex = 0;
                        if (expression.test(line)) matchingLines.push(index);
                    }
                }
                if (matchingLines.length === 0) continue;
                matchedFiles += 1;
                matchCount += matchingLines.length;
                if (outputMode === 'files_with_matches') {
                    entries.push(file);
                    continue;
                }
                if (outputMode === 'count') {
                    entries.push(`${file}:${String(matchingLines.length)}`);
                    continue;
                }
                const shownIndices = new Set<number>();
                for (const index of matchingLines) {
                    for (let cursor = Math.max(0, index - before); cursor <= Math.min(lines.length - 1, index + after); cursor += 1) {
                        shownIndices.add(cursor);
                    }
                }
                let lastIndex = -1;
                for (const index of [...shownIndices].sort((left, right) => left - right)) {
                    if (lastIndex !== -1 && index > lastIndex + 1) entries.push('--');
                    lastIndex = index;
                    const line = lines[index]!.slice(0, MAX_GREP_LINE_CHARS);
                    entries.push(lineNumbers ? `${file}:${String(index + 1)}:${line}` : `${file}:${line}`);
                    if (entries.length >= collectLimit) break;
                }
            }
            const page = entries.slice(offset, offset + limit);
            if (offset + page.length < entries.length) truncated = true;
            let text = page.length === 0
                ? (outputMode === 'content' ? 'No matches found' : 'No matches found')
                : page.join('\n');
            if (text.length > MAX_GREP_OUTPUT_CHARS) {
                text = text.slice(0, MAX_GREP_OUTPUT_CHARS);
                truncated = true;
            }
            return { text, matched_files: matchedFiles, match_count: matchCount, truncated, matches: page };
        },
        toLLM(result) {
            return [{ type: 'text', text: result.text }];
        },
    });

    const taskOutput = defineAgentTool({
        name: 'TaskOutput',
        steerable: true,
        description: 'Read output from a running or completed background Bash task.',
        parameters: Type.Object({
            task_id: Type.String({ description: 'The background task identifier.' }),
            block: Type.Optional(Type.Boolean({
                default: true,
                description: 'Whether to wait for the task to finish.',
            })),
            timeout: Type.Optional(Type.Number({
                description: 'Maximum wait in milliseconds.',
                default: 30000,
                minimum: 0,
                maximum: 600000,
            })),
        }),
        returnType: Type.Object({
            task_id: Type.String(),
            status: Type.Union([Type.Literal('running'), Type.Literal('exited')]),
            exit_code: Type.Union([Type.Number(), Type.Null()]),
            stdout: Type.String(),
            stderr: Type.String(),
            output: Type.String(),
            started_at: Type.Number(),
            ended_at: Type.Union([Type.Number(), Type.Null()]),
        }),
        shouldReviewInAutoMode: () => false,
        async execute(ctx, args) {
            const session = background.get(ctx, args.task_id);
            if (args.block !== false) {
                const timeout = Math.min(600_000, Math.max(0, args.timeout ?? 30_000));
                await background.waitForExit(session, timeout, ctx.lifetime);
            }
            return background.snapshot(session);
        },
        toLLM(result) {
            const parts: string[] = [];
            if (result.output) parts.push(result.output);
            parts.push(`[status ${result.status}${result.exit_code === null ? '' : ` exit ${result.exit_code}`}]`);
            return [{ type: 'text', text: truncate(parts.join('\n')) }];
        },
    });

    const bashInput = defineAgentTool({
        name: 'BashInput',
        steerable: true,
        description: 'Type into a running background shell and return the new output. Pass the bash_id returned by Bash (its backgroundTaskId/process_id). Use "\\u0003" for Ctrl-C.',
        parameters: Type.Object({
            bash_id: Type.String({ description: 'The background task id returned by Bash.' }),
            input: Type.String({ description: 'Characters to write. End with a newline when the process expects a line.' }),
            timeout: Type.Optional(Type.Number({
                description: 'How long to wait for output in milliseconds; default 250, maximum 30000.',
                minimum: 0,
                maximum: 30_000,
            })),
        }),
        returnType: Type.Object({
            bash_id: Type.String(),
            command: Type.String(),
            status: Type.Union([Type.Literal('running'), Type.Literal('exited')]),
            exit_code: Type.Union([Type.Number(), Type.Null()]),
            stdout: Type.String(),
            stderr: Type.String(),
            output: Type.String(),
        }),
        shouldReviewInAutoMode: () => true,
        async execute(ctx, args) {
            const timeout = Math.max(0, Math.min(30_000, args.timeout ?? 250));
            const result = await background.writeInput(ctx, args.bash_id, args.input, timeout, ctx.lifetime);
            return {
                bash_id: result.bash_id,
                command: result.command,
                status: result.status,
                exit_code: result.exit_code,
                stdout: result.stdout,
                stderr: result.stderr,
                output: result.output,
            };
        },
        toLLM(result) {
            return [{
                type: 'text',
                text: `${result.output || '(no new output)'}\n[status ${result.status}${result.exit_code === null ? '' : ` exit ${result.exit_code}`}]`,
            }];
        },
    });

    const taskStop = defineAgentTool({
        name: 'TaskStop',
        description: 'Stop a running background Bash task by its identifier.',
        parameters: Type.Object({
            task_id: Type.String({ description: 'The background task identifier.' }),
        }, { additionalProperties: false }),
        returnType: Type.Object({
            task_id: Type.String(),
            stopped: Type.Boolean(),
            status: Type.Literal('exited'),
            exit_code: Type.Union([Type.Number(), Type.Null()]),
            ended_at: Type.Union([Type.Number(), Type.Null()]),
        }),
        shouldReviewInAutoMode: () => true,
        async execute(ctx, args) {
            const session = background.get(ctx, args.task_id);
            const stopped = await background.stop(session);
            return {
                task_id: session.id,
                stopped: session.ended,
                status: 'exited' as const,
                exit_code: stopped.exitCode,
                ended_at: stopped.endedAt,
            };
        },
        toLLM(result) {
            return [{
                type: 'text',
                text: result.stopped
                    ? `Stopped background task ${result.task_id}.`
                    : `Could not confirm background task ${result.task_id} stopped.`,
            }];
        },
        isError: (result) => !result.stopped,
    });

    return [bash, readTool, editTool, writeTool, globTool, grepTool, taskOutput, bashInput, taskStop];
}

const CODEX_MAX_EXEC_OUTPUT_CHARS = 1_000_000;
const CODEX_DEFAULT_YIELD_MS = 10_000;
const CODEX_MAX_YIELD_MS = 30_000;
const CODEX_MAX_POLL_MS = 300_000;
const CODEX_MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const CODE_SURFACE_APPLY_PATCH_GRAMMAR = `start: begin_patch hunk+ end_patch
begin_patch: "*** Begin Patch" LF
end_patch: "*** End Patch" LF?

hunk: add_hunk | delete_hunk | update_hunk
add_hunk: "*** Add File: " filename LF add_line+
delete_hunk: "*** Delete File: " filename LF
update_hunk: "*** Update File: " filename LF change_move? change?

filename: /(.+)/
add_line: "+" /(.*)/ LF -> line

change_move: "*** Move to: " filename LF
change: (change_context | change_line)+ eof_line?
change_context: ("@@" | "@@ " /(.+)/) LF
change_line: ("+" | "-" | " ") /(.*)/ LF
eof_line: "*** End of File" LF

%import common.LF
`;

type CodexPatchLine = {
    readonly kind: ' ' | '+' | '-';
    readonly text: string;
};

type CodexPatchHunk = {
    readonly marker: string;
    readonly lines: CodexPatchLine[];
};

type CodexPatchOperation =
    | { readonly kind: 'add'; readonly path: string; readonly content: string }
    | { readonly kind: 'delete'; readonly path: string }
    | {
        readonly kind: 'update';
        readonly path: string;
        readonly moveTo?: string;
        readonly hunks: CodexPatchHunk[];
    };

const trackedCodexChildren = new Set<ChildProcess>();
let codexChildCleanupRegistered = false;

function signalCodexChild(child: ChildProcess, signal: NodeJS.Signals): void {
    const pid = child.pid;
    if (pid === undefined) return;
    try {
        if (process.platform !== 'win32') {
            process.kill(-pid, signal);
        } else {
            child.kill(signal);
        }
    } catch {
        try {
            child.kill(signal);
        } catch {
            // The process already exited.
        }
    }
}

function trackCodexChild(child: ChildProcess): void {
    trackedCodexChildren.add(child);
    child.once('close', () => trackedCodexChildren.delete(child));
    if (codexChildCleanupRegistered) return;
    codexChildCleanupRegistered = true;
    process.once('exit', () => {
        for (const running of trackedCodexChildren) signalCodexChild(running, 'SIGTERM');
        trackedCodexChildren.clear();
    });
}

/** How long `run_in_background` watches a command before handing it back as running. */
const COMPUTE_BACKGROUND_GRACE_MS = 3_000;

type BackgroundBashSession = {
    readonly id: string;
    readonly child: ChildProcess;
    readonly command: string;
    readonly agentIdRaw?: string;
    readonly startedAt: number;
    output: string;
    stderrOutput: string;
    ended: boolean;
    exitCode: number | null;
    endedAt: number | null;
    readonly waiters: Set<() => void>;
    readonly activityWaiters: Set<() => void>;
    activityVersion: number;
    /** Whether the session is visible to TaskOutput / the background process registry. */
    background: boolean;
};

/**
 * One per-surface manager for Claude/legacy Bash `run_in_background` commands.
 *
 * The process is owned by this session process, not by the tool call that started it: it keeps
 * running across turns, appears in the Agent API activity list, and can be stopped by TaskStop /
 * kill_bash or by `DELETE /v0/agents/:id/processes/:processId`.
 */
function createBackgroundBashManager(processes?: HappyHarnessBackgroundProcesses) {
    const sessions = new Map<string, BackgroundBashSession>();

    const notify = (session: BackgroundBashSession): void => {
        for (const waiter of [...session.waiters]) waiter();
        for (const waiter of [...session.activityWaiters]) waiter();
    };
    const notifyActivity = (session: BackgroundBashSession): void => {
        session.activityVersion += 1;
        for (const waiter of [...session.activityWaiters]) waiter();
    };
    const append = (session: BackgroundBashSession, chunk: string, channel: 'stdout' | 'stderr'): void => {
        if (chunk.length === 0) return;
        if (channel === 'stdout') {
            session.output += chunk;
            if (session.output.length > MAX_TOOL_OUTPUT_CHARS * 2) {
                session.output = session.output.slice(-MAX_TOOL_OUTPUT_CHARS * 2);
            }
        } else {
            session.stderrOutput += chunk;
            if (session.stderrOutput.length > MAX_TOOL_OUTPUT_CHARS * 2) {
                session.stderrOutput = session.stderrOutput.slice(-MAX_TOOL_OUTPUT_CHARS * 2);
            }
        }
        notifyActivity(session);
    };
    const settle = (session: BackgroundBashSession, exitCode: number | null): void => {
        if (session.ended) return;
        session.ended = true;
        session.exitCode = exitCode;
        session.endedAt = Date.now();
        notifyActivity(session);
        notify(session);
        if (session.background) {
            processes?.exited({ id: session.id, exitCode, endedAt: session.endedAt });
        }
    };
    const waitForExit = (session: BackgroundBashSession, timeoutMs: number, signal?: AbortSignal): Promise<void> =>
        new Promise<void>((resolve) => {
            if (session.ended || timeoutMs <= 0 || signal?.aborted) {
                resolve();
                return;
            }
            let timer: ReturnType<typeof setTimeout>;
            const done = () => {
                clearTimeout(timer);
                session.waiters.delete(done);
                signal?.removeEventListener('abort', done);
                resolve();
            };
            session.waiters.add(done);
            timer = setTimeout(done, timeoutMs);
            timer.unref?.();
            signal?.addEventListener('abort', done, { once: true });
        });
    const stop = async (session: BackgroundBashSession): Promise<{ exitCode: number | null; endedAt: number }> => {
        if (!session.ended) {
            signalCodexChild(session.child, 'SIGTERM');
            await waitForExit(session, 1000);
            if (!session.ended) {
                signalCodexChild(session.child, 'SIGKILL');
                await waitForExit(session, 1000);
            }
        }
        if (!session.ended) settle(session, null);
        return { exitCode: session.exitCode, endedAt: session.endedAt ?? Date.now() };
    };
    const get = (ctx: Context, taskId: string): BackgroundBashSession => {
        const session = sessions.get(taskId);
        const caller = agentId(ctx);
        if (
            !session
            || (caller !== undefined && session.agentIdRaw !== undefined && caller !== session.agentIdRaw)
        ) {
            throw new Error(`Unknown background process: ${taskId}`);
        }
        return session;
    };
    const snapshot = (session: BackgroundBashSession) => {
        const stdout = truncate(session.output);
        const stderr = truncate(session.stderrOutput);
        const combined = [stdout, stderr ? `[stderr]\n${stderr}` : ''].filter(Boolean).join('\n');
        return {
            task_id: session.id,
            status: session.ended ? 'exited' as const : 'running' as const,
            exit_code: session.exitCode,
            stdout,
            stderr,
            output: truncate(combined),
            started_at: session.startedAt,
            ended_at: session.endedAt,
        };
    };
    const advertise = (session: BackgroundBashSession): void => {
        if (session.background) return;
        session.background = true;
        sessions.set(session.id, session);
        processes?.started({
            id: session.id,
            ...(session.agentIdRaw !== undefined ? { agentIdRaw: session.agentIdRaw } : {}),
            command: session.command,
            startedAt: session.startedAt,
            stop: () => stop(session),
            readOutput: () => ({ stdout: session.output, stderr: session.stderrOutput }),
        });
    };
    const start = async (
        ctx: Context,
        command: string,
        sandbox?: HappyToolSandbox,
        options: { background?: boolean } = {},
    ): Promise<{ session: BackgroundBashSession; snapshot: ReturnType<typeof snapshot> }> => {
        const cwd = workspaceRoot(ctx);
        const spawnCommand = sandbox ? await sandbox.wrapBash(command) : command;
        const child = spawn('bash', ['-lc', spawnCommand], {
            cwd,
            env: process.env,
            // Keep stdin open so BashInput / bash_input can type into a yielded or backgrounded
            // shell; foreground commands that never read stdin are unaffected.
            stdio: ['pipe', 'pipe', 'pipe'],
            // Own process group so timeout/stop can kill the whole pipeline, not just the shell:
            // killing bash alone leaves grandchildren (e.g. a grep in a pipe) alive and holding
            // stdout open, so the tool call hangs past its timeout.
            detached: process.platform !== 'win32',
        });
        trackCodexChild(child);
        const id = createId();
        const startedAt = Date.now();
        const rawAgentId = agentId(ctx);
        const session: BackgroundBashSession = {
            id,
            child,
            command,
            ...(rawAgentId !== undefined ? { agentIdRaw: rawAgentId } : {}),
            startedAt,
            output: '',
            stderrOutput: '',
            ended: false,
            exitCode: null,
            endedAt: null,
            waiters: new Set(),
            activityWaiters: new Set(),
            activityVersion: 0,
            background: false,
        };
        child.stdout?.on('data', (chunk: Buffer) => append(session, chunk.toString(), 'stdout'));
        child.stderr?.on('data', (chunk: Buffer) => append(session, chunk.toString(), 'stderr'));
        child.on('error', (error) => {
            append(session, `${error.message}\n`, 'stderr');
            settle(session, null);
        });
        child.on('close', (code) => settle(session, code));
        if (options.background === true) advertise(session);
        return { session, snapshot: snapshot(session) };
    };
    const waitForActivityChange = (
        session: BackgroundBashSession,
        version: number,
        timeoutMs: number,
        signal?: AbortSignal,
    ): Promise<void> =>
        new Promise<void>((resolve) => {
            if (session.ended || session.activityVersion > version || timeoutMs <= 0 || signal?.aborted) {
                resolve();
                return;
            }
            let timer: ReturnType<typeof setTimeout>;
            const done = () => {
                clearTimeout(timer);
                session.activityWaiters.delete(done);
                signal?.removeEventListener('abort', done);
                resolve();
            };
            session.activityWaiters.add(done);
            timer = setTimeout(done, timeoutMs);
            timer.unref?.();
            signal?.addEventListener('abort', done, { once: true });
        });
    const writeInput = async (
        ctx: Context,
        taskId: string,
        input: string,
        waitMs: number,
        signal?: AbortSignal,
    ): Promise<{
        bash_id: string;
        command: string;
        status: 'running' | 'exited';
        exit_code: number | null;
        stdout: string;
        stderr: string;
        output: string;
    }> => {
        const session = get(ctx, taskId);
        if (session.ended) {
            throw new Error(`Background process ${taskId} has already exited.`);
        }
        if (!session.child.stdin || session.child.stdin.destroyed) {
            throw new Error(`Background process ${taskId} does not accept input.`);
        }
        const beforeOut = session.output.length;
        const beforeErr = session.stderrOutput.length;
        const version = session.activityVersion;
        const interrupt = input.includes('\u0003');
        const payload = input.replaceAll('\u0003', '');
        if (payload.length > 0) {
            try {
                session.child.stdin.write(payload);
            } catch (error) {
                throw new Error(`Could not write to background process ${taskId}: ${error instanceof Error ? error.message : String(error)}`);
            }
        }
        if (interrupt) signalCodexChild(session.child, 'SIGINT');
        await waitForActivityChange(session, version, waitMs, signal);
        const stdoutSlice = session.output.length >= beforeOut
            ? session.output.slice(beforeOut)
            : session.output;
        const stderrSlice = session.stderrOutput.length >= beforeErr
            ? session.stderrOutput.slice(beforeErr)
            : session.stderrOutput;
        const stdout = truncate(stdoutSlice);
        const stderr = truncate(stderrSlice);
        return {
            bash_id: session.id,
            command: session.command,
            status: session.ended ? 'exited' : 'running',
            exit_code: session.exitCode,
            stdout,
            stderr,
            output: truncate([stdout, stderr ? `[stderr]\n${stderr}` : ''].filter(Boolean).join('\n')),
        };
    };
    /**
     * Run a foreground command with upstream-style async shell semantics: `timeoutMs` is how
     * long the tool waits, not how long the command may live. A command still running when the
     * wait ends is promoted to a background task and returned with its id; steering or abort
     * cancels the foreground wait and stops the command.
     */
    const runForeground = async (
        ctx: Context,
        command: string,
        timeoutMs: number,
        sandbox?: HappyToolSandbox,
    ): Promise<{
        stdout: string;
        stderr: string;
        exitCode: number | null;
        timedOut: boolean;
        aborted: boolean;
        backgroundTaskId?: string;
        processId?: string;
        status: 'running' | 'exited';
    }> => {
        const started = await start(ctx, command, sandbox, { background: false });
        const session = started.session;
        await waitForExit(session, timeoutMs, ctx.lifetime);
        if (ctx.lifetime?.aborted) {
            const stopped = await stop(session);
            return {
                stdout: truncate(session.output),
                stderr: truncate(session.stderrOutput),
                exitCode: stopped.exitCode,
                timedOut: false,
                aborted: true,
                status: 'exited',
            };
        }
        if (!session.ended) {
            advertise(session);
            return {
                stdout: truncate(session.output),
                stderr: truncate(session.stderrOutput),
                exitCode: null,
                timedOut: true,
                aborted: false,
                backgroundTaskId: session.id,
                processId: session.id,
                status: 'running',
            };
        }
        return {
            stdout: truncate(session.output),
            stderr: truncate(session.stderrOutput),
            exitCode: session.exitCode,
            timedOut: false,
            aborted: false,
            status: 'exited',
        };
    };
    return { start, get, stop, waitForExit, waitForActivityChange, writeInput, snapshot, advertise, runForeground };
}

function isPatchFileHeader(line: string): boolean {
    return line.startsWith('*** Add File: ')
        || line.startsWith('*** Delete File: ')
        || line.startsWith('*** Update File: ');
}

function parseApplyPatch(patch: string): CodexPatchOperation[] {
    const lines = patch.replace(/\r\n/g, '\n').split('\n');
    let index = 0;
    while (index < lines.length && lines[index]!.trim() === '') index += 1;
    if (lines[index]?.trim() !== '*** Begin Patch') {
        throw new Error('Patch must start with "*** Begin Patch".');
    }
    index += 1;
    const operations: CodexPatchOperation[] = [];
    let sawEnd = false;

    while (index < lines.length) {
        const line = lines[index]!;
        if (line.trim() === '') {
            index += 1;
            continue;
        }
        if (line.trim() === '*** End Patch') {
            sawEnd = true;
            index += 1;
            break;
        }
        if (line.startsWith('*** Add File: ')) {
            const path = line.slice('*** Add File: '.length).trim();
            if (!path) throw new Error('Add File requires a path.');
            index += 1;
            const content: string[] = [];
            while (index < lines.length) {
                const current = lines[index]!;
                if (isPatchFileHeader(current) || current.trim() === '*** End Patch') break;
                if (current.startsWith('+')) {
                    content.push(current.slice(1));
                    index += 1;
                    continue;
                }
                if (current.trim() === '') {
                    index += 1;
                    continue;
                }
                throw new Error(`Invalid line in Add File hunk for ${path}: ${current}`);
            }
            operations.push({
                kind: 'add',
                path,
                content: content.length > 0 ? `${content.join('\n')}\n` : '',
            });
            continue;
        }
        if (line.startsWith('*** Delete File: ')) {
            const path = line.slice('*** Delete File: '.length).trim();
            if (!path) throw new Error('Delete File requires a path.');
            operations.push({ kind: 'delete', path });
            index += 1;
            continue;
        }
        if (line.startsWith('*** Update File: ')) {
            const path = line.slice('*** Update File: '.length).trim();
            if (!path) throw new Error('Update File requires a path.');
            index += 1;
            let moveTo: string | undefined;
            if (lines[index]?.startsWith('*** Move to: ')) {
                moveTo = lines[index]!.slice('*** Move to: '.length).trim();
                if (!moveTo) throw new Error(`Move to requires a path for ${path}.`);
                index += 1;
            }
            const hunks: CodexPatchHunk[] = [];
            let currentHunk: CodexPatchHunk | undefined;
            const ensureHunk = (): CodexPatchHunk => {
                if (!currentHunk) {
                    currentHunk = { marker: '', lines: [] };
                    hunks.push(currentHunk);
                }
                return currentHunk;
            };
            while (index < lines.length) {
                const current = lines[index]!;
                if (isPatchFileHeader(current) || current.trim() === '*** End Patch') break;
                if (current.startsWith('@@')) {
                    currentHunk = { marker: current.slice(2).trim(), lines: [] };
                    hunks.push(currentHunk);
                    index += 1;
                    continue;
                }
                if (current.trim() === '*** End of File') {
                    index += 1;
                    continue;
                }
                if (current.startsWith(' ') || current.startsWith('+') || current.startsWith('-')) {
                    ensureHunk().lines.push({
                        kind: current[0] as ' ' | '+' | '-',
                        text: current.slice(1),
                    });
                    index += 1;
                    continue;
                }
                if (current.trim() === '') {
                    index += 1;
                    continue;
                }
                throw new Error(`Invalid line in Update File hunk for ${path}: ${current}`);
            }
            if (hunks.length === 0) throw new Error(`Update File hunk for ${path} has no changes.`);
            operations.push({ kind: 'update', path, ...(moveTo ? { moveTo } : {}), hunks });
            continue;
        }
        throw new Error(`Unexpected line in patch: ${line}`);
    }

    if (!sawEnd) throw new Error('Patch is missing "*** End Patch".');
    if (operations.length === 0) throw new Error('Patch does not contain any file operations.');
    return operations;
}

function findPatchContext(lines: readonly string[], needle: readonly string[], from: number): number {
    for (let start = from; start <= lines.length - needle.length; start += 1) {
        let matched = true;
        for (let offset = 0; offset < needle.length; offset += 1) {
            if (lines[start + offset] !== needle[offset]) {
                matched = false;
                break;
            }
        }
        if (matched) return start;
    }
    return -1;
}

async function applyCodexPatch(
    ctx: Context,
    sandbox: HappyToolSandbox | undefined,
    patch: string,
): Promise<{ files: Array<{ path: string; action: string }> }> {
    const operations = parseApplyPatch(patch);
    const files: Array<{ path: string; action: string }> = [];

    for (const operation of operations) {
        if (operation.kind === 'add') {
            const target = requireWritablePath(ctx, operation.path);
            if (sandbox && !sandbox.allowsWrite(target)) {
                throw new Error(`Path is not writable in the sandbox: ${target}`);
            }
            const existing = await stat(target).catch(() => undefined);
            if (existing) throw new Error(`File already exists: ${displayPath(ctx, target)}`);
            await mkdir(dirname(target), { recursive: true });
            await writeFile(target, operation.content, 'utf8');
            files.push({ path: displayPath(ctx, target), action: 'add' });
            continue;
        }

        if (operation.kind === 'delete') {
            const target = requireWritablePath(ctx, operation.path);
            if (sandbox && !sandbox.allowsWrite(target)) {
                throw new Error(`Path is not writable in the sandbox: ${target}`);
            }
            const existing = await stat(target).catch(() => undefined);
            if (!existing) throw new Error(`File does not exist: ${displayPath(ctx, target)}`);
            await unlink(target);
            files.push({ path: displayPath(ctx, target), action: 'delete' });
            continue;
        }

        const target = requireWritablePath(ctx, operation.path);
        if (sandbox && !sandbox.allowsRead(target)) {
            throw new Error(`Path is not readable in the sandbox: ${target}`);
        }
        if (sandbox && !sandbox.allowsWrite(target)) {
            throw new Error(`Path is not writable in the sandbox: ${target}`);
        }
        const current = await readFile(target, 'utf8');
        const trailingNewline = current.endsWith('\n');
        const lines = current.length === 0 ? [] : current.split('\n');
        if (trailingNewline) lines.pop();
        let cursor = 0;
        for (const hunk of operation.hunks) {
            const oldLines = hunk.lines.filter((line) => line.kind !== '+').map((line) => line.text);
            const newLines = hunk.lines.filter((line) => line.kind !== '-').map((line) => line.text);
            let start = -1;
            if (oldLines.length === 0) {
                if (hunk.marker) {
                    const markerIndex = lines.findIndex(
                        (line, lineIndex) => lineIndex >= cursor && line.includes(hunk.marker),
                    );
                    start = markerIndex >= 0 ? markerIndex : cursor;
                } else {
                    start = cursor;
                }
            } else {
                start = findPatchContext(lines, oldLines, cursor);
                if (start === -1) {
                    throw new Error(`Patch context not found in ${displayPath(ctx, target)}.`);
                }
            }
            lines.splice(start, oldLines.length, ...newLines);
            cursor = start + newLines.length;
        }
        const next = `${lines.join('\n')}${trailingNewline ? '\n' : ''}`;

        if (operation.moveTo) {
            const destination = requireWritablePath(ctx, operation.moveTo);
            if (sandbox && !sandbox.allowsWrite(destination)) {
                throw new Error(`Path is not writable in the sandbox: ${destination}`);
            }
            await mkdir(dirname(destination), { recursive: true });
            await writeFile(destination, next, 'utf8');
            await unlink(target);
            files.push({ path: displayPath(ctx, destination), action: 'move' });
        } else {
            await writeFile(target, next, 'utf8');
            files.push({ path: displayPath(ctx, target), action: 'update' });
        }
    }

    return { files };
}

function codexImageMimeType(path: string): string | undefined {
    switch (extname(path).toLowerCase()) {
        case '.png': return 'image/png';
        case '.jpg':
        case '.jpeg': return 'image/jpeg';
        case '.gif': return 'image/gif';
        case '.webp': return 'image/webp';
        case '.bmp': return 'image/bmp';
        case '.svg': return 'image/svg+xml';
        default: return undefined;
    }
}

/**
 * Codex-style native tool surface.
 *
 * Codex models were trained against these names and wire shapes: `exec_command` with a
 * session id for long-running/streaming commands, freeform `apply_patch`, `write_stdin`,
 * `kill_session`, and `view_image`. The harness still owns permissions, the workspace boundary
 * and sandbox wrapping; only the model-facing descriptors are native.
 */
function createCodexSurfaceTools(
    sandbox?: HappyToolSandbox,
    processes?: HappyHarnessBackgroundProcesses,
): AnyAgentTool[] {
    type CodexExecSession = {
        readonly id: number;
        readonly child: ChildProcessWithoutNullStreams;
        output: string;
        /** Recent output retained for the process exit notice even after polling drains `output`. */
        transcript: string;
        ended: boolean;
        exitCode: number | null;
        endedAt: number | null;
        readonly waiters: Set<() => void>;
    };
    const sessions = new Map<number, CodexExecSession>();
    let nextSessionId = 1;

    const notify = (session: CodexExecSession) => {
        for (const waiter of [...session.waiters]) waiter();
    };
    const appendOutput = (session: CodexExecSession, chunk: string) => {
        if (chunk.length === 0) return;
        session.output += chunk;
        if (session.output.length > CODEX_MAX_EXEC_OUTPUT_CHARS) {
            session.output = session.output.slice(-CODEX_MAX_EXEC_OUTPUT_CHARS);
        }
        session.transcript += chunk;
        if (session.transcript.length > 256_000) {
            session.transcript = session.transcript.slice(-256_000);
        }
        notify(session);
    };
    const waitFor = (
        session: CodexExecSession,
        timeoutMs: number,
        onOutput: boolean,
        signal?: AbortSignal,
    ): Promise<void> =>
        new Promise<void>((resolveWait) => {
            if (session.ended || timeoutMs <= 0 || signal?.aborted) {
                resolveWait();
                return;
            }
            let timer: ReturnType<typeof setTimeout>;
            const finish = () => {
                clearTimeout(timer);
                session.waiters.delete(onActivity);
                signal?.removeEventListener('abort', finish);
                resolveWait();
            };
            const onActivity = () => {
                if (onOutput || session.ended) finish();
            };
            session.waiters.add(onActivity);
            timer = setTimeout(finish, timeoutMs);
            timer.unref?.();
            signal?.addEventListener('abort', finish, { once: true });
        });
    const drain = (session: CodexExecSession, maxOutputTokens: number | undefined): string => {
        const maxChars = Math.max(1000, Math.min(200_000, Math.floor((maxOutputTokens ?? 10_000) * 4)));
        const output = truncate(session.output, maxChars);
        session.output = '';
        return output;
    };
    const stopSession = async (session: CodexExecSession): Promise<{
        killed: boolean;
        exitCode: number | null;
        endedAt: number;
    }> => {
        if (!session.ended) {
            signalCodexChild(session.child, 'SIGTERM');
            await waitFor(session, 1000, false);
            if (!session.ended) {
                signalCodexChild(session.child, 'SIGKILL');
                await waitFor(session, 1000, false);
            }
        }
        const endedAt = session.endedAt ?? Date.now();
        if (!session.ended) {
            // The child never reported its close in time; settle the process registry so a
            // client's stop request still observes an exited resource.
            processes?.exited({ id: String(session.id), exitCode: null, endedAt });
            return { killed: false, exitCode: null, endedAt };
        }
        return { killed: true, exitCode: session.exitCode, endedAt };
    };

    const execCommand = defineAgentTool({
        name: 'exec_command',
        steerable: true,
        description: 'Runs a command in a PTY, returning output or a session ID for ongoing interaction.',
        parameters: Type.Object({
            cmd: Type.String({ description: 'Shell command to execute.' }),
            justification: Type.Optional(Type.String({
                description: 'User-facing approval question for `require_escalated`; omit otherwise.',
            })),
            login: Type.Optional(Type.Boolean({
                description: 'True runs the shell with -l/-i semantics; false disables them. Defaults to true.',
            })),
            max_output_tokens: Type.Optional(Type.Number({
                description: 'Output token budget. Defaults to 10000 tokens; larger requests may be capped by policy.',
            })),
            prefix_rule: Type.Optional(Type.Array(Type.String(), {
                description: 'Reusable approval prefix for `cmd`, only with `sandbox_permissions: "require_escalated"`; for example ["git", "pull"].',
            })),
            sandbox_permissions: Type.Optional(Type.String({
                description: 'Per-command sandbox override. Defaults to `use_default`; use `require_escalated` for unsandboxed execution.',
                enum: ['use_default', 'require_escalated'],
            })),
            shell: Type.Optional(Type.String({
                description: "Shell binary to launch. Defaults to the user's default shell.",
            })),
            tty: Type.Optional(Type.Boolean({
                description: 'True allocates a PTY for the command; false or omitted uses plain pipes.',
            })),
            workdir: Type.Optional(Type.String({
                description: 'Working directory for the command. Defaults to the turn cwd.',
            })),
            yield_time_ms: Type.Optional(Type.Number({
                description: 'Wait before yielding output. Defaults to 10000 ms; effective range is 250-30000 ms.',
            })),
        }),
        returnType: Type.Object({
            output: Type.String(),
            wall_time_seconds: Type.Number(),
            exit_code: Type.Union([Type.Number(), Type.Null()]),
            session_id: Type.Optional(Type.Number()),
        }),
        shouldReviewInAutoMode: () => true,
        async execute(ctx, args) {
            if (agentPermissionMode(ctx) === 'read_only') {
                throw new Error('This session is read-only.');
            }
            const cwd = args.workdir ? requireWritablePath(ctx, args.workdir) : workspaceRoot(ctx);
            if (sandbox && !sandbox.allowsRead(cwd)) {
                throw new Error(`Path is not readable in the sandbox: ${cwd}`);
            }
            const shell = args.shell?.trim()
                || process.env.SHELL
                || (process.platform === 'win32' ? 'powershell.exe' : '/bin/bash');
            const command = sandbox ? await sandbox.wrapBash(args.cmd) : args.cmd;
            const powerShell = /(^|[\\/])(pwsh|powershell)(\.exe)?$/i.test(shell);
            const shellArgs = powerShell
                ? ['-Command', command]
                : [args.login === false ? '-c' : '-lc', command];
            const yieldMs = Math.max(50, Math.min(
                CODEX_MAX_YIELD_MS,
                args.yield_time_ms ?? CODEX_DEFAULT_YIELD_MS,
            ));
            const startedAt = Date.now();
            const id = nextSessionId;
            nextSessionId += 1;
            const child = spawn(shell, shellArgs, {
                cwd,
                env: process.env,
                stdio: 'pipe',
                detached: process.platform !== 'win32',
            });
            const session: CodexExecSession = {
                id,
                child,
                output: '',
                transcript: '',
                ended: false,
                exitCode: null,
                endedAt: null,
                waiters: new Set(),
            };
            trackCodexChild(child);
            child.stdout.on('data', (chunk: Buffer) => appendOutput(session, chunk.toString()));
            child.stderr.on('data', (chunk: Buffer) => appendOutput(session, chunk.toString()));
            child.on('error', (error) => {
                appendOutput(session, `${error.message}\n`);
                if (!session.ended) {
                    session.ended = true;
                    session.exitCode = null;
                    session.endedAt = Date.now();
                    notify(session);
                    processes?.exited({ id: String(session.id), exitCode: null, endedAt: session.endedAt });
                }
            });
            child.on('close', (code) => {
                if (session.ended) return;
                session.ended = true;
                session.exitCode = code;
                session.endedAt = Date.now();
                notify(session);
                processes?.exited({ id: String(session.id), exitCode: code, endedAt: session.endedAt });
            });
            await waitFor(session, yieldMs, false, ctx.lifetime);
            const output = drain(session, args.max_output_tokens);
            const running = !session.ended;
            if (running) {
                sessions.set(id, session);
                const rawAgentId = agentId(ctx);
                processes?.started({
                    id: String(session.id),
                    ...(rawAgentId !== undefined ? { agentIdRaw: rawAgentId } : {}),
                    command: args.cmd,
                    startedAt,
                    stop: () => stopSession(session),
                    readOutput: () => ({ stdout: session.transcript }),
                });
            }
            return {
                output,
                wall_time_seconds: Number(((Date.now() - startedAt) / 1000).toFixed(3)),
                exit_code: session.exitCode,
                ...(running ? { session_id: id } : {}),
            };
        },
        toLLM(result) {
            const parts = [result.output.trimEnd()];
            if (result.session_id !== undefined) {
                parts.push(`Process running with session ID ${String(result.session_id)}.`);
            } else if (result.exit_code !== null && result.exit_code !== 0) {
                parts.push(`Process exited with code ${String(result.exit_code)}.`);
            }
            return [{ type: 'text', text: parts.filter((part) => part.length > 0).join('\n\n') || '(no output)' }];
        },
        isError: (result) => result.exit_code !== null && result.exit_code !== 0 && result.session_id === undefined,
    });

    const writeStdin = defineAgentTool({
        name: 'write_stdin',
        steerable: true,
        description: 'Writes characters to an existing unified exec session and returns recent output.',
        parameters: Type.Object({
            session_id: Type.Number({
                description: 'Identifier of the running unified exec session.',
            }),
            chars: Type.Optional(Type.String({
                description: 'Bytes to write to stdin. Defaults to empty, which polls without writing.',
            })),
            max_output_tokens: Type.Optional(Type.Number({
                description: 'Output token budget. Defaults to 10000 tokens; larger requests may be capped by policy.',
            })),
            yield_time_ms: Type.Optional(Type.Number({
                description: 'Wait before yielding output. Non-empty writes default to 250 ms and cap at 30000 ms; empty polls wait 5000-300000 ms by default.',
            })),
        }),
        returnType: Type.Object({
            output: Type.String(),
            exit_code: Type.Optional(Type.Union([Type.Number(), Type.Null()])),
            session_id: Type.Optional(Type.Number()),
        }),
        shouldReviewInAutoMode: () => true,
        async execute(ctx, args) {
            const session = sessions.get(args.session_id);
            if (!session) throw new Error(`Unknown exec session: ${String(args.session_id)}`);
            const chars = args.chars ?? '';
            const defaultYield = chars.length > 0 ? 250 : 5000;
            const maxYield = chars.length > 0 ? CODEX_MAX_YIELD_MS : CODEX_MAX_POLL_MS;
            const yieldMs = Math.max(50, Math.min(maxYield, args.yield_time_ms ?? defaultYield));
            if (!session.ended && chars.length > 0) {
                try {
                    session.child.stdin.write(chars);
                } catch (error) {
                    throw new Error(`Could not write to exec session ${String(session.id)}: ${error instanceof Error ? error.message : String(error)}`);
                }
            }
            if (!session.ended) {
                if (chars.length > 0) {
                    await waitFor(session, yieldMs, false, ctx.lifetime);
                } else if (session.output.length === 0) {
                    await waitFor(session, yieldMs, true, ctx.lifetime);
                }
            }
            const output = drain(session, args.max_output_tokens);
            if (session.ended) {
                sessions.delete(session.id);
                return { output, exit_code: session.exitCode };
            }
            return { output, session_id: session.id };
        },
        toLLM(result) {
            const parts = [result.output.trimEnd()];
            if (result.session_id !== undefined) {
                parts.push(`Process running with session ID ${String(result.session_id)}.`);
            } else if (result.exit_code !== undefined && result.exit_code !== null && result.exit_code !== 0) {
                parts.push(`Process exited with code ${String(result.exit_code)}.`);
            }
            return [{ type: 'text', text: parts.filter((part) => part.length > 0).join('\n\n') || '(no output)' }];
        },
        isError: (result) => result.session_id === undefined && result.exit_code !== undefined && result.exit_code !== null && result.exit_code !== 0,
    });

    const killSession = defineAgentTool({
        name: 'kill_session',
        description: 'Terminates an existing unified exec session.',
        parameters: Type.Object({
            session_id: Type.Number({ description: 'Identifier of the running unified exec session.' }),
        }),
        returnType: Type.Object({
            session_id: Type.Number(),
            killed: Type.Boolean(),
            exit_code: Type.Union([Type.Number(), Type.Null()]),
        }),
        shouldReviewInAutoMode: () => true,
        async execute(_ctx, args) {
            const session = sessions.get(args.session_id);
            if (!session) throw new Error(`Unknown exec session: ${String(args.session_id)}`);
            const stopped = await stopSession(session);
            sessions.delete(session.id);
            return {
                session_id: session.id,
                killed: stopped.killed,
                exit_code: stopped.exitCode,
            };
        },
        toLLM(result) {
            return [{
                type: 'text',
                text: result.killed
                    ? `Stopped exec session ${String(result.session_id)}.`
                    : `Could not confirm that exec session ${String(result.session_id)} stopped.`,
            }];
        },
        isError: (result) => !result.killed,
    });

    const applyPatch = defineAgentTool({
        name: 'apply_patch',
        description: 'The `apply_patch` tool can be used to edit files. This is a FREEFORM tool, so do not wrap the patch in JSON.',
        grammar: {
            type: 'lark',
            grammar: CODE_SURFACE_APPLY_PATCH_GRAMMAR,
        },
        returnType: Type.Object({
            files: Type.Array(Type.Object({
                path: Type.String(),
                action: Type.String(),
            })),
        }),
        shouldReviewInAutoMode: () => true,
        async execute(ctx, args) {
            return await applyCodexPatch(ctx, sandbox, args.input);
        },
        toLLM(result) {
            return [{
                type: 'text',
                text: `Success. Updated the following files:\n${result.files
                    .map((file) => `${file.action === 'add' ? 'A' : file.action === 'delete' ? 'D' : 'M'} ${file.path}`)
                    .join('\n')}`,
            }];
        },
    });

    const viewImage = defineAgentTool({
        name: 'view_image',
        description: 'View a local image file from the filesystem when visual inspection is needed. Use this for images already available on disk.',
        parameters: Type.Object({
            path: Type.String({ description: 'Local filesystem path to an image file.' }),
            detail: Type.Optional(Type.String({
                description: 'Image detail level. Defaults to `high`; use `original` to preserve exact resolution.',
                enum: ['high', 'original'],
            })),
        }),
        returnType: Type.Object({
            path: Type.String(),
            mime_type: Type.String(),
            data: Type.String(),
            bytes: Type.Number(),
        }),
        shouldReviewInAutoMode: () => false,
        async execute(ctx, args) {
            const target = resolveInputPath(ctx, args.path);
            if (sandbox && !sandbox.allowsRead(target)) {
                throw new Error(`Path is not readable in the sandbox: ${target}`);
            }
            const mimeType = codexImageMimeType(target);
            if (!mimeType) {
                throw new Error(`Unsupported image type: ${displayPath(ctx, target)}`);
            }
            const info = await stat(target);
            if (!info.isFile()) throw new Error(`Not a file: ${displayPath(ctx, target)}`);
            if (info.size > CODEX_MAX_IMAGE_BYTES) {
                throw new Error(`Image is too large (${String(info.size)} bytes): ${displayPath(ctx, target)}`);
            }
            const data = await readFile(target);
            return {
                path: displayPath(ctx, target),
                mime_type: mimeType,
                data: data.toString('base64'),
                bytes: data.length,
            };
        },
        toLLM(result) {
            return [
                { type: 'text', text: `Image: ${result.path} (${String(result.bytes)} bytes)` },
                { type: 'image', data: result.data, mimeType: result.mime_type },
            ];
        },
    });

    return [execCommand, applyPatch, writeStdin, killSession, viewImage];
}
