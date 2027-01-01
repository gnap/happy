import { describe, expect, it } from 'vitest';
import { asSubagentRootMessages, daemonReadNeedsServerFallback, subagentIdOfContent, withoutSubagentSidechains } from './subagentStream';
import { createReducer, materializeReducerMessages, reducer } from './reducer/reducer';
import type { NormalizedMessage } from './typesRaw';

const base = {
    localId: null,
    createdAt: 1000,
    isSidechain: true,
};

describe('asSubagentRootMessages', () => {
    it('keeps a sub-agent page reducible without its parent Task call', () => {
        const messages: NormalizedMessage[] = [
            {
                ...base,
                id: 'agent-1',
                role: 'agent',
                content: [
                    { type: 'text', text: 'Checking', uuid: 'u1', parentUUID: 'task-1' },
                    { type: 'tool-call', id: 'call-1', name: 'Read', input: {}, description: null, uuid: 'u2', parentUUID: 'task-1' },
                ],
            },
            {
                ...base,
                id: 'agent-2',
                role: 'agent',
                content: [
                    { type: 'tool-result', tool_use_id: 'call-1', content: 'ok', is_error: false, uuid: 'u3', parentUUID: 'task-1' },
                ],
            },
        ];

        const roots = asSubagentRootMessages(messages);

        expect(roots.every((message) => message.isSidechain === false)).toBe(true);
        expect(roots[0].role).toBe('agent');
        if (roots[0].role === 'agent') {
            expect(roots[0].content.map((block) => ('parentUUID' in block ? block.parentUUID : null))).toEqual([null, null]);
            expect(roots[0].content.map((block) => ('uuid' in block ? block.uuid : null))).toEqual(['u1', 'u2']);
        }
        if (roots[1].role === 'agent') {
            expect(roots[1].content[0]).toMatchObject({ type: 'tool-result', tool_use_id: 'call-1', parentUUID: null, uuid: 'u3' });
        }
    });

    it('passes user and event messages through as roots', () => {
        const messages: NormalizedMessage[] = [
            { ...base, id: 'user-1', role: 'user', content: { type: 'text', text: 'go' } },
            { ...base, id: 'event-1', role: 'event', content: { type: 'ready' } },
        ];

        expect(asSubagentRootMessages(messages).every((message) => !message.isSidechain)).toBe(true);
    });
});

describe('reducing a sub-agent page', () => {
    const sidechainMessages: NormalizedMessage[] = [
        {
            ...base,
            id: 'agent-1',
            role: 'agent',
            content: [
                { type: 'text', text: 'Checking', uuid: 'u1', parentUUID: 'task-1' },
                { type: 'tool-call', id: 'call-1', name: 'Read', input: {}, description: null, uuid: 'u2', parentUUID: 'task-1' },
            ],
        },
        {
            ...base,
            id: 'agent-2',
            role: 'agent',
            content: [
                { type: 'tool-result', tool_use_id: 'call-1', content: 'ok', is_error: false, uuid: 'u3', parentUUID: 'task-1' },
            ],
        },
    ];

    it('orphans the raw sidechain when its parent Task call is absent', () => {
        const result = reducer(createReducer(), sidechainMessages, null);
        expect(result.messages).toHaveLength(0);
    });

    it('draws the transcript when normalized as its own root conversation', () => {
        const result = reducer(createReducer(), asSubagentRootMessages(sidechainMessages), null);
        expect(result.messages.length).toBeGreaterThanOrEqual(2);
        const text = result.messages.find((message) => message.kind === 'agent-text');
        expect(text && text.kind === 'agent-text' ? text.text : undefined).toBe('Checking');
        const tool = result.messages.find((message) => message.kind === 'tool-call');
        expect(tool && tool.kind === 'tool-call' ? tool.tool.state : undefined).toBe('completed');
    });
});

describe('subagentIdOfContent', () => {
    it('reads the id from a wrapped session envelope', () => {
        expect(subagentIdOfContent({
            role: 'session',
            content: { id: 'm1', role: 'agent', subagent: 'e13niel3tbs7hwpvlpbjojb2', taskCall: 'task-1' },
        })).toBe('e13niel3tbs7hwpvlpbjojb2');
    });

    it('reads the id from the canonical wrapped session envelope', () => {
        // Normalizing the main chat mutates a cached decrypted record's content into this shape;
        // the fallback reader sees the same cached object on a later open.
        expect(subagentIdOfContent({
            role: 'session',
            content: { type: 'session', data: { id: 'm1', role: 'agent', subagent: 'e13niel3tbs7hwpvlpbjojb2' } },
        })).toBe('e13niel3tbs7hwpvlpbjojb2');
    });

    it('reads the id from an unwrapped envelope and ignores other messages', () => {
        expect(subagentIdOfContent({ subagent: 'abc' })).toBe('abc');
        expect(subagentIdOfContent({ role: 'session', content: { id: 'm1', role: 'agent' } })).toBeUndefined();
        expect(subagentIdOfContent(null)).toBeUndefined();
    });
});

