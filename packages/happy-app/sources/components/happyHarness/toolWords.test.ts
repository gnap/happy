import { describe, expect, it } from 'vitest';
import { en } from '@/text/translations/en';
import {
    buildHappyHarnessToolWords,
    happyHarnessToolWordsSpoken,
    terminalInputSummary,
    type HappyHarnessToolTranslator,
} from './toolWords';

const translate: HappyHarnessToolTranslator = (key, params) => {
    let value: any = en;
    for (const part of key.split('.')) value = value?.[part];
    if (typeof value === 'function') return value(params ?? {});
    return typeof value === 'string' ? value : key;
};

function tool(
    name: string,
    input: Record<string, unknown> = {},
    options: {
        status?: 'running' | 'completed' | 'failed';
        presentation?: any;
        result?: unknown;
    } = {},
) {
    const status = options.status ?? 'completed';
    return {
        tool: {
            name,
            state: status === 'failed' ? 'error' as const : status,
            input,
            result: options.result,
            description: null,
        },
        presentation: options.presentation,
    };
}

function words(
    name: string,
    input: Record<string, unknown> = {},
    options: Parameters<typeof tool>[2] = {},
) {
    const { tool: call, presentation } = tool(name, input, options);
    return buildHappyHarnessToolWords({ tool: call, presentation }, translate);
}

function said(name: string, input: Record<string, unknown> = {}, options: Parameters<typeof tool>[2] = {}) {
    const value = words(name, input, options);
    return `${value.verb} ${value.subject}`.trim();
}

