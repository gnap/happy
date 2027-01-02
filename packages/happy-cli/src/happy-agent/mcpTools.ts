import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';

import { defineAgentTool, type AnyAgentTool } from '@slopus/happy-agent-base';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { Type } from '@sinclair/typebox';

const DEFAULT_CONNECT_TIMEOUT_MS = 5_000;
const DEFAULT_MAX_SERVERS = 12;
const DEFAULT_MAX_TOOLS = 100;

export type McpStdioServerConfig = {
    name: string;
    transport: 'stdio';
    command: string;
    args: string[];
    env: Record<string, string>;
    cwd: string;
    source: string;
};

export type McpHttpServerConfig = {
    name: string;
    transport: 'http' | 'sse';
    url: string;
    headers: Record<string, string>;
    source: string;
};

export type McpServerConfig = McpStdioServerConfig | McpHttpServerConfig;

export type McpServerDiagnostic = {
    name: string;
    source: string;
    ok: boolean;
    toolCount: number;
    error?: string;
};

export type HappyHarnessMcpRuntimeOptions = {
    workspacePath: string;
    happyHomeDir?: string;
    /** Extra config files, read before the built-in search order. */
    configFiles?: readonly string[];
    /** Disable automatic discovery when configFiles is explicitly provided as an empty array and this is true. */
    discover?: boolean;
    maxServers?: number;
    maxTools?: number;
    connectTimeoutMs?: number;
};

export type HappyHarnessMcpRuntime = {
    tools: AnyAgentTool[];
    servers: McpServerDiagnostic[];
    close: () => Promise<void>;
};

function asRecord(value: unknown): Record<string, unknown> | null {
    return value && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown>
        : null;
}

function expandPlaceholders(value: string, workspacePath: string): string {
    return value
        .replace(/\$\{workspaceFolder\}|\$\{workspaceRoot\}/g, workspacePath)
        .replace(/\$\{env:([A-Za-z_][A-Za-z0-9_]*)\}/g, (_match, name: string) => process.env[name] ?? '');
}

function stringArray(value: unknown): string[] {
    return Array.isArray(value)
        ? value.filter((entry): entry is string => typeof entry === 'string')
        : [];
}

function stringRecord(value: unknown, workspacePath: string): Record<string, string> {
    const record = asRecord(value);
    if (!record) return {};
    const out: Record<string, string> = {};
    for (const [key, raw] of Object.entries(record)) {
        if (typeof raw === 'string') out[key] = expandPlaceholders(raw, workspacePath);
    }
    return out;
}

function isLocalHostname(hostname: string): boolean {
    const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
    return host === 'localhost' || host === '127.0.0.1' || host === '::1';
}

/** Parse one `mcpServers` entry into the explicit stdio/http configuration we support. */
export function parseMcpServerEntry(
    name: string,
    raw: unknown,
    workspacePath: string,
    source: string,
): { config?: McpServerConfig; error?: string } {
    const entry = asRecord(raw);
    if (!entry) return { error: 'server entry is not an object' };
    if (entry.enabled === false || entry.disabled === true) return {};
    if (typeof entry.command === 'string' && entry.command.trim().length > 0) {
        const command = expandPlaceholders(entry.command.trim(), workspacePath);
        const configuredEnv = stringRecord(entry.env, workspacePath);
        const inheritedEnv: Record<string, string> = {};
        for (const [key, value] of Object.entries(process.env)) {
            if (typeof value === 'string') inheritedEnv[key] = value;
        }
        return {
            config: {
                name,
                transport: 'stdio',
                command,
                args: stringArray(entry.args).map((arg) => expandPlaceholders(arg, workspacePath)),
                env: { ...inheritedEnv, ...configuredEnv },
                cwd: typeof entry.cwd === 'string' && entry.cwd.length > 0
                    ? resolve(workspacePath, expandPlaceholders(entry.cwd, workspacePath))
                    : workspacePath,
                source,
            },
        };
    }
    if (typeof entry.url === 'string' && entry.url.trim().length > 0) {
        const rawUrl = expandPlaceholders(entry.url.trim(), workspacePath);
        let url: URL;
        try {
            url = new URL(rawUrl);
        } catch {
            return { error: `invalid url: ${rawUrl}` };
        }
        if (url.protocol !== 'http:' && url.protocol !== 'https:') {
            return { error: 'only http(s) MCP urls are supported' };
        }
        // Older cursor-agent runs register Happy's own legacy MCP server here. Its tools are
        // already exposed natively, so loading it again would only duplicate them.
        if (name.toLowerCase() === 'happy' && isLocalHostname(url.hostname)) {
            return {};
        }
        const type = typeof entry.type === 'string' ? entry.type.toLowerCase() : typeof entry.transport === 'string' ? entry.transport.toLowerCase() : '';
        const transport = type === 'sse' || /\/sse\/?$/.test(url.pathname) ? 'sse' : 'http';
        return {
            config: {
                name,
                transport,
                url: url.toString(),
                headers: stringRecord(entry.headers, workspacePath),
                source,
            },
        };
    }
    return { error: 'entry needs command (stdio) or url (http/sse)' };
}