describe('materializing a root conversation with a sub-agent sidechain', () => {
    it('keeps child entries nested under the spawn tool instead of duplicating them as root rows', () => {
        const messages: NormalizedMessage[] = [
            {
                localId: null,
                createdAt: 1000,
                isSidechain: false,
                id: 'parent-1',
                role: 'agent',
                content: [
                    { type: 'tool-call', id: 'task-1', name: 'create_agent', input: { description: 'Probe' }, description: null, uuid: 'u0', parentUUID: null },
                ],
            },
            {
                localId: null,
                createdAt: 2000,
                isSidechain: true,
                id: 'child-text',
                role: 'agent',
                content: [
                    { type: 'text', text: 'child says', uuid: 'u1', parentUUID: 'task-1' },
                ],
            },
            {
                localId: null,
                createdAt: 2001,
                isSidechain: true,
                id: 'child-tool',
                role: 'agent',
                content: [
                    { type: 'tool-call', id: 'call-child', name: 'execute', input: { title: 'Bash: env' }, description: null, uuid: 'u2', parentUUID: 'task-1' },
                ],
            },
        ];
        const state = createReducer();
        reducer(state, messages, null);
        const roots = materializeReducerMessages(state);
        expect(roots).toHaveLength(1);
        expect(roots[0].kind).toBe('tool-call');
        if (roots[0].kind !== 'tool-call') throw new Error('expected tool-call');
        expect(roots[0].children?.map((child) => child.kind)).toEqual(['agent-text', 'tool-call']);
    });
});

describe('withoutSubagentSidechains', () => {
    const root = { ...base, isSidechain: false, id: 'root', role: 'agent' as const, content: [] };
    const child = { ...base, isSidechain: true, id: 'child', role: 'agent' as const, content: [] };
    it('keeps child envelopes out of the main happy-agent conversation', () => {
        expect(withoutSubagentSidechains({ metadata: { flavor: 'happy-agent' } }, [root, child])).toEqual([root]);
        expect(withoutSubagentSidechains({ metadata: { flavor: 'happy' } }, [root, child])).toEqual([root]);
    });
    it('keeps legacy Task sidechains inline for other flavors', () => {
        expect(withoutSubagentSidechains({ metadata: { flavor: 'claude' } }, [root, child])).toEqual([root, child]);
    });
});

describe('daemonReadNeedsServerFallback', () => {
    const ready = { role: 'event', isSidechain: false };
    const sidechain = { role: 'agent', isSidechain: true };
    const mainAgent = { role: 'agent', isSidechain: false };
    const heldReady = { kind: 'agent-event', event: { type: 'ready' } };

    it('falls back when a Happy Harness daemon page has only sidechain entries', () => {
        expect(daemonReadNeedsServerFallback({
            flavor: 'happy-agent',
            page: [sidechain, ready],
            held: [heldReady],
            serverSeq: 99497,
        })).toBe(true);
        expect(daemonReadNeedsServerFallback({
            flavor: 'happy',
            page: [sidechain],
            held: [],
            serverSeq: 1,
        })).toBe(true);
    });

    it('keeps the daemon read when main content is already present in the page or window', () => {
        expect(daemonReadNeedsServerFallback({
            flavor: 'happy-agent',
            page: [mainAgent, sidechain, ready],
            held: [heldReady],
            serverSeq: 99497,
        })).toBe(false);
        expect(daemonReadNeedsServerFallback({
            flavor: 'happy-agent',
            page: [sidechain, ready],
            held: [{ kind: 'agent-text' }],
            serverSeq: 99497,
        })).toBe(false);
    });

    it('does not fall back without server history or for legacy sidechain flavors', () => {
        expect(daemonReadNeedsServerFallback({
            flavor: 'happy-agent',
            page: [sidechain, ready],
            held: [heldReady],
            serverSeq: 0,
        })).toBe(false);
        expect(daemonReadNeedsServerFallback({
            flavor: 'claude',
            page: [sidechain, ready],
            held: [heldReady],
            serverSeq: 99497,
        })).toBe(false);
    });

    it('falls back when an empty daemon read meets no held conversation, for any flavor', () => {
        expect(daemonReadNeedsServerFallback({
            flavor: 'claude',
            page: [],
            held: [],
            serverSeq: 99497,
        })).toBe(true);
        expect(daemonReadNeedsServerFallback({
            flavor: 'agy',
            page: [],
            held: [heldReady],
            serverSeq: 42,
        })).toBe(true);
    });

    it('keeps an empty daemon read when the window already holds the conversation', () => {
        expect(daemonReadNeedsServerFallback({
            flavor: 'claude',
            page: [],
            held: [{ kind: 'agent-text' }],
            serverSeq: 99497,
        })).toBe(false);
        expect(daemonReadNeedsServerFallback({
            flavor: 'claude',
            page: [],
            held: [],
            serverSeq: 0,
        })).toBe(false);
    });
});
