import { Metadata } from '@/sync/storageTypes';
import { ToolCall, Message } from '@/sync/typesMessage';
import { resolvePath } from '@/utils/pathUtils';
import * as z from 'zod';
import { Ionicons, Octicons } from '@expo/vector-icons';
import React from 'react';
import { t } from '@/text';
import { askUserQuestionQuestions } from '@/components/tools/askUserQuestionResult';
import {
    sendMessageOutcome,
    sendMessageRecipient,
    sendMessageTitle,
} from '@/components/tools/messageTools';

// Icon factory functions
const ICON_TASK = (size: number = 24, color: string = '#000') => <Octicons name="rocket" size={size} color={color} />;
const ICON_TERMINAL = (size: number = 24, color: string = '#000') => <Octicons name="terminal" size={size} color={color} />;
const ICON_SEARCH = (size: number = 24, color: string = '#000') => <Octicons name="search" size={size} color={color} />;
const ICON_READ = (size: number = 24, color: string = '#000') => <Octicons name="eye" size={size} color={color} />;
const ICON_EDIT = (size: number = 24, color: string = '#000') => <Octicons name="file-diff" size={size} color={color} />;
const ICON_WEB = (size: number = 24, color: string = '#000') => <Ionicons name="globe-outline" size={size} color={color} />;
const ICON_EXIT = (size: number = 24, color: string = '#000') => <Ionicons name="exit-outline" size={size} color={color} />;
const ICON_TODO = (size: number = 24, color: string = '#000') => <Ionicons name="bulb-outline" size={size} color={color} />;
const ICON_REASONING = (size: number = 24, color: string = '#000') => <Octicons name="light-bulb" size={size} color={color} />;
const ICON_QUESTION = (size: number = 24, color: string = '#000') => <Ionicons name="help-circle-outline" size={size} color={color} />;

/** Map a full model slug to a short human-readable display name. */
function modelSlugToDisplay(slug: string): string {
    const m = slug.toLowerCase();
    if (m.includes('opus')) return 'Opus';
    if (m.includes('sonnet')) return 'Sonnet';
    if (m.includes('haiku')) return 'Haiku';
    if (m.includes('deepseek')) return 'DeepSeek';
    // Return the last segment (e.g. "claude-sonnet-4-6" → "sonnet-4-6")
    const parts = slug.split(/[/-]/);
    return parts[parts.length - 1] || slug;
}

const ICON_SKILL = (size: number = 24, color: string = '#000') => <Ionicons name="flash-outline" size={size} color={color} />;
const ICON_SEND = (size: number = 24, color: string = '#000') => <Ionicons name="paper-plane-outline" size={size} color={color} />;
/** The same glyph the activity badge uses for agents, so the two read as the same subject. */
const ICON_AGENTS = (size: number = 24, color: string = '#000') => <Ionicons name="people-outline" size={size} color={color} />;
const ICON_TASK_DETAIL = (size: number = 24, color: string = '#000') => <Ionicons name="list-outline" size={size} color={color} />;
const ICON_WORKTREE = (size: number = 24, color: string = '#000') => <Ionicons name="git-branch-outline" size={size} color={color} />;
const ICON_LEAVE = (size: number = 24, color: string = '#000') => <Ionicons name="exit-outline" size={size} color={color} />;
const ICON_NOTIFY = (size: number = 24, color: string = '#000') => <Ionicons name="notifications-outline" size={size} color={color} />;
const ICON_DESIGN = (size: number = 24, color: string = '#000') => <Ionicons name="color-palette-outline" size={size} color={color} />;
    const ICON_SCHEDULE = (size: number = 24, color: string = '#000') => <Ionicons name="time-outline" size={size} color={color} />;
    const ICON_MONITOR = (size: number = 24, color: string = '#000') => <Ionicons name="pulse-outline" size={size} color={color} />;

const askUserQuestionConfig = {
        title: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            // Use first question header as title if available
            const questions = askUserQuestionQuestions(opts.tool.input);
            if (questions && questions.length > 0) {
                const firstQuestion = questions[0] as { header?: unknown };
                if (typeof firstQuestion?.header === 'string' && firstQuestion.header) {
                    return firstQuestion.header;
                }
            }
            return t('tools.names.question');
        },
        icon: ICON_QUESTION,
        minimal: false,  // Always show expanded to display options
        noStatus: true,
        input: z.object({
            questions: z.array(z.object({
                question: z.string().describe('The question to ask'),
                header: z.string().describe('Short label for the question'),
                options: z.array(z.object({
                    label: z.string().describe('Option label'),
                    description: z.string().describe('Option description')
                })).describe('Available choices'),
                multiSelect: z.boolean().describe('Allow multiple selections')
            })).describe('Questions to ask the user')
        }).partial().passthrough(),
        extractSubtitle: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            const questions = askUserQuestionQuestions(opts.tool.input);
            if (questions) {
                if (questions.length === 1) {
                    const first = questions[0] as { question?: unknown };
                    return typeof first?.question === 'string' ? first.question : null;
                }
                return t('tools.askUserQuestion.multipleQuestions', { count: questions.length });
            }
            return null;
        }
    };

