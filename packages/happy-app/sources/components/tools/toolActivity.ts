import type { ToolCall } from '@/sync/typesMessage';
import { parseCodexPatchFiles } from './views/applyPatchParsing';

export type ToolActivityVerbKey =
    | 'tools.activity.read'
    | 'tools.activity.reading'
    | 'tools.activity.edit'
    | 'tools.activity.editing'
    | 'tools.activity.edited'
    | 'tools.activity.wrote'
    | 'tools.activity.writing'
    | 'tools.activity.file'
    | 'tools.activity.creating'
    | 'tools.activity.created'
    | 'tools.activity.updating'
    | 'tools.activity.updated'
    | 'tools.activity.opening'
    | 'tools.activity.opened'
    | 'tools.activity.showing'
    | 'tools.activity.showed'
    | 'tools.activity.explore'
    | 'tools.activity.exploring'
    | 'tools.activity.explored'
    | 'tools.activity.bash'
    | 'tools.activity.shell'
    | 'tools.activity.powerShell'
    | 'tools.activity.spawned'
    | 'tools.activity.spawning'
    | 'tools.activity.failedToSpawn'
    | 'tools.activity.stopped'
    | 'tools.activity.stoppedSpawning'
    | 'tools.activity.typing'
    | 'tools.activity.typed'
    | 'tools.activity.waiting'
    | 'tools.activity.waited'
    | 'tools.activity.searching'
    | 'tools.activity.searched'
    | 'tools.activity.fetching'
    | 'tools.activity.fetched'
    | 'tools.activity.tool'
    | 'tools.activity.used';

const SPAWN_TOOL = /^(task|agent|create_agent|spawn_agent|create_subtask)$/;
const WAITING_TOOL = /^(wait|wait_until|wait_agent|wait_workflow|wait_for_workflow)$/;
const TERMINAL_INPUT_TOOL = /stdin|terminal_?input|taskinput|^bashinput$|^send_command_input$/;
const WEB_SEARCH_TOOL = /^(websearch|web_search|search|bedrock_web_search|claude_web_search|codex_web_search|gemini_web_search|grok_web_search|grok_x_search)$/;
const WEB_FETCH_TOOL = /^(webfetch|web_fetch)$/;
const FILE_WRITE_TOOL = /^(write|write_file|write_artifact_file)$/;
const FILE_FALLBACK_TOOL = /^(read|read_file|view|edit|edit_file|multiedit|notebookedit|write|write_file)$/;
const ARTIFACT_VERB_TOOL = /^(create_artifact|edit_artifact_files|update_artifact|show_page)$/;
const FILE_PATH_FIELDS = ['file_path', 'filePath', 'path', 'notebook_path'] as const;

/**
 * One compact tool row's verb key, as official Desktop `toolVerb` derives it from the call and
 * its state. `stopped` covers denied/canceled calls and tool-use errors, which say Stopped rather
 * than claiming the tool's action happened; terminal input says Typed rather than Edited.
 */
export function toolActivityVerbKey(
    name: string,
    state: ToolCall['state'],
    options?: { stopped?: boolean },
): ToolActivityVerbKey {
    const lower = name.toLowerCase();
    const active = state === 'running';
    if (options?.stopped) {
        return SPAWN_TOOL.test(lower)
            ? 'tools.activity.stoppedSpawning'
            : 'tools.activity.stopped';
    }
    if (SPAWN_TOOL.test(lower)) {
        if (state === 'error') return 'tools.activity.failedToSpawn';
        return active ? 'tools.activity.spawning' : 'tools.activity.spawned';
    }
    if (TERMINAL_INPUT_TOOL.test(lower)) {
        return active ? 'tools.activity.typing' : 'tools.activity.typed';
    }
    if (WAITING_TOOL.test(lower)) {
        return active ? 'tools.activity.waiting' : 'tools.activity.waited';
    }
    if (WEB_SEARCH_TOOL.test(lower)) {
        return active ? 'tools.activity.searching' : 'tools.activity.searched';
    }
    if (WEB_FETCH_TOOL.test(lower)) {
        return active ? 'tools.activity.fetching' : 'tools.activity.fetched';
    }
    if (/(bash|exec|shell|command|run)/.test(lower)) {
        if (lower === 'powershell') return 'tools.activity.powerShell';
        if (lower.includes('bash')) return 'tools.activity.bash';
        return 'tools.activity.shell';
    }
    if (/(grep|find|glob|^ls$|list|search)/.test(lower)) {
        return active ? 'tools.activity.exploring' : 'tools.activity.explored';
    }
    if (/(read|view|cat|open|fetch|http|web|url|browser)/.test(lower)) {
        return active ? 'tools.activity.reading' : 'tools.activity.read';
    }
    if (FILE_WRITE_TOOL.test(lower)) {
        return active ? 'tools.activity.writing' : 'tools.activity.wrote';
    }
    if (ARTIFACT_VERB_TOOL.test(lower)) {
        if (lower === 'create_artifact') return active ? 'tools.activity.creating' : 'tools.activity.created';
        if (lower === 'edit_artifact_files') return active ? 'tools.activity.opening' : 'tools.activity.opened';
        if (lower === 'show_page') return active ? 'tools.activity.showing' : 'tools.activity.showed';
        return active ? 'tools.activity.updating' : 'tools.activity.updated';
    }
    if (/(write|edit|patch|update|apply)/.test(lower)) {
        return active ? 'tools.activity.editing' : 'tools.activity.edited';
    }
    return active ? 'tools.activity.tool' : 'tools.activity.used';
}

