import { describe, expect, it } from 'vitest';

import {
    authorizeHappyToolCall,
    HappyToolSessionAllowlist,
    happyToolAccess,
    happyToolPermissionKey,
} from './toolPolicy';

describe('authorizeHappyToolCall', () => {
    it('classifies read, write, and shell tools', () => {
        expect(happyToolAccess('read_file')).toBe('read');
        expect(happyToolAccess('edit_file')).toBe('write');
        expect(happyToolAccess('bash')).toBe('shell');
        expect(happyToolAccess('Read')).toBe('read');
        expect(happyToolAccess('Glob')).toBe('read');
        expect(happyToolAccess('Grep')).toBe('read');
        expect(happyToolAccess('Edit')).toBe('write');
        expect(happyToolAccess('Write')).toBe('write');
        expect(happyToolAccess('Bash')).toBe('shell');
        expect(happyToolAccess('exec_command')).toBe('shell');
        expect(happyToolAccess('apply_patch')).toBe('write');
        expect(happyToolAccess('view_image')).toBe('read');
        expect(happyToolAccess('TaskOutput')).toBe('read');
        expect(happyToolAccess('bash_output')).toBe('read');
        expect(happyToolAccess('TaskStop')).toBe('shell');
        expect(happyToolAccess('BashInput')).toBe('shell');
        expect(happyToolAccess('bash_input')).toBe('shell');
        expect(happyToolAccess('kill_bash')).toBe('shell');
        expect(happyToolAccess('write_stdin')).toBe('shell');
        expect(happyToolAccess('kill_session')).toBe('shell');
        expect(happyToolAccess('unknown_tool')).toBe('shell');
        expect(happyToolAccess('memory_context')).toBe('read');
        expect(happyToolAccess('memory_search')).toBe('read');
        expect(happyToolAccess('memory_remember')).toBe('write');
        expect(happyToolAccess('memory_retract')).toBe('write');
        expect(happyToolAccess('web_search')).toBe('read');
        expect(happyToolAccess('web_fetch')).toBe('read');
        expect(happyToolAccess('load_skill')).toBe('read');
        expect(happyToolAccess('read_skill')).toBe('read');
        expect(happyToolAccess('present_files')).toBe('read');
        expect(happyToolAccess('show_page')).toBe('read');
        expect(happyToolAccess('gen_ui')).toBe('read');
        expect(happyToolAccess('get_goal')).toBe('read');
        expect(happyToolAccess('set_goal')).toBe('read');
        expect(happyToolAccess('complete_goal')).toBe('read');
        expect(happyToolAccess('clear_goal')).toBe('read');
        expect(happyToolAccess('TodoWrite')).toBe('read');
        expect(happyToolAccess('read_file')).toBe('read');
        expect(happyToolAccess('list_dir')).toBe('read');
        expect(happyToolAccess('grep')).toBe('read');
        expect(happyToolAccess('get_command_or_subagent_output')).toBe('read');
        expect(happyToolAccess('todo_write')).toBe('read');
        expect(happyToolAccess('search_replace')).toBe('write');
        expect(happyToolAccess('write')).toBe('write');
        expect(happyToolAccess('run_terminal_command')).toBe('shell');
        expect(happyToolPermissionKey('run_terminal_command', { command: 'echo grok' })).toBe('run_terminal_command(echo grok)');
        expect(happyToolAccess('create_artifact')).toBe('write');
        expect(happyToolAccess('mcp__echo__echo')).toBe('shell');
    });

    it('keeps memory reads available in read_only and gates memory writes like other writes', async () => {
        let asked = 0;
        const ask = async () => {
            asked += 1;
            return { decision: 'approved' as const };
        };
        expect(await authorizeHappyToolCall('read_only', 'c1', 'memory_context', {}, ask)).toBeUndefined();
        expect(await authorizeHappyToolCall('read_only', 'c2', 'memory_search', {}, ask)).toBeUndefined();
        expect(await authorizeHappyToolCall('read_only', 'c3', 'memory_remember', {}, ask)).toMatchObject({
            type: 'answer',
            isError: true,
        });
        expect(await authorizeHappyToolCall('read_only', 'c4', 'memory_retract', {}, ask)).toMatchObject({
            type: 'answer',
            isError: true,
        });
        expect(asked).toBe(0);

        expect(await authorizeHappyToolCall('workspace_write', 'c5', 'memory_remember', {}, ask)).toBeUndefined();
        expect(asked).toBe(0);
        expect(await authorizeHappyToolCall('auto', 'c6', 'memory_remember', {}, ask)).toEqual({
            type: 'run',
            permissionMode: 'full_access',
        });
        expect(asked).toBe(1);
        const denied = await authorizeHappyToolCall('auto', 'c7', 'memory_retract', {}, async () => ({
            decision: 'denied',
        }));
        expect(denied).toMatchObject({ type: 'answer', isError: true });
    });

    it('runs read tools without asking and everything in full access', async () => {
        const ask = async () => ({ decision: 'denied' as const });
        expect(await authorizeHappyToolCall('read_only', 'c1', 'read_file', {}, ask)).toBeUndefined();
        expect(await authorizeHappyToolCall('full_access', 'c2', 'bash', {}, ask)).toBeUndefined();
    });

    it('refuses mutating and shell tools in read_only mode', async () => {
        let asked = false;
        const ask = async () => {
            asked = true;
            return { decision: 'approved' as const };
        };
        for (const tool of ['write_file', 'edit_file', 'bash']) {
            const decision = await authorizeHappyToolCall('read_only', 'c1', tool, {}, ask);
            expect(decision).toMatchObject({ type: 'answer', isError: true });
        }
        expect(asked).toBe(false);
    });

    it('accepts workspace writes but asks for shell in workspace_write mode', async () => {
        let asked = false;
        const ask = async () => {
            asked = true;
            return { decision: 'approved' as const };
        };
        expect(await authorizeHappyToolCall('workspace_write', 'c1', 'edit_file', {}, ask)).toBeUndefined();
        expect(asked).toBe(false);
        await authorizeHappyToolCall('workspace_write', 'c2', 'bash', { command: 'ls' }, ask);
        expect(asked).toBe(true);
    });

    it('asks in auto mode and runs an approved call with full access', async () => {
        const decision = await authorizeHappyToolCall('auto', 'c1', 'write_file', { path: 'x' }, async () => ({
            decision: 'approved',
        }));
        expect(decision).toEqual({ type: 'run', permissionMode: 'full_access' });
    });

    it('turns denials and cancelled requests into error answers', async () => {
        const denied = await authorizeHappyToolCall('auto', 'c1', 'bash', {}, async () => ({
            decision: 'denied',
        }));
        expect(denied).toMatchObject({ type: 'answer', isError: true });
        const cancelled = await authorizeHappyToolCall('auto', 'c2', 'bash', {}, async () => {
            throw new Error('cancelled');
        });
        expect(cancelled).toMatchObject({ type: 'answer', isError: true });
    });

    it('remembers approved_for_session grants and skips asking for the same call', async () => {
        const allowlist = new HappyToolSessionAllowlist();
        let asks = 0;
        const ask = async () => {
            asks += 1;
            return { decision: 'approved_for_session' as const };
        };
        const decision = await authorizeHappyToolCall(
            'auto', 'c1', 'bash', { command: 'npm test' }, ask, allowlist,
        );
        expect(decision).toEqual({ type: 'run', permissionMode: 'full_access' });
        expect(asks).toBe(1);
        expect(await authorizeHappyToolCall(
            'auto', 'c2', 'bash', { command: 'npm test' }, ask, allowlist,
        )).toEqual({ type: 'run', permissionMode: 'full_access' });
        expect(asks).toBe(1);
    });

    it('does not remember one-time approvals or widen shell grants to other commands', async () => {
        const allowlist = new HappyToolSessionAllowlist();
        let asks = 0;
        const once = async () => {
            asks += 1;
            return { decision: 'approved' as const };
        };
        await authorizeHappyToolCall('auto', 'c1', 'bash', { command: 'npm test' }, once, allowlist);
        expect(allowlist.allows('bash', { command: 'npm test' })).toBe(false);
        await authorizeHappyToolCall('auto', 'c2', 'bash', { command: 'npm test' }, once, allowlist);
        expect(asks).toBe(2);

        const sessionAsk = async () => {
            asks += 1;
            return { decision: 'approved_for_session' as const };
        };
        await authorizeHappyToolCall('auto', 'c3', 'bash', { command: 'npm test' }, sessionAsk, allowlist);
        expect(allowlist.allows('bash', { command: 'npm test' })).toBe(true);
        expect(allowlist.allows('bash', { command: 'rm -rf /' })).toBe(false);
        const other = await authorizeHappyToolCall(
            'auto', 'c4', 'bash', { command: 'rm -rf /' }, async () => ({ decision: 'denied' }), allowlist,
        );
        expect(other).toMatchObject({ type: 'answer', isError: true });
    });

    it('keeps read_only restrictive and grants non-shell tools by tool name', async () => {
        const allowlist = new HappyToolSessionAllowlist();
        allowlist.grant('write_file', { path: 'a.txt', content: 'x' });
        expect(allowlist.allows('write_file', { path: 'b.txt', content: 'y' })).toBe(true);
        expect(happyToolPermissionKey('bash', { command: 'ls' })).toBe('bash(ls)');
        expect(happyToolPermissionKey('Bash', { command: 'ls' })).toBe('Bash(ls)');
        expect(happyToolPermissionKey('exec_command', { cmd: 'ls' })).toBe('exec_command(ls)');
        expect(happyToolPermissionKey('write_file', { path: 'a.txt' })).toBe('write_file');
        expect(happyToolPermissionKey('Write', { file_path: 'a.txt' })).toBe('Write');

        let asked = false;
        const decision = await authorizeHappyToolCall(
            'read_only', 'c1', 'write_file', { path: 'b.txt' },
            async () => {
                asked = true;
                return { decision: 'approved' };
            },
            allowlist,
        );
        expect(decision).toMatchObject({ type: 'answer', isError: true });
        expect(asked).toBe(false);

        const allowed = await authorizeHappyToolCall(
            'auto', 'c2', 'write_file', { path: 'b.txt' },
            async () => {
                asked = true;
                return { decision: 'approved' };
            },
            allowlist,
        );
        expect(allowed).toEqual({ type: 'run', permissionMode: 'full_access' });
        expect(asked).toBe(false);
    });
});
