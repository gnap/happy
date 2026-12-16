import type { AgentBaseToolCallDecision, AgentPermissionMode } from '@slopus/happy-agent-base';
import type { PermissionResult } from '@/utils/BasePermissionHandler';

export type HappyToolAccess = 'read' | 'write' | 'shell';

const READ_TOOLS = new Set(['read_file', 'list_files', 'search_files']);
const WRITE_TOOLS = new Set(['write_file', 'edit_file']);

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
 *   approval actually permits what the person approved.
 */
export async function authorizeHappyToolCall(
    mode: AgentPermissionMode,
    callId: string,
    toolName: string,
    input: unknown,
    requestPermission: RequestToolPermission,
): Promise<AgentBaseToolCallDecision | undefined> {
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

    let result: PermissionResult;
    try {
        result = await requestPermission(callId, toolName, input);
    } catch {
        return denied(`Permission request for "${toolName}" was cancelled.`);
    }
    if (result.decision === 'approved' || result.decision === 'approved_for_session') {
        return { type: 'run', permissionMode: 'full_access' };
    }
    return denied(`Permission denied for tool "${toolName}".`);
}
