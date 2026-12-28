import { readFile, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, extname, relative, resolve, sep } from 'node:path';

import { agentEnvironment, defineAgentTool, type AnyAgentTool } from '@slopus/happy-agent-base';
import { Type, type Static, type TObject } from '@sinclair/typebox';
import type { Context } from '@steve.kite/stdlib';

import { discoverHappyHarnessSkills } from './systemPrompt';
import type { HappyHarnessGoal, HappyHarnessGoalStatus } from './goals';
import { imageSize } from './toolPresentations';
import type { HappyToolSandbox } from './toolSandbox';

const DEFAULT_MAX_WEB_BYTES = 240_000;
const DEFAULT_MAX_MEDIA_BYTES = 8 * 1024 * 1024;
const WEB_TIMEOUT_MS = 15_000;
const MAX_SKILL_BYTES = 64 * 1024;
const MAX_SEARCH_RESULTS = 10;
const DEFAULT_SEARCH_RESULTS = 5;

export type HappyHarnessGoalBridge = {
    get: () => HappyHarnessGoal | null;
    set: (condition: string) => HappyHarnessGoal;
    complete: (status: HappyHarnessGoalStatus, options?: { reason?: string; iterations?: number }) => HappyHarnessGoal | null;
    clear: () => HappyHarnessGoal | null;
};

export type HappyHarnessTodo = {
    id: string;
    content: string;
    status: 'pending' | 'in_progress' | 'completed';
    priority: 'high' | 'medium' | 'low';
};

export type HappyHarnessTodoBridge = {
    update: (todos: HappyHarnessTodo[]) => { oldTodos: HappyHarnessTodo[]; newTodos: HappyHarnessTodo[] };
};

export type HappyHarnessCreatedArtifact = {
    id: string;
    title: string;
    version: number;
    createdAt?: number;
};

export type HappyHarnessArtifactBridge = {
    create: (input: { title?: string; body: string }) => Promise<HappyHarnessCreatedArtifact>;
};

export interface HappyHarnessRuntimeToolsOptions {
    sandbox?: HappyToolSandbox;
    happyHomeDir?: string;
    goal?: HappyHarnessGoalBridge;
    todos?: HappyHarnessTodoBridge;
    artifact?: HappyHarnessArtifactBridge;
    /** Test/embedding override for network calls. */
    fetchImpl?: typeof fetch;
    /** Test/embedding override for the web_search endpoint. */
    searchEndpoint?: (query: string, limit: number) => string;
    /** Test override for installed skill discovery. */
    skillRoots?: readonly string[];
    maxWebBytes?: number;
    maxMediaBytes?: number;
}

type RuntimeResult = {
    text: string;
    isError: boolean;
    data?: unknown;
};

function textResult(text: string, isError = false): RuntimeResult {
    return { text, isError };
}

function textTool<const Args extends TObject>(
    name: string,
    description: string,
    parameters: Args,
    execute: (args: Static<Args>, callId: string, ctx: Context) => Promise<RuntimeResult>,
): AnyAgentTool {
    return defineAgentTool({
        name,
        description,
        parameters,
        returnType: Type.Object({ text: Type.String(), isError: Type.Boolean(), data: Type.Optional(Type.Any()) }),
        shouldReviewInAutoMode: () => false,
        async execute(ctx, args, call) {
            return await execute(args, call.id, ctx);
        },
        toLLM(value) {
            return [{ type: 'text', text: value.text }];
        },
        isError(value) {
            return value.isError;
        },
    });
}

function asRecord(value: unknown): Record<string, unknown> | null {
    return value && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown>
        : null;
}

function workspaceRoot(ctx: Context): string {
    return agentEnvironment(ctx)?.workingDirectory ?? process.cwd();
}

function resolveInputPath(ctx: Context, input: string): string {
    const expanded = input === '~'
        ? homedir()
        : input.startsWith('~/')
            ? resolve(homedir(), input.slice(2))
            : input;
    return resolve(workspaceRoot(ctx), expanded);
}

