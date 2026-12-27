/**
 * TurnFold policy helpers that depend on the App's legacy message shape.
 *
 * Official AgentWire carries a typed `presentation.type` (`file_diff`, `media`, ...) and its
 * `TurnFold` keeps every result step visible when ungrouped. Our session-envelope messages only
 * carry the tool name, so file-edit result tools are recognized by the names the CLI's mappers
 * use (Claude, Happy Harness, Codex apply_patch).
 */
const FILE_EDIT_TOOL_NAMES = new Set([
    'edit',
    'write',
    'multiedit',
    'notebookedit',
    'apply_patch',
    'write_file',
    'edit_file',
    'str_replace_editor',
]);

/** Whether this tool's result stays visible in an ungrouped closed iOS turn (`tool.isResult`). */
export function keepsClosedToolResult(toolName: string | null | undefined): boolean {
    return typeof toolName === 'string' && FILE_EDIT_TOOL_NAMES.has(toolName.toLowerCase());
}