/**
 * Tools that hold a turn open without doing work (official `toolCallStillGlyph`): scheduled waits
 * sit on the clock instead of spinning while they run.
 */
export function toolActivityStillGlyph(name: string): 'clock' | undefined {
    return /^(wait|wait_until)$/.test(name.toLowerCase()) ? 'clock' : undefined;
}

const ARTIFACT_FILE_TOOLS = new Set([
    'write_artifact_file', 'edit_artifact_file', 'edit_artifact_files', 'update_artifact',
]);

/**
 * The workspace file a compact tool row can open in the viewer (official Desktop
 * `toolSubjectPath`): a path argument, excluding an artifact's own files.
 */
export function toolActivityOpenableFilePath(tool: Pick<ToolCall, 'name' | 'input'>): string | null {
    if (ARTIFACT_FILE_TOOLS.has(tool.name.toLowerCase())) return null;
    const input = tool.input as Record<string, unknown> | null | undefined;
    if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
    for (const field of FILE_PATH_FIELDS) {
        const value = input[field];
        if (typeof value === 'string' && value.trim().length > 0) return value.trim();
    }
    return null;
}

/**
 * What a scheduled wait is waiting for, in its own arguments' words (official Desktop
 * `waitSubject`): `wait_until`'s date, or `wait`'s duration text or unit counts. The row's verb
 * supplies Waiting/Waited, so this is only the subject after it.
 */
export function toolActivityWaitSubject(tool: Pick<ToolCall, 'name' | 'input'>): string | null {
    const input = tool.input as Record<string, unknown> | null | undefined;
    if (!input || typeof input !== 'object') return null;
    if (tool.name.toLowerCase() === 'wait_until') {
        const at = input.at;
        return typeof at === 'string' || typeof at === 'number' ? `until ${at}` : null;
    }
    if (tool.name.toLowerCase() !== 'wait') return null;
    if (typeof input.duration === 'string' && input.duration.trim().length > 0) {
        return `for ${input.duration.trim()}`;
    }
    const parts = (['days', 'hours', 'minutes', 'seconds'] as const).flatMap((unit) => {
        const count = input[unit];
        return typeof count === 'number' && count > 0
            ? [`${count} ${count === 1 ? unit.slice(0, -1) : unit}`]
            : [];
    });
    return parts.length > 0 ? `for ${parts.join(' ')}` : null;
}

/**
 * A file tool whose arguments name no path yet (a call still being written, or
 * one that failed to carry it): its subject is "a file" / "an artifact" rather
 * than a tool name. Mirrors official Desktop `toolAction`'s file fallback.
 */
