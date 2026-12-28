import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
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
import { agentWirePresentationSchema } from '@slopus/happy-wire';

import { createHappyHarnessRuntimeTools, parseSearchHtml } from './runtimeTools';
import { presentationForToolCall } from './toolPresentations';

const roots: string[] = [];
const PNG_1X1 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

async function makeWorkspace() {
    const root = await mkdtemp(join(tmpdir(), 'happy-runtime-tools-'));
    roots.push(root);
    return root;
}

function ctxFor(root: string, mode: AgentPermissionMode = 'workspace_write'): Context {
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

async function run(tool: AnyAgentTool, ctx: Context, args: unknown): Promise<{ text: string; isError: boolean; data?: any }> {
    return await tool.execute(ctx, args as never, {
        id: 'call-1',
        kv: {} as never,
        commit: async (value: unknown) => value,
    } as never) as { text: string; isError: boolean; data?: any };
}

afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('Happy harness runtime tools', () => {
    it('fetches a public HTML page and turns it into readable text', async () => {
        const root = await makeWorkspace();
        const fetchImpl = (async () => new Response(
            '<html><head><title>Demo docs</title><style>.x{}</style></head><body><h1>Hello</h1><p>World &amp; friends</p><script>bad()</script></body></html>',
            { status: 200, headers: { 'content-type': 'text/html; charset=utf-8' } },
        )) as unknown as typeof fetch;
        const tool = toolNamed(createHappyHarnessRuntimeTools({ fetchImpl }), 'web_fetch');
        const fetched = await run(tool, ctxFor(root), { url: 'https://docs.example.com/page' });
        expect(fetched.isError).toBe(false);
        expect(fetched.data).toMatchObject({
            finalUrl: 'https://docs.example.com/page',
            status: 200,
            title: 'Demo docs',
            truncated: false,
        });
        expect(fetched.data.text).toContain('Hello');
        expect(fetched.data.text).toContain('World & friends');
        expect(fetched.data.text).not.toContain('bad()');

        const blocked = await run(tool, ctxFor(root), { url: 'http://127.0.0.1:8080/private' });
        expect(blocked.isError).toBe(true);
        expect(blocked.text).toContain('local/private');
    });

    it('searches the web HTML result list and parses sources', async () => {
        const html = `
            <ol id="b_results">
              <li class="b_algo"><h2><a href="https://www.bing.com/ck/a?u=a1${Buffer.from('https://example.com/a').toString('base64url')}">Example A</a></h2><p>First <strong>result</strong>.</p></li>
              <li class="b_algo"><h2><a href="https://example.org/b">Example B</a></h2><div class="b_caption"><p>Second result.</p></div></li>
            </ol>`;
        expect(parseSearchHtml(html, 5)).toEqual([
            { title: 'Example A', url: 'https://example.com/a', snippet: 'First result.' },
            { title: 'Example B', url: 'https://example.org/b', snippet: 'Second result.' },
        ]);
        const root = await makeWorkspace();
        const fetchImpl = (async () => new Response(html, {
            status: 200,
            headers: { 'content-type': 'text/html' },
        })) as unknown as typeof fetch;
        const tool = toolNamed(createHappyHarnessRuntimeTools({
            fetchImpl,
            searchEndpoint: (query) => `https://search.test/?q=${encodeURIComponent(query)}`,
        }), 'web_search');
        const searched = await run(tool, ctxFor(root), { query: 'example', limit: 3 });
        expect(searched.isError).toBe(false);
        expect(searched.data.query).toBe('example');
        expect(searched.data.sources).toEqual([
            { title: 'Example A', url: 'https://example.com/a', snippet: 'First result.', searchUrl: 'https://search.test/?q=example' },
            { title: 'Example B', url: 'https://example.org/b', snippet: 'Second result.', searchUrl: 'https://search.test/?q=example' },
        ]);
        expect(searched.text).toContain('1. Example A');
    });

    it('lists installed skills and loads one by name', async () => {
        const root = await makeWorkspace();
        await mkdir(join(root, 'code-review'), { recursive: true });
        await writeFile(
            join(root, 'code-review', 'SKILL.md'),
            '---\nname: code-review\ndescription: Review changes carefully\n---\n# Code review\nCheck correctness first.\n',
        );
        const tools = createHappyHarnessRuntimeTools({ skillRoots: [root] });
        const loadSkill = toolNamed(tools, 'load_skill');
        const readSkill = toolNamed(tools, 'read_skill');
        // The workspace root itself holds the skill directories for this test.
        const list = await run(loadSkill, ctxFor(root), {});
        expect(list.isError).toBe(false);
        expect(list.data.skills).toMatchObject([{ name: 'code-review', description: 'Review changes carefully' }]);
        const loaded = await run(readSkill, ctxFor(root), { name: 'code-review' });
        expect(loaded.isError).toBe(false);
        expect(loaded.data).toMatchObject({ name: 'code-review', description: 'Review changes carefully', truncated: false });
        expect(loaded.data.content).toContain('Check correctness first.');
        const missing = await run(loadSkill, ctxFor(root), { name: 'missing' });
        expect(missing.isError).toBe(true);
    });

    it('presents local media files with bytes, dimensions and layout', async () => {
        const root = await makeWorkspace();
        await writeFile(join(root, 'shot.png'), Buffer.from(PNG_1X1, 'base64'));
        await writeFile(join(root, 'notes.pdf'), 'pdf');
        const tools = createHappyHarnessRuntimeTools();
        const result = await run(toolNamed(tools, 'present_files'), ctxFor(root), {
            paths: ['shot.png', 'notes.pdf'],
            layout: { type: 'columns', columns: 2 },
        });
        expect(result.isError).toBe(false);
        expect(result.data.items).toHaveLength(2);
        expect(result.data.items[0]).toMatchObject({
            kind: 'image',
            name: 'shot.png',
            mimeType: 'image/png',
            width: 1,
            height: 1,
            data: PNG_1X1,
            source: { path: 'shot.png', absolutePath: join(root, 'shot.png') },
        });
        expect(result.data.items[1]).toMatchObject({
            kind: 'document',
            name: 'notes.pdf',
            mimeType: 'application/pdf',
        });
        expect(result.data.layout).toEqual({ type: 'columns', columns: 2 });

        const presentation = presentationForToolCall({
            name: 'present_files',
            args: { paths: ['shot.png', 'notes.pdf'], layout: { type: 'columns', columns: 2 } },
            result: result.data,
            status: 'completed',
        });
        expect(agentWirePresentationSchema.safeParse(presentation).success).toBe(true);
        expect(presentation).toMatchObject({
            type: 'media',
            layout: { type: 'columns', columns: 2 },
        });
    });

    it('exposes goal bridge tools', async () => {
        const root = await makeWorkspace();
        let current: any = null;
        const tools = createHappyHarnessRuntimeTools({
            goal: {
                get: () => current,
                set: (condition) => {
                    current = { condition, status: 'pending', iterations: 0, createdAt: 1, updatedAt: 1 };
                    return current;
                },
                complete: (status, options = {}) => {
                    if (!current) return null;
                    current = { ...current, status, ...(options.reason ? { reason: options.reason } : {}), ...(options.iterations !== undefined ? { iterations: options.iterations } : {}), updatedAt: 2 };
                    return current;
                },
                clear: () => {
                    const previous = current;
                    current = null;
                    return previous;
                },
            },
        });
        const ctx = ctxFor(root);
        expect(await run(toolNamed(tools, 'get_goal'), ctx, {})).toMatchObject({ isError: false, data: { goal: null } });
        const set = await run(toolNamed(tools, 'set_goal'), ctx, { condition: 'ship it' });
        expect(set).toMatchObject({ isError: false, data: { goal: { condition: 'ship it', status: 'pending' } } });
        const complete = await run(toolNamed(tools, 'complete_goal'), ctx, { status: 'met', iterations: 3 });
        expect(complete).toMatchObject({ isError: false, data: { goal: { status: 'met', iterations: 3 } } });
        const cleared = await run(toolNamed(tools, 'clear_goal'), ctx, {});
        expect(cleared).toMatchObject({ isError: false, data: { goal: null } });
        const missing = await run(toolNamed(tools, 'complete_goal'), ctx, { status: 'failed' });
        expect(missing.isError).toBe(true);
    });

    it('exposes TodoWrite and create_artifact bridge tools', async () => {
        const root = await makeWorkspace();
        let storedTodos: any[] = [];
        const tools = createHappyHarnessRuntimeTools({
            todos: {
                update: (todos) => {
                    const oldTodos = storedTodos;
                    storedTodos = todos;
                    return { oldTodos, newTodos: todos };
                },
            },
            artifact: {
                create: async (input) => ({ id: 'artifact-1', title: input.title ?? 'Untitled', version: 1 }),
            },
        });
        const ctx = ctxFor(root);
        const todos = await run(toolNamed(tools, 'TodoWrite'), ctx, {
            todos: [
                { content: 'Write tests', status: 'in_progress', priority: 'high' },
                { content: 'Run checks', status: 'pending' },
            ],
        });
        expect(todos).toMatchObject({
            isError: false,
            data: {
                newTodos: [
                    { id: 'todo-1', content: 'Write tests', status: 'in_progress', priority: 'high' },
                    { id: 'todo-2', content: 'Run checks', status: 'pending', priority: 'medium' },
                ],
            },
        });
        const artifact = await run(toolNamed(tools, 'create_artifact'), ctx, { title: 'Notes', body: '# hi' });
        expect(artifact.isError).toBe(false);
        expect(JSON.parse(artifact.text)).toEqual({
            artifactId: 'artifact-1',
            version: 1,
            artifactType: 'markdown',
            title: 'Notes',
            shows: 'latest',
        });
        const presentation = presentationForToolCall({
            name: 'create_artifact',
            args: { title: 'Notes', body: '# hi' },
            result: artifact.text,
            status: 'completed',
        });
        expect(agentWirePresentationSchema.safeParse(presentation).success).toBe(true);
        expect(presentation).toMatchObject({ type: 'artifact', artifactId: 'artifact-1', version: 1, title: 'Notes' });
    });

    it('shows pages and validates compiled Gen UI documents', async () => {
        const root = await makeWorkspace();
        const tools = createHappyHarnessRuntimeTools();
        const page = await run(toolNamed(tools, 'show_page'), ctxFor(root), {
            url: 'https://example.com/demo',
            title: 'Demo',
            display: 'inline_expanded',
        });
        expect(page.isError).toBe(false);
        expect(page.data).toEqual({
            url: 'https://example.com/demo',
            title: 'Demo',
            display: 'inline_expanded',
        });

        const document = {
            genuiRender: 1,
            root: 'root',
            elements: { root: { type: 'text', props: { text: 'Hello' } } },
        };
        const ui = await run(toolNamed(tools, 'gen_ui'), ctxFor(root), {
            document,
            summary: 'A tiny status card',
        });
        expect(ui.isError).toBe(false);
        expect(ui.data).toEqual({ document, summary: 'A tiny status card' });
        const invalid = await run(toolNamed(tools, 'gen_ui'), ctxFor(root), {
            document: { genuiRender: 2, root: 'root', elements: {} },
        });
        expect(invalid.isError).toBe(true);
    });
});
