import { describe, expect, it } from 'vitest';
import { shellControlDetail } from './shellControl';

describe('shellControlDetail', () => {
    it('names shell input controls and carries what was typed', () => {
        expect(shellControlDetail({
            name: 'write_stdin',
            input: { session_id: 7, chars: 'y\n' },
        })).toEqual({ kind: 'sendingInput', target: '7', chars: 'y\n' });
        expect(shellControlDetail({
            name: 'write_stdin',
            input: { session_id: 7 },
        })).toEqual({ kind: 'waitingForOutput', target: '7' });
        expect(shellControlDetail({
            name: 'BashInput',
            input: { bash_id: 'shell-a', input: 'npm test\n' },
        })).toEqual({ kind: 'sendingInput', target: 'shell-a', chars: 'npm test\n' });
    });

    it('names stop and read controls with session or task targets', () => {
        expect(shellControlDetail({
            name: 'kill_session',
            input: { task_ids: ['1', '2'] },
        })).toEqual({ kind: 'stopping', target: '1, 2' });
        expect(shellControlDetail({
            name: 'BashOutput',
            input: { task_id: 9 },
        })).toEqual({ kind: 'reading', target: '9' });
        expect(shellControlDetail({
            name: 'get_command_or_subagent_output',
            input: {},
        })).toEqual({ kind: 'reading', target: '' });
    });

    it('leaves ordinary tools alone', () => {
        expect(shellControlDetail({ name: 'Bash', input: { command: 'ls' } })).toBeNull();
        expect(shellControlDetail({ name: 'write_stdin', input: null })).toBeNull();
    });
});