export function toolActivityMissingFileSubject(tool: Pick<ToolCall, 'name' | 'input'>): boolean {
    const lower = tool.name.toLowerCase();
    if (!FILE_FALLBACK_TOOL.test(lower)) return false;
    const input = tool.input as Record<string, unknown> | null | undefined;
    if (!input || typeof input !== 'object' || Array.isArray(input)) return true;
    for (const field of FILE_PATH_FIELDS) {
        const value = input[field];
        if (typeof value === 'string' && value.trim().length > 0) return false;
    }
    if (lower === 'read' && Array.isArray(input.locations)) {
        const first = input.locations[0];
        if (first && typeof first === 'object' && typeof (first as Record<string, unknown>).path === 'string'
            && ((first as Record<string, unknown>).path as string).trim().length > 0) {
            return false;
        }
    }
    return true;
}

const TERMINAL_TOOL_NAMES = new Set([
    'bash', 'codexbash', 'geminibash', 'shell', 'execute', 'exec_command', 'run_terminal_command',
]);
const SHELL_WRAPPERS = new Set(['bash', '/bin/bash', 'sh', '/bin/sh', 'zsh', '/bin/zsh']);

function stringifyTerminalCommand(value: unknown): string | null {
    if (typeof value === 'string') {
        const trimmed = value.trim();
        return trimmed.length > 0 ? trimmed : null;
    }
    if (!Array.isArray(value)) return null;
    const parts = value
        .filter((part): part is string => typeof part === 'string')
        .map((part) => part.trim())
        .filter((part) => part.length > 0);
    if (parts.length === 0) return null;
    if (parts.length >= 3 && SHELL_WRAPPERS.has(parts[0]!) && (parts[1] === '-c' || parts[1] === '-lc')) {
        const wrapped = parts.slice(2).join(' ').trim();
        return wrapped.length > 0 ? wrapped : null;
    }
    return parts.join(' ');
}

/**
 * The command a terminal tool ran, from whichever field carried it (official `terminalCommand`).
 * The detail header is titled by this rather than by the tool's description.
 */
export function toolActivityTerminalCommand(tool: Pick<ToolCall, 'name' | 'input'>): string | null {
    const lower = tool.name.toLowerCase();
    if (!TERMINAL_TOOL_NAMES.has(lower)) return null;
    const input = tool.input as Record<string, unknown> | null | undefined;
    if (!input || typeof input !== 'object') return null;
    if (Array.isArray(input.parsed_cmd)) {
        for (const entry of input.parsed_cmd) {
            if (!entry || typeof entry !== 'object') continue;
            const cmd = (entry as Record<string, unknown>).cmd;
            if (typeof cmd === 'string' && cmd.trim()) return cmd.trim();
        }
    }
    const command = stringifyTerminalCommand(input.command ?? input.cmd);
    if (command) return command;
    const title = (input.toolCall as Record<string, unknown> | undefined)?.title;
    if (typeof title === 'string' && title.trim()) {
        const trimmed = title.trim();
        const bracket = trimmed.indexOf(' [');
        const withoutBracket = bracket > 0 ? trimmed.slice(0, bracket) : trimmed;
        if (withoutBracket.trim()) return withoutBracket.trim();
    }
    return null;
}

const SUMMARY_DESCRIBED = new Set([
    'Bash', 'exec_command', 'run_terminal_command', 'python', 'apply_patch',
    'BashInput', 'TaskInput', 'send_command_input', 'write_stdin', 'BashStop', 'TaskStop',
    'kill_command_or_subagent', 'kill_session', 'archive_agent', 'archive_subtask', 'archive_task',
    'interrupt_agent', 'delete_permanently', 'preview_delete', 'delete_artifact', 'delete_calendar_event',
    'delete_todo', 'update_artifact', 'update_calendar_event', 'update_document', 'update_surface',
    'update_todo', 'reorder_todo', 'write_artifact_data', 'restore_vault_file', 'restore_vault_folder',
    'add_surface_user', 'remove_surface_user', 'attach_secret', 'detach_secret', 'reference_secret',
    'attach_compute', 'detach_compute', 'attach_repository', 'add_mcp_server', 'update_mcp_server',
    'set_mcp_server_enabled', 'set_bot_avatar', 'set_node_avatar', 'cancel_ask', 'message_task',
    'create_task', 'create_bot', 'create_calendar_event', 'codex_imagegen',
]);

