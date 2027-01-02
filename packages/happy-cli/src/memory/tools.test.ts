import { describe, expect, it } from 'vitest';
import {
    callMemoryTool,
    composeMemoryInstructions,
    memoryInstructionsForSession,
    normalizeMemoryToolValue,
    rememberMemoryToolRequest,
    type MemoryToolBridge,
} from './tools';

describe('memory tool helpers', () => {
    it('builds scoped instructions with the canonical preamble and anchors', () => {
        const memory = memoryInstructionsForSession({
            sessionUid: 'uid-1',
            sessionTag: 'tag-1',
            workspacePath: '/repos/happy',
            projectPath: '/repos/happy',
            branchName: 'main',
            machineId: 'machine-1',
            host: 'mac-mini',
        });
        expect(memory).toContain('Happy memory');
        expect(memory).toContain('memory_context');
        expect(memory).toContain('Current memory scope:');
        expect(memory).toContain('session:');
        expect(memory).toContain('worktree:');
        expect(memory).toContain('repository:');
        expect(memory).toContain('computer:');
        expect(composeMemoryInstructions('App prompt', memory)).toBe(`App prompt\n\n${memory}`);
        expect(composeMemoryInstructions(undefined, memory)).toBe(memory);
        expect(composeMemoryInstructions('App prompt', '')).toBe('App prompt');
        expect(composeMemoryInstructions(null, null)).toBeUndefined();
    });

    it('normalizes primitive, entity and JSON values', () => {
        expect(normalizeMemoryToolValue('hello')).toEqual({ kind: 'text', text: 'hello' });
        expect(normalizeMemoryToolValue(42)).toEqual({ kind: 'number', number: 42 });
        expect(normalizeMemoryToolValue(true)).toEqual({ kind: 'boolean', boolean: true });
        expect(normalizeMemoryToolValue({ entityId: 'repository:x' })).toEqual({ kind: 'entity', entityId: 'repository:x' });
        expect(normalizeMemoryToolValue({ kind: 'timestamp', at: 123 })).toEqual({ kind: 'timestamp', at: 123 });
        expect(normalizeMemoryToolValue({ kind: 'text', text: 'typed' })).toEqual({ kind: 'text', text: 'typed' });
        const json = normalizeMemoryToolValue({ a: 1, b: ['x'] });
        expect(json.kind).toBe('json');
        expect(JSON.parse(json.kind === 'json' ? json.json : '')).toEqual({ a: 1, b: ['x'] });
        expect(() => normalizeMemoryToolValue(null)).toThrow();
        expect(() => normalizeMemoryToolValue({ kind: 'entity' })).toThrow();
    });

    it('builds remember RPC requests with predicate-name/id and optional predicate definition', () => {
        expect(rememberMemoryToolRequest({
            subjectId: 'repository:x',
            predicate: 'core/note',
            value: 'note text',
            evidence: 'call notes',
        })).toEqual({
            op: 'remember',
            subjectId: 'repository:x',
            predicateName: 'core/note',
            value: { kind: 'text', text: 'note text' },
            evidence: 'call notes',
        });
        expect(rememberMemoryToolRequest({
            subject: 'repository:x',
            predicate: 'eng:state',
            value: 'In review',
            scope: 'repository:x',
            valueType: 'text',
            cardinality: 'one',
            description: 'State',
        })).toEqual({
            op: 'remember',
            subjectId: 'repository:x',
            predicateId: 'eng:state',
            value: { kind: 'text', text: 'In review' },
            scope: 'repository:x',
            createPredicate: { valueType: 'text', cardinality: 'one', description: 'State' },
        });
        expect(() => rememberMemoryToolRequest({ predicate: 'core/note', value: 'x' })).toThrow(/subjectId/);
        expect(() => rememberMemoryToolRequest({ subjectId: 'x', predicate: ' ', value: 'x' })).toThrow(/predicate/);
    });

    it('renders success and error replies from a memory bridge', async () => {
        const requests: unknown[] = [];
        const bridge: MemoryToolBridge = {
            async request(request) {
                requests.push(request);
                if (request.op === 'context') return { ok: true, text: 'rendered context' };
                if (request.op === 'search') return { ok: true, query: 'q', entities: [], assertions: [] };
                if (request.op === 'remember') return { ok: true, assertion: { id: 'a1' }, warning: 'not persisted' };
                return { ok: false, error: 'nope' };
            },
        };
        expect(await callMemoryTool(bridge, { op: 'context' })).toEqual({ text: 'rendered context', isError: false });
        const search = await callMemoryTool(bridge, { op: 'search', query: 'q' });
        expect(search.isError).toBe(false);
        expect(JSON.parse(search.text)).toMatchObject({ query: 'q', assertions: [] });
        const remember = await callMemoryTool(bridge, {
            op: 'remember',
            subjectId: 'x',
            predicateName: 'core/note',
            value: { kind: 'text', text: 'x' },
            evidence: null,
        });
        expect(JSON.parse(remember.text)).toEqual({ assertion: { id: 'a1' }, warning: 'not persisted' });
        expect(await callMemoryTool(bridge, { op: 'retract', assertionId: 'a1' })).toEqual({
            text: 'Happy memory error: nope',
            isError: true,
        });
        expect(requests).toHaveLength(4);

        expect(await callMemoryTool({ request: async () => null }, { op: 'context' })).toMatchObject({
            isError: true,
            text: expect.stringContaining('unavailable'),
        });
        expect(await callMemoryTool({ request: async () => { throw new Error('socket gone'); } }, { op: 'context' }))
            .toMatchObject({ isError: true, text: expect.stringContaining('socket gone') });
    });
});
