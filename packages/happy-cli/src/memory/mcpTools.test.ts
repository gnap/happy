import { describe, expect, it } from 'vitest';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { ApiSessionClient } from '@/api/apiSession';
import { startHappyServer } from '@/claude/utils/startHappyServer';
import type { MemoryRpcRequest } from './daemon';
import type { MemoryToolBridge } from './tools';

describe('Happy MCP memory tools', () => {
    it('registers memory tools and routes calls through the daemon bridge', async () => {
        const requests: MemoryRpcRequest[] = [];
        const memory: MemoryToolBridge = {
            async request(request) {
                requests.push(request);
                switch (request.op) {
                    case 'context':
                        return { ok: true, text: '# Happy memory\nFocus result' };
                    case 'search':
                        return { ok: true, query: request.query, entities: [], assertions: [] };
                    case 'remember':
                        return { ok: true, assertion: { id: 'a1', subjectId: request.subjectId } };
                    case 'retract':
                        return { ok: true, retracted: true };
                    default:
                        return { ok: false, error: 'unexpected' };
                }
            },
        };
        const server = await startHappyServer(() => ({ sessionId: 'session-test' } as ApiSessionClient), {
            useDaemonA2ARoute: true,
            memory,
        });
        const client = new Client({ name: 'memory-test', version: '1.0.0' });
        try {
            await client.connect(new StreamableHTTPClientTransport(new URL(server.url)));
            const listed = (await client.listTools()).tools;
            const names = listed.map((tool) => tool.name);
            expect(names).toEqual(expect.arrayContaining([
                'memory_context',
                'memory_search',
                'memory_remember',
                'memory_retract',
            ]));
            const byName = new Map(listed.map((tool) => [tool.name, tool]));
            expect(byName.get('memory_context')).toMatchObject({ annotations: { readOnlyHint: true } });
            expect(byName.get('memory_search')).toMatchObject({ annotations: { readOnlyHint: true } });
            expect(byName.get('memory_remember')).toMatchObject({
                annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true },
            });
            expect(byName.get('memory_retract')).toMatchObject({
                annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true },
            });
            expect(server.autoAllowedToolNames).not.toContain('memory_remember');
            expect(server.autoAllowedToolNames).not.toContain('memory_retract');
            expect(server.autoAllowedToolNames).toContain('memory_context');
            expect(server.autoAllowedToolNames).toContain('memory_search');

            const context = await client.callTool({
                name: 'memory_context',
                arguments: { focus: 'billing', maxFacts: 5 },
            });
            expect(context.isError).toBe(false);
            expect((context.content as Array<{ text: string }>)[0]!.text).toContain('Focus result');

            await client.callTool({
                name: 'memory_search',
                arguments: { query: 'billing', predicate: 'core/note', limit: 3 },
            });

            const remembered = await client.callTool({
                name: 'memory_remember',
                arguments: {
                    subjectId: 'repository:r1',
                    predicate: 'core/note',
                    value: 'SSO required before renewal',
                    evidence: 'customer call',
                },
            });
            expect(remembered.isError).toBe(false);

            const retracted = await client.callTool({
                name: 'memory_retract',
                arguments: { assertionId: 'a1' },
            });
            expect(retracted.isError).toBe(false);

            expect(requests).toEqual([
                { op: 'context', focus: 'billing', maxFacts: 5 },
                { op: 'search', query: 'billing', predicate: 'core/note', limit: 3 },
                {
                    op: 'remember',
                    subjectId: 'repository:r1',
                    predicateName: 'core/note',
                    value: { kind: 'text', text: 'SSO required before renewal' },
                    evidence: 'customer call',
                },
                { op: 'retract', assertionId: 'a1' },
            ]);
        } finally {
            await client.close().catch(() => {});
            server.stop();
        }
    });

    it('does not register memory tools without a bridge', async () => {
        const server = await startHappyServer(() => ({ sessionId: 'session-test' } as ApiSessionClient), {
            useDaemonA2ARoute: true,
        });
        const client = new Client({ name: 'memory-test', version: '1.0.0' });
        try {
            await client.connect(new StreamableHTTPClientTransport(new URL(server.url)));
            const names = (await client.listTools()).tools.map((tool) => tool.name);
            expect(names).not.toContain('memory_context');
        } finally {
            await client.close().catch(() => {});
            server.stop();
        }
    });
});