function summaryFields(name: string): string[] {
    if (name.startsWith('mcp__')) return [];
    let fallback: string[];
    switch (name) {
        case 'send_agent_message':
            fallback = ['textShort', 'explanation'];
            break;
        case 'send_bot_message':
        case 'send_task_message':
        case 'update_plan':
            fallback = ['explanation'];
            break;
        case 'create_agent':
        case 'create_subtask':
        case 'create_artifact':
        case 'codex_imagegen':
        case 'create_calendar_event':
        case 'update_calendar_event':
        case 'update_artifact':
            fallback = ['title'];
            break;
        case 'create_calendar_surface':
        case 'create_chat_surface':
        case 'create_document_surface':
        case 'create_todo_surface':
        case 'create_vault_surface':
        case 'set_bot_name':
        case 'set_node_name':
        case 'set_title':
        case 'remove_mcp_server':
        case 'create_task':
        case 'create_bot':
        case 'update_surface':
            fallback = ['name'];
            break;
        case 'create_vault_folder':
        case 'delete_vault_file':
        case 'delete_vault_folder':
        case 'edit_artifact_file':
        case 'edit_vault_file':
        case 'list_vault_versions':
        case 'read_artifact_file':
        case 'read_vault_file':
        case 'view_image':
        case 'write_artifact_file':
        case 'write_vault_artifact':
        case 'write_vault_file':
        case 'list_vault':
            fallback = ['path'];
            break;
        case 'copy_vault_file':
        case 'move_vault_file':
        case 'move_vault_folder':
            fallback = ['path', 'toPath'];
            break;
        case 'glob_vault':
        case 'grep_vault':
            fallback = ['pattern'];
            break;
        case 'tool_search':
        case 'web_search':
        case 'read_agent_history':
            fallback = ['query'];
            break;
        case 'add_repository':
        case 'web_fetch':
            fallback = ['url'];
            break;
        case 'create_todo':
        case 'update_todo':
            fallback = ['text'];
            break;
        default:
            fallback = [];
    }
    return (SUMMARY_DESCRIBED.has(name) ? ['description'] : []).concat(fallback);
}

function normalizeSummaryText(value: unknown): string | null {
    if (typeof value !== 'string') return null;
    const words = value.trim().split(/\s+/).filter((word) => word.length > 0).join(' ');
    return words.length > 0 ? words : null;
}

/** Keep a row summary to 120 code points, ending in an ellipsis when it had to cut. */
function truncateSummary(text: string): string {
    const characters = Array.from(text);
    return characters.length <= 120
        ? text
        : `${characters.slice(0, 119).join('').trimEnd()}…`;
}

function normalizeSummary(value: unknown): string | null {
    const text = normalizeSummaryText(value);
    return text === null ? null : truncateSummary(text);
}

/**
 * The official ToolSummary contract for built-in Happy Agent tools: a label
 * comes from mapped display fields, never arbitrary arguments that happen to be
 * called `name` or `description` on an unknown or MCP tool.
 */
export function toolActivitySummarySubject(name: string, input: unknown): string | null {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
    const record = input as Record<string, unknown>;
    if (name === 'copy_vault_file' || name === 'move_vault_file' || name === 'move_vault_folder') {
        const path = normalizeSummaryText(record.path);
        const toPath = normalizeSummaryText(record.toPath);
        const combined = [path, toPath].filter((value): value is string => value !== null).join(' → ');
        if (combined) return truncateSummary(combined);
    }
    for (const field of summaryFields(name)) {
        const label = normalizeSummary(record[field]);
        if (label) return label;
    }
    if (name === 'request_user_input' || name === 'ask_user_question') {
        const nested = record.input && typeof record.input === 'object' && !Array.isArray(record.input)
            ? record.input as Record<string, unknown>
            : record;
        if (Array.isArray(nested.questions)) {
            const labels = nested.questions
                .map((question) => normalizeSummaryText(question && typeof question === 'object'
                    ? (question as Record<string, unknown>).question
                    : undefined))
                .filter((label): label is string => label !== null);
            if (labels.length > 0) return truncateSummary(labels.join(' · '));
        }
    }
    return null;
}

