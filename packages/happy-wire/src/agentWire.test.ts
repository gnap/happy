import { describe, expect, it } from 'vitest';
import { readFileSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import * as z from 'zod';
import { AGENT_WIRE_KNOWN_PRESENTATION_TYPES, agentWireMessageSchema } from './agentWire';

const fixtureRoot = fileURLToPath(new URL('./__fixtures__/protocolMessages', import.meta.url));

type Fixture = {
    description?: string;
    invalidAt?: string[];
    message: unknown;
};

function loadFixtures(folder: 'valid' | 'invalid') {
    const dir = join(fixtureRoot, folder);
    return readdirSync(dir)
        .filter((name) => name.endsWith('.json'))
        .sort()
        .map((name) => ({
            name,
            fixture: JSON.parse(readFileSync(join(dir, name), 'utf8')) as Fixture,
        }));
}

function issuePointers(error: z.ZodError): string[] {
    return error.issues.map((issue) => {
        const path = issue.path.map((part) => String(part));
        return path.length === 0 ? '' : `/${path.join('/')}`;
    });
}

describe('agentWireMessageSchema', () => {
    it('covers the official presentation contract', () => {
        expect(AGENT_WIRE_KNOWN_PRESENTATION_TYPES).toHaveLength(11);
        expect(new Set(AGENT_WIRE_KNOWN_PRESENTATION_TYPES)).toContain('file_diff');
    });

    it('parses every official valid shared message fixture', () => {
        const valid = loadFixtures('valid');
        expect(valid.length).toBeGreaterThanOrEqual(30);
        for (const { name, fixture } of valid) {
            const result = agentWireMessageSchema.safeParse(fixture.message);
            expect(result.success, `${name}: ${result.success ? '' : JSON.stringify(result.error.issues)}`).toBe(true);
        }
    });

    it('keeps unknown presentation types as valid plain tool calls', () => {
        const fixture = loadFixtures('valid').find(({ name }) => name === 'agent-presentation-unknown-type.json');
        expect(fixture).toBeTruthy();
        const parsed = agentWireMessageSchema.parse(fixture!.fixture.message);
        expect(parsed.content[0]).toMatchObject({
            type: 'tool_call',
            presentation: { type: 'hologram' },
        });
    });

    it('rejects every invalid fixture at every pointer it names', () => {
        const invalid = loadFixtures('invalid');
        expect(invalid.length).toBeGreaterThanOrEqual(9);
        for (const { name, fixture } of invalid) {
            const result = agentWireMessageSchema.safeParse(fixture.message);
            expect(result.success, name).toBe(false);
            if (result.success) continue;
            const pointers = issuePointers(result.error);
            for (const expected of fixture.invalidAt ?? []) {
                expect(
                    pointers.some((pointer) => pointer === expected || pointer.startsWith(`${expected}/`)),
                    `${name}: expected ${expected}; got ${pointers.join(', ')} (${JSON.stringify(result.error.issues)})`,
                ).toBe(true);
            }
        }
    });
});

describe('agentWire Agent API model', () => {
    it('parses bootstrap, runs, questions and drafts', async () => {
        const { agentWireBootstrapSchema, agentWireMessagesResponseSchema, agentWireQuestionSchema } = await import('./agentWire');
        const bootstrap = agentWireBootstrapSchema.parse({
            agent: { id: 's1', workspaceId: 'w1', status: 'idle', title: 'Fix cache' },
            mode: { providerId: 'claude_work', modelId: 'claude-sonnet-4-5', effort: 'medium', serviceTier: null, permissionMode: 'auto' },
            draft: { value: { text: 'typing', providerId: 'claude_work', modelId: 'claude-sonnet-4-5', effort: 'high', serviceTier: null, permissionMode: 'auto' }, updatedAt: 10 },
            pending: [],
            cursor: 'c1',
            context: { approximate: false, contextTokens: 1200, contextWindow: 200000, modelId: 'claude-sonnet-4-5', providerId: 'claude_work' },
            slashCommands: [{ name: 'compact', hasArguments: false, description: 'Compact context' }],
        });
        expect(bootstrap.agent.id).toBe('s1');
        expect(bootstrap.draft?.value?.text).toBe('typing');

        const runs = agentWireMessagesResponseSchema.parse({
            hasMore: false,
            cursor: 'c2',
            runs: [{
                id: 'run-1',
                status: 'completed',
                startedAt: 1,
                endedAt: 2,
                messages: [{
                    id: 'a1',
                    role: 'agent',
                    createdAt: 2,
                    metadata: {},
                    content: [{ type: 'text', text: 'Found it.' }],
                }],
            }],
        });
        expect(runs.runs[0]?.messages?.[0]?.id).toBe('a1');

        const question = agentWireQuestionSchema.parse({
            id: 'q1', agentId: 's1', runId: 'run-1', status: 'pending',
            questions: [{ id: 'reviewer', question: 'Who reviews?', multiSelect: false, options: [{ label: 'Steve' }] }],
        });
        expect(question.questions[0]?.id).toBe('reviewer');
    });

    it('recognizes known conversation events and ignores unknown ones', async () => {
        const { parseAgentWireKnownEvent } = await import('./agentWire');
        const created = parseAgentWireKnownEvent({
            type: 'message.created',
            cursor: 'c3',
            payload: {
                agentId: 's1', runId: 'run-1',
                message: { id: 'a1', role: 'agent', createdAt: 1, metadata: {}, content: [{ type: 'text', text: 'hi' }] },
            },
        });
        expect(created?.type).toBe('message.created');
        const delta = parseAgentWireKnownEvent({
            type: 'message.delta',
            payload: { messageId: 'a1', blockIndex: 0, offset: 0, append: 'h' },
        });
        expect(delta?.type).toBe('message.delta');
        expect(parseAgentWireKnownEvent({ type: 'future.event', payload: {} })).toBeNull();
    });
});
