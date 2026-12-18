import { lstat, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
    AnthropicProvider,
    ClaudeApiKeyCredential,
    type SessionEvent,
} from '@slopus/happy-providers';
import { afterEach, describe, expect, it, vi } from 'vitest';

const roots: string[] = [];

afterEach(async () => {
    vi.unstubAllGlobals();
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('patched @slopus/happy-providers behavior', () => {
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
});