/** What a terminal-input tool typed, on one line (official Desktop `terminalInputSummary`). */
export function toolActivityTerminalInputSummary(tool: Pick<ToolCall, 'name' | 'input'>): string | null {
    const lower = tool.name.toLowerCase();
    if (!/stdin|terminal_?input|taskinput|^bashinput$|^send_command_input$/.test(lower)) return null;
    const input = tool.input as Record<string, unknown> | null | undefined;
    if (!input || typeof input !== 'object') return null;
    const raw = lower === 'write_stdin' ? input.chars : input.input;
    if (typeof raw !== 'string' || raw.length === 0) return null;
    const visible = raw
        .replaceAll('\r\n', '\n')
        .replace(/\n+$/, '')
        .replace(/[\u0000-\u001F\u007F]/g, (character) => character === '\n'
            ? '\n'
            : `^${String.fromCharCode(character.charCodeAt(0) ^ 0x40).toUpperCase()}`);
    if (visible.length === 0) return null;
    const lines = visible.split('\n');
    return lines.length > 1 ? `${lines[0]} … +${lines.length - 1} lines` : lines[0]!;
}

const HUMANIZED_TOOL_NAMES: Readonly<Record<string, string>> = {
    Agent: 'Subagent',
    compact: 'Context compaction',
    create_artifact: 'artifact',
    edit_artifact_files: 'artifact files',
    update_artifact: 'artifact',
    show_page: 'page',
    TaskInput: 'Terminal input',
    TaskList: 'Task list',
    TaskOutput: 'Background output',
    spawn_agent: 'Start subagent',
    wait_agent: 'Wait for subagents',
    workflow: 'Workflow',
    write_stdin: 'Terminal input',
};

/**
 * A tool with no known title or description is named by what it is, in plain words, rather than
 * `Used <snake_case_name>` (official Desktop `humanizeToolName`).
 */
export function humanizeToolActivityName(name: string): string {
    const explicit = HUMANIZED_TOOL_NAMES[name];
    if (explicit) return explicit;
    if (name.startsWith('mcp__')) {
        const parts = name.split('__');
        if (parts.length >= 3) return `${parts[1]} · ${parts.slice(2).join('__')}`;
    }
    return name
        .replace(/[_-]+/g, ' ')
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .replace(/\s+/g, ' ')
        .trim()
        .replace(/^./, (character) => character.toUpperCase());
}

/** Commands and terminal input read in the tool card's mono face. */
export function toolActivityMono(name: string): boolean {
    return /(bash|exec|shell|command|run|stdin|terminal_?input|taskinput)/.test(name.toLowerCase());
}

function splitLines(text: string): string[] {
    if (text.length === 0) return [];
    const normalized = text.endsWith('\n') ? text.slice(0, -1) : text;
    return normalized.length === 0 ? [''] : normalized.split('\n');
}

/** Lines actually added/removed between two text-buffer edits. */
function lineDelta(oldText: string, newText: string): { added?: number; deleted?: number } {
    const oldLines = splitLines(oldText);
    const newLines = splitLines(newText);
    let prefix = 0;
    while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
        prefix += 1;
    }
    let suffix = 0;
    while (
        suffix < oldLines.length - prefix
        && suffix < newLines.length - prefix
        && oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
    ) {
        suffix += 1;
    }
    const deleted = oldLines.length - prefix - suffix;
    const added = newLines.length - prefix - suffix;
    return {
        ...(added > 0 ? { added } : {}),
        ...(deleted > 0 ? { deleted } : {}),
    };
}

function addStats(
    total: { added?: number; deleted?: number },
    next: { added?: number; deleted?: number },
): void {
    if (next.added !== undefined) total.added = (total.added ?? 0) + next.added;
    if (next.deleted !== undefined) total.deleted = (total.deleted ?? 0) + next.deleted;
}

function patchStats(patch: string): { added?: number; deleted?: number } {
    let added = 0;
    let deleted = 0;
    for (const line of patch.split('\n')) {
        if (line.startsWith('+++') || line.startsWith('---') || line.startsWith('@@') || line.startsWith('***')) {
            continue;
        }
        if (line.startsWith('+')) added += 1;
        else if (line.startsWith('-')) deleted += 1;
    }
    return {
        ...(added > 0 ? { added } : {}),
        ...(deleted > 0 ? { deleted } : {}),
    };
}

/**
 * Diff counts for an edit-like call, from the first compact argument shape that carries them.
 * Mirrors the Desktop/iOS tool row's green +N / red −N beside the subject.
 */
