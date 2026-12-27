import { describe, expect, it } from 'vitest';
import {
    formatToolActivityCount,
    humanizeToolActivityName,
    toolActivityLivePhase,
    toolActivityMissingFileSubject,
    toolActivityMono,
    toolActivityOpenableFilePath,
    toolActivityStats,
    toolActivityStillGlyph,
    toolActivitySummarySubject,
    toolActivityTerminalCommand,
    toolActivityTerminalInputSummary,
    toolActivityTrailingParenthesis,
    toolActivityVerbKey,
    toolActivityWaitSubject,
    toolSectionVerbKey,
} from './toolActivity';

function tool(name: string, input: Record<string, unknown>, state: 'running' | 'completed' | 'error' = 'completed') {
    return {
        name,
        state,
        input,
        createdAt: 1,
        startedAt: 1,
        completedAt: state === 'running' ? null : 2,
        description: null,
    } as any;
}

describe('toolActivity', () => {
    it('names verb keys from the tool and its state', () => {
        expect(toolActivityVerbKey('Bash', 'completed')).toBe('tools.activity.bash');
        expect(toolActivityVerbKey('Read', 'running')).toBe('tools.activity.reading');
        expect(toolActivityVerbKey('Read', 'completed')).toBe('tools.activity.read');
        expect(toolActivityVerbKey('Edit', 'running')).toBe('tools.activity.editing');
        expect(toolActivityVerbKey('Edit', 'completed')).toBe('tools.activity.edited');
        expect(toolActivityVerbKey('Write', 'running')).toBe('tools.activity.writing');
        expect(toolActivityVerbKey('Write', 'completed')).toBe('tools.activity.wrote');
        expect(toolActivityVerbKey('write_file', 'completed')).toBe('tools.activity.wrote');
        expect(toolActivityVerbKey('Grep', 'completed')).toBe('tools.activity.explored');
        expect(toolActivityVerbKey('create_artifact', 'running')).toBe('tools.activity.creating');
        expect(toolActivityVerbKey('create_artifact', 'completed')).toBe('tools.activity.created');
        expect(toolActivityVerbKey('edit_artifact_files', 'running')).toBe('tools.activity.opening');
        expect(toolActivityVerbKey('edit_artifact_files', 'completed')).toBe('tools.activity.opened');
        expect(toolActivityVerbKey('update_artifact', 'running')).toBe('tools.activity.updating');
        expect(toolActivityVerbKey('update_artifact', 'completed')).toBe('tools.activity.updated');
        expect(toolActivityVerbKey('show_page', 'running')).toBe('tools.activity.showing');
        expect(toolActivityVerbKey('show_page', 'completed')).toBe('tools.activity.showed');
        expect(toolActivityVerbKey('create_agent', 'running')).toBe('tools.activity.spawning');
        expect(toolActivityVerbKey('create_agent', 'error')).toBe('tools.activity.failedToSpawn');
        expect(toolActivityVerbKey('Task', 'running')).toBe('tools.activity.spawning');
        expect(toolActivityVerbKey('Task', 'completed')).toBe('tools.activity.spawned');
        expect(toolActivityVerbKey('Agent', 'error')).toBe('tools.activity.failedToSpawn');
        expect(toolActivityVerbKey('Task', 'error', { stopped: true }))
            .toBe('tools.activity.stoppedSpawning');
        // Happy Harness task/bot creation tools are not subagent spawns; they humanize instead.
        expect(toolActivityVerbKey('create_task', 'completed')).toBe('tools.activity.used');
        expect(toolActivityVerbKey('create_bot', 'completed')).toBe('tools.activity.used');
        expect(toolActivityVerbKey('mystery', 'completed')).toBe('tools.activity.used');
        // Stops describe what happened instead of claiming the tool's action.
        expect(toolActivityVerbKey('Read', 'error', { stopped: true })).toBe('tools.activity.stopped');
        expect(toolActivityVerbKey('create_agent', 'error', { stopped: true }))
            .toBe('tools.activity.stoppedSpawning');
        // Terminal input is typing, not a file edit; waits use their own lifecycle words.
        expect(toolActivityVerbKey('write_stdin', 'running')).toBe('tools.activity.typing');
        expect(toolActivityVerbKey('write_stdin', 'completed')).toBe('tools.activity.typed');
        expect(toolActivityVerbKey('wait', 'running')).toBe('tools.activity.waiting');
        expect(toolActivityVerbKey('wait_until', 'completed')).toBe('tools.activity.waited');
        expect(toolActivityVerbKey('wait_agent', 'running')).toBe('tools.activity.waiting');
        // Web searches and fetches say what they did instead of Explore/Read.
        expect(toolActivityVerbKey('WebSearch', 'running')).toBe('tools.activity.searching');
        expect(toolActivityVerbKey('WebSearch', 'completed')).toBe('tools.activity.searched');
        expect(toolActivityVerbKey('web_fetch', 'running')).toBe('tools.activity.fetching');
        expect(toolActivityVerbKey('WebFetch', 'completed')).toBe('tools.activity.fetched');
    });

    it('uses a plain file subject for file tools whose arguments name no path', () => {
        expect(toolActivityMissingFileSubject(tool('Write', {}))).toBe(true);
        expect(toolActivityMissingFileSubject(tool('Write', { file_path: '/demo/new.ts' }))).toBe(false);
        expect(toolActivityMissingFileSubject(tool('Edit', {}))).toBe(true);
        expect(toolActivityMissingFileSubject(tool('Edit', { path: '  ' }))).toBe(true);
        expect(toolActivityMissingFileSubject(tool('Edit', { filePath: '/demo/a.ts' }))).toBe(false);
        expect(toolActivityMissingFileSubject(tool('read', { locations: [{ path: '/demo/a.ts' }] }))).toBe(false);
        expect(toolActivityMissingFileSubject(tool('read', { locations: [] }))).toBe(true);
        expect(toolActivityMissingFileSubject(tool('Bash', {}))).toBe(false);
    });

    it('finds the workspace file a row can open, excluding artifact files', () => {
        expect(toolActivityOpenableFilePath(tool('Write', { file_path: '/demo/new.ts' }))).toBe('/demo/new.ts');
        expect(toolActivityOpenableFilePath(tool('Edit', { filePath: ' src/a.ts ' }))).toBe('src/a.ts');
        expect(toolActivityOpenableFilePath(tool('Read', { path: '/demo/a.ts' }))).toBe('/demo/a.ts');
        expect(toolActivityOpenableFilePath(tool('NotebookEdit', { notebook_path: '/demo/a.ipynb' }))).toBe('/demo/a.ipynb');
        expect(toolActivityOpenableFilePath(tool('write_artifact_file', { path: 'index.html' }))).toBeNull();
        expect(toolActivityOpenableFilePath(tool('update_artifact', { path: 'index.html' }))).toBeNull();
        expect(toolActivityOpenableFilePath(tool('Bash', { command: 'ls' }))).toBeNull();
        expect(toolActivityOpenableFilePath(tool('Read', { locations: [{ path: '/demo/a.ts' }] }))).toBeNull();
        expect(toolActivityOpenableFilePath(tool('Edit', { file_path: '   ' }))).toBeNull();
    });

    it('ranks question, wait, and ordinary running tools for the live line', () => {
        expect(toolActivityLivePhase([{ name: 'Bash' }])).toBe('tools');
        expect(toolActivityLivePhase([{ name: 'Bash' }, { name: 'wait' }])).toBe('wait');
        expect(toolActivityLivePhase([{ name: 'wait_until' }, { name: 'request_user_input' }])).toBe('question');
        expect(toolActivityLivePhase([{ name: 'Bash', state: 'completed' }])).toBeNull();
        expect(toolActivityLivePhase([])).toBeNull();
    });

    it('draws a clock instead of a spinner for scheduled waits', () => {
        expect(toolActivityStillGlyph('wait')).toBe('clock');
        expect(toolActivityStillGlyph('wait_until')).toBe('clock');
        expect(toolActivityStillGlyph('wait_agent')).toBeUndefined();
        expect(toolActivityStillGlyph('Bash')).toBeUndefined();
    });

    it('names what a scheduled wait is waiting for from its arguments', () => {
        expect(toolActivityWaitSubject({ name: 'wait', input: { seconds: 30 } }))
            .toBe('for 30 seconds');
        expect(toolActivityWaitSubject({ name: 'wait', input: { hours: 1, minutes: 2 } }))
            .toBe('for 1 hour 2 minutes');
        expect(toolActivityWaitSubject({ name: 'wait', input: { duration: '45s' } }))
            .toBe('for 45s');
        expect(toolActivityWaitSubject({ name: 'wait_until', input: { at: '2026-12-27T00:00:00Z' } }))
            .toBe('until 2026-12-27T00:00:00Z');
        expect(toolActivityWaitSubject({ name: 'wait', input: {} })).toBeNull();
        expect(toolActivityWaitSubject({ name: 'Bash', input: { seconds: 30 } })).toBeNull();
    });

    it('reads the command a terminal tool ran for its detail header', () => {
        expect(toolActivityTerminalCommand({ name: 'Bash', input: { command: ['bash', '-lc', 'npm test'], description: 'Run tests' } }))
            .toBe('npm test');
        expect(toolActivityTerminalCommand({ name: 'Bash', input: { command: 'ls -la' } })).toBe('ls -la');
        expect(toolActivityTerminalCommand({ name: 'exec_command', input: { cmd: 'printf ok' } }))
            .toBe('printf ok');
        expect(toolActivityTerminalCommand({
            name: 'CodexBash',
            input: { parsed_cmd: [{ type: 'read', cmd: 'cat src/a.ts' }] },
        })).toBe('cat src/a.ts');
        expect(toolActivityTerminalCommand({
            name: 'execute',
            input: { toolCall: { title: 'rm a [cwd /w]' } },
        })).toBe('rm a');
        expect(toolActivityTerminalCommand({ name: 'Read', input: { file_path: '/a' } })).toBeNull();
    });

    it('summarizes terminal input on one line', () => {
        expect(toolActivityTerminalInputSummary({ name: 'write_stdin', input: { chars: 'y\n' } })).toBe('y');
        expect(toolActivityTerminalInputSummary({ name: 'BashInput', input: { input: 'first\nsecond\n\n' } }))
            .toBe('first … +1 lines');
        expect(toolActivityTerminalInputSummary({ name: 'write_stdin', input: { chars: '\u0003' } })).toBe('^C');
        expect(toolActivityTerminalInputSummary({ name: 'write_stdin', input: {} })).toBeNull();
        expect(toolActivityTerminalInputSummary({ name: 'Bash', input: { command: 'ls' } })).toBeNull();
    });

    it('reads the description parenthetical that closes an execute title', () => {
        expect(toolActivityTrailingParenthesis('rm a [cwd /w] (Remove it)')).toBe('Remove it');
        expect(toolActivityTrailingParenthesis('rm a (x (y)')).toBe('x (y');
        expect(toolActivityTrailingParenthesis('rm a [cwd /w] (Remove (old) file)')).toBeNull();
        expect(toolActivityTrailingParenthesis('rm a ()')).toBeNull();
        expect(toolActivityTrailingParenthesis('plain')).toBeNull();
    });

    it('reads mapped ToolSummary fields and ignores arbitrary unknown input labels', () => {
        expect(toolActivitySummarySubject('send_agent_message', { explanation: 'Share findings', title: 'Ignored' }))
            .toBe('Share findings');
        expect(toolActivitySummarySubject('exec_command', { description: '  Run\naccount tests  ' }))
            .toBe('Run account tests');
        expect(toolActivitySummarySubject('create_task', { description: '\n\t', name: ' Check\tstartup ' }))
            .toBe('Check startup');
        expect(toolActivitySummarySubject('move_vault_file', { path: ' ', toPath: 'notes/plan.md' }))
            .toBe('notes/plan.md');
        expect(toolActivitySummarySubject('move_vault_file', { path: 'notes/old.md', toPath: 'notes/new.md' }))
            .toBe('notes/old.md → notes/new.md');
        expect(toolActivitySummarySubject('copy_vault_file', { path: 'a.md', toPath: 'b.md' }))
            .toBe('a.md → b.md');
        expect(toolActivitySummarySubject('send_agent_message', { textShort: 'Short', explanation: 'Long' }))
            .toBe('Short');
        expect(toolActivitySummarySubject('create_vault_surface', { name: 'Docs' })).toBe('Docs');
        expect(toolActivitySummarySubject('read_agent_history', { query: 'auth flow' })).toBe('auth flow');
        expect(toolActivitySummarySubject('unknown_tool', { description: 'Semantic input', name: 'PRIVATE_KEY', title: 'Input title' }))
            .toBeNull();
        expect(toolActivitySummarySubject('mcp__docs__python_0123456789abcdef', { description: 'Semantic input', title: 'Input title' }))
            .toBeNull();
        expect(toolActivitySummarySubject('request_user_input', {
            questions: [{ question: ' \n ' }, { question: ' Which\nbranch? ' }],
        })).toBe('Which branch?');
        expect(toolActivitySummarySubject('request_user_input', {
            questions: [{ question: 'Which branch?' }, { question: 'Which file?' }],
        })).toBe('Which branch? · Which file?');
        const long = '👩‍💻'.repeat(60);
        expect(Array.from(toolActivitySummarySubject('read_agent_history', { query: long }) ?? '').length).toBeLessThanOrEqual(120);
        const tooLong = toolActivitySummarySubject('read_agent_history', { query: 'x'.repeat(150) }) ?? '';
        expect(Array.from(tooLong)).toHaveLength(120);
        expect(tooLong.endsWith('…')).toBe(true);
    });

    it('humanizes unknown tool names instead of showing snake_case', () => {
        expect(humanizeToolActivityName('send_agent_message')).toBe('Send agent message');
        expect(humanizeToolActivityName('listTasks')).toBe('List Tasks');
        expect(humanizeToolActivityName('spawn_agent')).toBe('Start subagent');
        expect(humanizeToolActivityName('mcp__github__list_issues')).toBe('github · list_issues');
    });

    it('uses mono for shell commands and terminal input only', () => {
        expect(toolActivityMono('Bash')).toBe(true);
        expect(toolActivityMono('exec_command')).toBe(true);
        expect(toolActivityMono('write_stdin')).toBe(true);
        expect(toolActivityMono('Read')).toBe(false);
        expect(toolActivityMono('Edit')).toBe(false);
    });

    it('counts lines changed by edit and multi-edit inputs', () => {
        expect(toolActivityStats(tool('Edit', {
            old_string: 'a\nb\nc',
            new_string: 'a\nB\nc',
        }))).toEqual({ added: 1, deleted: 1 });
        expect(toolActivityStats(tool('Edit', {
            old_string: 'a\nb',
            new_string: 'a\nb\nc',
        }))).toEqual({ added: 1 });
        expect(toolActivityStats(tool('MultiEdit', {
            edits: [
                { old_string: 'a', new_string: 'b' },
                { old_string: 'x\ny', new_string: 'x' },
            ],
        }))).toEqual({ added: 1, deleted: 2 });
    });

    it('counts write and patch additions', () => {
        expect(toolActivityStats(tool('Write', { content: 'one\ntwo\n' }))).toEqual({ added: 2 });
        expect(toolActivityStats(tool('CodexPatch', {
            changes: {
                '/a.ts': { modify: { old_content: 'old\nkeep', new_content: 'new\nkeep' } },
                '/b.ts': { add: { content: '# B\n' } },
                '/c.ts': { delete: { content: 'gone\n' } },
            },
        }))).toEqual({ added: 2, deleted: 2 });
        expect(toolActivityStats(tool('GeminiPatch', {
            changes: { '/a.ts': { add: { content: 'one\ntwo' } } },
        }))).toEqual({ added: 2 });
        expect(toolActivityStats(tool('apply_patch', {
            patch: '*** Begin Patch\n*** Update File: x\n@@\n-old\n+new\n+more\n*** End Patch',
        }))).toEqual({ added: 2, deleted: 1 });
    });

    it('maps section kind names onto localized verb keys', () => {
        expect(toolSectionVerbKey('Bash')).toBe('tools.activity.bash');
        expect(toolSectionVerbKey('Read')).toBe('tools.activity.read');
        expect(toolSectionVerbKey('Edit')).toBe('tools.activity.edit');
        expect(toolSectionVerbKey('Explore')).toBe('tools.activity.explore');
        expect(toolSectionVerbKey('Searched')).toBe('tools.activity.searched');
        expect(toolSectionVerbKey('Fetched')).toBe('tools.activity.fetched');
        expect(toolSectionVerbKey('Typed')).toBe('tools.activity.typed');
        expect(toolSectionVerbKey('Waited')).toBe('tools.activity.waited');
        expect(toolSectionVerbKey('Spawned')).toBe('tools.activity.spawned');
        expect(toolSectionVerbKey('Create agent')).toBeNull();
    });

    it('formats count magnitudes like the activity row', () => {
        expect(formatToolActivityCount(42)).toBe('42');
        expect(formatToolActivityCount(1_200)).toBe('1.2k');
        expect(formatToolActivityCount(12_000)).toBe('12k');
    });
});
