import { describe, expect, it } from 'vitest';
import {
    formatToolActivityCount,
    toolActivityMono,
    toolActivityStats,
    toolActivityStillGlyph,
    toolActivityVerbKey,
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
        expect(toolActivityVerbKey('Grep', 'completed')).toBe('tools.activity.explored');
        expect(toolActivityVerbKey('create_agent', 'running')).toBe('tools.activity.spawning');
        expect(toolActivityVerbKey('create_agent', 'error')).toBe('tools.activity.failedToSpawn');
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

    it('draws a clock instead of a spinner for scheduled waits', () => {
        expect(toolActivityStillGlyph('wait')).toBe('clock');
        expect(toolActivityStillGlyph('wait_until')).toBe('clock');
        expect(toolActivityStillGlyph('wait_agent')).toBeUndefined();
        expect(toolActivityStillGlyph('Bash')).toBeUndefined();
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
        expect(toolActivityStats(tool('apply_patch', {
            patch: '*** Begin Patch\n*** Update File: x\n@@\n-old\n+new\n+more\n*** End Patch',
        }))).toEqual({ added: 2, deleted: 1 });
    });

    it('maps section kind names onto localized verb keys', () => {
        expect(toolSectionVerbKey('Bash')).toBe('tools.activity.bash');
        expect(toolSectionVerbKey('Read')).toBe('tools.activity.read');
        expect(toolSectionVerbKey('Edit')).toBe('tools.activity.edit');
        expect(toolSectionVerbKey('Explore')).toBe('tools.activity.explore');
        expect(toolSectionVerbKey('Create agent')).toBeNull();
    });

    it('formats count magnitudes like the activity row', () => {
        expect(formatToolActivityCount(42)).toBe('42');
        expect(formatToolActivityCount(1_200)).toBe('1.2k');
        expect(formatToolActivityCount(12_000)).toBe('12k');
    });
});