export function toolActivityStats(tool: ToolCall): { added?: number; deleted?: number } {
    const input = tool.input as Record<string, unknown> | undefined;
    if (!input) return {};
    const lower = tool.name.toLowerCase();
    if (lower === 'edit' || lower === 'edit_file' || lower === 'str_replace') {
        if (typeof input.old_string === 'string' && typeof input.new_string === 'string') {
            return lineDelta(input.old_string, input.new_string);
        }
        return {};
    }
    if (lower === 'multiedit' && Array.isArray(input.edits)) {
        const total: { added?: number; deleted?: number } = {};
        for (const edit of input.edits) {
            if (!edit || typeof edit !== 'object') continue;
            const record = edit as Record<string, unknown>;
            if (typeof record.old_string === 'string' && typeof record.new_string === 'string') {
                addStats(total, lineDelta(record.old_string, record.new_string));
            }
        }
        return total;
    }
    if ((lower === 'write' || lower === 'write_file') && typeof input.content === 'string') {
        const added = splitLines(input.content).length;
        return added > 0 ? { added } : {};
    }
    if ((lower === 'codexpatch' || lower === 'geminipatch') && input.changes && typeof input.changes === 'object') {
        const total: { added?: number; deleted?: number } = {};
        for (const file of parseCodexPatchFiles(input)) {
            if (file.added > 0) total.added = (total.added ?? 0) + file.added;
            if (file.deleted > 0) total.deleted = (total.deleted ?? 0) + file.deleted;
        }
        return total;
    }
    if (lower === 'apply_patch' || lower === 'codexpatch' || lower === 'geminipatch') {
        const patch = typeof input.patch === 'string'
            ? input.patch
            : typeof input.input === 'string'
                ? input.input
                : undefined;
        return patch === undefined ? {} : patchStats(patch);
    }
    return {};
}

/**
 * The text inside parentheses closing a title (official Desktop `trailingParenthesis`),
 * including nested parentheses: `rm a (x (y)` -> `x (y`; a title ending in `(Remove (old) file)`
 * has no trailing parenthetical.
 */
export function toolActivityTrailingParenthesis(title: string): string | null {
    if (!title.endsWith(')')) return null;
    const body = title.slice(0, -1);
    const lastClose = body.lastIndexOf(')');
    const tail = lastClose >= 0 ? body.slice(lastClose + 1) : body;
    const open = tail.indexOf('(');
    if (open < 0) return null;
    const inner = tail.slice(open + 1);
    return inner.length > 0 ? inner : null;
}

export type ToolActivityLivePhase = 'question' | 'wait' | 'tools';

/**
 * What a running turn is doing when tool work holds it open (official Activity grouping):
 * a question for the reader outranks a scheduled wait, which outranks ordinary running tools.
 */
export function toolActivityLivePhase(
    runningTools: ReadonlyArray<{ name: string; state?: string }>,
): ToolActivityLivePhase | null {
    const active = runningTools.filter((tool) => tool.state === undefined || tool.state === 'running');
    if (active.length === 0) return null;
    if (active.some((tool) => /^(askuserquestion|request_user_input|ask_user_question)$/i.test(tool.name))) {
        return 'question';
    }
    if (active.some((tool) => toolActivityStillGlyph(tool.name) === 'clock')) {
        return 'wait';
    }
    return 'tools';
}

/** The localized verb key for a grouped section's canonical kind name. */
export function toolSectionVerbKey(kindName: string): ToolActivityVerbKey | null {
    switch (kindName) {
        case 'Bash':
            return 'tools.activity.bash';
        case 'Read':
            return 'tools.activity.read';
        case 'Edit':
            return 'tools.activity.edit';
        case 'Explore':
            return 'tools.activity.explore';
        case 'Searched':
            return 'tools.activity.searched';
        case 'Fetched':
            return 'tools.activity.fetched';
        case 'Typed':
            return 'tools.activity.typed';
        case 'Waited':
            return 'tools.activity.waited';
        case 'Spawned':
            return 'tools.activity.spawned';
        default:
            return null;
    }
}

export function formatToolActivityCount(count: number): string {
    const safe = Math.max(0, Math.round(count));
    if (safe < 1000) return String(safe);
    const thousands = safe / 1000;
    return `${thousands < 100 ? thousands.toFixed(1).replace(/\.0$/, '') : String(Math.round(thousands))}k`;
}
