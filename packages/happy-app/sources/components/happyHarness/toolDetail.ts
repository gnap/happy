import type { AgentWireReview } from '@slopus/happy-wire';
import type { ToolCall } from '@/sync/typesMessage';
import { shellControlDetail } from '@/components/tools/shellControl';
import { toolActivityTerminalCommand, toolActivityTerminalInputSummary } from '@/components/tools/toolActivity';

/**
 * The Happy Harness tool detail model, following official iOS `ToolDetail`
 * (`HappyCore/Agents/ToolDetail.swift`) and Android `ToolCallScreen`:
 *
 * - a typed `presentation` decides the kind and sections first;
 * - without one, the call's own arguments and result are read as the vendor tool they name
 *   (terminal, file read/edit, plan checklist, subagent, message, question, web);
 * - anything else becomes labeled fields, never raw JSON first;
 * - a failed call ends in its error and a reviewed call in its review.
 *
 * The model is pure and language-neutral: headings and known labels are keys the UI translates.
 */
export type HappyHarnessToolDetailStatus = 'running' | 'completed' | 'failed';

export type HappyHarnessToolDetailKind =
    | 'terminal'
    | 'file_edit'
    | 'exploration'
    | 'search'
    | 'web'
    | 'subagent'
    | 'plan'
    | 'message'
    | 'question'
    | 'compaction'
    | 'media'
    | 'artifact'
    | 'tool_call';

export type HappyHarnessToolDetailHeading =
    | 'command'
    | 'input'
    | 'output'
    | 'result'
    | 'error'
    | 'arguments'
    | 'prompt'
    | 'message'
    | 'description'
    | 'content'
    | 'plan'
    | 'explanation'
    | 'sources'
    | 'operations'
    | 'questions'
    | 'patch'
    | 'files'
    | 'review';

export type HappyHarnessToolDetailFieldKey =
    | 'command'
    | 'file'
    | 'folder'
    | 'path'
    | 'workingDirectory'
    | 'url'
    | 'query'
    | 'searched'
    | 'before'
    | 'after'
    | 'title'
    | 'type'
    | 'version'
    | 'model'
    | 'to'
    | 'summary'
    | 'terminal'
    | 'running'
    | 'files'
    | 'task';

export type HappyHarnessToolDetailFieldLabel =
    | { key: HappyHarnessToolDetailFieldKey }
    | { text: string };

export type HappyHarnessToolDetailValue =
    | { type: 'text'; text: string }
    | { type: 'mono'; text: string }
    | { type: 'scalar'; text: string }
    | { type: 'block'; text: string }
    | { type: 'link'; text: string }
    | { type: 'list'; items: HappyHarnessToolDetailValue[] }
    | { type: 'fields'; fields: HappyHarnessToolDetailField[] }
    | { type: 'json'; text: string };

export type HappyHarnessToolDetailField = {
    label: HappyHarnessToolDetailFieldLabel;
    value: HappyHarnessToolDetailValue;
};

export type HappyHarnessToolDetailFileChange = {
    path: string;
    kind: string;
    added: number;
    deleted: number;
    source:
        | { type: 'patch'; patch: string }
        | { type: 'pair'; oldText: string; newText: string }
        | null;
    omittedLines: number;
};

export type HappyHarnessToolDetailOperation = {
    kind: 'list' | 'read' | 'search';
    subject: string;
    detail?: string;
};

export type HappyHarnessToolDetailTodo = {
    text: string;
    state: 'pending' | 'active' | 'done' | 'cancelled';
};

export type HappyHarnessToolDetailLink = {
    title: string;
    url: string;
};

export type HappyHarnessToolDetailQuestion = {
    header?: string;
    question: string;
    answers: string[];
};

export type HappyHarnessToolDetailSection =
    | { type: 'terminal'; command: string; output?: string; stderr?: string; prompt: boolean }
    | { type: 'files'; files: HappyHarnessToolDetailFileChange[]; omittedFiles: number }
    | { type: 'operations'; operations: HappyHarnessToolDetailOperation[] }
    | { type: 'fields'; title?: HappyHarnessToolDetailHeading; fields: HappyHarnessToolDetailField[] }
    | { type: 'text'; title: HappyHarnessToolDetailHeading; body: string }
    | { type: 'code'; title: HappyHarnessToolDetailHeading; text: string; path?: string }
    | { type: 'checklist'; title: HappyHarnessToolDetailHeading; todos: HappyHarnessToolDetailTodo[] }
    | { type: 'links'; links: HappyHarnessToolDetailLink[] }
    | { type: 'questions'; questions: HappyHarnessToolDetailQuestion[] }
    | { type: 'error'; message: string }
    | { type: 'review'; review: AgentWireReview; elevated?: boolean };

export type HappyHarnessToolDetail = {
    kind: HappyHarnessToolDetailKind;
    toolName: string;
    status: HappyHarnessToolDetailStatus;
    sections: HappyHarnessToolDetailSection[];
};

export type HappyHarnessToolDetailInput = {
    name: string;
    status: HappyHarnessToolDetailStatus;
    arguments?: unknown;
    result?: unknown;
    presentation?: unknown;
    review?: AgentWireReview | null;
    elevated?: boolean | null;
};

type RecordValue = Record<string, unknown>;
type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): RecordValue | null {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value as RecordValue
        : null;
}

function arrayOf(value: unknown): unknown[] {
    return Array.isArray(value) ? value : [];
}