function displayPath(ctx: Context, target: string): string {
    const root = workspaceRoot(ctx);
    const rel = relative(root, target);
    return rel && !rel.startsWith('..') ? rel : target;
}

function decodeEntities(text: string): string {
    return text
        .replace(/&amp;/gi, '&')
        .replace(/&lt;/gi, '<')
        .replace(/&gt;/gi, '>')
        .replace(/&quot;/gi, '"')
        .replace(/&#39;|&apos;/gi, "'")
        .replace(/&nbsp;|&ensp;|&emsp;|&thinsp;/gi, ' ')
        .replace(/&middot;/gi, '·')
        .replace(/&hellip;/gi, '…')
        .replace(/&mdash;/gi, '—')
        .replace(/&ndash;/gi, '–')
        .replace(/&lsquo;/gi, '‘')
        .replace(/&rsquo;/gi, '’')
        .replace(/&ldquo;/gi, '“')
        .replace(/&rdquo;/gi, '”')
        .replace(/&#x([0-9a-f]+);/gi, (_match, hex: string) => {
            const value = Number.parseInt(hex, 16);
            return Number.isFinite(value) ? String.fromCodePoint(value) : '';
        })
        .replace(/&#(\d+);/g, (_match, dec: string) => {
            const value = Number.parseInt(dec, 10);
            return Number.isFinite(value) ? String.fromCodePoint(value) : '';
        });
}

function stripHtml(html: string): string {
    return decodeEntities(
        html
            .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, ' ')
            .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, ' ')
            .replace(/<noscript\b[^>]*>[\s\S]*?<\/noscript>/gi, ' ')
            .replace(/<!--[\s\S]*?-->/g, ' ')
            .replace(/<br\s*\/?>/gi, '\n')
            .replace(/<\/(?:p|div|li|h[1-6]|tr|section|article)>/gi, '\n')
            .replace(/<[^>]+>/g, ''),
    )
        .replace(/[ \t]+\n/g, '\n')
        .replace(/\n[ \t]+/g, '\n')
        .replace(/[ \t]{2,}/g, ' ')
        .replace(/\n{3,}/g, '\n\n')
        .trim();
}

function htmlTitle(html: string): string | undefined {
    const match = /<title[^>]*>([\s\S]*?)<\/title>/i.exec(html);
    const title = match ? stripHtml(match[1]!).replace(/\s+/g, ' ').trim() : '';
    return title.length > 0 ? title : undefined;
}

function isPrivateIpv4(host: string): boolean {
    const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
    if (!match) return false;
    const parts = match.slice(1).map(Number);
    if (parts.some((part) => !Number.isInteger(part) || part < 0 || part > 255)) return false;
    const [a, b] = parts;
    return a === 0
        || a === 10
        || a === 127
        || (a === 169 && b === 254)
        || (a === 172 && b! >= 16 && b! <= 31)
        || (a === 192 && b === 168)
        || (a === 100 && b! >= 64 && b! <= 127);
}

function isPrivateHost(hostname: string): boolean {
    const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
    if (!host) return true;
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) {
        return true;
    }
    if (isPrivateIpv4(host)) return true;
    if (host === '::1' || host === '::' || host.startsWith('fc') || host.startsWith('fd') || host.startsWith('fe80')) {
        return true;
    }
    if (host.startsWith('::ffff:')) return isPrivateIpv4(host.slice('::ffff:'.length));
    return false;
}

function assertPublicHttpUrl(raw: string, options: { allowPrivate?: boolean } = {}): URL {
    let url: URL;
    try {
        url = new URL(raw);
    } catch {
        throw new Error(`Invalid URL: ${raw}`);
    }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
        throw new Error('Only http:// and https:// URLs are supported.');
    }
    if (url.username || url.password) {
        throw new Error('URLs with embedded credentials are not supported.');
    }
    if (!options.allowPrivate && isPrivateHost(url.hostname)) {
        throw new Error(`Refusing to fetch a local/private address: ${url.hostname}`);
    }
    return url;
}

