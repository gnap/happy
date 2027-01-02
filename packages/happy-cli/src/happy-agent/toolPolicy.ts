import type { AgentBaseToolCallDecision, AgentPermissionMode } from '@slopus/happy-agent-base';
import type { PermissionResult } from '@/utils/BasePermissionHandler';

export type HappyToolAccess = 'read' | 'write' | 'shell';

const READ_TOOLS = new Set([
    'read_file',
    'list_files',
    'list_dir',
    'search_files',
    'grep',
    'get_command_or_subagent_output',
    'Read',
    'Glob',
    'Grep',
    'view_image',
    'TaskOutput',
    'bash_output',
    // Happy platform tools: session title, A2A inbox, and local bridge messaging.
    'change_title',
    'get_a2a_message_uri',
    'list_a2a_messages',
    'read_a2a_message',
    'mark_a2a_message_read',
    'mark_a2a_messages_read',
    'list_peers',
    'send_to_peer',
    'agent_status',
    'memory_context',
    'memory_search',
    // Happy Harness runtime read/presentation tools.
    'web_search',
    'web_fetch',
    'load_skill',
    'read_skill',
    'present_files',
    'show_page',
    'gen_ui',
    'get_goal',
    'set_goal',
    'complete_goal',
    'clear_goal',
    'TodoWrite',
    'todo_write',
]);
const WRITE_TOOLS = new Set(['write_file', 'edit_file', 'memory_remember', 'memory_retract', 'Write', 'Edit', 'apply_patch', 'create_artifact', 'search_replace', 'write']);

export function happyToolAccess(toolName: string): HappyToolAccess {
    if (READ_TOOLS.has(toolName)) return 'read';
    if (WRITE_TOOLS.has(toolName)) return 'write';
    return 'shell';
}

export type RequestToolPermission = (
    callId: string,
    toolName: string,
    input: unknown,
) => Promise<PermissionResult>;

/**
 * The key a session-level grant is remembered under. Shell commands are granted per exact
 * command, matching the App's `Bash(command)` form; other tools are granted by tool name.
 */
export function happyToolPermissionKey(toolName: string, input: unknown): string {
    if (toolName === 'bash' || toolName === 'Bash' || toolName === 'exec_command' || toolName === 'run_terminal_command') {
        const args = input as { command?: unknown; cmd?: unknown } | null | undefined;
        const command = toolName === 'exec_command' ? args?.cmd : args?.command;
        if (typeof command === 'string' && command.length > 0) {
            return `${toolName}(${command})`;
        }
    }
    return toolName;
}

/** Session-scoped grants remembered from `approved_for_session` decisions. */
export class HappyToolSessionAllowlist {
    private readonly keys = new Set<string>();

    allows(toolName: string, input: unknown): boolean {
        return this.keys.has(happyToolPermissionKey(toolName, input));
    }

    grant(toolName: string, input: unknown): void {
        this.keys.add(happyToolPermissionKey(toolName, input));
    }
}

function denied(text: string): AgentBaseToolCallDecision {
    return {
        type: 'answer',
        isError: true,
        content: [{ type: 'text', text }],
    };
}

/**
 * Decide one validated tool call under the session's permission mode.
 *
 * - read tools run without a prompt in every mode;
 * - full_access runs everything;
 * - read_only refuses mutating and shell tools;
 * - workspace_write runs file edits itself (the tools enforce the workspace boundary) and asks
 *   for shell commands;
 * - auto asks for every mutating or shell call and runs an approved call in full access so the
 *   approval actually permits what the person approved;
 * - `approved_for_session` remembers the call in the session allowlist so later identical calls
 *   run without asking (read-only still refuses; Full access still bypasses the list).
 */
export async function authorizeHappyToolCall(
    mode: AgentPermissionMode,
    callId: string,
    toolName: string,
    input: unknown,
    requestPermission: RequestToolPermission,
    sessionAllowlist?: HappyToolSessionAllowlist,
): Promise<AgentBaseToolCallDecision | undefined> {
    if (toolName === 'AskUserQuestion' || toolName === 'ask_user_question') {
        // The tool raises its own human-interaction permission request, even in Full access.
        return undefined;
    }
    const access = happyToolAccess(toolName);
    if (access === 'read' || mode === 'full_access') {
        return undefined;
    }
    if (mode === 'read_only') {
        return denied(`Tool "${toolName}" is not available in read-only mode.`);
    }
    if (mode === 'workspace_write' && access === 'write') {
        return undefined;
    }
    if (sessionAllowlist?.allows(toolName, input)) {
        return { type: 'run', permissionMode: 'full_access' };
    }

    let result: PermissionResult;
    try {
        result = await requestPermission(callId, toolName, input);
    } catch {
        return denied(`Permission request for "${toolName}" was cancelled.`);
    }
    if (result.decision === 'approved') {
        return { type: 'run', permissionMode: 'full_access' };
    }
    if (result.decision === 'approved_for_session') {
        sessionAllowlist?.grant(toolName, input);
        return { type: 'run', permissionMode: 'full_access' };
    }
    return denied(`Permission denied for tool "${toolName}".`);
}