function stringValue(value: unknown): string | undefined {
    return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

/** Official `ToolDetail.humanize`: plain words for a tool or argument key. */
export function humanizeToolDetailKey(text: string): string {
    const spaced = text
        .replace(/[_-]+/g, ' ')
        .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
        .replace(/\s+/g, ' ')
        .trim();
    return spaced.length > 0 ? spaced.charAt(0).toUpperCase() + spaced.slice(1) : text;
}

export function humanizeToolDetailName(name: string): string {
    if (name.startsWith('mcp__')) {
        const parts = name.split('__').filter((part) => part.length > 0);
        if (parts.length >= 3) {
            return `${parts[1]} · ${humanizeToolDetailKey(parts.slice(2).join(' ')).toLowerCase()}`;
        }
    }
    return humanizeToolDetailKey(name);
}

const FIELD_LABEL_KEYS: Readonly<Record<string, HappyHarnessToolDetailFieldKey>> = {
    cmd: 'command',
    command: 'command',
    file_path: 'file',
    target_file: 'file',
    path: 'path',
    target_directory: 'folder',
    workdir: 'workingDirectory',
    cwd: 'workingDirectory',
    url: 'url',
    query: 'query',
    title: 'title',
    type: 'type',
    version: 'version',
    model: 'model',
    to: 'to',
    summary: 'summary',
    task: 'task',
    before: 'before',
    after: 'after',
    files: 'files',
};

export function toolDetailFieldLabel(key: string): HappyHarnessToolDetailFieldLabel {
    const mapped = FIELD_LABEL_KEYS[key];
    return mapped ? { key: mapped } : { text: humanizeToolDetailKey(key) };
}

const ORDER = [
    'title', 'subject', 'description', 'task_name', 'name', 'command', 'cmd', 'chars', 'file_path',
    'target_file', 'path', 'target_directory', 'pattern', 'query', 'url', 'to', 'target', 'agentId',
    'model', 'provider',
];

function orderedEntries(object: Record<string, unknown>): Array<[string, unknown]> {
    return Object.entries(object).sort(([left], [right]) => {
        const leftIndex = ORDER.indexOf(left);
        const rightIndex = ORDER.indexOf(right);
        const a = leftIndex < 0 ? ORDER.length : leftIndex;
        const b = rightIndex < 0 ? ORDER.length : rightIndex;
        return a !== b ? a - b : left < right ? -1 : left > right ? 1 : 0;
    });
}

const MONO_KEYS = new Set([
    'command', 'cmd', 'file_path', 'target_file', 'target_directory', 'path', 'pattern', 'glob',
    'workdir', 'cwd', 'agentId', 'agent_id', 'id', 'taskId', 'task_id', 'session_id', 'model',
    'provider', 'chars', 'type', 'name',
]);

function sortJson(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(sortJson);
    const record = asRecord(value);
    if (!record) return value;
    const sorted: Record<string, unknown> = {};
    for (const key of Object.keys(record).sort()) sorted[key] = sortJson(record[key]);
    return sorted;
}

export function prettyToolDetailJson(value: unknown): string {
    try {
        return JSON.stringify(sortJson(value), null, 2) ?? '';
    } catch {
        return String(value);
    }
}

function formatNumber(value: number): string {
    return Number.isInteger(value) ? String(value) : String(value);
}

function isHttpLink(text: string): boolean {
    return (text.startsWith('https://') || text.startsWith('http://')) && !text.includes(' ');
}

function looksLikePath(text: string): boolean {
    return !text.includes(' ') && (text.startsWith('/') || text.startsWith('./') || text.startsWith('~/'));
}

/** A raw value as a readable field value (official `ToolDetail.value`). */
export function toolDetailValue(
    value: unknown,
    key = '',
    depth = 0,
): HappyHarnessToolDetailValue {
    if (value === null) return { type: 'scalar', text: 'null' };
    if (typeof value === 'boolean') return { type: 'scalar', text: value ? 'true' : 'false' };
    if (typeof value === 'number') return { type: 'scalar', text: formatNumber(value) };
    if (typeof value === 'string') {
        if (value.includes('\n') || value.length > 120) return { type: 'block', text: value };
        if (isHttpLink(value)) return { type: 'link', text: value };
        if (MONO_KEYS.has(key) || looksLikePath(value)) return { type: 'mono', text: value };
        return { type: 'text', text: value };
    }
    if (Array.isArray(value)) {
        if (value.length === 0) return { type: 'scalar', text: '[]' };
        if (depth >= 2 || value.length > 50) return { type: 'json', text: prettyToolDetailJson(value) };
        return {
            type: 'list',
            items: value.map((item) => toolDetailValue(item, key, depth + 1)),
        };
    }
    const record = asRecord(value);
    if (record) {
        const keys = Object.keys(record);
        if (keys.length === 0) return { type: 'scalar', text: '{}' };
        if (depth >= 2) return { type: 'json', text: prettyToolDetailJson(record) };
        return {
            type: 'fields',
            fields: orderedEntries(record).map(([entryKey, entryValue]) => ({
                label: toolDetailFieldLabel(entryKey),
                value: toolDetailValue(entryValue, entryKey, depth + 1),
            })),
        };
    }
    return { type: 'text', text: String(value) };
}

function contentText(value: unknown): string | null {
    const items = arrayOf(value);
    if (items.length === 0) return null;
    const texts: string[] = [];
    for (const item of items) {
        const record = asRecord(item);
        if (!record || record.type !== 'text' || typeof record.text !== 'string') return null;
        texts.push(record.text);
    }
    return texts.join('\n\n');
}

export type HappyHarnessToolResultBody =
    | { type: 'text'; text: string }
    | { type: 'fields'; fields: HappyHarnessToolDetailField[] };

function textBody(text: string): HappyHarnessToolResultBody | null {
    const trimmed = text.trim();
    if (trimmed.length === 0) return null;
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
        try {
            const parsed: unknown = JSON.parse(trimmed);
            if (parsed !== null && typeof parsed === 'object') {
                const content = contentText(parsed);
                if (content !== null) return { type: 'text', text: content };
                const value = toolDetailValue(parsed);
                if (value.type === 'fields') return { type: 'fields', fields: value.fields };
                if (value.type === 'list') {
                    return {
                        type: 'fields',
                        fields: value.items.map((item, index) => ({
                            label: { text: String(index + 1) },
                            value: item,
                        })),
                    };
                }
            }
        } catch {
            // Plain text that merely begins with a bracket stays text.
        }
    }
    return { type: 'text', text };
}

