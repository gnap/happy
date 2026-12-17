import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { AnyAgentTool } from '@slopus/happy-agent-base';
import { afterEach, describe, expect, it } from 'vitest';

import { createHappyPlatformTools } from './platformTools';

const roots: string[] = [];

async function makeWorkspace(): Promise<string> {
    const root = await mkdtemp(join(tmpdir(), 'happy-platform-tools-'));
    roots.push(root);
    return root;
}

function toolNamed(tools: AnyAgentTool[], name: string): AnyAgentTool {
    const tool = tools.find((candidate) => candidate.name === name);
    if (!tool) throw new Error(`missing tool ${name}`);
    return tool;
}

async function run(tool: AnyAgentTool, args: unknown = {}): Promise<{ text: string; isError: boolean }> {
    return await tool.execute({} as never, args as never, {
        id: 'call-1',
        kv: {} as never,
        commit: async (value: unknown) => value,
    } as never) as { text: string; isError: boolean };
}

afterEach(async () => {
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
});

describe('Happy platform tools', () => {
    it('changes the session title through updateMetadata', async () => {
        const workspace = await makeWorkspace();
        let summary: { text: string; updatedAt: number } | undefined;
        const session = {
            sessionId: 'session-1',
            updateMetadata: async (handler: (metadata: Record<string, unknown>) => Record<string, unknown>) => {
                const next = handler({});
                summary = next.summary as { text: string; updatedAt: number };
            },
        } as never;
        const tools = createHappyPlatformTools({
            getSession: () => session,
            peerId: 'peer-1',
            getBridgeToken: () => null,
            getA2aMessageUri: async () => 'http://127.0.0.1:1234/a2a/message',
            getWorkspacePath: () => workspace,
            isInboxTurnActive: () => false,
        });

        const result = await run(toolNamed(tools, 'change_title'), { title: 'Fix the tests' });
        expect(result.isError).toBe(false);
        expect(result.text).toContain('Fix the tests');
        expect(summary?.text).toBe('Fix the tests');
        expect(await run(toolNamed(tools, 'get_a2a_message_uri'))).toEqual({
            text: 'http://127.0.0.1:1234/a2a/message',
            isError: false,
        });
    });

    it('gates inbox tools to active A2A turns and marks messages read', async () => {
        const workspace = await makeWorkspace();
        let active = false;
        const inbox = { messages: [] as Array<{ id: string; text: string; createdAt: number; readAt?: number | null }> };
        const marked: string[][] = [];
        const session = {
            sessionId: 'session-1',
            getA2AInbox: () => inbox,
            markA2AMessageRead: (id: string) => marked.push([id]),
            markA2AMessagesRead: (ids: string[]) => marked.push(ids),
        } as never;
        const tools = createHappyPlatformTools({
            getSession: () => session,
            peerId: 'peer-1',
            getBridgeToken: () => null,
            getA2aMessageUri: async () => '',
            getWorkspacePath: () => workspace,
            isInboxTurnActive: () => active,
        });

        const blocked = await run(toolNamed(tools, 'list_a2a_messages'), { unreadOnly: true });
        expect(blocked.isError).toBe(true);
        expect(blocked.text).toContain('active A2A inbox turn');

        active = true;
        const listed = await run(toolNamed(tools, 'list_a2a_messages'), { unreadOnly: true });
        expect(listed.isError).toBe(false);
        expect(JSON.parse(listed.text)).toMatchObject({ unreadCount: 0, messages: [] });

        const markedOne = await run(toolNamed(tools, 'mark_a2a_message_read'), { id: 'm-1' });
        expect(markedOne.isError).toBe(false);
        expect(JSON.parse(markedOne.text)).toMatchObject({ id: 'm-1', marked: true });
        const markedMany = await run(toolNamed(tools, 'mark_a2a_messages_read'), { ids: ['m-1', 'm-2'] });
        expect(markedMany.isError).toBe(false);
        expect(JSON.parse(markedMany.text)).toMatchObject({ ids: ['m-1', 'm-2'], marked: 2 });
        expect(marked).toEqual([['m-1'], ['m-1', 'm-2']]);
    });

    it('asks the user a question through the permission handler', async () => {
        const workspace = await makeWorkspace();
        const calls: Array<{ callId: string; toolName: string; input: unknown }> = [];
        const tools = createHappyPlatformTools({
            getSession: () => ({ sessionId: 'session-1' } as never),
            peerId: 'peer-1',
            getBridgeToken: () => null,
            getA2aMessageUri: async () => '',
            getWorkspacePath: () => workspace,
            isInboxTurnActive: () => false,
            requestPermission: async (callId, toolName, input) => {
                calls.push({ callId, toolName, input });
                return {
                    decision: 'approved',
                    updatedInput: { answers: { 'Proceed?': 'Yes' } },
                };
            },
        });
        const question = [{
            question: 'Proceed?',
            header: 'Action',
            options: [{ label: 'Yes' }, { label: 'No' }],
            multiSelect: false,
        }];
        const result = await run(toolNamed(tools, 'AskUserQuestion'), { questions: question });
        expect(result.isError).toBe(false);
        expect(result.text).toContain('Action: Yes');
        expect(calls).toHaveLength(1);
        expect(calls[0]).toMatchObject({ callId: 'call-1', toolName: 'AskUserQuestion' });
    });

    it('reports denied and cancelled questions without a structured answer', async () => {
        const workspace = await makeWorkspace();
        let mode: 'denied' | 'cancelled' | 'unstructured' = 'denied';
        const tools = createHappyPlatformTools({
            getSession: () => ({ sessionId: 'session-1' } as never),
            peerId: 'peer-1',
            getBridgeToken: () => null,
            getA2aMessageUri: async () => '',
            getWorkspacePath: () => workspace,
            isInboxTurnActive: () => false,
            requestPermission: async () => {
                if (mode === 'cancelled') throw new Error('user closed the card');
                if (mode === 'unstructured') return { decision: 'approved' };
                return { decision: 'denied' };
            },
        });
        const question = [{
            question: 'Proceed?',
            header: 'Action',
            options: [{ label: 'Yes' }, { label: 'No' }],
            multiSelect: false,
        }];
        const tool = toolNamed(tools, 'AskUserQuestion');
        expect(await run(tool, { questions: question })).toMatchObject({
            isError: true,
            text: 'The person did not answer the question.',
        });
        mode = 'cancelled';
        expect((await run(tool, { questions: question })).text).toContain('user closed the card');
        mode = 'unstructured';
        expect((await run(tool, { questions: question })).text).toContain('without a structured response');
    });

    it('fails bridge tools closed until the session has registered', async () => {
        const workspace = await makeWorkspace();
        const session = { sessionId: 'session-1' } as never;
        const tools = createHappyPlatformTools({
            getSession: () => session,
            peerId: 'peer-1',
            getBridgeToken: () => null,
            getA2aMessageUri: async () => '',
            getWorkspacePath: () => workspace,
            isInboxTurnActive: () => false,
        });

        const list = await run(toolNamed(tools, 'list_peers'));
        expect(list.isError).toBe(true);
        expect(list.text).toContain('not registered');
        const send = await run(toolNamed(tools, 'send_to_peer'), { text: 'hello', to: 'peer-2' });
        expect(send.isError).toBe(true);
        expect(send.text).toContain('not registered');
    });
});
