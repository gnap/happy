import { spawn } from 'node:child_process';
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, extname, join, relative, resolve, sep } from 'node:path';

import { agentEnvironment, agentPermissionMode, defineAgentTool, type AnyAgentTool } from '@slopus/happy-agent-base';
import { Type } from '@sinclair/typebox';
import type { Context } from '@steve.kite/stdlib';
import type { HappyToolSandbox } from './toolSandbox';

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
    return agentEnvironment(ctx)?.workingDirectory ?? process.cwd();
}

function expandHome(input: string): string {
    return input === '~' ? homedir() : input.startsWith('~/') ? join(homedir(), input.slice(2)) : input;
}

function resolveInputPath(ctx: Context, input: string): string {
    return resolve(workspaceRoot(ctx), expandHome(input));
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

async function runBash(
    ctx: Context,
    command: string,
    timeoutMs: number,
    sandbox?: HappyToolSandbox,
): Promise<{ stdout: string; stderr: string; exitCode: number | null; timedOut: boolean; aborted: boolean }> {
    const cwd = workspaceRoot(ctx);
    const lifetime = ctx.lifetime;
    const spawnCommand = sandbox ? await sandbox.wrapBash(command) : command;
    return await new Promise((resolveResult) => {
        const child = spawn('bash', ['-lc', spawnCommand], {
            cwd,
            env: process.env,
            stdio: ['ignore', 'pipe', 'pipe'],
            // Own process group so a timeout can kill the whole pipeline, not just the shell:
            // killing bash alone leaves grandchildren (e.g. a grep in a pipe) alive and holding
            // stdout open, so 'close' never fires and the tool call hangs past its timeout.
            detached: process.platform !== 'win32',
        });
        let stdout = '';
        let stderr = '';
        let settled = false;
        let timedOut = false;
        let aborted = false;

        const finish = (exitCode: number | null) => {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            lifetime?.removeEventListener('abort', onAbort);
            resolveResult({ stdout, stderr, exitCode, timedOut, aborted });
        };
        const killTree = (signal: NodeJS.Signals) => {
            if (process.platform !== 'win32' && child.pid !== undefined) {
                try {
                    process.kill(-child.pid, signal);
                    return;
                } catch {
                    // The group is already gone; fall through to the direct child.
                }
            }
            try {
                child.kill(signal);
            } catch {
                // Already exited.
            }
        };
        const terminate = () => {
            killTree('SIGTERM');
            const killTimer = setTimeout(() => {
                killTree('SIGKILL');
                // If something escaped the group and still holds the pipes, don't wait forever.
                const settleTimer = setTimeout(() => finish(null), 1000);
                settleTimer.unref();
            }, 1000);
            killTimer.unref();
        };
        const onAbort = () => {
            aborted = true;
            terminate();
        };
        const timer = setTimeout(() => {
            timedOut = true;
            terminate();
        }, timeoutMs);
        timer.unref();
        if (lifetime?.aborted) {
            onAbort();
        } else {
            lifetime?.addEventListener('abort', onAbort, { once: true });
        }
        child.stdout.on('data', (chunk: Buffer) => {
            if (stdout.length < MAX_TOOL_OUTPUT_CHARS * 2) stdout += chunk.toString();
        });
        child.stderr.on('data', (chunk: Buffer) => {
            if (stderr.length < MAX_TOOL_OUTPUT_CHARS * 2) stderr += chunk.toString();
        });
        child.on('error', (error) => {
            stderr += `${error.message}\n`;
            finish(null);
        });
        child.on('close', (code) => finish(code));
    });
}

export interface HappyHarnessToolsOptions {
    sandbox?: HappyToolSandbox;
}

export function createHappyHarnessTools(options: HappyHarnessToolsOptions = {}): AnyAgentTool[] {
    const sandbox = options.sandbox;
    const bash = defineAgentTool({
        name: 'bash',
        description: 'Run a shell command in the workspace. Use this for commands, tests, and inspecting the environment.',
        parameters: Type.Object({
            command: Type.String({ description: 'The shell command to run with bash -lc.' }),
            timeout_ms: Type.Optional(Type.Number({ description: 'Timeout in milliseconds; defaults to 120000, maximum 600000.' })),
        }),
        returnType: Type.Object({
            stdout: Type.String(),
            stderr: Type.String(),
            exit_code: Type.Union([Type.Number(), Type.Null()]),
            timed_out: Type.Boolean(),
            aborted: Type.Boolean(),
        }),
        shouldReviewInAutoMode: () => true,
        async execute(ctx, args) {
            const timeoutMs = Math.max(1000, Math.min(MAX_BASH_TIMEOUT_MS, args.timeout_ms ?? DEFAULT_BASH_TIMEOUT_MS));
            if (agentPermissionMode(ctx) === 'read_only') {
                throw new Error('This session is read-only.');
            }
            const result = await runBash(ctx, args.command, timeoutMs, sandbox);
            return {
                stdout: truncate(result.stdout),
                stderr: truncate(result.stderr),
                exit_code: result.exitCode,
                timed_out: result.timedOut,
                aborted: result.aborted,
            };
        },
        toLLM(result) {
            const parts: string[] = [];
            if (result.stdout) parts.push(result.stdout);
            if (result.stderr) parts.push(`[stderr]\n${result.stderr}`);
            if (result.timed_out) parts.push('[command timed out]');
            if (result.aborted) parts.push('[command aborted]');
            if (parts.length === 0) parts.push(`[exit ${result.exit_code ?? 'none'}]`);
            return [{ type: 'text', text: truncate(parts.join('\n')) }];
        },
        isError: (result) => result.exit_code !== 0 || result.timed_out || result.aborted,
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
        toLLM(result) {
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

    return [bash, readFileTool, writeFileTool, editFileTool, listFilesTool, searchFilesTool];
}