/** What a raw result says, read as a person would (official `ToolDetail.resultBody`). */
export function toolDetailResultBody(result: unknown): HappyHarnessToolResultBody | null {
    if (result === undefined || result === null) return null;
    if (typeof result === 'string') return textBody(result);
    const record = asRecord(result);
    if (record) {
        if ('output' in record) {
            const rest = Object.entries(record).filter(([key, value]) => key !== 'output' && value !== null && value !== undefined);
            if (rest.length === 0) return toolDetailResultBody(record.output);
        }
        if ('content' in record) {
            const content = contentText(record.content);
            if (content !== null && Object.keys(record).length <= 2) return textBody(content);
        }
        const value = toolDetailValue(result);
        if (value.type === 'fields') return value.fields.length > 0 ? { type: 'fields', fields: value.fields } : null;
        return { type: 'text', text: prettyToolDetailJson(result) };
    }
    if (Array.isArray(result)) {
        const content = contentText(result);
        if (content !== null) return textBody(content);
        const value = toolDetailValue(result);
        if (value.type === 'list') {
            return {
                type: 'fields',
                fields: value.items.map((item, index) => ({
                    label: { text: String(index + 1) },
                    value: item,
                })),
            };
        }
        return { type: 'text', text: prettyToolDetailJson(result) };
    }
    const scalar = toolDetailValue(result);
    return scalar.type === 'scalar' || scalar.type === 'text' || scalar.type === 'mono' || scalar.type === 'link'
        ? { type: 'text', text: scalar.text }
        : null;
}

function fallbackFieldLabel(label: HappyHarnessToolDetailFieldLabel): string {
    return 'key' in label ? humanizeToolDetailKey(label.key) : label.text;
}

function plainValue(value: HappyHarnessToolDetailValue): string {
    switch (value.type) {
        case 'text':
        case 'mono':
        case 'scalar':
        case 'block':
        case 'link':
        case 'json':
            return value.text;
        case 'list':
            return value.items.map(plainValue).join(', ');
        case 'fields':
            return value.fields.map((field) => `${fallbackFieldLabel(field.label)}: ${plainValue(field.value)}`).join(', ');
    }
}

/** A result's words as the plain text the detail screen shows (official `ToolDetail.output`). */
export function toolDetailOutputText(result: unknown): string | null {
    const body = toolDetailResultBody(result);
    if (!body) return null;
    if (body.type === 'text') return body.text;
    return body.fields
        .map((field) => `${fallbackFieldLabel(field.label)}: ${plainValue(field.value)}`)
        .join('\n');
}

/** A failed result's error message (official `ToolDetail.errorText`). */
export function toolDetailErrorText(result: unknown): string | null {
    const record = asRecord(result);
    if (record && record.error !== null && record.error !== undefined) {
        const error = record.error;
        if (typeof error === 'string') return error;
        const errorRecord = asRecord(error);
        if (typeof errorRecord?.message === 'string') return errorRecord.message;
        return prettyToolDetailJson(error);
    }
    return toolDetailOutputText(result);
}

type TerminalResult = { stdout?: string; stderr?: string };

function terminalResult(result: unknown): TerminalResult {
    const record = asRecord(result);
    const stdout = stringValue(record?.stdout) ?? stringValue(record?.output);
    const stderr = stringValue(record?.stderr);
    if (stdout !== undefined || stderr !== undefined) {
        return {
            ...(stdout !== undefined ? { stdout } : {}),
            ...(stderr !== undefined ? { stderr } : {}),
        };
    }
    const text = toolDetailOutputText(result);
    return text !== null ? { stdout: text } : {};
}

function fileChangeFromPresentation(file: JsonRecord): HappyHarnessToolDetailFileChange {
    const path = stringValue(file.path) ?? 'file';
    const kind = stringValue(file.kind) ?? 'update';
    const hunks = arrayOf(file.hunks).map(asRecord).filter(Boolean) as JsonRecord[];
    let added = numberValue(file.added);
    let deleted = numberValue(file.deleted);
    if (added === undefined || deleted === undefined) {
        let countedAdded = 0;
        let countedDeleted = 0;
        for (const hunk of hunks) {
            for (const rawLine of arrayOf(hunk.lines)) {
                const line = asRecord(rawLine);
                if (line?.kind === 'add') countedAdded += 1;
                else if (line?.kind === 'delete') countedDeleted += 1;
            }
        }
        added = added ?? countedAdded;
        deleted = deleted ?? countedDeleted;
    }
    let source: HappyHarnessToolDetailFileChange['source'] = null;
    if (hunks.length > 0) {
        const lines: string[] = [`diff --git a/${path} b/${path}`];
        if (kind === 'add') lines.push('new file mode 100644');
        if (kind === 'delete') lines.push('deleted file mode 100644');
        lines.push(kind === 'add' ? '--- /dev/null' : `--- a/${path}`);
        lines.push(kind === 'delete' ? '+++ /dev/null' : `+++ b/${path}`);
        for (const hunk of hunks) {
            const hunkLines = arrayOf(hunk.lines).map(asRecord).filter(Boolean) as JsonRecord[];
            const oldCount = hunkLines.filter((line) => line.kind !== 'add').length;
            const newCount = hunkLines.filter((line) => line.kind !== 'delete').length;
            lines.push(`@@ -${numberValue(hunk.oldStart) ?? 1},${oldCount} +${numberValue(hunk.newStart) ?? 1},${newCount} @@`);
            for (const line of hunkLines) {
                const marker = line.kind === 'add' ? '+' : line.kind === 'delete' ? '-' : ' ';
                lines.push(marker + String(line.text ?? '').replace(/\n/g, ' '));
            }
        }
        source = { type: 'patch', patch: `${lines.join('\n')}\n` };
    }
    return {
        path,
        kind,
        added: added ?? 0,
        deleted: deleted ?? 0,
        source,
        omittedLines: numberValue(file.omittedLines) ?? 0,
    };
}

function operationFromPresentation(operation: JsonRecord): HappyHarnessToolDetailOperation {
    if (operation.kind === 'list') {
        return { kind: 'list', subject: stringValue(operation.target) ?? '' };
    }
    if (operation.kind === 'read') {
        return { kind: 'read', subject: stringValue(operation.name) ?? '' };
    }
    const query = stringValue(operation.query);
    const command = stringValue(operation.command);
    const subject = query ?? command ?? '';
    const path = stringValue(operation.path);
    const detail = [path, query === undefined ? command : undefined]
        .find((value): value is string => typeof value === 'string' && value.length > 0 && value !== subject);
    return {
        kind: 'search',
        subject,
        ...(detail ? { detail } : {}),
    };
}

