import { describe, expect, it } from 'vitest';
import { en } from '@/text/translations/en';
import {
    buildHappyHarnessToolDetail,
    happyHarnessToolFullOutcome,
    happyHarnessToolFullTitle,
    humanizeToolDetailName,
    toolDetailErrorText,
    toolDetailFieldLabel,
    toolDetailOutputText,
    toolDetailResultBody,
    toolDetailValue,
    type HappyHarnessToolDetailInput,
    type HappyHarnessToolDetailSection,
} from './toolDetail';

function translate(key: string, params?: Record<string, any>): string {
    let value: any = en;
    for (const part of key.split('.')) value = value?.[part];
    if (typeof value === 'function') return value(params ?? {});
    return typeof value === 'string' ? value : key;
}

function detail(input: HappyHarnessToolDetailInput) {
    return buildHappyHarnessToolDetail(input);
}

function section<T extends HappyHarnessToolDetailSection['type']>(
    sections: HappyHarnessToolDetailSection[],
    type: T,
): Extract<HappyHarnessToolDetailSection, { type: T }> | undefined {
    return sections.find((candidate): candidate is Extract<HappyHarnessToolDetailSection, { type: T }> => candidate.type === type);
}

describe('Happy Harness ToolDetail', () => {
    it('reads a terminal presentation and keeps output absent while running', () => {
        const completed = detail({
            name: 'exec_command',
            status: 'completed',
            presentation: { type: 'exec_command', command: 'npm test', output: '2 tests passed' },
            result: { stdout: '2 tests passed' },
        });
        expect(completed.kind).toBe('terminal');
        expect(completed.toolName).toBe('Exec command');
        expect(completed.status).toBe('completed');
        expect(completed.sections).toEqual([
            { type: 'terminal', command: 'npm test', output: '2 tests passed', prompt: true },
        ]);

        const running = detail({
            name: 'exec_command',
            status: 'running',
            presentation: { type: 'exec_command', command: 'npm test', output: 'partial' },
        });
        expect(running.sections).toEqual([
            { type: 'terminal', command: 'npm test', prompt: true },
        ]);

        const failed = detail({
            name: 'exec_command',
            status: 'failed',
            presentation: { type: 'exec_command', command: 'npm test', output: null },
            result: 'exit code 1',
        });
        expect(failed.sections).toEqual([
            { type: 'terminal', command: 'npm test', prompt: true },
            { type: 'error', message: 'exit code 1' },
        ]);
    });

    it('reads background terminal input and its result', () => {
        const value = detail({
            name: 'write_stdin',
            status: 'completed',
            presentation: { type: 'background_terminal_interaction', command: 'pnpm dev', input: 'q\n' },
            result: { output: 'stopped' },
        });
        expect(value.kind).toBe('terminal');
        expect(value.sections).toEqual([
            { type: 'terminal', command: 'q\n', prompt: false },
            { type: 'fields', fields: [{ label: { key: 'terminal' }, value: { type: 'mono', text: 'pnpm dev' } }] },
            { type: 'code', title: 'result', text: 'stopped' },
        ]);
    });

    it('reads a file diff with hunks, counts and omitted lines', () => {
        const value = detail({
            name: 'apply_patch',
            status: 'completed',
            presentation: {
                type: 'file_diff',
                omittedFiles: 2,
                files: [{
                    path: 'src/a.ts',
                    kind: 'update',
                    added: 1,
                    deleted: 1,
                    omittedLines: 3,
                    hunks: [{
                        oldStart: 10,
                        newStart: 10,
                        lines: [
                            { kind: 'context', text: 'const a = 1;' },
                            { kind: 'delete', text: 'old' },
                            { kind: 'add', text: 'new' },
                        ],
                    }],
                }],
            },
        });
        expect(value.kind).toBe('file_edit');
        const files = section(value.sections, 'files')!;
        expect(files.omittedFiles).toBe(2);
        expect(files.files).toHaveLength(1);
        expect(files.files[0]).toMatchObject({
            path: 'src/a.ts',
            kind: 'update',
            added: 1,
            deleted: 1,
            omittedLines: 3,
        });
        expect(files.files[0]!.source).toMatchObject({ type: 'patch' });
        if (files.files[0]!.source?.type === 'patch') {
            expect(files.files[0]!.source.patch).toContain('diff --git a/src/a.ts b/src/a.ts');
            expect(files.files[0]!.source.patch).toContain('@@ -10,2 +10,2 @@');
            expect(files.files[0]!.source.patch).toContain('-old');
            expect(files.files[0]!.source.patch).toContain('+new');
        }
    });

    it('shows a single read as content and explores multiple operations', () => {
        const one = detail({
            name: 'read_file',
            status: 'completed',
            presentation: { type: 'exploration', operations: [{ kind: 'read', name: 'src/a.ts' }] },
            result: 'const a = 1;\n',
        });
        expect(one.kind).toBe('exploration');
        expect(section(one.sections, 'operations')?.operations).toEqual([
            { kind: 'read', subject: 'src/a.ts' },
        ]);
        expect(section(one.sections, 'code')).toEqual({
            type: 'code',
            title: 'content',
            text: 'const a = 1;\n',
            path: 'src/a.ts',
        });

        const many = detail({
            name: 'explore',
            status: 'completed',
            presentation: {
                type: 'exploration',
                operations: [
                    { kind: 'list', target: 'src' },
                    { kind: 'search', query: 'greet', path: 'src' },
                    { kind: 'search', command: 'rg todo' },
                ],
            },
            result: 'src/a.ts\nsrc/b.ts',
        });
        const operations = section(many.sections, 'operations')!.operations;
        expect(operations).toEqual([
            { kind: 'list', subject: 'src' },
            { kind: 'search', subject: 'greet', detail: 'src' },
            { kind: 'search', subject: 'rg todo' },
        ]);
        expect(section(many.sections, 'code')).toMatchObject({ title: 'result', text: 'src/a.ts\nsrc/b.ts' });

        const failed = detail({
            name: 'read_file',
            status: 'failed',
            presentation: { type: 'exploration', operations: [{ kind: 'read', name: 'src/a.ts' }] },
            result: 'permission denied',
        });
        expect(section(failed.sections, 'error')?.message).toBe('permission denied');
    });

    it('reads search presentations with query, targets, sources and result', () => {
        const value = detail({
            name: 'web_search',
            status: 'completed',
            presentation: {
                type: 'search',
                query: 'typebox',
                target: 'web',
                sources: [
                    { title: 'TypeBox', url: 'https://example.com/typebox' },
                    { url: 'https://example.com/raw' },
                ],
            },
            result: 'Found two pages',
        });
        expect(value.kind).toBe('search');
        const fields = section(value.sections, 'fields')!;
        expect(fields.fields).toEqual([
            { label: { key: 'query' }, value: { type: 'text', text: 'typebox' } },
            { label: { key: 'searched' }, value: { type: 'text', text: 'Web' } },
        ]);
        expect(section(value.sections, 'links')?.links).toEqual([
            { title: 'TypeBox', url: 'https://example.com/typebox' },
            { title: 'https://example.com/raw', url: 'https://example.com/raw' },
        ]);
        expect(section(value.sections, 'code')).toMatchObject({ title: 'result', text: 'Found two pages' });
    });

    it('reads agent spawns, compaction, media, artifacts, pages and user input', () => {
        const spawn = detail({
            name: 'create_agent',
            status: 'completed',
            presentation: {
                type: 'agent_spawn',
                model: { name: 'Opus', modelId: 'opus', providerId: 'happy' },
            },
            arguments: { title: 'Audit cache', model: 'opus', prompt: 'Check the cache' },
            result: 'done',
        });
        expect(spawn.kind).toBe('subagent');
        expect(section(spawn.sections, 'fields')?.fields[0]).toEqual({
            label: { key: 'model' },
            value: { type: 'text', text: 'Opus' },
        });
        expect(spawn.sections).toContainEqual({
            type: 'text',
            title: 'prompt',
            body: 'Check the cache',
        });

        const compaction = detail({
            name: 'compact',
            status: 'completed',
            presentation: { type: 'compaction', tokensBefore: 42000, tokensAfter: 12000 },
        });
        expect(compaction.kind).toBe('compaction');
        expect(section(compaction.sections, 'fields')?.fields).toEqual([
            { label: { key: 'before' }, value: { type: 'scalar', text: '42k' } },
            { label: { key: 'after' }, value: { type: 'scalar', text: '12k' } },
        ]);

        const media = detail({
            name: 'present_files',
            status: 'completed',
            presentation: {
                type: 'media',
                items: [
                    { kind: 'image', name: 'shot.png', source: { path: 'assets/shot.png' } },
                    { kind: 'audio', name: 'chime.wav' },
                ],
            },
        });
        expect(media.kind).toBe('media');
        expect(section(media.sections, 'fields')?.fields).toEqual([{
            label: { key: 'files' },
            value: { type: 'list', items: [{ type: 'mono', text: 'assets/shot.png' }, { type: 'mono', text: 'chime.wav' }] },
        }]);

        const artifact = detail({
            name: 'create_artifact',
            status: 'completed',
            presentation: { type: 'artifact', title: 'Notes', artifactType: 'markdown', version: 2 },
        });
        expect(artifact.kind).toBe('artifact');
        expect(section(artifact.sections, 'fields')?.fields).toEqual([
            { label: { key: 'title' }, value: { type: 'text', text: 'Notes' } },
            { label: { key: 'type' }, value: { type: 'text', text: 'markdown' } },
            { label: { key: 'version' }, value: { type: 'scalar', text: '2' } },
        ]);

        const page = detail({
            name: 'show_page',
            status: 'completed',
            presentation: { type: 'page', title: 'Dev server', url: 'http://localhost:5173/' },
        });
        expect(page.kind).toBe('web');
        expect(section(page.sections, 'fields')?.fields).toEqual([
            { label: { key: 'title' }, value: { type: 'text', text: 'Dev server' } },
            { label: { key: 'url' }, value: { type: 'link', text: 'http://localhost:5173/' } },
        ]);

        const input = detail({
            name: 'request_user_input',
            status: 'completed',
            presentation: {
                type: 'user_input',
                questions: [{ id: 'q', header: 'Reviewer', question: 'Who?', multiSelect: false }],
                answers: { q: ['Steve'] },
            },
        });
        expect(input.kind).toBe('question');
        expect(section(input.sections, 'questions')?.questions).toEqual([
            { header: 'Reviewer', question: 'Who?', answers: ['Steve'] },
        ]);
    });

    it('reads untyped terminal and file tools from their arguments', () => {
        const bash = detail({
            name: 'Bash',
            status: 'completed',
            arguments: { command: ['bash', '-lc', 'npm test'] },
            result: { stdout: '2 passed', stderr: 'warning' },
        });
        expect(bash.kind).toBe('terminal');
        expect(bash.sections).toEqual([{
            type: 'terminal',
            command: 'npm test',
            output: '2 passed',
            stderr: 'warning',
            prompt: true,
        }]);

        const typed = detail({
            name: 'write_stdin',
            status: 'completed',
            arguments: { chars: 'y\n', session_id: 7 },
            result: 'ok',
        });
        expect(typed.sections).toEqual([
            { type: 'terminal', command: 'y\n', prompt: false },
            { type: 'fields', fields: [{ label: { text: 'Session id' }, value: { type: 'scalar', text: '7' } }] },
            { type: 'code', title: 'output', text: 'ok' },
        ]);

        const read = detail({
            name: 'Read',
            status: 'completed',
            arguments: { file_path: '/demo/src/a.ts' },
            result: { content: 'export const a = 1;\n', total_lines: 20, truncated: false },
        });
        expect(read.kind).toBe('exploration');
        expect(section(read.sections, 'operations')?.operations).toEqual([
            { kind: 'read', subject: '/demo/src/a.ts' },
        ]);
        expect(section(read.sections, 'code')).toEqual({
            type: 'code',
            title: 'content',
            text: 'export const a = 1;\n',
            path: '/demo/src/a.ts',
        });
        expect(read.sections[0]).toBeDefined();
        expect(read.sections.some((candidate) => candidate.type === 'fields' && candidate.title === 'arguments')).toBe(false);

        const search = detail({
            name: 'Grep',
            status: 'completed',
            arguments: { pattern: 'TODO', path: 'src' },
            result: { matches: ['src/a.ts:1:TODO', 'src/b.ts:2:TODO'], truncated: true },
        });
        expect(section(search.sections, 'operations')?.operations).toEqual([
            { kind: 'search', subject: 'TODO', detail: 'src' },
        ]);
        expect(section(search.sections, 'code')?.text).toBe('src/a.ts:1:TODO\nsrc/b.ts:2:TODO');
    });

    it('reads edit, write and patch arguments as file changes', () => {
        const edit = detail({
            name: 'Edit',
            status: 'completed',
            arguments: { file_path: '/demo/a.ts', old_string: 'old', new_string: 'new' },
            result: 'updated',
        });
        expect(edit.kind).toBe('file_edit');
        expect(section(edit.sections, 'files')?.files[0]).toMatchObject({
            path: '/demo/a.ts',
            kind: 'update',
            source: { type: 'pair', oldText: 'old', newText: 'new' },
        });
        expect(section(edit.sections, 'code')).toMatchObject({ title: 'result', text: 'updated' });

        const multi = detail({
            name: 'MultiEdit',
            status: 'completed',
            arguments: {
                file_path: 'a.ts',
                edits: [
                    { old_string: 'a', new_string: 'b' },
                    { old_string: 'c', new_string: 'd' },
                ],
            },
        });
        expect(section(multi.sections, 'files')?.files).toHaveLength(2);

        const write = detail({
            name: 'Write',
            status: 'completed',
            arguments: { file_path: '/demo/new.ts', content: 'one\ntwo' },
            result: 'created',
        });
        expect(section(write.sections, 'files')?.files[0]).toMatchObject({
            path: '/demo/new.ts',
            kind: 'add',
            source: { type: 'pair', oldText: '', newText: 'one\ntwo' },
        });

        const patch = detail({
            name: 'apply_patch',
            status: 'completed',
            arguments: { input: '*** Begin Patch\n*** Add File: a.ts\n+x\n*** End Patch' },
        });
        expect(section(patch.sections, 'code')).toMatchObject({
            title: 'patch',
            text: '*** Begin Patch\n*** Add File: a.ts\n+x\n*** End Patch',
        });
    });

    it('reads plans, subagents, messages, web calls and questions from arguments', () => {
        const plan = detail({
            name: 'TodoWrite',
            status: 'completed',
            arguments: {
                explanation: 'Ship the fix',
                todos: [
                    { content: 'Read', status: 'completed' },
                    { content: 'Fix', status: 'in_progress' },
                    { content: 'Old idea', status: 'cancelled' },
                    { content: 'Verify', status: 'pending' },
                ],
            },
        });
        expect(plan.kind).toBe('plan');
        expect(section(plan.sections, 'text')).toEqual({
            type: 'text',
            title: 'explanation',
            body: 'Ship the fix',
        });
        expect(section(plan.sections, 'checklist')?.todos).toEqual([
            { text: 'Read', state: 'done' },
            { text: 'Fix', state: 'active' },
            { text: 'Old idea', state: 'cancelled' },
            { text: 'Verify', state: 'pending' },
        ]);

        const agent = detail({
            name: 'create_agent',
            status: 'completed',
            arguments: { title: 'Audit cache', model: 'opus', prompt: 'Check the cache path' },
        });
        expect(agent.kind).toBe('subagent');
        expect(section(agent.sections, 'fields')?.fields).toEqual([
            { label: { key: 'task' }, value: { type: 'text', text: 'Audit cache' } },
            { label: { key: 'model' }, value: { type: 'mono', text: 'opus' } },
        ]);
        expect(section(agent.sections, 'text')?.body).toBe('Check the cache path');

        const message = detail({
            name: 'send_agent_message',
            status: 'completed',
            arguments: { toAgentId: 'child-1', text: 'Please retry with tests' },
            result: { ok: true },
        });
        expect(message.kind).toBe('message');
        expect(section(message.sections, 'fields')?.fields).toEqual([
            { label: { key: 'to' }, value: { type: 'mono', text: 'child-1' } },
        ]);
        expect(section(message.sections, 'text')).toEqual({
            type: 'text',
            title: 'message',
            body: 'Please retry with tests',
        });
        expect(section(message.sections, 'fields')).toBeDefined();

        const fetch = detail({
            name: 'web_fetch',
            status: 'completed',
            arguments: { url: 'https://example.com/docs', prompt: 'Summarize' },
            result: 'A summary',
        });
        expect(fetch.kind).toBe('web');
        expect(section(fetch.sections, 'fields')?.fields).toEqual([
            { label: { key: 'url' }, value: { type: 'link', text: 'https://example.com/docs' } },
        ]);
        expect(section(fetch.sections, 'text')?.body).toBe('Summarize');
        expect(section(fetch.sections, 'code')).toMatchObject({ title: 'result', text: 'A summary' });

        const search = detail({
            name: 'web_search',
            status: 'completed',
            arguments: { query: 'swift actors' },
            result: 'results',
        });
        expect(search.kind).toBe('search');
        expect(section(search.sections, 'fields')?.fields).toEqual([
            { label: { key: 'query' }, value: { type: 'text', text: 'swift actors' } },
        ]);

        const question = detail({
            name: 'AskUserQuestion',
            status: 'completed',
            arguments: {
                questions: [
                    { id: 'q1', header: 'Reviewer', question: 'Who?', options: [] },
                    { id: 'q2', header: 'Tests', question: 'Run tests?' },
                ],
            },
            result: { answers: { q1: ['Steve'], q2: ['Yes', 'Now'] } },
        });
        expect(question.kind).toBe('question');
        expect(section(question.sections, 'questions')?.questions).toEqual([
            { header: 'Reviewer', question: 'Who?', answers: ['Steve'] },
            { header: 'Tests', question: 'Run tests?', answers: ['Yes', 'Now'] },
        ]);

        const unanswered = detail({
            name: 'request_user_input',
            status: 'completed',
            arguments: { questions: [{ header: 'Reviewer', question: 'Who?' }] },
            result: 'Reviewer: Kirill',
        });
        expect(section(unanswered.sections, 'questions')?.questions[0]?.answers).toEqual(['Kirill']);
    });

    it('falls back to ordered fields and a result, and surfaces errors and reviews', () => {
        const unknown = detail({
            name: 'list_vault',
            status: 'completed',
            arguments: {
                query: 'notes',
                path: '/demo/notes.md',
                nested: { z: 1, a: [1, 2, { deep: { deeper: true } }] },
            },
            result: { output: 'three notes' },
        });
        expect(unknown.kind).toBe('tool_call');
        const argumentsFields = section(unknown.sections, 'fields')!;
        expect(argumentsFields.title).toBe('arguments');
        expect(argumentsFields.fields.map((field) => field.label)).toEqual([
            { key: 'path' },
            { key: 'query' },
            { text: 'Nested' },
        ]);
        expect(argumentsFields.fields[1]).toMatchObject({
            label: { key: 'query' },
            value: { type: 'text', text: 'notes' },
        });

        const failed = detail({
            name: 'mcp__docs__lookup',
            status: 'failed',
            arguments: { title: 'Missing' },
            result: { error: 'not found' },
            review: { outcome: 'denied', reason: 'outside workspace', risk: 'high', userAuthorization: 'low' },
            elevated: false,
        });
        expect(failed.kind).toBe('tool_call');
        expect(failed.toolName).toBe('docs · lookup');
        expect(section(failed.sections, 'error')).toEqual({ type: 'error', message: 'not found' });
        expect(section(failed.sections, 'review')).toEqual({
            type: 'review',
            review: { outcome: 'denied', reason: 'outside workspace', risk: 'high', userAuthorization: 'low' },
            elevated: false,
        });
    });

    it('classifies values, labels, result bodies and errors', () => {
        expect(toolDetailValue('https://example.com')).toEqual({ type: 'link', text: 'https://example.com' });
        expect(toolDetailValue('/demo/a.ts')).toEqual({ type: 'mono', text: '/demo/a.ts' });
        expect(toolDetailValue('a\nb')).toEqual({ type: 'block', text: 'a\nb' });
        expect(toolDetailValue({ b: 1, a: 2 })).toEqual({
            type: 'fields',
            fields: [
                { label: { text: 'A' }, value: { type: 'scalar', text: '2' } },
                { label: { text: 'B' }, value: { type: 'scalar', text: '1' } },
            ],
        });
        expect(toolDetailValue({ a: { b: { c: 1 } } })).toMatchObject({ type: 'fields' });
        expect(toolDetailFieldLabel('cmd')).toEqual({ key: 'command' });
        expect(toolDetailFieldLabel('file_path')).toEqual({ key: 'file' });
        expect(toolDetailFieldLabel('cwd')).toEqual({ key: 'workingDirectory' });
        expect(toolDetailFieldLabel('unknown_key')).toEqual({ text: 'Unknown key' });

        expect(toolDetailResultBody('{"output":"ok"}')).toEqual({
            type: 'fields',
            fields: [{ label: { text: 'Output' }, value: { type: 'text', text: 'ok' } }],
        });
        expect(toolDetailResultBody([{ type: 'text', text: 'one' }, { type: 'text', text: 'two' }]))
            .toEqual({ type: 'text', text: 'one\n\ntwo' });
        expect(toolDetailResultBody({ stdout: 'out', stderr: 'err' })).toEqual({
            type: 'fields',
            fields: [
                { label: { text: 'Stderr' }, value: { type: 'text', text: 'err' } },
                { label: { text: 'Stdout' }, value: { type: 'text', text: 'out' } },
            ],
        });
        expect(toolDetailOutputText({ output: 'ok' })).toBe('ok');
        expect(toolDetailErrorText({ error: { message: 'boom' } })).toBe('boom');
        expect(humanizeToolDetailName('mcp__linear__create_issue')).toBe('linear · create issue');
    });

    it('builds ToolFullPresentation titles and outcomes', () => {
        expect(happyHarnessToolFullTitle({ name: 'Bash', input: { command: ['bash', '-lc', 'npm test'] } }, translate))
            .toBe('npm test');
        expect(happyHarnessToolFullTitle({ name: 'write_stdin', input: { session_id: 7 } }, translate))
            .toBe('Waiting for shell output (7)');
        expect(happyHarnessToolFullTitle({ name: 'exec_command', input: {}, title: 'Run tests' }, translate))
            .toBe('Run tests');
        expect(happyHarnessToolFullTitle({ name: 'Read', input: { file_path: '/demo/src/a.ts' } }, translate, '/demo'))
            .toBe('src/a.ts');
        expect(happyHarnessToolFullTitle({ name: 'mcp__linear__create_issue', input: {} }, translate))
            .toBe('MCP: Linear Create issue');
        expect(happyHarnessToolFullTitle({ name: 'mystery_tool', input: {} }, translate))
            .toBe('Mystery tool');

        expect(happyHarnessToolFullOutcome('failed', 'error')).toEqual({ type: 'error', message: 'failed' });
        expect(happyHarnessToolFullOutcome({ stdout: 'ok' }, 'completed')).toEqual({ type: 'output', text: 'Stdout: ok' });
        expect(happyHarnessToolFullOutcome(undefined, 'running')).toBeNull();
    });
});