function builtInMcpConfigFiles(workspacePath: string, happyHomeDir?: string): string[] {
    const home = homedir();
    return [
        join(happyHomeDir ?? join(home, '.happy'), 'mcp.json'),
        join(home, '.cursor', 'mcp.json'),
        join(workspacePath, '.cursor', 'mcp.json'),
        join(workspacePath, '.mcp.json'),
    ];
}

export async function discoverMcpServerConfigs(options: HappyHarnessMcpRuntimeOptions): Promise<{
    configs: McpServerConfig[];
    errors: Array<{ file: string; error: string }>;
}> {
    const files = options.discover === false
        ? [...(options.configFiles ?? [])]
        : [...(options.configFiles ?? []), ...builtInMcpConfigFiles(options.workspacePath, options.happyHomeDir)];
    const byName = new Map<string, McpServerConfig>();
    const errors: Array<{ file: string; error: string }> = [];
    for (const file of [...new Set(files)]) {
        let raw: string;
        try {
            raw = await readFile(file, 'utf8');
        } catch (error) {
            if (options.discover !== false && error && typeof error === 'object' && (error as { code?: unknown }).code === 'ENOENT') {
                continue;
            }
            if (options.configFiles?.includes(file) || options.discover === false) {
                errors.push({ file, error: error instanceof Error ? error.message : String(error) });
            }
            continue;
        }
        let parsed: unknown;
        try {
            parsed = JSON.parse(raw);
        } catch (error) {
            errors.push({ file, error: `invalid JSON: ${error instanceof Error ? error.message : String(error)}` });
            continue;
        }
        const servers = asRecord(asRecord(parsed)?.mcpServers);
        if (!servers) continue;
        for (const [name, entry] of Object.entries(servers)) {
            const result = parseMcpServerEntry(name, entry, options.workspacePath, file);
            if (result.error) errors.push({ file, error: `${name}: ${result.error}` });
            if (result.config) byName.set(name, result.config);
        }
    }
    return {
        configs: [...byName.values()].slice(0, options.maxServers ?? DEFAULT_MAX_SERVERS),
        errors,
    };
}

function sanitizeToolPart(value: string): string {
    const cleaned = value.replace(/[^A-Za-z0-9_-]/g, '_').replace(/^_+/, '');
    return cleaned.length > 0 ? cleaned : 'server';
}

export function mcpToolName(serverName: string, toolName: string): string {
    const raw = `mcp__${sanitizeToolPart(serverName)}__${sanitizeToolPart(toolName)}`;
    if (raw.length <= 64) return raw;
    const hash = createHash('sha256').update(raw).digest('hex').slice(0, 8);
    return `${raw.slice(0, 64 - hash.length - 1)}_${hash}`;
}