function parseTodoState(raw: unknown): HappyHarnessToolDetailTodo['state'] {
    switch (stringValue(raw)?.toLowerCase()) {
        case 'completed':
        case 'done':
        case 'complete':
            return 'done';
        case 'in_progress':
        case 'in-progress':
        case 'active':
        case 'running':
            return 'active';
        case 'cancelled':
        case 'canceled':
        case 'deleted':
            return 'cancelled';
        default:
            return 'pending';
    }
}

function parseQuestionsFromArguments(args: Record<string, unknown>): Array<{
    id: string;
    header?: string;
    question: string;
}> {
    const nested = asRecord(args.input) ?? args;
    const rawQuestions = Array.isArray(nested.questions) ? nested.questions : [];
    const questions: Array<{ id: string; header?: string; question: string }> = [];
    rawQuestions.forEach((raw, index) => {
        const record = asRecord(raw);
        if (!record) return;
        const question = stringValue(record.question) ?? stringValue(record.header);
        if (!question) return;
        const header = stringValue(record.header);
        questions.push({
            id: stringValue(record.id) ?? `q${index}`,
            ...(header ? { header } : {}),
            question,
        });
    });
    return questions;
}

function parseAnswers(result: unknown, questions: Array<{ id: string; header?: string; question: string }>): Record<string, string[]> {
    const answers: Record<string, string[]> = {};
    const record = asRecord(result);
    const rawAnswers = asRecord(record?.answers);
    if (rawAnswers) {
        for (const [key, value] of Object.entries(rawAnswers)) {
            if (Array.isArray(value)) {
                answers[key] = value.filter((item): item is string => typeof item === 'string');
            } else if (typeof value === 'string') {
                answers[key] = [value];
            }
        }
        return answers;
    }
    const text = toolDetailOutputText(result);
    if (!text) return answers;
    for (const line of text.split(/\r?\n/)) {
        const match = /^(.*?):\s*(.+)$/.exec(line.trim());
        if (!match) continue;
        const label = match[1]!.trim();
        const prompt = questions.find((question) => question.header === label || question.question === label || question.id === label);
        if (prompt) answers[prompt.id] = [match[2]!.trim()];
    }
    return answers;
}

const TERMINAL_TOOL_NAMES = new Set([
    'bash', 'codexbash', 'geminibash', 'powershell', 'shell', 'exec_command', 'execute',
    'run_terminal_command', 'monitor',
]);

function preferredOutputText(result: unknown): string | null {
    const record = asRecord(result);
    if (record) {
        const fileRecord = asRecord(record.file);
        const direct = stringValue(record.content)
            ?? stringValue(record.text)
            ?? stringValue(record.output)
            ?? stringValue(fileRecord?.content);
        if (direct !== undefined) return direct;
    }
    return toolDetailOutputText(result);
}

class DetailBuilder {
    readonly name: string;
    readonly args: Record<string, unknown>;
    readonly result: unknown;
    readonly status: HappyHarnessToolDetailStatus;
    readonly sections: HappyHarnessToolDetailSection[] = [];
    private readonly used = new Set<string>();

    constructor(name: string, args: Record<string, unknown>, result: unknown, status: HappyHarnessToolDetailStatus) {
        this.name = name;
        this.args = args;
        this.result = result;
        this.status = status;
    }

    private take(...keys: string[]): string | undefined {
        for (const key of keys) {
            const value = this.args[key];
            if (typeof value === 'string' && value.length > 0) {
                this.used.add(key);
                return value;
            }
        }
        return undefined;
    }

    private takeNumber(...keys: string[]): number | undefined {
        for (const key of keys) {
            const value = this.args[key];
            if (typeof value === 'number' && Number.isFinite(value)) {
                this.used.add(key);
                return value;
            }
        }
        return undefined;
    }

    build(presentationValue: unknown): HappyHarnessToolDetailKind {
        const presentation = asRecord(presentationValue);
        if (presentation) {
            const fromPresentation = this.fromPresentation(presentation);
            if (fromPresentation) return fromPresentation;
        }
        return this.buildFromArguments();
    }