async function fetchBounded(
    rawUrl: string,
    fetchImpl: typeof fetch,
    maxBytes: number,
): Promise<{ finalUrl: string; status: number; contentType: string; text: string; truncated: boolean }> {
    let current = rawUrl;
    for (let redirects = 0; redirects <= 5; redirects += 1) {
        const url = assertPublicHttpUrl(current);
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), WEB_TIMEOUT_MS);
        timer.unref?.();
        try {
            const response = await fetchImpl(url.toString(), {
                method: 'GET',
                redirect: 'manual',
                signal: controller.signal,
                headers: {
                    'user-agent': 'Happy Harness/1.0 (web_fetch)',
                    accept: 'text/html,application/xhtml+xml,application/json,text/plain;q=0.9,*/*;q=0.5',
                    'accept-language': 'en-US,en;q=0.8',
                },
            });
            if (response.status >= 300 && response.status < 400) {
                const location = response.headers.get('location');
                if (!location) {
                    return {
                        finalUrl: url.toString(),
                        status: response.status,
                        contentType: response.headers.get('content-type') ?? '',
                        text: '',
                        truncated: false,
                    };
                }
                current = new URL(location, url).toString();
                continue;
            }
            const contentType = response.headers.get('content-type') ?? '';
            let text = '';
            let truncated = false;
            if (response.body && typeof response.body.getReader === 'function') {
                const reader = response.body.getReader();
                const chunks: Buffer[] = [];
                let total = 0;
                while (true) {
                    const { done, value } = await reader.read();
                    if (done) break;
                    const chunk = Buffer.from(value);
                    const remaining = maxBytes - total;
                    if (chunk.length > remaining) {
                        chunks.push(chunk.subarray(0, Math.max(0, remaining)));
                        total = maxBytes;
                        truncated = true;
                        void reader.cancel().catch(() => undefined);
                        break;
                    }
                    chunks.push(chunk);
                    total += chunk.length;
                    if (total >= maxBytes) {
                        truncated = true;
                        void reader.cancel().catch(() => undefined);
                        break;
                    }
                }
                text = Buffer.concat(chunks).toString('utf8');
            } else {
                const all = await response.text();
                if (Buffer.byteLength(all, 'utf8') > maxBytes) truncated = true;
                text = Buffer.from(all, 'utf8').subarray(0, maxBytes).toString('utf8');
            }
            return {
                finalUrl: url.toString(),
                status: response.status,
                contentType,
                text,
                truncated,
            };
        } finally {
            clearTimeout(timer);
        }
    }
    throw new Error('Too many redirects.');
}

function unwrapSearchUrl(raw: string): string {
    try {
        const url = new URL(raw, 'https://www.bing.com');
        if (url.hostname.endsWith('bing.com') && url.pathname === '/ck/a') {
            const encoded = url.searchParams.get('u');
            if (encoded?.startsWith('a1')) {
                const base64 = encoded.slice(2).replace(/-/g, '+').replace(/_/g, '/');
                const decoded = Buffer.from(base64, 'base64').toString('utf8');
                if (/^https?:\/\//i.test(decoded)) return decoded;
            }
        }
        if (url.hostname.endsWith('duckduckgo.com') && url.pathname === '/l/') {
            const target = url.searchParams.get('uddg');
            if (target) return decodeURIComponent(target);
        }
        return url.toString();
    } catch {
        return raw;
    }
}

/** Parse Bing's HTML result list without loading any page resources. */
export function parseSearchHtml(html: string, limit = DEFAULT_SEARCH_RESULTS): Array<{ title: string; url: string; snippet?: string }> {
    const results: Array<{ title: string; url: string; snippet?: string }> = [];
    const seen = new Set<string>();
    const blocks = html.matchAll(/<li[^>]*class="[^"]*\bb_algo\b[^"]*"[^>]*>([\s\S]*?)<\/li>/gi);
    for (const match of blocks) {
        if (results.length >= limit) break;
        const block = match[1] ?? '';
        const anchor = /<h2[^>]*>[\s\S]*?<a[^>]*href="([^"]+)"[^>]*>([\s\S]*?)<\/a>/i.exec(block);
        if (!anchor) continue;
        const url = unwrapSearchUrl(decodeEntities(anchor[1]!));
        if (!/^https?:\/\//i.test(url) || seen.has(url)) continue;
        const title = stripHtml(anchor[2]!).trim();
        if (!title) continue;
        const snippetMatch = /<p[^>]*>([\s\S]*?)<\/p>/i.exec(block)
            ?? /class="[^"]*b_caption[^"]*"[^>]*>([\s\S]*?)<\/div>/i.exec(block);
        const snippet = snippetMatch ? stripHtml(snippetMatch[1]!).trim().slice(0, 420) : undefined;
        seen.add(url);
        results.push({ title, url, ...(snippet ? { snippet } : {}) });
    }
    return results;
}

