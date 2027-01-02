import { lstat, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
    AnthropicProvider,
    ClaudeApiKeyCredential,
    foreignAgent,
    grok_4_5_system_prompt,
    grok_4_5_tools,
    grok_server_tools,
    type SessionEvent,
} from '@slopus/happy-providers';
import { afterEach, describe, expect, it, vi } from 'vitest';

const roots: string[] = [];

afterEach(async () => {
    vi.unstubAllGlobals();
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('patched @slopus/happy-providers behavior', () => {
    it('exports the captured Grok prompt, tools and server search definitions', () => {
        expect(grok_4_5_system_prompt).toContain('You are Grok 4.5 released by xAI.');
        expect(grok_4_5_tools.map((tool) => tool.name)).toEqual(expect.arrayContaining([
            'run_terminal_command',
            'read_file',
            'search_replace',
            'todo_write',
            'spawn_subagent',
            'ask_user_question',
        ]));
        expect(grok_server_tools.map((tool) => tool.server?.type)).toEqual(['web_search', 'x_search']);
    });

    it('maps Happy auto permission mode onto Claude Code default mode', () => {
        const agent = foreignAgent('claude-code', 'claude-code');
        expect(agent.profile.permissionOptions?.('auto')).toEqual([
            { configId: 'mode', value: 'default' },
        ]);
        expect(agent.profile.permissionOptions?.('workspace_write')).toEqual([
            { configId: 'mode', value: 'acceptEdits' },
        ]);
        expect(agent.profile.permissionOptions?.('read_only')).toEqual([
            { configId: 'mode', value: 'plan' },
        ]);
        expect(agent.profile.permissionOptions?.('full_access')).toEqual([
            { configId: 'mode', value: 'bypassPermissions' },
        ]);
    });

    it('refreshes a symlinked Codex auth file through the linked account file', async () => {
        const root = await mkdtemp(join(tmpdir(), 'happy-codex-auth-'));
        roots.push(root);
        const accountAuth = join(root, 'account-auth.json');
        const linkedAuth = join(root, 'auth.json');
        await writeFile(accountAuth, JSON.stringify({
            auth_mode: 'chatgpt',
            OPENAI_API_KEY: null,
            tokens: {
                access_token: 'old-access',
                account_id: 'account-1',
                refresh_token: 'old-refresh',
            },
        }));
        await symlink(accountAuth, linkedAuth);
        vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
            access_token: 'new-access',
            refresh_token: 'new-refresh',
        }), { status: 200, headers: { 'content-type': 'application/json' } })));

        const moduleUrl = pathToFileURL(
            new URL(
                '../../../../node_modules/@slopus/happy-providers/dist/vendors/codex/impl/refreshCodexAuthFile.js',
                import.meta.url,
            ).pathname,
        ).href;
        const { refreshCodexAuthFile } = await import(moduleUrl) as {
            refreshCodexAuthFile: (options: {
                authFile: string;
                clientId: string;
                refreshTokenUrl: string;
            }) => Promise<unknown>;
        };
        await refreshCodexAuthFile({
            authFile: linkedAuth,
            clientId: 'client',
            refreshTokenUrl: 'https://auth.example/token',
        });

        expect((await lstat(linkedAuth)).isSymbolicLink()).toBe(true);
        const updated = JSON.parse(await readFile(accountAuth, 'utf8')) as {
            tokens: { access_token: string; refresh_token: string };
        };
        expect(updated.tokens.access_token).toBe('new-access');
        expect(updated.tokens.refresh_token).toBe('new-refresh');
    });

    it('does not crash on Claude thinking blocks without signature or thinking text', async () => {
        const credential = await ClaudeApiKeyCredential.tryLoad({ apiKey: 'test-key' });
        if (!credential) throw new Error('expected API key credential');
        const events: unknown[] = [
            {
                type: 'stream_event',
                event: {
                    type: 'content_block_start',
                    index: 0,
                    content_block: { type: 'thinking' },
                },
            },
            {
                type: 'stream_event',
                event: { type: 'content_block_stop', index: 0 },
            },
            {
                type: 'stream_event',
                event: {
                    type: 'content_block_start',
                    index: 1,
                    content_block: { type: 'text', text: '' },
                },
            },
            {
                type: 'stream_event',
                event: {
                    type: 'content_block_delta',
                    index: 1,
                    delta: { type: 'text_delta', text: 'ok' },
                },
            },
            {
                type: 'stream_event',
                event: { type: 'content_block_stop', index: 1 },
            },
            {
                type: 'result',
                subtype: 'success',
                is_error: false,
                result: 'ok',
                usage: { input_tokens: 1, output_tokens: 2 },
            },
        ];
        const query = () => {
            const iterator = (async function* () {
                for (const event of events) yield event;
            })();
            return Object.assign(iterator, { close: () => undefined });
        };
        const provider = new AnthropicProvider({
            credential,
            env: { ANTHROPIC_API_KEY: 'test-key' },
            cwd: process.cwd(),
            model: 'claude-test-model',
            query,
        } as never);
        const session = await provider.session('session-1', { instructions: '', tools: [] });
        const stream: SessionEvent[] = [];
        for await (const event of session.run({} as never, {
            context: {
                instructions: '',
                messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
            },
            model: 'claude-test-model',
        })) {
            stream.push(event);
        }

        expect(stream.map((event) => event.type)).toEqual(expect.arrayContaining([
            'reasoning_start',
            'reasoning_end',
            'text_start',
            'text_delta',
            'text_end',
            'done',
        ]));
        expect(stream.at(-1)).toMatchObject({ type: 'done', state: 'normal' });
    });

    it('turns a complete Claude assistant tool call without stream events into a tool_call done', async () => {
        const credential = await ClaudeApiKeyCredential.tryLoad({ apiKey: 'test-key' });
        if (!credential) throw new Error('expected API key credential');
        const query = () => {
            let sent = false;
            const iterator = {
                async next() {
                    if (!sent) {
                        sent = true;
                        return {
                            done: false,
                            value: {
                                type: 'assistant',
                                message: {
                                    id: 'msg-assistant-1',
                                    model: 'claude-test-model',
                                    role: 'assistant',
                                    stop_reason: 'tool_use',
                                    content: [
                                        { type: 'text', text: 'checking' },
                                        { type: 'tool_use', id: 'call_c588', name: 'Bash', input: { command: 'echo hi' } },
                                    ],
                                    usage: { input_tokens: 12, output_tokens: 4 },
                                },
                                parent_tool_use_id: null,
                                session_id: 'session-1',
                                uuid: 'assistant-1',
                            },
                        };
                    }
                    return await new Promise<never>(() => {});
                },
                return: async () => ({ done: true as const, value: undefined }),
                close: () => undefined,
                interrupt: async () => undefined,
            };
            return iterator;
        };
        const provider = new AnthropicProvider({
            credential,
            env: { ANTHROPIC_API_KEY: 'test-key' },
            cwd: process.cwd(),
            model: 'claude-test-model',
            query,
        } as never);
        const session = await provider.session('session-1', { instructions: '', tools: [] });
        const stream: SessionEvent[] = [];
        const consume = async () => {
            for await (const event of session.run({} as never, {
                context: {
                    instructions: '',
                    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
                },
                model: 'claude-test-model',
            })) {
                stream.push(event);
            }
        };
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            await Promise.race([
                consume(),
                new Promise<never>((_, reject) => {
                    timer = setTimeout(() => reject(new Error('Claude session hung waiting for message_stop')), 1000);
                }),
            ]);
        } finally {
            if (timer) clearTimeout(timer);
        }
        expect(stream.map((event) => event.type)).toEqual(expect.arrayContaining([
            'text_start',
            'text_delta',
            'text_end',
            'toolcall_start',
            'toolcall_end',
        ]));
        expect(stream.find((event) => event.type === 'toolcall_start')).toMatchObject({
            callId: 'call_c588',
            name: 'Bash',
        });
        expect(stream.find((event) => event.type === 'toolcall_end')).toMatchObject({
            callId: 'call_c588',
            arguments: '{"command":"echo hi"}',
        });
        expect(stream.at(-1)).toMatchObject({
            type: 'done',
            state: 'tool_call',
            tokens: { input: 12, output: 4 },
        });
    });

    it('finishes a streamed Claude tool call when no message_stop arrives', async () => {
        const credential = await ClaudeApiKeyCredential.tryLoad({ apiKey: 'test-key' });
        if (!credential) throw new Error('expected API key credential');
        const events: unknown[] = [
            {
                type: 'stream_event',
                event: {
                    type: 'message_start',
                    message: {
                        id: 'msg-streamed-tool',
                        model: 'claude-test-model',
                        usage: { input_tokens: 7, output_tokens: 0 },
                    },
                },
            },
            {
                type: 'stream_event',
                event: {
                    type: 'content_block_start',
                    index: 0,
                    content_block: { type: 'tool_use', id: 'call_stream', name: 'Bash', input: {} },
                },
            },
            {
                type: 'stream_event',
                event: {
                    type: 'content_block_delta',
                    index: 0,
                    delta: { type: 'input_json_delta', partial_json: '{"command":"echo hi"}' },
                },
            },
            { type: 'stream_event', event: { type: 'content_block_stop', index: 0 } },
            {
                type: 'assistant',
                message: {
                    id: 'msg-streamed-tool',
                    model: 'claude-test-model',
                    role: 'assistant',
                    stop_reason: null,
                    content: [
                        { type: 'tool_use', id: 'call_stream', name: 'Bash', input: { command: 'echo hi' } },
                    ],
                    usage: { input_tokens: 7, output_tokens: 0 },
                },
                parent_tool_use_id: null,
                session_id: 'session-1',
                uuid: 'assistant-streamed-tool',
            },
            {
                type: 'stream_event',
                event: { type: 'message_delta', usage: { output_tokens: 3 } },
            },
            { type: 'stream_event', event: { type: 'message_stop' } },
        ];
        let queryCalls = 0;
        const query = () => {
            queryCalls += 1;
            let index = 0;
            return {
                async next() {
                    if (index < events.length) {
                        return { done: false, value: events[index++] };
                    }
                    return await new Promise<never>(() => {});
                },
                return: async () => ({ done: true as const, value: undefined }),
                close: () => undefined,
                interrupt: async () => undefined,
            };
        };
        const provider = new AnthropicProvider({
            credential,
            env: { ANTHROPIC_API_KEY: 'test-key' },
            cwd: process.cwd(),
            model: 'claude-test-model',
            query,
        } as never);
        const session = await provider.session('session-1', { instructions: '', tools: [] });
        const stream: SessionEvent[] = [];
        const consume = async () => {
            for await (const event of session.run({} as never, {
                context: {
                    instructions: '',
                    messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
                },
                model: 'claude-test-model',
            })) {
                stream.push(event);
            }
        };
        let timer: ReturnType<typeof setTimeout> | undefined;
        try {
            await Promise.race([
                consume(),
                new Promise<never>((_, reject) => {
                    timer = setTimeout(() => reject(new Error('Claude session hung waiting for message_stop')), 1000);
                }),
            ]);
        } finally {
            if (timer) clearTimeout(timer);
        }
        expect(stream.filter((event) => event.type === 'toolcall_start')).toHaveLength(1);
        expect(stream.filter((event) => event.type === 'toolcall_end')).toHaveLength(1);
        expect(stream.filter((event) => event.type === 'toolcall_end')[0]).toMatchObject({
            callId: 'call_stream',
            arguments: '{"command":"echo hi"}',
        });
        expect(queryCalls).toBe(1);
        expect(stream.some((event) => event.type === 'retrying')).toBe(false);
        expect(stream.at(-1)).toMatchObject({
            type: 'done',
            state: 'tool_call',
            tokens: { input: 7, output: 3 },
        });
    });

    it('completes a streamed tool call whose content_block_stop is missing', async () => {
        const credential = await ClaudeApiKeyCredential.tryLoad({ apiKey: 'test-key' });
        if (!credential) throw new Error('expected API key credential');
        const events: unknown[] = [
            {
                type: 'stream_event',
                event: {
                    type: 'message_start',
                    message: {
                        id: 'msg-missing-stop',
                        model: 'claude-test-model',
                        usage: { input_tokens: 5, output_tokens: 0 },
                    },
                },
            },
            {
                type: 'stream_event',
                event: {
                    type: 'content_block_start',
                    index: 0,
                    content_block: { type: 'tool_use', id: 'call_missing_stop', name: 'Bash', input: {} },
                },
            },
            {
                type: 'stream_event',
                event: {
                    type: 'content_block_delta',
                    index: 0,
                    delta: { type: 'input_json_delta', partial_json: '{"command":"echo hi"}' },
                },
            },
            {
                type: 'assistant',
                message: {
                    id: 'msg-missing-stop',
                    model: 'claude-test-model',
                    role: 'assistant',
                    stop_reason: null,
                    content: [
                        { type: 'tool_use', id: 'call_missing_stop', name: 'Bash', input: { command: 'echo hi' } },
                    ],
                    usage: { input_tokens: 5, output_tokens: 0 },
                },
                parent_tool_use_id: null,
                session_id: 'session-1',
                uuid: 'assistant-missing-stop',
            },
            {
                type: 'stream_event',
                event: { type: 'message_delta', usage: { output_tokens: 2 } },
            },
            { type: 'stream_event', event: { type: 'message_stop' } },
        ];
        const query = () => {
            let index = 0;
            return {
                async next() {
                    if (index < events.length) {
                        return { done: false, value: events[index++] };
                    }
                    return await new Promise<never>(() => {});
                },
                return: async () => ({ done: true as const, value: undefined }),
                close: () => undefined,
                interrupt: async () => undefined,
            };
        };
        const provider = new AnthropicProvider({
            credential,
            env: { ANTHROPIC_API_KEY: 'test-key' },
            cwd: process.cwd(),
            model: 'claude-test-model',
            query,
        } as never);
        const session = await provider.session('session-1', { instructions: '', tools: [] });
        const stream: SessionEvent[] = [];
        for await (const event of session.run({} as never, {
            context: {
                instructions: '',
                messages: [{ role: 'user', content: [{ type: 'text', text: 'hi' }] }],
            },
            model: 'claude-test-model',
        })) {
            stream.push(event);
        }
        expect(stream.filter((event) => event.type === 'toolcall_end')).toHaveLength(1);
        expect(stream.find((event) => event.type === 'toolcall_end')).toMatchObject({
            callId: 'call_missing_stop',
            arguments: '{"command":"echo hi"}',
        });
        expect(stream.at(-1)).toMatchObject({
            type: 'done',
            state: 'tool_call',
            tokens: { input: 5, output: 2 },
        });
    });
});