    private fromPresentation(presentation: Record<string, unknown>): HappyHarnessToolDetailKind | null {
        const type = stringValue(presentation.type);
        if (!type) return null;
        switch (type) {
            case 'exec_command': {
                const result = terminalResult(this.result);
                const presentedOutput = stringValue(presentation.output);
                const output = this.status === 'running'
                    ? undefined
                    : this.status === 'failed'
                        ? presentedOutput
                        : presentedOutput ?? result.stdout;
                this.sections.push({
                    type: 'terminal',
                    command: stringValue(presentation.command) ?? toolActivityTerminalCommand({
                        name: this.name,
                        input: this.args,
                    } as Pick<ToolCall, 'name' | 'input'>) ?? '',
                    ...(output !== undefined ? { output } : {}),
                    ...(this.status !== 'running' && result.stderr !== undefined ? { stderr: result.stderr } : {}),
                    prompt: true,
                });
                if (this.status === 'failed' && presentedOutput === undefined) {
                    const error = toolDetailErrorText(this.result);
                    if (error) this.sections.push({ type: 'error', message: error });
                }
                return 'terminal';
            }
            case 'background_terminal_interaction': {
                const input = stringValue(presentation.input) ?? '';
                this.sections.push({ type: 'terminal', command: input, prompt: false });
                const command = stringValue(presentation.command);
                if (command) {
                    this.sections.push({
                        type: 'fields',
                        fields: [{ label: { key: 'terminal' }, value: { type: 'mono', text: command } }],
                    });
                }
                this.outcome();
                return 'terminal';
            }
            case 'file_diff': {
                const files = arrayOf(presentation.files).map(asRecord).filter(Boolean) as JsonRecord[];
                this.sections.push({
                    type: 'files',
                    files: files.map(fileChangeFromPresentation),
                    omittedFiles: numberValue(presentation.omittedFiles) ?? 0,
                });
                if (this.status === 'failed') {
                    const error = toolDetailErrorText(this.result);
                    if (error) this.sections.push({ type: 'error', message: error });
                }
                return 'file_edit';
            }
            case 'exploration': {
                const operations = arrayOf(presentation.operations).map(asRecord).filter(Boolean) as JsonRecord[];
                const mapped = operations.map(operationFromPresentation);
                this.sections.push({ type: 'operations', operations: mapped });
                const read = mapped.length === 1 && mapped[0]!.kind === 'read' ? mapped[0]!.subject : undefined;
                if (this.status === 'failed') {
                    this.outcome();
                } else {
                    const output = preferredOutputText(this.result);
                    if (output !== null) {
                        this.sections.push({
                            type: 'code',
                            title: read ? 'content' : 'result',
                            text: output,
                            ...(read ? { path: read } : {}),
                        });
                    }
                }
                return 'exploration';
            }
            case 'search': {
                const target = stringValue(presentation.target);
                const fields: HappyHarnessToolDetailField[] = [{
                    label: { key: 'query' },
                    value: { type: 'text', text: stringValue(presentation.query) ?? '' },
                }];
                if (target) {
                    fields.push({
                        label: { key: 'searched' },
                        value: { type: 'text', text: target === 'x' ? 'X' : target === 'web' ? 'Web' : target },
                    });
                }
                this.sections.push({ type: 'fields', fields });
                const sources = arrayOf(presentation.sources).map(asRecord).filter(Boolean) as JsonRecord[];
                if (sources.length > 0) {
                    this.sections.push({
                        type: 'links',
                        links: sources.flatMap((source) => {
                            const url = stringValue(source.url);
                            if (!url) return [];
                            return [{ title: stringValue(source.title) ?? url, url }];
                        }),
                    });
                }
                this.outcome();
                return 'search';
            }
            case 'agent_spawn': {
                const model = asRecord(presentation.model);
                if (model) {
                    this.sections.push({
                        type: 'fields',
                        fields: [{
                            label: { key: 'model' },
                            value: { type: 'text', text: stringValue(model.name) ?? stringValue(model.modelId) ?? '' },
                        }],
                    });
                }
                // A typed spawn keeps its argument sections even when its name is not one of
                // the subagent family; the presentation decides the kind.
                this.buildFromArguments();
                return 'subagent';
            }
            case 'compaction': {
                const fields: HappyHarnessToolDetailField[] = [];
                const before = numberValue(presentation.tokensBefore);
                const after = numberValue(presentation.tokensAfter);
                if (before !== undefined) {
                    fields.push({ label: { key: 'before' }, value: { type: 'scalar', text: formatCompactTokens(before) } });
                }
                if (after !== undefined) {
                    fields.push({ label: { key: 'after' }, value: { type: 'scalar', text: formatCompactTokens(after) } });
                }
                if (fields.length > 0) this.sections.push({ type: 'fields', fields });
                return 'compaction';
            }
            case 'media': {
                const items = arrayOf(presentation.items).map(asRecord).filter(Boolean) as JsonRecord[];
                const files = items.map((item) => {
                    const source = asRecord(item.source);
                    return stringValue(source?.path) ?? stringValue(item.name) ?? '';
                }).filter((name) => name.length > 0);
                if (files.length > 0) {
                    this.sections.push({
                        type: 'fields',
                        fields: [{
                            label: { key: 'files' },
                            value: { type: 'list', items: files.map((file) => ({ type: 'mono', text: file })) },
                        }],
                    });
                }
                return 'media';
            }
            case 'artifact': {
                const fields: HappyHarnessToolDetailField[] = [];
                const title = stringValue(presentation.title);
                const artifactType = stringValue(presentation.artifactType);
                const version = numberValue(presentation.version);
                if (title) fields.push({ label: { key: 'title' }, value: { type: 'text', text: title } });
                if (artifactType) fields.push({ label: { key: 'type' }, value: { type: 'text', text: artifactType } });
                if (version !== undefined) fields.push({ label: { key: 'version' }, value: { type: 'scalar', text: String(version) } });
                if (fields.length > 0) this.sections.push({ type: 'fields', fields });
                return 'artifact';
            }
            case 'page': {
                const fields: HappyHarnessToolDetailField[] = [];
                const title = stringValue(presentation.title);
                const url = stringValue(presentation.url);
                if (title) fields.push({ label: { key: 'title' }, value: { type: 'text', text: title } });
                if (url) fields.push({ label: { key: 'url' }, value: { type: 'link', text: url } });
                if (fields.length > 0) this.sections.push({ type: 'fields', fields });
                return 'web';
            }
            case 'user_input': {
                const questions = arrayOf(presentation.questions).map(asRecord).filter(Boolean) as JsonRecord[];
                const answers = asRecord(presentation.answers) ?? {};
                const mapped = questions.map((question, index) => {
                    const id = stringValue(question.id) ?? `q${index}`;
                    const answersForQuestion = arrayOf(answers[id]).filter((answer): answer is string => typeof answer === 'string');
                    return {
                        ...(stringValue(question.header) ? { header: stringValue(question.header)! } : {}),
                        question: stringValue(question.question) ?? stringValue(question.header) ?? '',
                        answers: answersForQuestion,
                    };
                }).filter((question) => question.question.length > 0);
                if (mapped.length > 0) this.sections.push({ type: 'questions', questions: mapped });
                this.outcome();
                return 'question';
            }
            case 'gen_ui': {
                return 'media';
            }
            default:
                return null;
        }
    }