const MIME_BY_EXT: Record<string, string> = {
    '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.gif': 'image/gif',
    '.webp': 'image/webp', '.svg': 'image/svg+xml', '.bmp': 'image/bmp',
    '.mp4': 'video/mp4', '.mov': 'video/quicktime', '.webm': 'video/webm', '.mkv': 'video/x-matroska',
    '.mp3': 'audio/mpeg', '.wav': 'audio/wav', '.m4a': 'audio/mp4', '.ogg': 'audio/ogg', '.flac': 'audio/flac',
    '.pdf': 'application/pdf', '.md': 'text/markdown', '.txt': 'text/plain', '.json': 'application/json',
    '.html': 'text/html', '.htm': 'text/html', '.csv': 'text/csv',
};

function mimeTypeFor(path: string): string {
    return MIME_BY_EXT[extname(path).toLowerCase()] ?? 'application/octet-stream';
}

function mediaKindFor(mimeType: string): 'image' | 'video' | 'audio' | 'document' | 'file' {
    if (mimeType.startsWith('image/')) return 'image';
    if (mimeType.startsWith('video/')) return 'video';
    if (mimeType.startsWith('audio/')) return 'audio';
    if (mimeType.startsWith('text/') || mimeType === 'application/pdf' || mimeType === 'application/json') return 'document';
    return 'file';
}