export const knownTools = {
    'Task': {
        title: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            const input = opts.tool.input as Record<string, unknown> | undefined;
            // Official knownTitle names a task by the description its own arguments carry; the
            // agent type is metadata, not the task's name.
            const description = input?.description;
            if (description && typeof description === 'string' && description.trim()) {
                return description;
            }
            if (opts.tool.title?.trim()) return opts.tool.title.trim();
            if (opts.tool.description?.trim()) return opts.tool.description.trim();
            const subagentType = input?.subagent_type;
            if (subagentType && typeof subagentType === 'string' && subagentType.trim()) {
                return subagentType;
            }
            return t('tools.names.task');
        },
        extractSubtitle: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            const input = opts.tool.input as Record<string, unknown> | undefined;
            const model = input?.model;
            if (model && typeof model === 'string' && model.trim()) {
                return modelSlugToDisplay(model);
            }
            return null;
        },
        icon: ICON_TASK,
        isMutable: true,
        minimal: (opts: { metadata: Metadata | null, tool: ToolCall, messages?: Message[] }) => {
            const messages = opts.messages || [];
            for (let m of messages) {
                if (m.kind === 'tool-call' &&
                    (m.tool.state === 'running' || m.tool.state === 'completed' || m.tool.state === 'error')) {
                    return false;
                }
                if (m.kind === 'agent-text' && m.text) {
                    return false;
                }
            }
            return true;
        },
        input: z.object({
            prompt: z.string().describe('The task for the agent to perform'),
            subagent_type: z.string().optional().describe('The type of specialized agent to use')
        }).partial().passthrough()
    },
    'Agent': {
        title: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            // Prefer top-level title/description from CLI envelope over raw args; otherwise the
            // task description names the delegated work, as official knownTitle does.
            if (opts.tool.title && opts.tool.title.trim()) return opts.tool.title;
            if (opts.tool.description && opts.tool.description.trim()) return opts.tool.description;
            const input = opts.tool.input as Record<string, unknown> | undefined;
            const description = input?.description;
            if (description && typeof description === 'string' && description.trim()) {
                return description;
            }
            const subagentType = input?.subagent_type;
            if (subagentType && typeof subagentType === 'string' && subagentType.trim()) {
                return subagentType;
            }
            return t('tools.names.agent');
        },
        extractSubtitle: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            const input = opts.tool.input as Record<string, unknown> | undefined;
            const model = input?.model;
            if (model && typeof model === 'string' && model.trim()) {
                return modelSlugToDisplay(model);
            }
            return null;
        },
        icon: ICON_TASK,
        isMutable: true,
        minimal: true,
        input: z.object({
            description: z.string().optional().describe('Short description of what the agent should do'),
            prompt: z.string().describe('The task for the agent to perform'),
            subagent_type: z.string().optional().describe('The type of specialized agent to use')
        }).partial().passthrough()
    },
    'TaskCreate': {
        title: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            const input = opts.tool.input as Record<string, unknown> | undefined;
            if (input?.subject && typeof input.subject === 'string') return input.subject;
            return t('tools.names.task');
        },
        icon: ICON_TODO,
        noStatus: true,
        minimal: true,
        input: z.object({}).partial().passthrough(),
    },
    'TaskUpdate': {
        title: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            const input = opts.tool.input as Record<string, unknown> | undefined;
            const taskId = input?.taskId;
            const status = input?.status;
            if (taskId && status) return `Task #${taskId}: ${status}`;
            return t('tools.names.task');
        },
        icon: ICON_TODO,
        noStatus: true,
        minimal: true,
        input: z.object({}).partial().passthrough(),
    },
    'Bash': {
        title: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            if (opts.tool.description) {
                return opts.tool.description;
            }
            return t('tools.names.terminal');
        },
        icon: ICON_TERMINAL,
        minimal: true,
        hideDefaultError: true,
        isMutable: true,
        input: z.object({
            command: z.string().describe('The command to execute'),
            timeout: z.number().optional().describe('Timeout in milliseconds (max 600000)')
        }),
        result: z.object({
            stderr: z.string(),
            stdout: z.string(),
        }).partial().passthrough(),
        extractDescription: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            if (typeof opts.tool.input.command === 'string') {
                const cmd = opts.tool.input.command;
                // Extract just the command name for common commands
                const firstWord = cmd.split(' ')[0];
                if (['cd', 'ls', 'pwd', 'mkdir', 'rm', 'cp', 'mv', 'npm', 'yarn', 'git'].includes(firstWord)) {
                    return t('tools.desc.terminalCmd', { cmd: firstWord });
                }
                // For other commands, show truncated version
                const truncated = cmd.length > 20 ? cmd.substring(0, 20) + '...' : cmd;
                return t('tools.desc.terminalCmd', { cmd: truncated });
            }
            return t('tools.names.terminal');
        },
        extractSubtitle: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            if (typeof opts.tool.input.command === 'string') {
                return opts.tool.input.command;
            }
            return null;
        }
    },
    'CursorBash': {
        title: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            if (opts.tool.title) {
                return opts.tool.title;
            }
            if (opts.tool.description) {
                return opts.tool.description;
            }
            // No semantic title from CLI — promote command to main title so it's not buried as subtitle
            const cmd = typeof opts.tool.input?.command === 'string' ? opts.tool.input.command : '';
            if (cmd) return cmd;
            return t('tools.names.terminal');
        },
        icon: ICON_TERMINAL,
        minimal: true,
        hideDefaultError: true,
        isMutable: true,
        input: z.object({
            command: z.string().describe('The command to execute'),
        }).partial().passthrough(),
        extractSubtitle: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            // Only show raw command as subtitle when there's a separate semantic title above it.
            // When title already IS the command (fallback path), hide the subtitle to avoid duplication.
            const hasSemanticTitle = !!(opts.tool.title || opts.tool.description);
            if (!hasSemanticTitle) return null;
            const cmd = typeof opts.tool.input?.command === 'string' ? opts.tool.input.command : '';
            return cmd || null;
        }
    },
    'CursorRead': {
        title: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            if (typeof opts.tool.input?.path === 'string' && opts.tool.input.path) {
                return resolvePath(opts.tool.input.path, opts.metadata);
            }
            if (opts.tool.title) {
                return opts.tool.title;
            }
            if (opts.tool.description) {
                return opts.tool.description;
            }
            return t('tools.names.readFile');
        },
        icon: ICON_READ,
        minimal: true,
        input: z.object({
            path: z.string().describe('The file path to read'),
        }).partial().passthrough(),
    },
    'CursorWrite': {
        title: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            if (typeof opts.tool.input?.path === 'string' && opts.tool.input.path) {
                return resolvePath(opts.tool.input.path, opts.metadata);
            }
            return t('tools.names.writeFile');
        },
        icon: ICON_EDIT,
        isMutable: true,
        input: z.object({
            path: z.string().describe('The file path to write'),
        }).partial().passthrough(),
    },
    'CursorEdit': {
        title: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            const inputPath = typeof opts.tool.input?.path === 'string' ? opts.tool.input.path : '';
            if (inputPath) {
                return resolvePath(inputPath, opts.metadata);
            }
            // ACP edit often has empty input.path until completion; use result.path (from diff) when present
            const rawResult = opts.tool.result as { path?: string; success?: { path?: string } } | undefined;
            const resultPath = typeof rawResult?.path === 'string' ? rawResult.path
                : typeof rawResult?.success?.path === 'string' ? rawResult.success.path : '';
            if (resultPath) {
                return resolvePath(resultPath, opts.metadata);
            }
            if (opts.tool.title) {
                return opts.tool.title;
            }
            if (opts.tool.description) {
                return opts.tool.description;
            }
            return t('tools.names.editFile');
        },
        icon: ICON_EDIT,
        isMutable: true,
        input: z.object({
            path: z.string().describe('The file path to edit'),
        }).partial().passthrough(),
    },
    'Glob': {
        title: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            if (typeof opts.tool.input.pattern === 'string') {
                return opts.tool.input.pattern;
            }
            return t('tools.names.searchFiles');
        },
        icon: ICON_SEARCH,
        minimal: true,
        input: z.object({
            pattern: z.string().describe('The glob pattern to match files against'),
            path: z.string().optional().describe('The directory to search in')
        }).partial().passthrough(),
        extractDescription: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            if (typeof opts.tool.input.pattern === 'string') {
                return t('tools.desc.searchPattern', { pattern: opts.tool.input.pattern });
            }
            return t('tools.names.search');
        }
    },
    'Grep': {
        title: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            if (typeof opts.tool.input.pattern === 'string') {
                return `grep(pattern: ${opts.tool.input.pattern})`;
            }
            return 'Search Content';
        },
        icon: ICON_READ,
        minimal: true,
        input: z.object({
            pattern: z.string().describe('The regular expression pattern to search for'),
            path: z.string().optional().describe('File or directory to search in'),
            output_mode: z.enum(['content', 'files_with_matches', 'count']).optional(),
            '-n': z.boolean().optional().describe('Show line numbers'),
            '-i': z.boolean().optional().describe('Case insensitive search'),
            '-A': z.number().optional().describe('Lines to show after match'),
            '-B': z.number().optional().describe('Lines to show before match'),
            '-C': z.number().optional().describe('Lines to show before and after match'),
            glob: z.string().optional().describe('Glob pattern to filter files'),
            type: z.string().optional().describe('File type to search'),
            head_limit: z.number().optional().describe('Limit output to first N lines/entries'),
            multiline: z.boolean().optional().describe('Enable multiline mode')
        }).partial().passthrough(),
        extractDescription: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            if (typeof opts.tool.input.pattern === 'string') {
                const pattern = opts.tool.input.pattern.length > 20
                    ? opts.tool.input.pattern.substring(0, 20) + '...'
                    : opts.tool.input.pattern;
                return `Search(pattern: ${pattern})`;
            }
            return 'Search';
        }
    },
    'LS': {
        title: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            if (typeof opts.tool.input.path === 'string') {
                return resolvePath(opts.tool.input.path, opts.metadata);
            }
            return t('tools.names.listFiles');
        },
        icon: ICON_SEARCH,
        minimal: true,
        input: z.object({
            path: z.string().describe('The absolute path to the directory to list'),
            ignore: z.array(z.string()).optional().describe('List of glob patterns to ignore')
        }).partial().passthrough(),
        extractDescription: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            if (typeof opts.tool.input.path === 'string') {
                const path = resolvePath(opts.tool.input.path, opts.metadata);
                const basename = path.split('/').pop() || path;
                return t('tools.desc.searchPath', { basename });
            }
            return t('tools.names.search');
        }
    },
    'ExitPlanMode': {
        title: t('tools.names.planProposal'),
        icon: ICON_EXIT,
        input: z.object({
            plan: z.string().describe('The plan you came up with')
        }).partial().passthrough()
    },
    'exit_plan_mode': {
        title: t('tools.names.planProposal'),
        icon: ICON_EXIT,
        input: z.object({
            plan: z.string().describe('The plan you came up with')
        }).partial().passthrough()
    },
    'Read': {
        title: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            if (typeof opts.tool.input.file_path === 'string') {
                const path = resolvePath(opts.tool.input.file_path, opts.metadata);
                return path;
            }
            // Gemini uses 'locations' array with 'path' field
            if (opts.tool.input.locations && Array.isArray(opts.tool.input.locations) && opts.tool.input.locations[0]?.path) {
                const path = resolvePath(opts.tool.input.locations[0].path, opts.metadata);
                return path;
            }
            return t('tools.names.readFile');
        },
        minimal: true,
        icon: ICON_READ,
        input: z.object({
            file_path: z.string().describe('The absolute path to the file to read'),
            limit: z.number().optional().describe('The number of lines to read'),
            offset: z.number().optional().describe('The line number to start reading from'),
            // Gemini format
            items: z.array(z.any()).optional(),
            locations: z.array(z.object({ path: z.string() }).passthrough()).optional()
        }).partial().passthrough(),
        result: z.object({
            file: z.object({
                filePath: z.string().describe('The absolute path to the file to read'),
                content: z.string().describe('The content of the file'),
                numLines: z.number().describe('The number of lines in the file'),
                startLine: z.number().describe('The line number to start reading from'),
                totalLines: z.number().describe('The total number of lines in the file')
            }).passthrough().optional()
        }).partial().passthrough()
    },
    // Gemini uses lowercase 'read'
    'read': {
        title: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            // Gemini uses 'locations' array with 'path' field
            if (opts.tool.input.locations && Array.isArray(opts.tool.input.locations) && opts.tool.input.locations[0]?.path) {
                const path = resolvePath(opts.tool.input.locations[0].path, opts.metadata);
                return path;
            }
            if (typeof opts.tool.input.file_path === 'string') {
                const path = resolvePath(opts.tool.input.file_path, opts.metadata);
                return path;
            }
            return t('tools.names.readFile');
        },
        minimal: true,
        icon: ICON_READ,
        input: z.object({
            items: z.array(z.any()).optional(),
            locations: z.array(z.object({ path: z.string() }).passthrough()).optional(),
            file_path: z.string().optional()
        }).partial().passthrough()
    },
    'Edit': {
        title: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            if (typeof opts.tool.input.file_path === 'string') {
                const path = resolvePath(opts.tool.input.file_path, opts.metadata);
                return path;
            }
            return t('tools.names.editFile');
        },
        icon: ICON_EDIT,
        isMutable: true,
        input: z.object({
            file_path: z.string().describe('The absolute path to the file to modify'),
            old_string: z.string().describe('The text to replace'),
            new_string: z.string().describe('The text to replace it with'),
            replace_all: z.boolean().optional().default(false).describe('Replace all occurrences')
        }).partial().passthrough()
    },
    'MultiEdit': {
        title: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            if (typeof opts.tool.input.file_path === 'string') {
                const path = resolvePath(opts.tool.input.file_path, opts.metadata);
                const editCount = Array.isArray(opts.tool.input.edits) ? opts.tool.input.edits.length : 0;
                if (editCount > 1) {
                    return t('tools.desc.multiEditEdits', { path, count: editCount });
                }
                return path;
            }
            return t('tools.names.editFile');
        },
        icon: ICON_EDIT,
        isMutable: true,
        input: z.object({
            file_path: z.string().describe('The absolute path to the file to modify'),
            edits: z.array(z.object({
                old_string: z.string().describe('The text to replace'),
                new_string: z.string().describe('The text to replace it with'),
                replace_all: z.boolean().optional().default(false).describe('Replace all occurrences')
            })).describe('Array of edit operations')
        }).partial().passthrough(),
        extractStatus: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            if (typeof opts.tool.input.file_path === 'string') {
                const path = resolvePath(opts.tool.input.file_path, opts.metadata);
                const editCount = Array.isArray(opts.tool.input.edits) ? opts.tool.input.edits.length : 0;
                if (editCount > 0) {
                    return t('tools.desc.multiEditEdits', { path, count: editCount });
                }
                return path;
            }
            return null;
        }
    },
    'Write': {
        title: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            if (typeof opts.tool.input.file_path === 'string') {
                const path = resolvePath(opts.tool.input.file_path, opts.metadata);
                return path;
            }
            return t('tools.names.writeFile');
        },
        icon: ICON_EDIT,
        isMutable: true,
        input: z.object({
            file_path: z.string().describe('The absolute path to the file to write'),
            content: z.string().describe('The content to write to the file')
        }).partial().passthrough()
    },
    'WebFetch': {
        title: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            if (typeof opts.tool.input.url === 'string') {
                try {
                    const url = new URL(opts.tool.input.url);
                    return url.hostname;
                } catch {
                    return t('tools.names.fetchUrl');
                }
            }
            return t('tools.names.fetchUrl');
        },
        icon: ICON_WEB,
        minimal: true,
        input: z.object({
            url: z.string().url().describe('The URL to fetch content from'),
            prompt: z.string().describe('The prompt to run on the fetched content')
        }).partial().passthrough(),
        extractDescription: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            if (typeof opts.tool.input.url === 'string') {
                try {
                    const url = new URL(opts.tool.input.url);
                    return t('tools.desc.fetchUrlHost', { host: url.hostname });
                } catch {
                    return t('tools.names.fetchUrl');
                }
            }
            return 'Fetch URL';
        }
    },
    'NotebookRead': {
        title: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            if (typeof opts.tool.input.notebook_path === 'string') {
                const path = resolvePath(opts.tool.input.notebook_path, opts.metadata);
                return path;
            }
            return t('tools.names.readNotebook');
        },
        icon: ICON_READ,
        minimal: true,
        input: z.object({
            notebook_path: z.string().describe('The absolute path to the Jupyter notebook file'),
            cell_id: z.string().optional().describe('The ID of a specific cell to read')
        }).partial().passthrough()
    },
    'NotebookEdit': {
        title: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            if (typeof opts.tool.input.notebook_path === 'string') {
                const path = resolvePath(opts.tool.input.notebook_path, opts.metadata);
                return path;
            }
            return t('tools.names.editNotebook');
        },
        icon: ICON_EDIT,
        isMutable: true,
        input: z.object({
            notebook_path: z.string().describe('The absolute path to the notebook file'),
            new_source: z.string().describe('The new source for the cell'),
            cell_id: z.string().optional().describe('The ID of the cell to edit'),
            cell_type: z.enum(['code', 'markdown']).optional().describe('The type of the cell'),
            edit_mode: z.enum(['replace', 'insert', 'delete']).optional().describe('The type of edit to make')
        }).partial().passthrough(),
        extractDescription: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            if (typeof opts.tool.input.notebook_path === 'string') {
                const path = resolvePath(opts.tool.input.notebook_path, opts.metadata);
                const mode = opts.tool.input.edit_mode || 'replace';
                return t('tools.desc.editNotebookMode', { path, mode });
            }
            return t('tools.names.editNotebook');
        }
    },
    'TodoWrite': {
        title: t('tools.names.todoList'),
        icon: ICON_TODO,
        noStatus: true,
        minimal: (opts: { metadata: Metadata | null, tool: ToolCall, messages?: Message[] }) => {
            // Check if there are todos in the input
            if (opts.tool.input?.todos && Array.isArray(opts.tool.input.todos) && opts.tool.input.todos.length > 0) {
                return false; // Has todos, show expanded
            }
            
            // Check if there are todos in the result
            if (opts.tool.result?.newTodos && Array.isArray(opts.tool.result.newTodos) && opts.tool.result.newTodos.length > 0) {
                return false; // Has todos, show expanded
            }
            
            return true; // No todos, render as minimal
        },
        input: z.object({
            todos: z.array(z.object({
                content: z.string().describe('The todo item content'),
                status: z.enum(['pending', 'in_progress', 'completed']).describe('The status of the todo'),
                priority: z.enum(['high', 'medium', 'low']).optional().describe('The priority of the todo'),
                id: z.string().optional().describe('Unique identifier for the todo')
            }).passthrough()).describe('The updated todo list')
        }).partial().passthrough(),
        result: z.object({
            oldTodos: z.array(z.object({
                content: z.string().describe('The todo item content'),
                status: z.enum(['pending', 'in_progress', 'completed']).describe('The status of the todo'),
                priority: z.enum(['high', 'medium', 'low']).optional().describe('The priority of the todo'),
                id: z.string().describe('Unique identifier for the todo')
            }).passthrough()).describe('The old todo list'),
            newTodos: z.array(z.object({
                content: z.string().describe('The todo item content'),
                status: z.enum(['pending', 'in_progress', 'completed']).describe('The status of the todo'),
                priority: z.enum(['high', 'medium', 'low']).optional().describe('The priority of the todo'),
                id: z.string().describe('Unique identifier for the todo')
            }).passthrough()).describe('The new todo list')
        }).partial().passthrough(),
        extractDescription: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            if (Array.isArray(opts.tool.input.todos)) {
                const count = opts.tool.input.todos.length;
                return t('tools.desc.todoListCount', { count });
            }
            return t('tools.names.todoList');
        },
    },
    'WebSearch': {
        title: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            if (typeof opts.tool.input.query === 'string') {
                return opts.tool.input.query;
            }
            return t('tools.names.webSearch');
        },
        icon: ICON_WEB,
        minimal: true,
        input: z.object({
            query: z.string().min(2).describe('The search query to use'),
            allowed_domains: z.array(z.string()).optional().describe('Only include results from these domains'),
            blocked_domains: z.array(z.string()).optional().describe('Never include results from these domains')
        }).partial().passthrough(),
        extractDescription: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            if (typeof opts.tool.input.query === 'string') {
                const query = opts.tool.input.query.length > 30
                    ? opts.tool.input.query.substring(0, 30) + '...'
                    : opts.tool.input.query;
                return t('tools.desc.webSearchQuery', { query });
            }
            return t('tools.names.webSearch');
        }
    },
    'CodexBash': {
        title: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            // Prefer session-provided description (CLI sends "Run `cmd`") — main session & 1.5.0 can show command
            if (opts.tool.description?.startsWith('Run `') && opts.tool.description.endsWith('`')) {
                return opts.tool.description.slice(5, -1);
            }
            // Single read: show file path
            if (opts.tool.input?.parsed_cmd && 
                Array.isArray(opts.tool.input.parsed_cmd) && 
                opts.tool.input.parsed_cmd.length === 1 && 
                opts.tool.input.parsed_cmd[0].type === 'read' &&
                opts.tool.input.parsed_cmd[0].name) {
                const path = resolvePath(opts.tool.input.parsed_cmd[0].name, opts.metadata);
                return path;
            }
            // From input for older messages or when description not set
            if (opts.tool.input?.parsed_cmd?.[0]?.cmd) {
                const cmd = opts.tool.input.parsed_cmd[0].cmd;
                return cmd.length > 60 ? cmd.substring(0, 60) + '…' : cmd;
            }
            if (opts.tool.input?.command) {
                const cmd = Array.isArray(opts.tool.input.command) ? (opts.tool.input.command as string[]).join(' ') : String(opts.tool.input.command);
                if (cmd) return cmd.length > 60 ? cmd.substring(0, 60) + '…' : cmd;
            }
            return t('tools.names.terminal');
        },
        icon: ICON_TERMINAL,
        minimal: true,
        hideDefaultError: true,
        isMutable: true,
        input: z.object({
            command: z.array(z.string()).describe('The command array to execute'),
            cwd: z.string().optional().describe('Current working directory'),
            parsed_cmd: z.array(z.object({
                type: z.string().describe('Type of parsed command (read, write, bash, etc.)'),
                cmd: z.string().optional().describe('The command string'),
                name: z.string().optional().describe('File name or resource name')
            }).passthrough()).optional().describe('Parsed command information')
        }).partial().passthrough(),
        extractSubtitle: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            // For single read commands, show the actual command
            if (opts.tool.input?.parsed_cmd && 
                Array.isArray(opts.tool.input.parsed_cmd) && 
                opts.tool.input.parsed_cmd.length === 1 &&
                opts.tool.input.parsed_cmd[0].type === 'read') {
                const parsedCmd = opts.tool.input.parsed_cmd[0];
                if (parsedCmd.cmd) {
                    // Show the command but truncate if too long
                    const cmd = parsedCmd.cmd;
                    return cmd.length > 50 ? cmd.substring(0, 50) + '...' : cmd;
                }
            }
            // Show the actual command being executed for other cases
            if (opts.tool.input?.parsed_cmd && Array.isArray(opts.tool.input.parsed_cmd) && opts.tool.input.parsed_cmd.length > 0) {
                const parsedCmd = opts.tool.input.parsed_cmd[0];
                if (parsedCmd.cmd) {
                    return parsedCmd.cmd;
                }
            }
            if (opts.tool.input?.command && Array.isArray(opts.tool.input.command)) {
                let cmdArray = opts.tool.input.command;
                // Remove shell wrapper prefix if present (bash/zsh with -lc flag)
                if (cmdArray.length >= 3 && (cmdArray[0] === 'bash' || cmdArray[0] === '/bin/bash' || cmdArray[0] === 'zsh' || cmdArray[0] === '/bin/zsh') && cmdArray[1] === '-lc') {
                    // The actual command is in the third element
                    return cmdArray[2];
                }
                return cmdArray.join(' ');
            }
            return null;
        },
        extractDescription: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            // Provide a description based on the parsed command type
            if (opts.tool.input?.parsed_cmd && 
                Array.isArray(opts.tool.input.parsed_cmd) && 
                opts.tool.input.parsed_cmd.length >= 1) {
                const parsedCmd = opts.tool.input.parsed_cmd[0];
                if (parsedCmd.type === 'read' && parsedCmd.name) {
                    const path = resolvePath(parsedCmd.name, opts.metadata);
                    const basename = path.split('/').pop() || path;
                    return t('tools.desc.readingFile', { file: basename });
                } else if (parsedCmd.type === 'write' && parsedCmd.name) {
                    const path = resolvePath(parsedCmd.name, opts.metadata);
                    const basename = path.split('/').pop() || path;
                    return t('tools.desc.writingFile', { file: basename });
                }
                // For bash/shell: show the actual command (e.g. in Task card)
                if (parsedCmd.cmd) {
                    const cmd = parsedCmd.cmd;
                    return cmd.length > 60 ? cmd.substring(0, 60) + '…' : cmd;
                }
            }
            if (opts.tool.input?.command) {
                const cmd = Array.isArray(opts.tool.input.command)
                    ? (opts.tool.input.command as string[]).join(' ')
                    : String(opts.tool.input.command);
                if (cmd) {
                    return cmd.length > 60 ? cmd.substring(0, 60) + '…' : cmd;
                }
            }
            return t('tools.names.terminal');
        }
    },
    'CodexReasoning': {
        title: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            // Use the title from input if provided
            if (opts.tool.input?.title && typeof opts.tool.input.title === 'string') {
                return opts.tool.input.title;
            }
            return t('tools.names.reasoning');
        },
        icon: ICON_REASONING,
        minimal: true,
        input: z.object({
            title: z.string().describe('The title of the reasoning')
        }).partial().passthrough(),
        result: z.object({
            content: z.string().describe('The reasoning content'),
            status: z.enum(['completed', 'in_progress', 'error']).optional().describe('The status of the reasoning')
        }).partial().passthrough(),
        extractDescription: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            if (opts.tool.input?.title && typeof opts.tool.input.title === 'string') {
                return opts.tool.input.title;
            }
            return t('tools.names.reasoning');
        }
    },
    'GeminiReasoning': {
        title: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            // Use the title from input if provided
            if (opts.tool.input?.title && typeof opts.tool.input.title === 'string') {
                return opts.tool.input.title;
            }
            return t('tools.names.reasoning');
        },
        icon: ICON_REASONING,
        minimal: true,
        input: z.object({
            title: z.string().describe('The title of the reasoning')
        }).partial().passthrough(),
        result: z.object({
            content: z.string().describe('The reasoning content'),
            status: z.enum(['completed', 'in_progress', 'canceled']).optional().describe('The status of the reasoning')
        }).partial().passthrough(),
        extractDescription: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            if (opts.tool.input?.title && typeof opts.tool.input.title === 'string') {
                return opts.tool.input.title;
            }
            return t('tools.names.reasoning');
        }
    },
    'think': {
        title: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            // Use the title from input if provided
            if (opts.tool.input?.title && typeof opts.tool.input.title === 'string') {
                return opts.tool.input.title;
            }
            return t('tools.names.reasoning');
        },
        icon: ICON_REASONING,
        minimal: true,
        input: z.object({
            title: z.string().optional().describe('The title of the thinking'),
            items: z.array(z.any()).optional().describe('Items to think about'),
            locations: z.array(z.any()).optional().describe('Locations to consider')
        }).partial().passthrough(),
        result: z.object({
            content: z.string().optional().describe('The reasoning content'),
            text: z.string().optional().describe('The reasoning text'),
            status: z.enum(['completed', 'in_progress', 'canceled']).optional().describe('The status')
        }).partial().passthrough(),
        extractDescription: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            if (opts.tool.input?.title && typeof opts.tool.input.title === 'string') {
                return opts.tool.input.title;
            }
            return t('tools.names.reasoning');
        }
    },
    'change_title': {
        title: 'Change Title',
        icon: ICON_EDIT,
        minimal: true,
        noStatus: true,
        input: z.object({
            title: z.string().optional().describe('New session title')
        }).partial().passthrough(),
        result: z.object({}).partial().passthrough()
    },
    // Gemini internal tools - should be hidden (minimal)
    'search': {
        title: t('tools.names.search'),
        icon: ICON_SEARCH,
        minimal: true,
        input: z.object({
            items: z.array(z.any()).optional(),
            locations: z.array(z.any()).optional()
        }).partial().passthrough()
    },
    'edit': {
        title: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            // Gemini sends data in nested structure, try multiple locations
            let filePath: string | undefined;
            
            // 1. Check toolCall.content[0].path
            if (opts.tool.input?.toolCall?.content?.[0]?.path) {
                filePath = opts.tool.input.toolCall.content[0].path;
            }
            // 2. Check toolCall.title (has nice "Writing to ..." format)
            else if (opts.tool.input?.toolCall?.title) {
                return opts.tool.input.toolCall.title;
            }
            // 3. Check input[0].path (array format)
            else if (Array.isArray(opts.tool.input?.input) && opts.tool.input.input[0]?.path) {
                filePath = opts.tool.input.input[0].path;
            }
            // 4. Check direct path field
            else if (typeof opts.tool.input?.path === 'string') {
                filePath = opts.tool.input.path;
            }
            
            if (filePath) {
                return resolvePath(filePath, opts.metadata);
            }
            return t('tools.names.editFile');
        },
        icon: ICON_EDIT,
        isMutable: true,
        input: z.object({
            path: z.string().describe('The file path to edit'),
            oldText: z.string().describe('The text to replace'),
            newText: z.string().describe('The new text'),
            type: z.string().optional().describe('Type of edit (diff)')
        }).partial().passthrough()
    },
    'shell': {
        title: t('tools.names.terminal'),
        icon: ICON_TERMINAL,
        minimal: true,
        isMutable: true,
        input: z.object({}).partial().passthrough()
    },
    'execute': {
        title: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            // Gemini sends nice title in toolCall.title
            if (opts.tool.input?.toolCall?.title) {
                // Title is like "rm file.txt [cwd /path] (description)"
                // Extract just the command part before [
                const fullTitle = opts.tool.input.toolCall.title;
                const bracketIdx = fullTitle.indexOf(' [');
                if (bracketIdx > 0) {
                    return fullTitle.substring(0, bracketIdx);
                }
                return fullTitle;
            }
            return t('tools.names.terminal');
        },
        icon: ICON_TERMINAL,
        isMutable: true,
        minimal: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            const input = opts.tool.input;
            const title = input?.toolCall?.title;
            if (typeof title === 'string' && title.trim().length > 0) {
                return false;
            }

            const command = input?.command;
            if (typeof command === 'string' && command.trim().length > 0) {
                return false;
            }
            if (Array.isArray(command) && command.some((part) => typeof part === 'string' && part.trim().length > 0)) {
                return false;
            }

            // No command arguments available: keep terminal tool in compact form.
            return true;
        },
        input: z.object({}).partial().passthrough(),
        extractSubtitle: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            // Extract description from parentheses at the end
            if (opts.tool.input?.toolCall?.title) {
                const title = opts.tool.input.toolCall.title;
                const parenMatch = title.match(/\(([^)]+)\)$/);
                if (parenMatch) {
                    return parenMatch[1];
                }
            }
            return null;
        }
    },
    'CodexPatch': {
        title: t('tools.names.applyChanges'),
        icon: ICON_EDIT,
        minimal: true,
        hideDefaultError: true,
        input: z.object({
            auto_approved: z.boolean().optional().describe('Whether changes were auto-approved'),
            changes: z.record(z.string(), z.object({
                add: z.object({
                    content: z.string()
                }).optional(),
                modify: z.object({
                    old_content: z.string(),
                    new_content: z.string()
                }).optional(),
                delete: z.object({
                    content: z.string()
                }).optional()
            }).passthrough()).describe('File changes to apply')
        }).partial().passthrough(),
        extractSubtitle: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            // Show the first file being modified
            if (opts.tool.input?.changes && typeof opts.tool.input.changes === 'object') {
                const files = Object.keys(opts.tool.input.changes);
                if (files.length > 0) {
                    const path = resolvePath(files[0], opts.metadata);
                    const fileName = path.split('/').pop() || path;
                    if (files.length > 1) {
                        return t('tools.desc.modifyingMultipleFiles', { 
                            file: fileName, 
                            count: files.length - 1 
                        });
                    }
                    return fileName;
                }
            }
            return null;
        },
        extractDescription: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            // Show the number of files being modified
            if (opts.tool.input?.changes && typeof opts.tool.input.changes === 'object') {
                const files = Object.keys(opts.tool.input.changes);
                const fileCount = files.length;
                if (fileCount === 1) {
                    const path = resolvePath(files[0], opts.metadata);
                    const fileName = path.split('/').pop() || path;
                    return t('tools.desc.modifyingFile', { file: fileName });
                } else if (fileCount > 1) {
                    return t('tools.desc.modifyingFiles', { count: fileCount });
                }
            }
            return t('tools.names.applyChanges');
        }
    },
    'GeminiBash': {
        title: t('tools.names.terminal'),
        icon: ICON_TERMINAL,
        minimal: true,
        hideDefaultError: true,
        isMutable: true,
        input: z.object({
            command: z.array(z.string()).describe('The command array to execute'),
            cwd: z.string().optional().describe('Current working directory')
        }).partial().passthrough(),
        extractSubtitle: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            if (opts.tool.input?.command && Array.isArray(opts.tool.input.command)) {
                let cmdArray = opts.tool.input.command;
                // Remove shell wrapper prefix if present (bash/zsh with -lc flag)
                if (cmdArray.length >= 3 && (cmdArray[0] === 'bash' || cmdArray[0] === '/bin/bash' || cmdArray[0] === 'zsh' || cmdArray[0] === '/bin/zsh') && cmdArray[1] === '-lc') {
                    return cmdArray[2];
                }
                return cmdArray.join(' ');
            }
            return null;
        }
    },
    'GeminiPatch': {
        title: t('tools.names.applyChanges'),
        icon: ICON_EDIT,
        minimal: true,
        hideDefaultError: true,
        isMutable: true,
        input: z.object({
            auto_approved: z.boolean().optional().describe('Whether changes were auto-approved'),
            changes: z.record(z.string(), z.object({
                add: z.object({
                    content: z.string()
                }).optional(),
                modify: z.object({
                    old_content: z.string(),
                    new_content: z.string()
                }).optional(),
                delete: z.object({
                    content: z.string()
                }).optional()
            }).passthrough()).describe('File changes to apply')
        }).partial().passthrough(),
        extractSubtitle: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            // Show the first file being modified
            if (opts.tool.input?.changes && typeof opts.tool.input.changes === 'object') {
                const files = Object.keys(opts.tool.input.changes);
                if (files.length > 0) {
                    const path = resolvePath(files[0], opts.metadata);
                    const fileName = path.split('/').pop() || path;
                    if (files.length > 1) {
                        return t('tools.desc.modifyingMultipleFiles', { 
                            file: fileName, 
                            count: files.length - 1 
                        });
                    }
                    return fileName;
                }
            }
            return null;
        },
        extractDescription: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            // Show the number of files being modified
            if (opts.tool.input?.changes && typeof opts.tool.input.changes === 'object') {
                const files = Object.keys(opts.tool.input.changes);
                const fileCount = files.length;
                if (fileCount === 1) {
                    const path = resolvePath(files[0], opts.metadata);
                    const fileName = path.split('/').pop() || path;
                    return t('tools.desc.modifyingFile', { file: fileName });
                } else if (fileCount > 1) {
                    return t('tools.desc.modifyingFiles', { count: fileCount });
                }
            }
            return t('tools.names.applyChanges');
        }
    },
    'CodexDiff': {
        title: t('tools.names.viewDiff'),
        icon: ICON_EDIT,
        minimal: false,  // Show full diff view
        hideDefaultError: true,
        noStatus: true,  // Always successful, stateless like Task
        input: z.object({
            unified_diff: z.string().describe('Unified diff content')
        }).partial().passthrough(),
        result: z.object({
            status: z.literal('completed').describe('Always completed')
        }).partial().passthrough(),
        extractSubtitle: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            // Try to extract filename from unified diff
            if (opts.tool.input?.unified_diff && typeof opts.tool.input.unified_diff === 'string') {
                const diffLines = opts.tool.input.unified_diff.split('\n');
                for (const line of diffLines) {
                    if (line.startsWith('+++ b/') || line.startsWith('+++ ')) {
                        const fileName = line.replace(/^\+\+\+ (b\/)?/, '');
                        const basename = fileName.split('/').pop() || fileName;
                        return basename;
                    }
                }
            }
            return null;
        },
        extractDescription: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            return t('tools.desc.showingDiff');
        }
    },
    'GeminiDiff': {
        title: t('tools.names.viewDiff'),
        icon: ICON_EDIT,
        minimal: false,  // Show full diff view
        hideDefaultError: true,
        noStatus: true,  // Always successful, stateless like Task
        input: z.object({
            unified_diff: z.string().optional().describe('Unified diff content'),
            filePath: z.string().optional().describe('File path'),
            description: z.string().optional().describe('Edit description')
        }).partial().passthrough(),
        result: z.object({
            status: z.literal('completed').describe('Always completed')
        }).partial().passthrough(),
        extractSubtitle: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            // Try to extract filename from filePath first
            if (opts.tool.input?.filePath && typeof opts.tool.input.filePath === 'string') {
                const basename = opts.tool.input.filePath.split('/').pop() || opts.tool.input.filePath;
                return basename;
            }
            // Fall back to extracting from unified diff
            if (opts.tool.input?.unified_diff && typeof opts.tool.input.unified_diff === 'string') {
                const diffLines = opts.tool.input.unified_diff.split('\n');
                for (const line of diffLines) {
                    if (line.startsWith('+++ b/') || line.startsWith('+++ ')) {
                        const fileName = line.replace(/^\+\+\+ (b\/)?/, '');
                        const basename = fileName.split('/').pop() || fileName;
                        return basename;
                    }
                }
            }
            return null;
        },
        extractDescription: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            return t('tools.desc.showingDiff');
        }
    },
    'AskUserQuestion': askUserQuestionConfig,
    'request_user_input': askUserQuestionConfig,
    'ask_user_question': askUserQuestionConfig,
    'Workflow': {
        title: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            const input = opts.tool.input as Record<string, unknown> | undefined;
            const name = input?.title ?? input?.name;
            if (name && typeof name === 'string' && name.trim()) return `Workflow: ${name}`;
            if (opts.tool.description && opts.tool.description.trim()) return opts.tool.description;
            return 'Workflow';
        },
        icon: ICON_TASK,
    },
    'workflow': {
        title: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            const input = opts.tool.input as Record<string, unknown> | undefined;
            const name = input?.title ?? input?.name;
            if (name && typeof name === 'string' && name.trim()) return `Workflow: ${name}`;
            if (opts.tool.description && opts.tool.description.trim()) return opts.tool.description;
            return 'Workflow';
        },
        icon: ICON_TASK,
    },
    'Skill': {
        title: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            const skill = (opts.tool.input as any)?.skill;
            return skill ? `Skill: ${skill}` : t('tools.names.skill');
        },
        icon: ICON_SKILL,
        minimal: true,
        extractDescription: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            const args = (opts.tool.input as any)?.args;
            return args || null;
        },
    },
    /**
     * A message to another of the user's sessions.
     *
     * Named with `display`, the one line Claude Code gives the message to say what it is about;
     * the recipient is the subtitle, because "who is this for" is the other half of reading the card
     * at a glance. The card says how the send ended in a word — a message that never arrived looks
     * exactly like one that did, otherwise, and the transcript is where that has to be visible.
     */
    'SendMessage': {
        title: (opts: { metadata: Metadata | null, tool: ToolCall }) => sendMessageTitle(opts.tool) ?? t('tools.names.sendMessage'),
        extractSubtitle: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            const to = sendMessageRecipient(opts.tool);
            return to ? t('tools.sendMessage.to', { name: to }) : null;
        },
        extractStatus: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            const outcome = sendMessageOutcome(opts.tool.state);
            return t(outcome === 'sent' ? 'tools.sendMessage.sent' : outcome === 'failed' ? 'tools.sendMessage.failed' : 'tools.sendMessage.sending');
        },
        icon: ICON_SEND,
        isMutable: false,
        noStatus: true,
        // Not minimal: a send that failed has to be able to show *why* under its card.
        minimal: false,
        input: z.object({
            to: z.string().optional(),
            summary: z.string().optional(),
            message: z.string().optional(),
            display: z.string().optional(),
        }).partial().passthrough(),
    },
    'ListAgents': {
        title: t('tools.names.listAgents'),
        icon: ICON_AGENTS,
        isMutable: false,
        noStatus: true,
        // Not minimal: the answer to "which agents are there" *is* the result, so it is shown.
        minimal: false,
        input: z.object({}).partial().passthrough(),
    },
    'TaskGet': {
        title: t('tools.names.taskDetails'),
        extractSubtitle: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            const taskId = opts.tool.input?.taskId;
            return typeof taskId === 'string' && taskId ? taskId : null;
        },
        icon: ICON_TASK_DETAIL,
        isMutable: false,
        noStatus: true,
        minimal: true,
        input: z.object({ taskId: z.string().optional() }).partial().passthrough(),
    },
    'EnterWorktree': {
        title: t('tools.names.enterWorktree'),
        extractSubtitle: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            const value = opts.tool.input?.name ?? opts.tool.input?.path;
            return typeof value === 'string' && value ? value : null;
        },
        icon: ICON_WORKTREE,
        isMutable: false,
        noStatus: true,
        minimal: true,
        input: z.object({ name: z.string().optional(), path: z.string().optional() }).partial().passthrough(),
    },
    'ExitWorktree': {
        title: t('tools.names.exitWorktree'),
        // Whether the worktree is kept or thrown away is the whole question of this call.
        extractSubtitle: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            const action = opts.tool.input?.action;
            return typeof action === 'string' && action ? action : null;
        },
        icon: ICON_LEAVE,
        isMutable: false,
        noStatus: true,
        minimal: true,
        input: z.object({ action: z.string().optional() }).partial().passthrough(),
    },
    'PushNotification': {
        title: t('tools.names.notification'),
        extractSubtitle: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            const message = opts.tool.input?.message;
            if (typeof message !== 'string') {
                return null;
            }
            const firstLine = message.split('\n')[0].trim();
            return firstLine.length > 0 ? firstLine : null;
        },
        icon: ICON_NOTIFY,
        isMutable: false,
        noStatus: true,
        minimal: true,
        input: z.object({ message: z.string().optional(), status: z.string().optional() }).partial().passthrough(),
    },
    'DesignSync': {
        title: t('tools.names.designSync'),
        extractSubtitle: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            const method = opts.tool.input?.method;
            return typeof method === 'string' && method ? method : null;
        },
        icon: ICON_DESIGN,
        isMutable: false,
        noStatus: true,
        minimal: true,
        input: z.object({ method: z.string().optional() }).partial().passthrough(),
    },
    'Monitor': {
        title: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            if (opts.tool.description) return opts.tool.description;
            const cmd = typeof opts.tool.input?.command === 'string' ? opts.tool.input.command : '';
            return cmd ? `Watch: ${cmd.slice(0, 60)}` : 'Monitor';
        },
        icon: ICON_MONITOR,
        // Minimal: the watch's time left is drawn once, in the background-task bubble above the
        // input, where every running task's deadline is answered — not again under the message.
        isMutable: false,
        minimal: true,
        input: z.object({
            description: z.string().optional(),
            timeout_ms: z.number().optional(),
            persistent: z.boolean().optional(),
            command: z.string(),
        }).partial().passthrough(),
        extractDescription: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            if (opts.tool.input?.persistent) return `persistent watch, timeout=${opts.tool.input?.timeout_ms || '?'}ms`;
            return `timeout=${opts.tool.input?.timeout_ms || '?'}ms`;
        },
    },
    'CronCreate': {
        title: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            const prompt = typeof opts.tool.input?.prompt === 'string' ? opts.tool.input.prompt : '';
            return prompt.slice(0, 80) || `Cron: ${opts.tool.input?.cron || '?'}`;
        },
        icon: ICON_SCHEDULE,
        // Minimal: the countdown to the next fire is drawn once, in the activity bubble above the
        // input (with every other scheduled job), not again under the message.
        noStatus: true,
        minimal: true,
        input: z.object({
            cron: z.string(),
            prompt: z.string(),
            recurring: z.boolean().optional(),
        }).partial().passthrough(),
        extractDescription: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            const cron = opts.tool.input?.cron;
            const recurring = opts.tool.input?.recurring;
            if (typeof cron === 'string') return `${recurring ? 'recurring' : 'one-shot'} @ ${cron}`;
            return recurring ? 'recurring schedule' : 'one-shot schedule';
        },
    },
    'ToolSearch': {
        title: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            const query = typeof opts.tool.input?.query === 'string' ? opts.tool.input.query : '';
            return query ? `Search tools: ${query}` : 'Tool Search';
        },
        icon: (size: number = 24, color: string = '#000') => <Ionicons name="search-outline" size={size} color={color} />,
        minimal: true,
        noStatus: true,
        input: z.object({
            query: z.string().optional(),
            max_results: z.number().optional(),
        }).partial().passthrough(),
    },
    'TaskOutput': { title: 'Task Output', icon: ICON_TERMINAL, minimal: true, noStatus: true, input: z.object({ task_id: z.string() }).partial().passthrough() },
    'TaskStop':   { title: 'Stop Task',   icon: ICON_TERMINAL, minimal: true, noStatus: true, input: z.object({ task_id: z.string() }).partial().passthrough() },
    'TaskList':  { title: 'Task List',   icon: ICON_TODO,    minimal: true, noStatus: true, input: z.object({}).partial().passthrough() },
    'CronDelete':{ title: 'Delete Cron', icon: ICON_SCHEDULE, minimal: true, noStatus: true, input: z.object({ id: z.string() }).partial().passthrough() },
    'CronList': { title: 'Cron List',    icon: ICON_SCHEDULE, minimal: true, noStatus: true, input: z.object({}).partial().passthrough() },
    'ScheduleWakeup': {
        title: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            const reason = typeof opts.tool.input?.reason === 'string' ? opts.tool.input.reason : '';
            return reason ? `Wakeup: ${reason}` : 'Scheduled Wakeup';
        },
        icon: ICON_SCHEDULE,
        // Not minimal: the card draws the countdown to the wake.
        noStatus: true,
        input: z.object({
            delaySeconds: z.number(),
            reason: z.string(),
            prompt: z.string(),
        }).partial().passthrough(),
        extractDescription: (opts: { metadata: Metadata | null, tool: ToolCall }) => {
            const s = opts.tool.input?.delaySeconds;
            if (typeof s === 'number') return `in ${s}s`;
            return 'scheduled wakeup';
        },
    },
    // The in-CLI Happy Agent harness uses Claude Code's native tool cards above for Claude and
    // OpenAI-compatible models, and this snake_case surface for other providers. Their titles are
    // the primary argument, as the native clients draw a one-line activity row: the command for
    // the shell, the path for a file, the pattern for a search. Older stored envelopes carried
    // the bare tool name in `title`/`description`, which is why these read the arguments rather
    // than trusting those fields.
    'bash': {
        title: ({ tool }: { metadata: Metadata | null; tool: ToolCall }) => {
            const command = typeof tool.input?.command === 'string' ? tool.input.command.trim() : '';
            if (!command) return t('tools.names.terminal');
            const oneLine = command.replace(/\s+/g, ' ');
            return oneLine.length > 80 ? `${oneLine.slice(0, 77)}...` : oneLine;
        },
        icon: ICON_TERMINAL,
        minimal: true,
        hideDefaultError: true,
        isMutable: true,
        input: z.object({
            command: z.string(),
            timeout_ms: z.number().optional(),
        }).partial().passthrough(),
    },
    'read_file': {
        title: ({ metadata, tool }: { metadata: Metadata | null; tool: ToolCall }) => {
            const path = typeof tool.input?.path === 'string' && tool.input.path.trim() ? tool.input.path.trim() : null;
            return path ? resolvePath(path, metadata) : t('tools.names.readFile');
        },
        icon: ICON_READ,
        minimal: true,
        input: z.object({
            path: z.string(),
            offset: z.number().optional(),
            limit: z.number().optional(),
        }).partial().passthrough(),
    },
    'write_file': {
        title: ({ metadata, tool }: { metadata: Metadata | null; tool: ToolCall }) => {
            const path = typeof tool.input?.path === 'string' && tool.input.path.trim() ? tool.input.path.trim() : null;
            return path ? resolvePath(path, metadata) : t('tools.names.writeFile');
        },
        icon: ICON_EDIT,
        minimal: true,
        isMutable: true,
        input: z.object({ path: z.string(), content: z.string() }).partial().passthrough(),
    },
    'edit_file': {
        title: ({ metadata, tool }: { metadata: Metadata | null; tool: ToolCall }) => {
            const path = typeof tool.input?.path === 'string' && tool.input.path.trim() ? tool.input.path.trim() : null;
            return path ? resolvePath(path, metadata) : t('tools.names.editFile');
        },
        icon: ICON_EDIT,
        minimal: true,
        isMutable: true,
        input: z.object({
            path: z.string(),
            old_string: z.string(),
            new_string: z.string(),
            replace_all: z.boolean().optional(),
        }).partial().passthrough(),
    },
    'list_files': {
        title: ({ metadata, tool }: { metadata: Metadata | null; tool: ToolCall }) => {
            const path = typeof tool.input?.path === 'string' && tool.input.path.trim() ? tool.input.path.trim() : null;
            return path ? resolvePath(path, metadata) : t('tools.names.listFiles');
        },
        icon: ICON_SEARCH,
        minimal: true,
        input: z.object({ path: z.string().optional(), depth: z.number().optional() }).partial().passthrough(),
    },
    'search_files': {
        title: ({ tool }: { metadata: Metadata | null; tool: ToolCall }) => {
            const pattern = typeof tool.input?.pattern === 'string' && tool.input.pattern.trim() ? tool.input.pattern.trim() : null;
            return pattern ? pattern : t('tools.names.searchFiles');
        },
        icon: ICON_SEARCH,
        minimal: true,
        input: z.object({ pattern: z.string(), path: z.string().optional() }).partial().passthrough(),
    },
    'exec_command': {
        title: ({ tool }: { metadata: Metadata | null; tool: ToolCall }) => {
            if (tool.description?.trim()) return tool.description.trim();
            return t('tools.names.terminal');
        },
        extractSubtitle: ({ tool }: { metadata: Metadata | null; tool: ToolCall }) => {
            const cmd = typeof tool.input?.cmd === 'string' ? tool.input.cmd.trim() : '';
            if (!cmd) return null;
            return cmd.length > 80 ? `${cmd.slice(0, 77)}...` : cmd;
        },
        icon: ICON_TERMINAL,
        minimal: true,
        hideDefaultError: true,
        isMutable: true,
        input: z.object({
            cmd: z.string().optional(),
            workdir: z.string().optional(),
            yield_time_ms: z.number().optional(),
            max_output_tokens: z.number().optional(),
            session_id: z.number().optional(),
        }).partial().passthrough(),
        result: z.object({
            output: z.string().optional(),
            exit_code: z.number().nullable().optional(),
            session_id: z.number().optional(),
        }).partial().passthrough(),
    },
    'write_stdin': {
        title: t('tools.names.terminal'),
        extractSubtitle: ({ tool }: { metadata: Metadata | null; tool: ToolCall }) => {
            const sessionId = tool.input?.session_id;
            return typeof sessionId === 'number' ? `session ${sessionId}` : null;
        },
        icon: ICON_TERMINAL,
        minimal: true,
        hideDefaultError: true,
        isMutable: true,
        input: z.object({
            session_id: z.number(),
            chars: z.string().optional(),
        }).partial().passthrough(),
    },
    'kill_session': {
        title: t('tools.names.terminal'),
        extractSubtitle: ({ tool }: { metadata: Metadata | null; tool: ToolCall }) => {
            const sessionId = tool.input?.session_id;
            return typeof sessionId === 'number' ? `session ${sessionId}` : null;
        },
        icon: ICON_TERMINAL,
        minimal: true,
        hideDefaultError: true,
        isMutable: true,
        input: z.object({ session_id: z.number() }).partial().passthrough(),
    },
    'apply_patch': {
        title: ({ metadata, tool }: { metadata: Metadata | null; tool: ToolCall }) => {
            const patch = typeof tool.input?.patch === 'string'
                ? tool.input.patch
                : typeof tool.input?.input === 'string'
                    ? tool.input.input
                    : '';
            const files = [...patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)]
                .map((match) => match[1]?.trim())
                .filter((file): file is string => !!file);
            if (files.length === 0) return t('tools.names.applyChanges');
            return resolvePath(files[0]!, metadata);
        },
        extractSubtitle: ({ tool }: { metadata: Metadata | null; tool: ToolCall }) => {
            const patch = typeof tool.input?.patch === 'string'
                ? tool.input.patch
                : typeof tool.input?.input === 'string'
                    ? tool.input.input
                    : '';
            const files = [...patch.matchAll(/^\*\*\* (?:Add|Update|Delete) File: (.+)$/gm)]
                .map((match) => match[1]?.trim())
                .filter((file): file is string => !!file);
            if (files.length <= 1) return null;
            return `${files[0]} +${files.length - 1}`;
        },
        icon: ICON_EDIT,
        minimal: true,
        hideDefaultError: true,
        isMutable: true,
        input: z.object({
            patch: z.string().optional(),
            input: z.string().optional(),
        }).partial().passthrough(),
    },
    'view_image': {
        title: ({ metadata, tool }: { metadata: Metadata | null; tool: ToolCall }) => {
            const path = typeof tool.input?.path === 'string' && tool.input.path.trim() ? tool.input.path.trim() : null;
            return path ? resolvePath(path, metadata) : t('tools.names.readFile');
        },
        icon: ICON_READ,
        minimal: true,
        input: z.object({
            path: z.string(),
            detail: z.string().optional(),
        }).partial().passthrough(),
    },
    'create_agent': {
        title: ({ tool }: { metadata: Metadata | null; tool: ToolCall }) => {
            const description = typeof tool.input?.description === 'string' ? tool.input.description.trim() : '';
            if (description) return description;
            const prompt = typeof tool.input?.prompt === 'string' ? tool.input.prompt.trim() : '';
            if (prompt) {
                const line = prompt.split(/\r?\n/)[0]!.replace(/\s+/g, ' ');
                return line.length > 80 ? `${line.slice(0, 77)}...` : line;
            }
            return t('tools.names.agent');
        },
        // The compact transcript row names the delegated task (title above); harness/model
        // live in the activity rail rather than replacing the row's subject.
        icon: ICON_AGENTS,
        minimal: true,
        input: z.object({
            prompt: z.string(),
            description: z.string().optional(),
            harness: z.string().optional(),
            model: z.string().optional(),
            effort: z.string().optional(),
        }).partial().passthrough(),
    },
} satisfies Record<string, {
    title?: string | ((opts: { metadata: Metadata | null, tool: ToolCall }) => string);
    icon: (size: number, color: string) => React.ReactNode;
    noStatus?: boolean;
    hideDefaultError?: boolean;
    isMutable?: boolean;
    input?: z.ZodObject<any>;
    result?: z.ZodObject<any>;
    minimal?: boolean | ((opts: { metadata: Metadata | null, tool: ToolCall, messages?: Message[] }) => boolean);
    extractDescription?: (opts: { metadata: Metadata | null, tool: ToolCall }) => string;
    extractSubtitle?: (opts: { metadata: Metadata | null, tool: ToolCall }) => string | null;
    extractStatus?: (opts: { metadata: Metadata | null, tool: ToolCall }) => string | null;
}>;

/**
 * Check if a tool is mutable (can potentially modify files)
 * @param toolName The name of the tool to check
 * @returns true if the tool is mutable or unknown, false if it's read-only
 */
export function isMutableTool(toolName: string): boolean {
    const tool = knownTools[toolName as keyof typeof knownTools];
    if (tool) {
        if ('isMutable' in tool) {
            return tool.isMutable === true;
        } else {
            return false;
        }
    }
    // If tool is unknown, assume it's mutable to be safe
    return true;
}