    private buildFromArguments(): HappyHarnessToolDetailKind {
        const lower = this.name.toLowerCase();
        if (TERMINAL_TOOL_NAMES.has(lower)) {
            let command = toolActivityTerminalCommand({
                name: this.name,
                input: this.args,
            } as Pick<ToolCall, 'name' | 'input'>);
            if (command) {
                this.used.add('command');
                this.used.add('cmd');
                this.used.add('parsed_cmd');
                this.used.add('toolCall');
            } else {
                command = this.take('command', 'cmd') ?? null;
            }
            const resolvedCommand = command ?? '';
            const result = terminalResult(this.result);
            const failed = this.status === 'failed';
            this.sections.push({
                type: 'terminal',
                command: resolvedCommand,
                ...(!failed && this.status !== 'running' && result.stdout !== undefined ? { output: result.stdout } : {}),
                ...(!failed && result.stderr !== undefined ? { stderr: result.stderr } : {}),
                prompt: true,
            });
            if (failed) {
                const error = toolDetailErrorText(this.result);
                if (error) this.sections.push({ type: 'error', message: error });
            }
            this.rest();
            return 'terminal';
        }
        if (lower === 'write_stdin' || lower === 'send_command_input' || lower === 'bashinput' || lower === 'taskinput') {
            const typed = this.take('chars', 'input', 'text') ?? toolActivityTerminalInputSummary({
                name: this.name,
                input: this.args,
            } as Pick<ToolCall, 'name' | 'input'>) ?? '';
            this.sections.push({ type: 'terminal', command: typed, prompt: false });
            this.rest();
            this.outcome('output');
            return 'terminal';
        }
        if (lower === 'read' || lower === 'read_file' || lower === 'view_image' || lower === 'read_many') {
            const path = this.take('file_path', 'target_file', 'path', 'filePath')
                ?? (() => {
                    const locations = arrayOf(this.args.locations);
                    const first = asRecord(locations[0]);
                    const found = stringValue(first?.path);
                    if (found) this.used.add('locations');
                    return found;
                })()
                ?? '';
            this.sections.push({ type: 'operations', operations: [{ kind: 'read', subject: path }] });
            this.rest();
            if (this.status === 'failed') {
                this.outcome();
            } else {
                const record = asRecord(this.result);
                if (lower === 'view_image' && (typeof record?.data === 'string' || asRecord(record?.image))) {
                    // An image block is rendered by the media presentation; do not dump base64.
                    const fields: HappyHarnessToolDetailField[] = [];
                    const mime = stringValue(record?.mime_type) ?? stringValue(record?.mimeType);
                    if (mime) fields.push({ label: { key: 'type' }, value: { type: 'text', text: mime } });
                    if (fields.length > 0) this.sections.push({ type: 'fields', title: 'result', fields });
                } else {
                    const output = preferredOutputText(this.result);
                    if (output !== null) {
                        this.sections.push({ type: 'code', title: 'content', text: output, ...(path ? { path } : {}) });
                    }
                }
            }
            return 'exploration';
        }
        if (lower === 'list_dir' || lower === 'glob' || lower === 'grep' || lower === 'ls'
            || lower === 'list_files' || lower === 'search_files') {
            const kind: HappyHarnessToolDetailOperation['kind'] = lower === 'list_dir' || lower === 'ls' || lower === 'list_files'
                ? 'list'
                : 'search';
            const subject = this.take('pattern', 'target_directory', 'path', 'query') ?? '';
            const detail = kind === 'search' ? this.take('path') : undefined;
            this.sections.push({ type: 'operations', operations: [{ kind, subject, ...(detail ? { detail } : {}) }] });
            this.rest();
            if (this.status === 'failed') {
                this.outcome();
            } else {
                const record = asRecord(this.result);
                const listText = Array.isArray(record?.matches)
                    ? record.matches.filter((item): item is string => typeof item === 'string').join('\n')
                    : Array.isArray(record?.files)
                        ? record.files.filter((item): item is string => typeof item === 'string').join('\n')
                        : Array.isArray(record?.entries)
                            ? record.entries.filter((item): item is string => typeof item === 'string').join('\n')
                            : '';
                const output = stringValue(record?.text)
                    ?? stringValue(record?.output)
                    ?? (listText.length > 0 ? listText : toolDetailOutputText(this.result));
                if (output !== null && output.length > 0) {
                    this.sections.push({ type: 'code', title: 'result', text: output });
                }
            }
            return 'exploration';
        }
        if (lower === 'edit' || lower === 'search_replace' || lower === 'edit_file' || lower === 'multi_edit' || lower === 'multiedit') {
            const path = this.take('file_path', 'path', 'filePath') ?? '';
            if (lower === 'multi_edit' || lower === 'multiedit') {
                const edits = arrayOf(this.args.edits).map(asRecord).filter(Boolean) as RecordValue[];
                this.used.add('edits');
                const files = edits.map((edit) => {
                    const oldText = typeof edit.old_string === 'string' ? edit.old_string : typeof edit.oldText === 'string' ? edit.oldText : '';
                    const newText = typeof edit.new_string === 'string' ? edit.new_string : typeof edit.newText === 'string' ? edit.newText : '';
                    return {
                        path,
                        kind: 'update',
                        added: 0,
                        deleted: 0,
                        source: { type: 'pair' as const, oldText, newText },
                        omittedLines: 0,
                    };
                });
                this.sections.push({
                    type: 'files',
                    files: files.length > 0 ? files : [{
                        path,
                        kind: 'update',
                        added: 0,
                        deleted: 0,
                        source: { type: 'pair', oldText: '', newText: '' },
                        omittedLines: 0,
                    }],
                    omittedFiles: 0,
                });
            } else {
                const oldText = this.take('old_string', 'oldText', 'search') ?? '';
                const newText = this.take('new_string', 'newText', 'replace') ?? '';
                this.sections.push({
                    type: 'files',
                    files: [{
                        path,
                        kind: 'update',
                        added: 0,
                        deleted: 0,
                        source: { type: 'pair', oldText, newText },
                        omittedLines: 0,
                    }],
                    omittedFiles: 0,
                });
            }
            this.rest();
            this.outcome();
            return 'file_edit';
        }
        if (lower === 'write' || lower === 'write_file') {
            const path = this.take('file_path', 'path', 'filePath') ?? '';
            const content = this.take('content', 'contents') ?? '';
            this.sections.push({
                type: 'files',
                files: [{
                    path,
                    kind: 'add',
                    added: 0,
                    deleted: 0,
                    source: { type: 'pair', oldText: '', newText: content },
                    omittedLines: 0,
                }],
                omittedFiles: 0,
            });
            this.rest();
            this.outcome();
            return 'file_edit';
        }
        if (lower === 'apply_patch') {
            const patch = this.take('input', 'patch');
            if (patch) this.sections.push({ type: 'code', title: 'patch', text: patch });
            this.rest();
            this.outcome();
            return 'file_edit';
        }
        if (lower === 'update_plan' || lower === 'todo_write' || lower === 'todowrite') {
            const rawItems = Array.isArray(this.args.plan)
                ? this.args.plan
                : Array.isArray(this.args.todos) ? this.args.todos : [];
            this.used.add('plan');
            this.used.add('todos');
            const todos: HappyHarnessToolDetailTodo[] = [];
            for (const raw of rawItems) {
                const item = asRecord(raw);
                if (!item) continue;
                const text = stringValue(item.step)
                    ?? stringValue(item.content)
                    ?? stringValue(item.subject)
                    ?? stringValue(item.id);
                if (!text) continue;
                todos.push({ text, state: parseTodoState(item.status) });
            }
            const explanation = this.take('explanation');
            if (explanation) this.sections.push({ type: 'text', title: 'explanation', body: explanation });
            if (todos.length > 0) this.sections.push({ type: 'checklist', title: 'plan', todos });
            this.rest();
            if (this.status === 'failed') this.outcome();
            return 'plan';
        }
        if (['agent', 'spawn_agent', 'spawn_subagent', 'create_agent', 'create_subtask', 'task'].includes(lower)) {
            const fields: HappyHarnessToolDetailField[] = [];
            const title = this.take('title', 'task_name', 'description');
            const model = this.take('model');
            if (title) fields.push({ label: { key: 'task' }, value: { type: 'text', text: title } });
            if (model) fields.push({ label: { key: 'model' }, value: { type: 'mono', text: model } });
            if (fields.length > 0) this.sections.push({ type: 'fields', fields });
            const prompt = this.take('prompt', 'message', 'initialMessage', 'instructions');
            if (prompt) this.sections.push({ type: 'text', title: 'prompt', body: prompt });
            this.rest();
            this.outcome();
            return 'subagent';
        }
        if (['send_agent_message', 'sendmessage', 'send_message', 'followup_task', 'send_bot_message'].includes(lower)) {
            const fields: HappyHarnessToolDetailField[] = [];
            const to = this.take('to', 'target', 'agentId', 'agent_id', 'botId', 'toAgentId');
            const summary = this.take('summary');
            if (to) fields.push({ label: { key: 'to' }, value: { type: 'mono', text: to } });
            if (summary) fields.push({ label: { key: 'summary' }, value: { type: 'text', text: summary } });
            if (fields.length > 0) this.sections.push({ type: 'fields', fields });
            const message = this.take('message', 'text', 'content');
            if (message) this.sections.push({ type: 'text', title: 'message', body: message });
            this.rest();
            this.outcome();
            return 'message';
        }
        if (lower === 'webfetch' || lower === 'web_fetch') {
            const url = this.take('url');
            if (url) this.sections.push({
                type: 'fields',
                fields: [{ label: { key: 'url' }, value: { type: 'link', text: url } }],
            });
            const prompt = this.take('prompt');
            if (prompt) this.sections.push({ type: 'text', title: 'prompt', body: prompt });
            this.rest();
            this.outcome();
            return 'web';
        }
        if (lower === 'websearch' || lower === 'web_search' || lower === 'x_search' || lower === 'search_web') {
            const query = this.take('query', 'q');
            if (query) this.sections.push({
                type: 'fields',
                fields: [{ label: { key: 'query' }, value: { type: 'text', text: query } }],
            });
            this.rest();
            this.outcome();
            return 'search';
        }
        if (lower === 'askuserquestion' || lower === 'request_user_input' || lower === 'ask_user_question') {
            this.used.add('questions');
            const parsed = parseQuestionsFromArguments(this.args);
            const answers = parseAnswers(this.result, parsed);
            const questions: HappyHarnessToolDetailQuestion[] = parsed.map((question) => ({
                ...(question.header ? { header: question.header } : {}),
                question: question.question,
                answers: answers[question.id] ?? [],
            }));
            if (questions.length > 0) this.sections.push({ type: 'questions', questions });
            this.rest();
            if (this.status === 'failed') this.outcome();
            return 'question';
        }
        if (lower === 'load_skill' || lower === 'read_skill' || lower === 'skill') {
            const name = this.take('name', 'skill', 'skill_name');
            if (name) this.sections.push({
                type: 'fields',
                fields: [{ label: { text: humanizeToolDetailKey('skill') }, value: { type: 'text', text: name } }],
            });
            this.rest();
            this.outcome();
            return 'tool_call';
        }
        if (lower.includes('search') && this.args.query !== undefined) {
            const query = this.take('query');
            if (query) this.sections.push({
                type: 'fields',
                fields: [{ label: { key: 'query' }, value: { type: 'text', text: query } }],
            });
            this.rest();
            this.outcome();
            return 'search';
        }
        this.rest('arguments');
        this.outcome();
        return 'tool_call';
    }