function mcpToolParameters(schema: unknown): any {
    const record = asRecord(schema);
    const normalized = record ?? { type: 'object', properties: {}, additionalProperties: true };
    if (record && typeof record.type !== 'string') normalized.type = 'object';
    return Type.Unsafe<Record<string, unknown>>(normalized as Record<string, unknown>);
}

type McpContent = Record<string, unknown>;

function mcpContentToLLM(result: { content: McpContent[]; isError: boolean; structuredContent?: unknown }): Array<
    | { type: 'text'; text: string }
    | { type: 'image'; data: string; mimeType: string }
> {
    const blocks: Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }> = [];
    for (const raw of result.content) {
        const item = asRecord(raw);
        if (!item) continue;
        if (item.type === 'text' && typeof item.text === 'string') {
            blocks.push({ type: 'text', text: item.text });
            continue;
        }
        if (item.type === 'image' && typeof item.data === 'string') {
            blocks.push({
                type: 'image',
                mimeType: typeof item.mimeType === 'string' ? item.mimeType : 'image/png',
                data: item.data,
            });
            continue;
        }
        if (item.type === 'audio' && typeof item.data === 'string') {
            const bytes = Math.floor(item.data.length * 3 / 4);
            blocks.push({ type: 'text', text: `[audio ${typeof item.mimeType === 'string' ? item.mimeType : 'unknown'}, ${bytes} bytes]` });
            continue;
        }
        if (item.type === 'resource') {
            const resource = asRecord(item.resource);
            const text = typeof resource?.text === 'string'
                ? resource.text
                : resource && typeof resource.uri === 'string'
                    ? `[resource ${resource.uri}]`
                    : JSON.stringify(item);
            blocks.push({ type: 'text', text });
            continue;
        }
        if (item.type === 'resource_link' && typeof item.uri === 'string') {
            blocks.push({ type: 'text', text: `[${typeof item.name === 'string' ? `${item.name}: ` : ''}${item.uri}]` });
            continue;
        }
        blocks.push({ type: 'text', text: JSON.stringify(item) });
    }
    if (blocks.length === 0 && result.structuredContent !== undefined) {
        blocks.push({ type: 'text', text: JSON.stringify(result.structuredContent, null, 2) });
    }
    if (blocks.length === 0) {
        blocks.push({ type: 'text', text: result.isError ? 'MCP tool failed.' : '(no output)' });
    }
    return blocks;
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
    let timer: ReturnType<typeof setTimeout> | null = null;
    try {
        return await Promise.race([
            promise,
            new Promise<never>((_resolve, reject) => {
                timer = setTimeout(() => reject(new Error(`${label} timed out after ${timeoutMs}ms`)), timeoutMs);
                timer.unref?.();
            }),
        ]);
    } finally {
        if (timer) clearTimeout(timer);
    }
}

async function connectMcpServer(
    config: McpServerConfig,
    options: HappyHarnessMcpRuntimeOptions,
): Promise<{ client: Client; tools: Array<{ name: string; description?: string; inputSchema?: unknown }> }> {
    const client = new Client(
        { name: 'happy-harness', version: '0.14.0' },
        { capabilities: {} },
    );
    const transport = config.transport === 'stdio'
        ? new StdioClientTransport({
            command: config.command,
            args: config.args,
            env: config.env,
            cwd: config.cwd,
            stderr: 'pipe',
        })
        : config.transport === 'sse'
            ? new SSEClientTransport(new URL(config.url), {
                requestInit: Object.keys(config.headers).length > 0 ? { headers: config.headers } : undefined,
            })
            : new StreamableHTTPClientTransport(new URL(config.url), {
                requestInit: Object.keys(config.headers).length > 0 ? { headers: config.headers } : undefined,
            });
    const connect = async () => {
        await client.connect(transport);
        const tools: Array<{ name: string; description?: string; inputSchema?: unknown }> = [];
        let cursor: string | undefined;
        do {
            const page = await client.listTools(cursor ? { cursor } : undefined);
            tools.push(...page.tools.map((tool) => ({
                name: tool.name,
                ...(tool.description ? { description: tool.description } : {}),
                ...(tool.inputSchema ? { inputSchema: tool.inputSchema } : {}),
            })));
            cursor = page.nextCursor;
            if (tools.length > (options.maxTools ?? DEFAULT_MAX_TOOLS)) break;
        } while (cursor);
        return tools;
    };
    try {
        const tools = await withTimeout(connect(), options.connectTimeoutMs ?? DEFAULT_CONNECT_TIMEOUT_MS, `MCP server ${config.name}`);
        return { client, tools };
    } catch (error) {
        await client.close().catch(() => undefined);
        throw error;
    }
}

