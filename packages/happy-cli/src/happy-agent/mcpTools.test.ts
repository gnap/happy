import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { withAgentConfig, withAgentPermissionMode, type AnyAgentTool } from '@slopus/happy-agent-base';
import { createRootContext, type Context } from '@steve.kite/stdlib';
import { afterEach, describe, expect, it } from 'vitest';

import {
    createHappyHarnessMcpRuntime,
    discoverMcpServerConfigs,
    mcpToolName,
    parseMcpServerEntry,
} from './mcpTools';

const roots: string[] = [];

async function makeWorkspace() {
    const root = await mkdtemp(join(tmpdir(), 'happy-mcp-tools-'));
    roots.push(root);
    return root;
}

function ctxFor(root: string): Context {
    const base = withAgentConfig(createRootContext(), {
        environment: {
            osVersion: 'test',
            platform: 'darwin',
            workingDirectory: root,
            shell: '/bin/bash',
        },
    });
    return withAgentPermissionMode(base, 'workspace_write');
}

function toolNamed(tools: AnyAgentTool[], name: string): AnyAgentTool {
    const tool = tools.find((candidate) => candidate.name === name);
    if (!tool) throw new Error(`missing MCP tool ${name}`);
    return tool;
}

async function run(tool: AnyAgentTool, ctx: Context, args: unknown): Promise<any> {
    return await tool.execute(ctx, args as never, {
        id: 'call-1',
        kv: {} as never,
        commit: async (value: unknown) => value,
    } as never);
}

const ECHO_SERVER = String.raw`
process.stdin.setEncoding('utf8');
let buffer = '';
process.stdin.on('data', (chunk) => {
    buffer += chunk;
    let newline;
    while ((newline = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (!line.trim()) continue;
        let message;
        try { message = JSON.parse(line); } catch { continue; }
        if (message.id === undefined) continue;
        const { id, method, params } = message;
        let result = {};
        if (method === 'initialize') {
            result = {
                protocolVersion: params && params.protocolVersion ? params.protocolVersion : '2025-06-18',
                capabilities: { tools: {} },
                serverInfo: { name: 'echo', version: '1.0.0' },
            };
        } else if (method === 'tools/list') {
            result = {
                tools: [{
                    name: 'echo',
                    description: 'Echo text back',
                    inputSchema: {
                        type: 'object',
                        properties: { text: { type: 'string' } },
                        required: ['text'],
                    },
                }],
            };
        } else if (method === 'tools/call') {
            const text = String(params && params.arguments && params.arguments.text ? params.arguments.text : '');
            result = { content: [{ type: 'text', text: 'echo:' + text }], isError: false };
        }
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
    }
});
`;

afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('Happy Harness MCP tools', () => {
    it('parses stdio/http entries, expands placeholders, and skips legacy local happy', () => {
        const root = '/tmp/workspace';
        const stdio = parseMcpServerEntry('memory', {
            command: 'npx',
            args: ['server', '--root', '${workspaceFolder}'],
            env: { ROOT: '${workspaceFolder}' },
        }, root, 'test');
        expect(stdio.config).toMatchObject({
            name: 'memory',
            transport: 'stdio',
            command: 'npx',
            args: ['server', '--root', root],
            env: { ROOT: root },
            cwd: root,
        });
        expect(parseMcpServerEntry('docs', { url: 'https://mcp.example.com/mcp', headers: { Authorization: 'Bearer ${env:MCP_TEST_TOKEN}' } }, root, 'test').config)
            .toMatchObject({ transport: 'http', url: 'https://mcp.example.com/mcp' });
        expect(parseMcpServerEntry('events', { type: 'sse', url: 'https://mcp.example.com/events' }, root, 'test').config)
            .toMatchObject({ transport: 'sse' });
        expect(parseMcpServerEntry('happy', { url: 'http://127.0.0.1:50816/' }, root, 'test')).toEqual({});
        expect(parseMcpServerEntry('broken', { args: ['x'] }, root, 'test').error).toContain('command');
        expect(mcpToolName('my server', 'get/thing')).toBe('mcp__my_server__get_thing');
        expect(mcpToolName('s'.repeat(40), 't'.repeat(40)).length).toBeLessThanOrEqual(64);
    });

    it('merges config files by server name with later files overriding earlier ones', async () => {
        const root = await makeWorkspace();
        const userConfig = join(root, 'user.json');
        const workspaceConfig = join(root, 'workspace.json');
        await writeFile(userConfig, JSON.stringify({
            mcpServers: {
                shared: { url: 'https://user.example.com/mcp' },
                userOnly: { command: 'user-cmd' },
                happy: { url: 'http://localhost:1234' },
            },
        }));
        await writeFile(workspaceConfig, JSON.stringify({
            mcpServers: {
                shared: { url: 'https://workspace.example.com/mcp' },
                workOnly: { command: 'work-cmd', args: ['${workspaceFolder}'] },
            },
        }));
        const discovered = await discoverMcpServerConfigs({
            workspacePath: root,
            discover: false,
            configFiles: [userConfig, workspaceConfig],
        });
        expect(discovered.errors).toEqual([]);
        expect(discovered.configs.map((config) => config.name)).toEqual(['shared', 'userOnly', 'workOnly']);
        expect(discovered.configs.find((config) => config.name === 'shared')).toMatchObject({
            url: 'https://workspace.example.com/mcp',
        });
        expect(discovered.configs.find((config) => config.name === 'workOnly')).toMatchObject({
            args: [root],
        });
    });

    it('connects a stdio MCP server and exposes callable tools', async () => {
        const root = await makeWorkspace();
        const serverPath = join(root, 'echo-mcp.mjs');
        await writeFile(serverPath, ECHO_SERVER);
        const configPath = join(root, '.mcp.json');
        await writeFile(configPath, JSON.stringify({
            mcpServers: {
                echo: { command: process.execPath, args: [serverPath] },
                broken: { command: join(root, 'missing-binary') },
            },
        }));
        const runtime = await createHappyHarnessMcpRuntime({
            workspacePath: root,
            discover: false,
            configFiles: [configPath],
            connectTimeoutMs: 10_000,
        });
        try {
            expect(runtime.tools.map((tool) => tool.name)).toEqual(['mcp__echo__echo']);
            expect(runtime.servers.find((server) => server.name === 'echo')).toMatchObject({ ok: true, toolCount: 1 });
            expect(runtime.servers.some((server) => !server.ok)).toBe(true);
            const tool = toolNamed(runtime.tools, 'mcp__echo__echo');
            const ctx = ctxFor(root);
            const result = await run(tool, ctx, { text: 'hello' });
            expect(result).toMatchObject({
                isError: false,
                content: [{ type: 'text', text: 'echo:hello' }],
            });
            expect(tool.toLLM(result)).toEqual([{ type: 'text', text: 'echo:hello' }]);
        } finally {
            await runtime.close();
        }
    });
});