    private outcome(title: HappyHarnessToolDetailHeading = 'result'): void {
        if (this.status === 'running') return;
        if (this.status === 'failed') {
            const error = toolDetailErrorText(this.result);
            if (error) this.sections.push({ type: 'error', message: error });
            return;
        }
        const body = toolDetailResultBody(this.result);
        if (!body) return;
        if (body.type === 'text') {
            this.sections.push({ type: 'code', title, text: body.text });
        } else if (body.fields.length > 0) {
            this.sections.push({ type: 'fields', title, fields: body.fields });
        }
    }

    private rest(title?: HappyHarnessToolDetailHeading): void {
        const left = Object.fromEntries(
            Object.entries(this.args).filter(([key, value]) => !this.used.has(key) && value !== undefined),
        );
        if (Object.keys(left).length === 0) return;
        const fields: HappyHarnessToolDetailField[] = orderedEntries(left).map(([key, value]) => ({
            label: toolDetailFieldLabel(key),
            value: toolDetailValue(value, key),
        }));
        this.sections.push({ type: 'fields', ...(title ? { title } : {}), fields });
    }
}

export function formatCompactTokens(tokens: number): string {
    if (tokens < 1_000) return String(Math.max(0, Math.round(tokens)));
    const thousands = tokens / 1_000;
    if (thousands >= 100) return `${Math.round(thousands)}k`;
    const tenths = Math.round(thousands * 10) / 10;
    return tenths === Math.round(tenths) ? `${Math.round(tenths)}k` : `${tenths}k`;
}