describe('Happy Harness ToolWords', () => {
    it('uses built-in descriptions as the whole label across tool kinds and states', () => {
        for (const name of [
            'exec_command', 'python', 'apply_patch', 'write_stdin', 'kill_session', 'update_artifact',
            'update_document', 'create_task', 'create_bot',
        ]) {
            for (const status of ['running', 'completed', 'failed'] as const) {
                const value = words(name, { description: '  Check\n account\t tests  ' }, { status });
                expect(value.subject, name).toBe('Check account tests');
                expect(value.verb, name).toBe('');
                expect(value.mono, name).toBe(false);
            }
        }
    });

    it('reads mapped summary fields and rejects arbitrary unknown descriptions', () => {
        expect(words('send_agent_message', { explanation: 'Share findings' }).subject).toBe('Share findings');
        expect(words('create_artifact', { title: 'Usage report' }).subject).toBe('Usage report');
        expect(words('create_task', { name: 'Investigate startup' }).subject).toBe('Investigate startup');
        expect(words('read_vault_file', { path: 'notes/plan.md' }).subject).toBe('notes/plan.md');
        expect(words('web_search', { query: 'Swift actors' }).subject).toBe('Swift actors');
        expect(words('web_fetch', { url: 'https://example.com' }).subject).toBe('https://example.com');
        expect(words('create_todo', { text: 'Review the report' }).subject).toBe('Review the report');
        expect(words('update_artifact', { description: 'Refresh the chart', title: 'Old title' }).subject)
            .toBe('Refresh the chart');
        expect(words('lookup_secret', { name: 'PRIVATE_KEY', title: 'Not a label' }).subject)
            .toBe('Lookup secret');
        expect(words('python').subject).toBe('Python');
        expect(words('python', { description: 42 }).subject).toBe('Python');
    });

    it('limits summaries to 120 Unicode scalars and keeps MCP identity', () => {
        const long = words('python', { description: 'é'.repeat(100) }).subject;
        expect(Array.from(long)).toHaveLength(120);
        const name = 'mcp__docs__exec__command_0123456789abcdef';
        const mcp = words(name, { description: 'Semantic input', title: 'Also input' });
        expect(mcp.subject).toBe('docs · exec__command_0123456789abcdef');
        const rich = words(name, { description: 'Semantic input' }, {
            presentation: { type: 'exec_command', command: 'native operation' },
        });
        expect(rich.subject).toBe(mcp.subject);
    });

    it('keeps plan progress and explanation together', () => {
        const value = words('update_plan', {
            explanation: 'Investigate startup',
            plan: [
                { step: 'Read', status: 'completed' },
                { step: 'Fix', status: 'in_progress' },
            ],
        });
        expect(value.verb).toBe('');
        expect(value.subject).toContain('Investigate startup');
        expect(value.subject).toContain('plan · 1 of 2 done');
    });

    it('keeps a decoded rich command summary and its detail glyph', () => {
        const value = words('exec_command', { description: 'Run account tests', cmd: 'swift test' }, {
            presentation: { type: 'exec_command', command: 'swift test', output: 'Passed' },
        });
        expect(value.subject).toBe('Run account tests');
        expect(value.verb).toBe('');
        expect(value.glyph).toEqual({ family: 'octicons', name: 'code' });
    });

    it('keeps rich diff counts, media and terminal bodies', () => {
        const patch = {
            type: 'file_diff',
            files: [
                { path: 'a.swift', kind: 'update', added: 3, deleted: 1 },
                { path: 'b.swift', kind: 'add', added: 2 },
            ],
        };
        const diff = words('apply_patch', { description: 'Update both account tests' }, { presentation: patch });
        expect(diff.subject).toBe('Update both account tests');
        expect(diff.added).toBe(5);
        expect(diff.deleted).toBe(1);
        expect(diff.glyph).toEqual({ family: 'ionicons', name: 'document-outline' });

        const terminal = words('write_stdin', { description: 'Inspect account results' }, {
            presentation: { type: 'background_terminal_interaction', command: 'python', input: 'print(2)\n', output: '2' },
        });
        expect(terminal.subject).toBe('Inspect account results');
        expect(terminal.glyph).toEqual({ family: 'ionicons', name: 'terminal-outline' });
        expect(terminal.mono).toBe(false);

        const media = words('codex_imagegen', { description: 'Inspect account results' }, {
            presentation: { type: 'media', items: [{ kind: 'image', name: 'chart.png', mimeType: 'image/png' }] },
        });
        expect(media.subject).toBe('Inspect account results');
        expect(media.glyph).toEqual({ family: 'ionicons', name: 'image-outline' });
    });

    it('uses present-tense verbs and rich file/exploration words', () => {
        expect(said('read_file', {}, {
            status: 'running',
            presentation: {
                type: 'exploration',
                operations: [{ kind: 'read', name: 'a.ts' }, { kind: 'read', name: 'b.ts' }, { kind: 'read', name: 'a.ts' }],
            },
        })).toBe('Exploring a.ts, b.ts');
        expect(said('read_file', {}, {
            presentation: {
                type: 'exploration',
                operations: [{ kind: 'read', name: 'a.ts' }, { kind: 'read', name: 'b.ts' }],
            },
        })).toBe('Explored a.ts, b.ts');
        expect(said('read_file', {}, { status: 'running' })).toBe('Reading a file');
        expect(said('write_file')).toBe('Wrote a file');
        expect(said('web_search', {}, {
            status: 'running',
            presentation: { type: 'search', query: 'cats', target: 'web' },
        })).toBe('Searching cats');
        expect(said('do_something')).toBe('Used Do something');
        expect(said('do_something', {}, { status: 'running' })).toBe('Tool Do something');
    });

    it('says each exploration operation', () => {
        expect(said('exploration', {}, {
            presentation: {
                type: 'exploration',
                operations: [
                    { kind: 'list', target: 'src' },
                    { kind: 'read', name: 'a.ts' },
                    { kind: 'search', query: 'greet', path: 'src' },
                    { kind: 'search', command: 'rg todo' },
                ],
            },
        })).toBe('Explored List src · Read a.ts · Search greet in src · Search rg todo');
    });

    it('names a file edit by its file and counts', () => {
        const edit = words('apply_patch', {}, {
            presentation: {
                type: 'file_diff',
                files: [
                    { path: 'src/app/main.ts', kind: 'update', added: 1500, deleted: 1 },
                    { path: 'b.ts', kind: 'update', added: 2, deleted: 0 },
                ],
            },
        });
        expect(edit.verb).toBe('Edit');
        expect(edit.subject).toBe('main.ts');
        expect(edit.added).toBe(1502);
        expect(edit.deleted).toBe(1);
        expect(edit.glyph).toEqual({ family: 'ionicons', name: 'document-outline' });

        const added = words('apply_patch', {}, {
            presentation: { type: 'file_diff', files: [{ path: 'notes\\n.md', kind: 'add', added: 3 }] },
        });
        expect(`${added.verb} ${added.subject}`).toBe('Added n.md');
        expect(added.deleted).toBeUndefined();
        expect(said('apply_patch', {}, {
            presentation: { type: 'file_diff', files: [{ path: 'old.ts', kind: 'delete' }] },
        })).toBe('Deleted old.ts');
    });

    it('names artifacts, subagents and media by what they did', () => {
        const artifact = { type: 'artifact', artifactId: 'x', artifactType: 'markdown', title: 'Q3', version: 1 };
        expect(said('create_artifact', {}, { presentation: artifact })).toBe('Created artifact');
        expect(said('create_artifact', {}, { presentation: { ...artifact, shows: 'latest' } })).toBe('Created Q3');
        expect(said('update_artifact', {}, {
            status: 'running',
            presentation: { ...artifact, shows: undefined, version: 2 },
        })).toBe('Updating artifact');
        expect(said('edit_artifact_files', {}, { presentation: { ...artifact, version: 2 } })).toBe('Opened artifact');
        expect(said('create_artifact', {}, { status: 'failed', presentation: artifact })).toBe('Failed artifact');
        expect(said('spawn_agent', {}, { presentation: { type: 'agent_spawn', model: null } }))
            .toBe('Spawned sub-agent');
        expect(said('spawn_agent', {}, {
            status: 'running',
            presentation: { type: 'agent_spawn', model: { name: 'Opus', modelId: 'opus', providerId: 'happy' } },
        })).toBe('Spawning Opus sub-agent');
        expect(said('wait_agent')).toBe('Waited for subagents');
        expect(said('show_media', {}, {
            presentation: {
                type: 'media',
                items: [
                    { kind: 'image', name: 'a.png' },
                    { kind: 'image', name: 'b.png' },
                ],
            },
        })).toBe('Images a.png, b.png');
        expect(said('show_media', {}, {
            presentation: {
                type: 'media',
                items: [
                    { kind: 'image', name: 'a.png' },
                    { kind: 'video', name: 'c.mp4' },
                ],
            },
        })).toBe('Files a.png, c.mp4');
        expect(said('view_image', {}, {
            presentation: { type: 'media', items: [{ kind: 'image', name: 'shot.png' }] },
        })).toBe('Read shot.png');
        expect(words('show_media', {}, {
            presentation: { type: 'media', items: [{ kind: 'video', name: 'c.mp4' }] },
        }).glyph).toEqual({ family: 'ionicons', name: 'film-outline' });
    });

    it('humanizes MCP, compaction and camel-case names', () => {
        expect(words('mcp__github__create_issue').subject).toBe('github · create_issue');
        expect(said('mcp__github__create_issue')).toBe('Used github · create_issue');
        expect(words('compact').subject).toBe('Context compaction');
        expect(words('readFile_Now').subject).toBe('Read File Now');
    });

    it('echoes terminal input as a terminal would', () => {
        expect(said('write_stdin', {}, {
            presentation: { type: 'background_terminal_interaction', command: 'npm run dev', input: '\u0003' },
        })).toBe('Typed ^C');
        expect(said('write_stdin', {}, {
            presentation: { type: 'background_terminal_interaction', command: 'npm run dev', input: '' },
        })).toBe('Typed npm run dev');
        expect(terminalInputSummary('one\r\ntwo\nthree\n')).toBe('one … +2 lines');
        expect(words('write_stdin', {}, {
            presentation: { type: 'background_terminal_interaction', command: '', input: 'x' },
        }).glyph).toEqual({ family: 'ionicons', name: 'terminal-outline' });
    });

    it('names a skill read from its arguments', () => {
        expect(said('load_skill', { name: 'release-notes' })).toBe('Read skill: release-notes');
        expect(said('load_skill', { name: 'release-notes' }, { status: 'running' }))
            .toBe('Reading skill: release-notes');
    });

    it('falls back to arguments for untyped file, shell and wait calls', () => {
        expect(said('read_file', { path: '/demo/src/first.ts' })).toBe('Read first.ts');
        expect(said('bash', { command: 'npm test' })).toBe('Bash npm test');
        expect(words('bash', { command: 'npm test' }).mono).toBe(true);
        expect(said('write_file', { path: '/demo/new.ts', content: 'a\nb' })).toBe('Wrote new.ts');
        expect(words('write_file', { path: '/demo/new.ts', content: 'a\nb' }).added).toBe(2);
        expect(said('wait', { seconds: 30 })).toBe('Waited for 30 seconds');
        expect(said('web_fetch', { url: 'https://example.com/docs' })).toBe('https://example.com/docs');
        expect(said('exec_command', { description: 'Run tests', cmd: 'npm test' })).toBe('Run tests');
    });

    it('marks a failed call with its glyph and speaks its row', () => {
        const failed = words('exec_command', {}, {
            status: 'failed',
            presentation: { type: 'exec_command', command: 'false', output: null },
        });
        expect(failed.glyph).toEqual({ family: 'octicons', name: 'alert' });
        const running = words('read_file', { path: 'a.ts' }, { status: 'running' });
        expect(happyHarnessToolWordsSpoken({ name: 'read_file', state: 'running' }, running, translate))
            .toBe('Read file is running, a.ts');
        const completed = words('read_file', { path: 'a.ts' });
        expect(happyHarnessToolWordsSpoken({ name: 'read_file', state: 'completed' }, completed, translate))
            .toBe('Read a.ts');
    });

    it('offers the workspace file a row can open, excluding artifact files', () => {
        expect(words('read_file', { path: '/demo/a.ts' }).openableFilePath).toBe('/demo/a.ts');
        expect(words('write_artifact_file', { path: 'index.html' }).openableFilePath).toBeUndefined();
    });
});