/**
 * Connect the workspace's configured MCP servers and expose their tools to Happy Harness.
 *
 * Server failures are isolated: one broken or slow server never blocks the other tools or the
 * session; each is reported in `servers` diagnostics.
 */
export async function createHappyHarnessMcpRuntime(
    options: HappyHarnessMcpRuntimeOptions,
): Promise<HappyHarnessMcpRuntime> {
    const discovered = await discoverMcpServerConfigs(options);
    const maxTools = options.maxTools ?? DEFAULT_MAX_TOOLS;
    const servers: McpServerDiagnostic[] = discovered.errors.map((entry) => ({
        name: entry.file,
        source: entry.file,
        ok: false,
        toolCount: 0,
        error: entry.error,
    }));
    const clients: Client[] = [];
    const tools: AnyAgentTool[] = [];
    const usedToolNames = new Set<string>();
    const connections = await Promise.allSettled(discovered.configs.map(async (config) => ({
        config,
        ...(await connectMcpServer(config, options)),
    })));
    for (const connection of connections) {
        if (connection.status === 'rejected') {
            servers.push({
                name: 'unknown',
                source: 'mcp',
                ok: false,
                toolCount: 0,
                error: connection.reason instanceof Error ? connection.reason.message : String(connection.reason),
            });
            continue;
        }
        const { config, client, tools: listed } = connection.value;
        clients.push(client);
        let count = 0;
        for (const listedTool of listed) {
            if (tools.length >= maxTools) break;
            const baseName = mcpToolName(config.name, listedTool.name);
            let toolName = baseName;
            let suffix = 2;
            while (usedToolNames.has(toolName)) {
                toolName = `${baseName.slice(0, 60)}_${suffix}`;
                suffix += 1;
            }
            usedToolNames.add(toolName);
            const displayName = `${config.name}:${listedTool.name}`;
            tools.push(defineAgentTool({
                name: toolName,
                description: listedTool.description
                    ? `[MCP ${displayName}] ${listedTool.description}`
                    : `MCP tool ${displayName}`,
                parameters: mcpToolParameters(listedTool.inputSchema),
                returnType: Type.Object({
                    content: Type.Array(Type.Any()),
                    isError: Type.Boolean(),
                    structuredContent: Type.Optional(Type.Any()),
                }),
                // MCP tools are arbitrary external capabilities; unknown tools go through the
                // normal Happy tool permission path instead of running silently.
                shouldReviewInAutoMode: () => true,
                async execute(_ctx, args) {
                    const result = await client.callTool({
                        name: listedTool.name,
                        arguments: (asRecord(args) ?? {}) as Record<string, unknown>,
                    });
                    const record = asRecord(result) ?? {};
                    return {
                        content: Array.isArray(record.content) ? record.content as Array<Record<string, unknown>> : [],
                        isError: record.isError === true,
                        ...(record.structuredContent !== undefined ? { structuredContent: record.structuredContent } : {}),
                    };
                },
                toLLM(result) {
                    return mcpContentToLLM(result);
                },
                isError(result) {
                    return result.isError === true;
                },
            }));
            count += 1;
        }
        servers.push({
            name: config.name,
            source: config.source,
            ok: true,
            toolCount: count,
        });
    }
    let closed = false;
    return {
        tools,
        servers,
        async close() {
            if (closed) return;
            closed = true;
            await Promise.allSettled(clients.map((client) => client.close()));
        },
    };
}
