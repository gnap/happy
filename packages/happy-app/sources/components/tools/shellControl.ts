import type { ToolCall } from '@/sync/typesMessage';

export type ShellControlKind = 'stopping' | 'reading' | 'sendingInput' | 'waitingForOutput';

export type ShellControlDetail = {
    kind: ShellControlKind;
    /** Session/task ids joined for display; empty when the call names none. */
    target: string;
    /** What a control typed into a running shell, when it carried input. */
    chars?: string;
};

const STOP_NAMES = new Set(['kill_session', 'BashStop', 'kill_command_or_subagent']);
const READ_NAMES = new Set(['BashOutput', 'get_command_or_subagent_output']);
const INPUT_NAMES = new Set(['write_stdin', 'BashInput', 'send_command_input']);

function targetOf(input: Record<string, unknown>): string {
    const id = input.session_id ?? input.bash_id ?? input.task_id;
    if (typeof id === 'string' && id.trim()) return id.trim();
    if (typeof id === 'number' && Number.isFinite(id)) return String(id);
    if (Array.isArray(input.task_ids)) {
        return input.task_ids
            .filter((value): value is string => typeof value === 'string' && value.trim().length > 0)
            .map((value) => value.trim())
            .join(', ');
    }
    return '';
}

/**
 * A stop/read/type call against an already-running shell (official `shellControl`). These carry a
 * session id, never a command, so their detail screen names the shell control and shows what was
 * typed rather than printing the raw arguments.
 */
export function shellControlDetail(tool: Pick<ToolCall, 'name' | 'input'>): ShellControlDetail | null {
    const input = tool.input as Record<string, unknown> | null | undefined;
    if (!input || typeof input !== 'object') return null;
    const target = targetOf(input);
    if (STOP_NAMES.has(tool.name)) return { kind: 'stopping', target };
    if (READ_NAMES.has(tool.name)) return { kind: 'reading', target };
    if (INPUT_NAMES.has(tool.name)) {
        const value = tool.name === 'write_stdin' ? input.chars : input.input;
        const chars = typeof value === 'string' && value.length > 0 ? value : undefined;
        return chars !== undefined
            ? { kind: 'sendingInput', target, chars }
            : { kind: 'waitingForOutput', target };
    }
    return null;
}