function formatBytes(bytes: number): string {
    if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
    if (bytes < 1024) return `${bytes} B`;
    if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(bytes >= 10 * 1024 ? 0 : 1)} KB`;
    return `${(bytes / (1024 * 1024)).toFixed(bytes >= 10 * 1024 * 1024 ? 0 : 1)} MB`;
}

export function createHappyHarnessRuntimeTools(options: HappyHarnessRuntimeToolsOptions = {}): AnyAgentTool[] {
    const fetchImpl = options.fetchImpl ?? fetch;
    const maxWebBytes = options.maxWebBytes ?? DEFAULT_MAX_WEB_BYTES;
    const maxMediaBytes = options.maxMediaBytes ?? DEFAULT_MAX_MEDIA_BYTES;

    const webSearch = textTool(
        'web_search',
        'Search the public web for current information. Returns ranked sources with titles, URLs and snippets; open promising results with web_fetch.',
        Type.Object({
            query: Type.String({ description: 'Search query.' }),
            limit: Type.Optional(Type.Number({ description: 'Maximum results to return (1-10, default 5).' })),
        }),
        async (args) => {
            const query = String(args.query ?? '').trim();
            if (!query) return textResult('web_search requires a non-empty query.', true);
            const limit = Math.max(1, Math.min(MAX_SEARCH_RESULTS, Math.floor(Number(args.limit) || DEFAULT_SEARCH_RESULTS)));
            const endpoint = options.searchEndpoint
                ? options.searchEndpoint(query, limit)
                : `https://www.bing.com/search?q=${encodeURIComponent(query)}&count=${limit}`;
            try {
                const fetched = await fetchBounded(endpoint, fetchImpl, maxWebBytes);
                if (fetched.status >= 400) {
                    return textResult(`Search failed with HTTP ${fetched.status}.`, true);
                }
                const sources = parseSearchHtml(fetched.text, limit).map((source) => ({
                    ...source,
                    ...(fetched.finalUrl ? { searchUrl: fetched.finalUrl } : {}),
                }));
                if (sources.length === 0) {
                    return textResult('No search results were found. Try a different query.', true);
                }
                const lines = sources.map((source, index) => [
                    `${index + 1}. ${source.title}`,
                    `   ${source.url}`,
                    ...(source.snippet ? [`   ${source.snippet}`] : []),
                ].join('\n'));
                return {
                    text: lines.join('\n'),
                    isError: false,
                    data: { query, sources },
                };
            } catch (error) {
                return textResult(`Search failed: ${error instanceof Error ? error.message : String(error)}`, true);
            }
        },
    );

    const webFetch = textTool(
        'web_fetch',
        'Fetch a public http(s) URL and return readable page text. Use for documentation, articles or API responses after web_search.',
        Type.Object({
            url: Type.String({ description: 'Absolute http(s) URL to fetch.' }),
        }),
        async (args) => {
            const url = String(args.url ?? '').trim();
            try {
                const fetched = await fetchBounded(url, fetchImpl, maxWebBytes);
                if (fetched.status >= 400) {
                    return textResult(`Fetch failed with HTTP ${fetched.status}.`, true);
                }
                const isHtml = fetched.contentType.toLowerCase().includes('text/html')
                    || /<html|<body|<title/i.test(fetched.text);
                const title = isHtml ? htmlTitle(fetched.text) : undefined;
                const text = isHtml ? stripHtml(fetched.text) : fetched.text.trim();
                const header = [
                    title ? `Title: ${title}` : undefined,
                    `URL: ${fetched.finalUrl}`,
                    `Content-Type: ${fetched.contentType || 'unknown'}`,
                    fetched.truncated ? '[response truncated]' : undefined,
                ].filter(Boolean).join('\n');
                const body = text.length > 0 ? text.slice(0, maxWebBytes) : '[no readable text]';
                return {
                    text: `${header}\n\n${body}`,
                    isError: false,
                    data: {
                        url,
                        finalUrl: fetched.finalUrl,
                        status: fetched.status,
                        contentType: fetched.contentType,
                        ...(title ? { title } : {}),
                        text: body,
                        truncated: fetched.truncated,
                        sources: [{ title: title ?? fetched.finalUrl, url: fetched.finalUrl }],
                    },
                };
            } catch (error) {
                return textResult(`Fetch failed: ${error instanceof Error ? error.message : String(error)}`, true);
            }
        },
    );

    const skillTool = (toolName: 'load_skill' | 'read_skill') => textTool(
        toolName,
        'Read an installed skill by name. Omit name to list installed skills. Call this before following a matching skill; it returns the skill SKILL.md instructions.',
        Type.Object({
            name: Type.Optional(Type.String({ description: 'Installed skill name to load. Omit to list skills.' })),
        }),
        async (args, _callId, ctx) => {
            const skills = await discoverHappyHarnessSkills({
                providerId: 'happy',
                permissionMode: 'auto',
                workspacePath: workspaceRoot(ctx),
                ...(options.happyHomeDir ? { happyHomeDir: options.happyHomeDir } : {}),
                ...(options.skillRoots ? { skillRoots: options.skillRoots } : {}),
            });
            const requested = typeof args.name === 'string' ? args.name.trim() : '';
            if (!requested) {
                if (skills.length === 0) return textResult('No skills are installed for this workspace.');
                return {
                    text: skills.map((skill) => `- ${skill.name}${skill.description ? ` — ${skill.description}` : ''}`).join('\n'),
                    isError: false,
                    data: { skills },
                };
            }
            const skill = skills.find((candidate) => candidate.name.toLowerCase() === requested.toLowerCase());
            if (!skill) {
                return textResult(`Skill "${requested}" was not found. Available: ${skills.map((item) => item.name).join(', ') || 'none'}.`, true);
            }
            try {
                const info = await stat(skill.path);
                if (!info.isFile()) return textResult(`Skill "${skill.name}" is not a readable file.`, true);
                const raw = await readFile(skill.path);
                const truncated = raw.length > MAX_SKILL_BYTES;
                const content = raw.subarray(0, MAX_SKILL_BYTES).toString('utf8');
                return {
                    text: [
                        `Skill: ${skill.name}`,
                        `Path: ${skill.path}`,
                        ...(skill.description ? [`Description: ${skill.description}`] : []),
                        truncated ? '[skill content truncated]' : undefined,
                        '',
                        content,
                    ].filter((line): line is string => line !== undefined).join('\n'),
                    isError: false,
                    data: { name: skill.name, path: skill.path, description: skill.description, content, truncated },
                };
            } catch (error) {
                return textResult(`Failed to read skill "${skill.name}": ${error instanceof Error ? error.message : String(error)}`, true);
            }
        },
    );
    const loadSkill = skillTool('load_skill');
    const readSkill = skillTool('read_skill');

    const presentFiles = textTool(
        'present_files',
        'Present local images, videos, audio or documents inline to the person. Returns media items for the transcript presentation.',
        Type.Object({
            paths: Type.Array(Type.String(), { minItems: 1, maxItems: 10, description: 'Local file paths to present.' }),
            layout: Type.Optional(Type.Any({ description: 'Optional media layout: { type: "columns", columns: 1|2 } or { type: "tree", root: [...] }' })),
        }),
        async (args, _callId, ctx) => {
            const paths = Array.isArray(args.paths) ? args.paths.filter((path: unknown): path is string => typeof path === 'string' && path.trim().length > 0) : [];
            if (paths.length === 0) return textResult('present_files requires at least one path.', true);
            const items: Array<Record<string, unknown>> = [];
            const errors: string[] = [];
            for (const inputPath of paths.slice(0, 10)) {
                const target = resolveInputPath(ctx, inputPath);
                if (options.sandbox && !options.sandbox.allowsRead(target)) {
                    errors.push(`${inputPath}: path is not readable in this sandbox`);
                    continue;
                }
                try {
                    const info = await stat(target);
                    if (!info.isFile()) {
                        errors.push(`${inputPath}: not a file`);
                        continue;
                    }
                    const mimeType = mimeTypeFor(target);
                    const kind = mediaKindFor(mimeType);
                    const relativePath = displayPath(ctx, target);
                    const includeBytes = kind === 'image' || kind === 'video' || kind === 'audio' || kind === 'document'
                        ? info.size <= maxMediaBytes
                        : false;
                    const data = includeBytes ? (await readFile(target)).toString('base64') : undefined;
                    const dimensions = kind === 'image' ? imageSize(data) : undefined;
                    items.push({
                        kind,
                        name: basename(target),
                        mimeType,
                        size: info.size,
                        source: { path: relativePath, absolutePath: target },
                        ...(data ? { data } : {}),
                        ...(dimensions ? { width: dimensions.width, height: dimensions.height, thumbhash: '' } : {}),
                    });
                } catch (error) {
                    errors.push(`${inputPath}: ${error instanceof Error ? error.message : String(error)}`);
                }
            }
            if (items.length === 0) {
                return textResult(`Could not present files: ${errors.join('; ')}`, true);
            }
            const layout = asRecord(args.layout);
            if (layout) {
                const valid = (layout.type === 'columns' && (layout.columns === 1 || layout.columns === 2))
                    || (layout.type === 'tree' && Array.isArray(layout.root));
                if (!valid) return textResult('Invalid media layout.', true);
            }
            const lines = items.map((item) => `- ${String(item.name)} (${String(item.kind)}, ${formatBytes(Number(item.size))})`);
            if (errors.length > 0) lines.push(`Skipped: ${errors.join('; ')}`);
            return {
                text: lines.join('\n'),
                isError: false,
                data: { items, ...(layout ? { layout } : {}) },
            };
        },
    );

    const showPage = textTool(
        'show_page',
        'Show a web page entry in the transcript that the person can open. Use for a live URL worth opening beside the chat.',
        Type.Object({
            url: Type.String({ description: 'Absolute http(s) URL to show.' }),
            title: Type.Optional(Type.String({ description: 'Short page title.' })),
            display: Type.Optional(Type.Union([
                Type.Literal('inline_compact'),
                Type.Literal('inline_expanded'),
                Type.Literal('side'),
            ], { description: 'How the page should be shown.' })),
        }),
        async (args) => {
            const rawUrl = String(args.url ?? '').trim();
            try {
                const url = assertPublicHttpUrl(rawUrl, { allowPrivate: true }).toString();
                const title = typeof args.title === 'string' && args.title.trim().length > 0
                    ? args.title.trim()
                    : url;
                const display = args.display === 'inline_compact' || args.display === 'inline_expanded' || args.display === 'side'
                    ? args.display
                    : null;
                return {
                    text: `Showing page: ${title} (${url})`,
                    isError: false,
                    data: { url, title, display },
                };
            } catch (error) {
                return textResult(error instanceof Error ? error.message : String(error), true);
            }
        },
    );

    const genUi = textTool(
        'gen_ui',
        'Render an already-compiled Gen UI document (genuiRender: 1, root key, elements map) inline in the transcript.',
        Type.Object({
            document: Type.Any({ description: 'Compiled Gen UI document: { genuiRender: 1, root, elements, fallback? }.' }),
            summary: Type.Optional(Type.String({ description: 'Short one-line summary of what the UI shows.' })),
        }),
        async (args) => {
            const document = asRecord(args.document);
            if (!document) return textResult('gen_ui requires a document object.', true);
            if (document.genuiRender !== 1 || typeof document.root !== 'string' || !asRecord(document.elements)) {
                return textResult('gen_ui document must have genuiRender: 1, a string root and an elements map.', true);
            }
            const encoded = JSON.stringify(document);
            if (encoded.length > 1_000_000) {
                return textResult('gen_ui document is too large (limit 1 MB).', true);
            }
            const summary = typeof args.summary === 'string' && args.summary.trim().length > 0
                ? args.summary.trim()
                : 'Rendered Gen UI';
            return {
                text: summary,
                isError: false,
                data: { document, summary },
            };
        },
    );

    const goalTools: AnyAgentTool[] = options.goal ? (() => {
        const goal = options.goal!;
        const getGoal = textTool(
            'get_goal',
            'Read the current session goal and its status.',
            Type.Object({}),
            async () => {
                const current = goal.get();
                return {
                    text: current ? JSON.stringify(current) : 'No active goal.',
                    isError: false,
                    data: { goal: current },
                };
            },
        );
        const setGoal = textTool(
            'set_goal',
            'Arm or replace the session goal. Use this when the person asks for a persistent objective that should guide the work; complete_goal resolves it.',
            Type.Object({
                condition: Type.String({ description: 'The concrete condition that should be met.' }),
            }),
            async (args) => {
                const condition = String(args.condition ?? '').trim();
                if (!condition) return textResult('set_goal requires a non-empty condition.', true);
                const current = goal.set(condition);
                return {
                    text: `Goal set: ${current.condition}`,
                    isError: false,
                    data: { goal: current },
                };
            },
        );
        const completeGoal = textTool(
            'complete_goal',
            'Resolve the active session goal as met or failed. Call this only after checking the condition.',
            Type.Object({
                status: Type.Union([Type.Literal('met'), Type.Literal('failed')], { description: 'Whether the goal condition is met.' }),
                reason: Type.Optional(Type.String({ description: 'Why the goal failed or how it was met.' })),
                iterations: Type.Optional(Type.Number({ description: 'How many work iterations were spent.' })),
            }),
            async (args) => {
                const status = args.status === 'met' ? 'met' : args.status === 'failed' ? 'failed' : null;
                if (!status) return textResult('complete_goal requires status "met" or "failed".', true);
                const reason = typeof args.reason === 'string' && args.reason.trim().length > 0 ? args.reason.trim() : undefined;
                const iterations = typeof args.iterations === 'number' && Number.isFinite(args.iterations)
                    ? Math.max(0, Math.floor(args.iterations))
                    : undefined;
                const current = goal.complete(status, { ...(reason ? { reason } : {}), ...(iterations !== undefined ? { iterations } : {}) });
                if (!current) return textResult('There is no active goal to complete.', true);
                return {
                    text: status === 'met' ? `Goal met: ${current.condition}` : `Goal failed: ${current.condition}${current.reason ? ` (${current.reason})` : ''}`,
                    isError: false,
                    data: { goal: current },
                };
            },
        );
        const clearGoal = textTool(
            'clear_goal',
            'Clear the active session goal without marking it met or failed.',
            Type.Object({}),
            async () => {
                const previous = goal.clear();
                return {
                    text: previous ? `Cleared goal: ${previous.condition}` : 'There is no active goal.',
                    isError: false,
                    data: { goal: null, previousGoal: previous },
                };
            },
        );
        return [getGoal, setGoal, completeGoal, clearGoal];
    })() : [];

    const todoTools: AnyAgentTool[] = options.todos ? [textTool(
        'TodoWrite',
        'Replace the session task list so the person can follow multi-step work. Send the complete current list on every update.',
        Type.Object({
            todos: Type.Array(Type.Object({
                content: Type.String({ description: 'What this task is.' }),
                status: Type.Union([
                    Type.Literal('pending'),
                    Type.Literal('in_progress'),
                    Type.Literal('completed'),
                ]),
                priority: Type.Optional(Type.Union([
                    Type.Literal('high'),
                    Type.Literal('medium'),
                    Type.Literal('low'),
                ])),
                id: Type.Optional(Type.String()),
            })),
        }),
        async (args) => {
            const rawTodos = Array.isArray(args.todos) ? args.todos : [];
            const todos: HappyHarnessTodo[] = rawTodos.map((raw, index) => {
                const status: HappyHarnessTodo['status'] = raw?.status === 'in_progress' || raw?.status === 'completed'
                    ? raw.status
                    : 'pending';
                const priority: HappyHarnessTodo['priority'] = raw?.priority === 'high' || raw?.priority === 'low'
                    ? raw.priority
                    : 'medium';
                return {
                    id: typeof raw?.id === 'string' && raw.id.trim().length > 0 ? raw.id.trim() : `todo-${index + 1}`,
                    content: typeof raw?.content === 'string' ? raw.content : '',
                    status,
                    priority,
                };
            }).filter((todo) => todo.content.trim().length > 0);
            const updated = options.todos!.update(todos);
            const counts = {
                pending: updated.newTodos.filter((todo) => todo.status === 'pending').length,
                in_progress: updated.newTodos.filter((todo) => todo.status === 'in_progress').length,
                completed: updated.newTodos.filter((todo) => todo.status === 'completed').length,
            };
            return {
                text: `Updated ${updated.newTodos.length} task(s): ${counts.completed} completed, ${counts.in_progress} in progress, ${counts.pending} pending.`,
                isError: false,
                data: updated,
            };
        },
    )] : [];

    const artifactTools: AnyAgentTool[] = options.artifact ? [textTool(
        'create_artifact',
        'Create a markdown artifact in the person\'s Happy artifact library. Use for a durable document, report, plan or review they can open separately.',
        Type.Object({
            title: Type.Optional(Type.String({ description: 'Short artifact title.' })),
            body: Type.String({ description: 'Markdown artifact body.' }),
        }),
        async (args) => {
            const body = typeof args.body === 'string' ? args.body : '';
            if (args.body === undefined || args.body === null) {
                return textResult('create_artifact requires a body string.', true);
            }
            const title = typeof args.title === 'string' && args.title.trim().length > 0 ? args.title.trim() : undefined;
            try {
                const created = await options.artifact!.create({ ...(title ? { title } : {}), body });
                const payload = {
                    artifactId: created.id,
                    version: created.version,
                    artifactType: 'markdown',
                    title: created.title,
                    shows: 'latest',
                };
                return {
                    text: JSON.stringify(payload),
                    isError: false,
                    data: payload,
                };
            } catch (error) {
                return textResult(error instanceof Error ? error.message : String(error), true);
            }
        },
    )] : [];

    return [webSearch, webFetch, loadSkill, readSkill, presentFiles, showPage, genUi, ...goalTools, ...todoTools, ...artifactTools];
}