/**
 * Decide a tool call's detail screen: what kind of thing it was, what it did by sections,
 * its status and name. `arguments` and `result` may be the full copies fetched lazily.
 */
export function buildHappyHarnessToolDetail(input: HappyHarnessToolDetailInput): HappyHarnessToolDetail {
    const rawArgs = input.arguments;
    const args = asRecord(rawArgs) ?? (rawArgs === undefined || rawArgs === null ? {} : { value: rawArgs });
    const builder = new DetailBuilder(input.name, args, input.result, input.status);
    const kind = builder.build(input.presentation);
    const sections = builder.sections.slice();
    if (input.review) {
        sections.push({
            type: 'review',
            review: input.review,
            ...(typeof input.elevated === 'boolean' ? { elevated: input.elevated } : {}),
        });
    }
    return {
        kind,
        toolName: humanizeToolDetailName(input.name),
        status: input.status,
        sections,
    };
}

/** Tool status from a `ToolCall` state. */
export function toolDetailStatus(state: ToolCall['state']): HappyHarnessToolDetailStatus {
    if (state === 'error') return 'failed';
    return state === 'running' ? 'running' : 'completed';
}

/**
 * Official `ToolFullPresentation.title`: shell controls and terminal tools are titled by what
 * they control/ran, a provider-named call keeps its name, and only otherwise does the known
 * title (path, pattern, query...) or humanized name stand.
 */
export function happyHarnessToolFullTitle(
    input: {
        name: string;
        input?: unknown;
        title?: string | null;
        description?: string | null;
        presentation?: unknown;
        state?: ToolCall['state'];
    },
    translate: (key: string, params?: Record<string, any>) => string,
    root?: string | null,
): string {
    const tool = {
        name: input.name,
        input: asRecord(input.input) ?? {},
    } as Pick<ToolCall, 'name' | 'input'>;
    const shellControl = shellControlDetail(tool);
    if (shellControl) {
        const key = `tools.shellControl.${shellControl.kind}`;
        return translate(key, { target: shellControl.target });
    }
    const terminalCommand = toolActivityTerminalCommand(tool);
    if (terminalCommand) return terminalCommand;
    const providerTitle = input.title?.trim();
    if (providerTitle && providerTitle.toLowerCase() !== input.name.toLowerCase()) return providerTitle;
    const args = asRecord(input.input) ?? {};
    const path = stringValue(args.file_path) ?? stringValue(args.filePath) ?? stringValue(args.path);
    const resolve = (value: string): string => {
        if (!root) return value;
        if (value.toLowerCase().startsWith(root.toLowerCase())) {
            const remainder = value.slice(root.length);
            if (remainder === '' || remainder.startsWith('/')) {
                const trimmed = remainder.replace(/^\/+/, '');
                return trimmed.length > 0 ? trimmed : '<root>';
            }
        }
        return value;
    };
    const lower = input.name.toLowerCase();
    if (path && /^(read|read_file|edit|edit_file|write|write_file|view_image|multiedit|multi_edit)$/.test(lower)) {
        return resolve(path);
    }
    const pattern = stringValue(args.pattern);
    if (pattern && /^(search_files|glob|grep|find|ls|list_files|list_dir)$/.test(lower)) return pattern;
    const query = stringValue(args.query);
    if (query && /^(websearch|web_search|x_search|search_web)$/.test(lower)) return query;
    const url = stringValue(args.url);
    if (url && /^(webfetch|web_fetch)$/.test(lower)) {
        try {
            return new URL(url).hostname;
        } catch {
            return url;
        }
    }
    if (lower === 'read' || lower === 'read_file') return translate('tools.names.readFile');
    if (lower === 'edit' || lower === 'edit_file' || lower === 'search_replace') return translate('tools.names.editFile');
    if (lower === 'write' || lower === 'write_file') return translate('tools.names.writeFile');
    if (lower === 'websearch' || lower === 'web_search' || lower === 'x_search' || lower === 'search_web') {
        return translate('tools.names.webSearch');
    }
    if (lower === 'webfetch' || lower === 'web_fetch') return translate('tools.names.fetchUrl');
    if (lower === 'search_files' || lower === 'glob' || lower === 'grep' || lower === 'find') {
        return translate('tools.names.searchFiles');
    }
    if (lower === 'list_files' || lower === 'ls' || lower === 'list_dir') return translate('tools.names.listFiles');
    if (lower === 'todowrite' || lower === 'todo_write' || lower === 'update_plan') {
        return translate('tools.names.todoList');
    }
    if (lower === 'askuserquestion' || lower === 'request_user_input' || lower === 'ask_user_question') {
        return translate('tools.names.question');
    }
    if (input.name.startsWith('mcp__')) {
        const parts = input.name.split('__').filter((part) => part.length > 0);
        if (parts.length >= 3) return `MCP: ${humanizeToolDetailKey(parts[1]!)} ${humanizeToolDetailKey(parts.slice(2).join(' '))}`;
    }
    const description = input.description?.trim();
    if (description && description.toLowerCase() !== input.name.toLowerCase()) return description;
    if (TERMINAL_TOOL_NAMES.has(lower)) return translate('tools.names.terminal');
    return humanizeToolDetailKey(input.name);
}

/** Official `ToolFullPresentation.outcome`: how a specialized body's run ended. */
export function happyHarnessToolFullOutcome(
    result: unknown,
    state: ToolCall['state'] | undefined,
): { type: 'error'; message: string } | { type: 'output'; text: string } | null {
    if (state === 'error') {
        return { type: 'error', message: toolDetailErrorText(result) ?? '' };
    }
    if (state !== 'completed' || result === undefined || result === null) return null;
    const text = toolDetailOutputText(result);
    return text !== null ? { type: 'output', text } : null;
}
