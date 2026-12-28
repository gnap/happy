import type { AgentWirePresentation } from '@slopus/happy-wire';
import type { ToolCall } from '@/sync/typesMessage';
import {
    humanizeToolActivityName,
    toolActivityMissingFileSubject,
    toolActivityOpenableFilePath,
    toolActivityStats,
    toolActivityStillGlyph,
    toolActivitySummarySubject,
    toolActivityTerminalCommand,
    toolActivityWaitSubject,
} from '@/components/tools/toolActivity';

/**
 * Happy Harness tool row words, following official Agent clients' `ToolWords`
 * (iOS `ChatTurnPlans.swift`, Android `ToolWords.kt`, Desktop `AgentActivityRow.tsx`).
 *
 * The function is pure apart from the supplied translator so the transcript, presentation cards
 * and tests all read one set of words. A rich presentation supplies the row's verb/subject; a
 * built-in tool summary replaces the verb; and untyped file/shell arguments still produce a
 * useful subject before a daemon sends a typed presentation.
 */
export type HappyHarnessToolTranslator = (key: string, params?: Record<string, any>) => string;

export type HappyHarnessToolGlyph = {
    family: 'ionicons' | 'octicons';
    name: string;
};

export type HappyHarnessToolWords = {
    verb: string;
    subject: string;
    mono: boolean;
    glyph: HappyHarnessToolGlyph;
    added?: number;
    deleted?: number;
    /** The workspace file this row can open, when the call names one. */
    openableFilePath?: string;
};

export type HappyHarnessToolWordsInput = {
    tool: Pick<ToolCall, 'name' | 'state' | 'input' | 'result' | 'title' | 'description'>;
    presentation?: AgentWirePresentation | null;
};

type RecordValue = Record<string, unknown>;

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

export function happyHarnessFileName(path: string): string {
    const normalized = path.replaceAll('\\', '/');
    const name = normalized.slice(normalized.lastIndexOf('/') + 1);
    return name.length > 0 ? name : path;
}

/** Official `contextTokenCount`: 950, 43.2k, 201k. */
export function formatContextTokens(tokens: number): string {
    if (tokens < 1_000) return String(Math.max(0, Math.round(tokens)));
    const thousands = tokens / 1_000;
    if (thousands >= 100) return `${Math.round(thousands)}k`;
    const tenths = Math.round(thousands * 10) / 10;
    return tenths === Math.round(tenths) ? `${Math.round(tenths)}k` : `${tenths}k`;
}

/** Official `compactCount` for file change statistics. */
export function formatToolWordCount(count: number): string {
    if (count < 1_000) return String(count);
    if (count < 5_000) {
        const thousands = Math.round(count / 100) / 10;
        return thousands === Math.round(thousands) ? `${Math.round(thousands)}k` : `${thousands}k`;
    }
    return `${Math.round(count / 1_000)}k`;
}

/** Official `terminalInputSummary`: control codes echoed as a terminal shows them. */
export function terminalInputSummary(input: string): string {
    const visible = input
        .replaceAll('\r\n', '\n')
        .replace(/\n+$/, '')
        .replace(/[\u0000-\u001F\u007F]/g, (character) => character === '\n'
            ? '\n'
            : `^${String.fromCharCode(character.charCodeAt(0) ^ 0x40).toUpperCase()}`);
    if (visible.length === 0) return '';
    const lines = visible.split('\n');
    return lines.length > 1 ? `${lines[0]} … +${lines.length - 1} lines` : lines[0]!;
}

/** Official `ToolSummary.normalized`: one line, at most 120 Unicode scalars. */
export function normalizeToolWordText(text: string): string {
    const words = text.trim().split(/\s+/).filter((word) => word.length > 0).join(' ');
    return Array.from(words).slice(0, 120).join('');
}

function argumentString(input: unknown, ...keys: string[]): string | undefined {
    const record = asRecord(input);
    if (!record) return undefined;
    for (const key of keys) {
        const value = record[key];
        if (typeof value === 'string' && value.trim().length > 0) return value.trim();
    }
    return undefined;
}

function argumentFilePath(input: unknown): string | undefined {
    const direct = argumentString(input, 'file_path', 'filePath', 'path', 'notebook_path', 'target_file');
    if (direct) return direct;
    const record = asRecord(input);
    const locations = arrayOf(record?.locations);
    const first = asRecord(locations[0]);
    return stringValue(first?.path)?.trim() || undefined;
}

function planProgress(input: unknown): { done: number; total: number } | null {
    const record = asRecord(input);
    if (!record) return null;
    const items = arrayOf(record.plan ?? record.todos);
    if (items.length === 0) return null;
    let done = 0;
    for (const item of items) {
        const status = stringValue(asRecord(item)?.status)?.toLowerCase();
        if (status === 'completed' || status === 'done' || status === 'complete') done += 1;
    }
    return { done, total: items.length };
}

function explorationSummary(presentation: RecordValue, translate: HappyHarnessToolTranslator): string {
    const operations = arrayOf(presentation.operations).map(asRecord).filter(Boolean) as RecordValue[];
    if (operations.length > 0 && operations.every((operation) => operation.kind === 'read')) {
        const seen: string[] = [];
        for (const operation of operations) {
            const name = stringValue(operation.name);
            if (name && !seen.includes(name)) seen.push(name);
        }
        return seen.join(', ');
    }
    return operations.map((operation) => {
        if (operation.kind === 'list') {
            return `${translate('tools.detail.op.list')} ${stringValue(operation.target) ?? ''}`.trim();
        }
        if (operation.kind === 'read') {
            return `${translate('tools.activity.read')} ${stringValue(operation.name) ?? ''}`.trim();
        }
        const query = stringValue(operation.query);
        const path = stringValue(operation.path);
        const detail = query && path
            ? translate('tools.detail.op.searchIn', { query, path })
            : query ?? path ?? stringValue(operation.command) ?? '';
        return `${translate('tools.names.search')} ${detail}`.trim();
    }).join(' · ');
}

function compactionSummary(
    presentation: RecordValue,
    translate: HappyHarnessToolTranslator,
): string {
    const before = typeof presentation.tokensBefore === 'number' ? presentation.tokensBefore : undefined;
    const after = typeof presentation.tokensAfter === 'number' ? presentation.tokensAfter : undefined;
    if (before === undefined && after === undefined) return translate('tools.activity.compactionContext');
    if (before === undefined) return translate('tools.activity.compactionTo', { tokens: formatContextTokens(after!) });
    if (after === undefined) return translate('tools.activity.compactionFrom', { tokens: formatContextTokens(before) });
    return translate('tools.activity.compactionRange', {
        before: formatContextTokens(before),
        after: formatContextTokens(after),
    });
}

function mediaNoun(items: RecordValue[], translate: HappyHarnessToolTranslator): string {
    const kinds = items.map((item) => {
        const kind = stringValue(item.kind);
        return kind === 'image' || kind === 'video' || kind === 'document' ? kind : 'file';
    });
    const unique = new Set(kinds);
    const plural = kinds.length > 1;
    if (unique.size !== 1) return translate('tools.activity.mediaFiles');
    switch (kinds[0]) {
        case 'image': return translate(plural ? 'tools.activity.mediaImages' : 'tools.activity.mediaImage');
        case 'video': return translate(plural ? 'tools.activity.mediaVideos' : 'tools.activity.mediaVideo');
        case 'document': return translate(plural ? 'tools.activity.mediaDocuments' : 'tools.activity.mediaDocument');
        default: return translate(plural ? 'tools.activity.mediaFiles' : 'tools.activity.mediaFile');
    }
}

function statusOf(tool: HappyHarnessToolWordsInput['tool']): 'running' | 'completed' | 'failed' {
    if (tool.state === 'error') return 'failed';
    return tool.state === 'running' ? 'running' : 'completed';
}

function verbFor(
    name: string,
    status: 'running' | 'completed' | 'failed',
    presentation: RecordValue | null,
    translate: HappyHarnessToolTranslator,
): string {
    const active = status === 'running';
    const lower = name.toLowerCase();
    const type = stringValue(presentation?.type);
    const say = (runningKey: string, doneKey: string) => translate(active ? runningKey : doneKey);

    if (type === 'agent_spawn') {
        if (status === 'failed') return translate('tools.activity.failedToSpawn');
        return say('tools.activity.spawning', 'tools.activity.spawned');
    }
    if (status === 'failed' && type === 'compaction') return translate('tools.activity.failed');
    if (type === 'compaction') return say('tools.activity.compacting', 'tools.activity.compacted');
    if (type === 'search') return say('tools.activity.searching', 'tools.activity.searched');
    if (type === 'exploration') return say('tools.activity.exploring', 'tools.activity.explored');
    if (type === 'media') {
        return /(read|view)/.test(lower) ? translate('tools.activity.read') : mediaNoun(
            arrayOf(presentation?.items).map(asRecord).filter(Boolean) as RecordValue[],
            translate,
        );
    }
    if (type === 'gen_ui' || type === 'page') return say('tools.activity.showing', 'tools.activity.showed');
    if (type === 'artifact' || type === 'page' || /^(create_artifact|edit_artifact_files|update_artifact|show_page)$/.test(lower)) {
        if (status === 'failed') return translate('tools.activity.failed');
        if (lower === 'show_page') return say('tools.activity.showing', 'tools.activity.showed');
        if (lower === 'edit_artifact_files') return say('tools.activity.opening', 'tools.activity.opened');
        if (lower === 'create_artifact') return say('tools.activity.creating', 'tools.activity.created');
        return say('tools.activity.updating', 'tools.activity.updated');
    }
    if (type === 'user_input') return '';
    if (type === 'background_terminal_interaction' || /stdin|terminal_?input|taskinput/.test(lower)) {
        return say('tools.activity.typing', 'tools.activity.typed');
    }
    if (lower === 'wait_agent' || toolActivityStillGlyph(name) === 'clock') {
        return say('tools.activity.waiting', 'tools.activity.waited');
    }
    if (type === 'exec_command' || /(bash|exec|shell|command|run)/.test(lower)) {
        if (lower === 'powershell') return translate('tools.activity.powerShell');
        if (lower === 'bash') return translate('tools.activity.bash');
        return translate('tools.activity.shell');
    }
    if (/(grep|find|glob|^ls$|list|search)/.test(lower)) return say('tools.activity.exploring', 'tools.activity.explored');
    if (/(read|view|cat|open)/.test(lower)) return say('tools.activity.reading', 'tools.activity.read');
    if (lower === 'write' || lower === 'write_file') return say('tools.activity.writing', 'tools.activity.wrote');
    if (/(write|edit|patch|update|apply)/.test(lower)) return say('tools.activity.editing', 'tools.activity.edited');
    return say('tools.activity.tool', 'tools.activity.used');
}

function glyphFor(
    name: string,
    status: 'running' | 'completed' | 'failed',
    presentation: RecordValue | null,
): HappyHarnessToolGlyph {
    if (status === 'failed') return { family: 'octicons', name: 'alert' };
    if (toolActivityStillGlyph(name) === 'clock') return { family: 'ionicons', name: 'time-outline' };
    const type = stringValue(presentation?.type);
    switch (type) {
        case 'agent_spawn': return { family: 'ionicons', name: 'hardware-chip-outline' };
        case 'compaction': return { family: 'ionicons', name: 'funnel-outline' };
        case 'search': return { family: 'ionicons', name: 'globe-outline' };
        case 'exploration': return { family: 'ionicons', name: 'search-outline' };
        case 'file_diff': return { family: 'ionicons', name: 'document-outline' };
        case 'artifact': return { family: 'ionicons', name: 'cube-outline' };
        case 'gen_ui': return { family: 'ionicons', name: 'image-outline' };
        case 'page': return { family: 'ionicons', name: 'globe-outline' };
        case 'user_input': return { family: 'ionicons', name: 'help-circle-outline' };
        case 'media': {
            const kinds = arrayOf(presentation?.items).map((item) => stringValue(asRecord(item)?.kind));
            if (kinds.includes('image')) return { family: 'ionicons', name: 'image-outline' };
            if (kinds.includes('video')) return { family: 'ionicons', name: 'film-outline' };
            return { family: 'ionicons', name: 'document-outline' };
        }
        default: break;
    }
    const lower = name.toLowerCase();
    if (type === 'background_terminal_interaction' || /stdin|terminal_?input|taskinput/.test(lower)) {
        return { family: 'ionicons', name: 'terminal-outline' };
    }
    if (type === 'exec_command' || /(bash|exec|shell|command|run)/.test(lower)) {
        return { family: 'octicons', name: 'code' };
    }
    if (lower.startsWith('mcp__')) return { family: 'ionicons', name: 'extension-puzzle-outline' };
    if (/(grep|find|glob|^ls$|list|search)/.test(lower)) return { family: 'ionicons', name: 'search-outline' };
    if (/(read|view|cat|open)/.test(lower)) return { family: 'ionicons', name: 'document-text-outline' };
    if (/(write|edit|patch|update|apply)/.test(lower)) return { family: 'ionicons', name: 'document-outline' };
    if (/(fetch|http|web|url|browser)/.test(lower)) return { family: 'ionicons', name: 'globe-outline' };
    if (/(task|todo|plan)/.test(lower)) return { family: 'ionicons', name: 'checkbox-outline' };
    if (/(agent|spawn|subagent|workflow)/.test(lower)) return { family: 'ionicons', name: 'hardware-chip-outline' };
    return { family: 'ionicons', name: 'flash-outline' };
}

function fallbackSubject(
    name: string,
    input: unknown,
    presentation: RecordValue | null,
    translate: HappyHarnessToolTranslator,
): { subject: string; mono: boolean } {
    const lower = name.toLowerCase();
    if (presentation === null) {
        if (/(bash|exec|shell|command|run)/.test(lower)) {
            const command = toolActivityTerminalCommand({
                name,
                input,
            } as Pick<ToolCall, 'name' | 'input'>);
            if (command) return { subject: command, mono: true };
        }
        if (/^(read|read_file|view)$/.test(lower)) {
            const file = argumentFilePath(input);
            return { subject: file ? happyHarnessFileName(file) : translate('tools.activity.file'), mono: false };
        }
        if (/^(write|write_file|edit|edit_file|str_replace_editor|multiedit|multi_edit)$/.test(lower)) {
            const file = argumentFilePath(input);
            return { subject: file ? happyHarnessFileName(file) : translate('tools.activity.file'), mono: false };
        }
        if (lower === 'wait_agent') return { subject: translate('tools.activity.forSubagents'), mono: false };
        const wait = toolActivityWaitSubject({ name, input } as Pick<ToolCall, 'name' | 'input'>);
        if (wait) return { subject: wait, mono: false };
    }
    return { subject: humanizeToolActivityName(name), mono: false };
}

export function buildHappyHarnessToolWords(
    input: HappyHarnessToolWordsInput,
    translate: HappyHarnessToolTranslator,
): HappyHarnessToolWords {
    const { tool } = input;
    const name = tool.name ?? '';
    const lower = name.toLowerCase();
    const presentation = asRecord(input.presentation);
    const status = statusOf(tool);
    const running = status === 'running';
    const failed = status === 'failed';
    const glyphBase = glyphFor(name, status, presentation);

    let verb = verbFor(name, status, presentation, translate);
    let subject = '';
    let mono = false;
    let added: number | undefined;
    let deleted: number | undefined;

    const type = stringValue(presentation?.type);
    if (type === 'agent_spawn') {
        const model = asRecord(presentation?.model);
        const modelName = stringValue(model?.name) ?? stringValue(model?.modelId);
        subject = modelName
            ? translate('tools.activity.subAgentModel', { model: modelName })
            : translate('tools.activity.subAgent');
    } else if (type === 'compaction') {
        subject = compactionSummary(presentation!, translate);
    } else if (type === 'search') {
        subject = stringValue(presentation?.query) ?? '';
    } else if (type === 'media') {
        const items = arrayOf(presentation?.items).map(asRecord).filter(Boolean) as RecordValue[];
        subject = items.map((item) => stringValue(item.name) ?? '').filter(Boolean).join(', ');
    } else if (type === 'artifact') {
        const title = stringValue(presentation?.title);
        subject = presentation?.shows === 'latest' && title
            ? title
            : translate('tools.activity.artifact');
    } else if (type === 'gen_ui') {
        subject = translate('tools.activity.ui');
    } else if (type === 'page') {
        subject = stringValue(presentation?.url) ?? stringValue(presentation?.title) ?? '';
    } else if (type === 'exploration') {
        subject = explorationSummary(presentation!, translate);
    } else if (type === 'file_diff') {
        const files = arrayOf(presentation?.files).map(asRecord).filter(Boolean) as RecordValue[];
        const first = files[0];
        if (first) {
            const kind = stringValue(first.kind);
            verb = kind === 'add'
                ? translate('tools.activity.added')
                : kind === 'delete'
                    ? translate('tools.activity.deleted')
                    : translate('tools.activity.edit');
            subject = happyHarnessFileName(stringValue(first.path) ?? '');
        } else {
            verb = translate('tools.activity.edit');
            subject = humanizeToolActivityName(name);
        }
        mono = true;
        const totalAdded = files.reduce((total, file) => total + (typeof file.added === 'number' ? file.added : 0), 0);
        const totalDeleted = files.reduce((total, file) => total + (typeof file.deleted === 'number' ? file.deleted : 0), 0);
        if (totalAdded > 0) added = totalAdded;
        if (totalDeleted > 0) deleted = totalDeleted;
    } else if (type === 'exec_command') {
        subject = stringValue(presentation?.command) ?? '';
        mono = true;
    } else if (type === 'background_terminal_interaction') {
        const typed = terminalInputSummary(stringValue(presentation?.input) ?? '');
        subject = typed.length > 0 ? typed : (stringValue(presentation?.command) ?? '');
        mono = true;
    } else if (type === 'user_input') {
        const questions = arrayOf(presentation?.questions).map(asRecord).filter(Boolean) as RecordValue[];
        subject = stringValue(questions[0]?.question) ?? stringValue(questions[0]?.header) ?? '';
    } else {
        const plan = presentation === null ? planProgress(tool.input) : null;
        if (plan) {
            verb = failed ? translate('tools.activity.failed') : translate('tools.activity.updated');
            subject = translate('tools.activity.planProgress', plan);
        } else if (presentation === null && (lower === 'webfetch' || lower === 'web_fetch')) {
            const url = argumentString(tool.input, 'url');
            if (url) {
                verb = failed ? translate('tools.activity.failed') : running ? translate('tools.activity.reading') : translate('tools.activity.read');
                subject = url.replace(/^https?:\/\//, '');
            } else {
                const fallback = fallbackSubject(name, tool.input, presentation, translate);
                subject = fallback.subject;
                mono = fallback.mono;
            }
        } else if ((lower === 'load_skill' || lower === 'read_skill') && presentation === null) {
            const skill = argumentString(tool.input, 'name', 'skill', 'skill_name');
            if (skill) {
                verb = failed
                    ? translate('tools.activity.failed')
                    : running
                        ? translate('tools.activity.readingSkill')
                        : translate('tools.activity.readSkill');
                subject = skill;
            } else {
                const fallback = fallbackSubject(name, tool.input, presentation, translate);
                subject = fallback.subject;
            }
        } else {
            const fallback = fallbackSubject(name, tool.input, presentation, translate);
            subject = fallback.subject;
            mono = fallback.mono;
        }
    }

    if (presentation === null && /^(edit|edit_file|str_replace_editor|multiedit|multi_edit|write|write_file)$/.test(lower)) {
        const stats = toolActivityStats(tool as ToolCall);
        if (stats.added !== undefined) added = stats.added;
        if (stats.deleted !== undefined) deleted = stats.deleted;
    }

    // Native MCP calls keep their server/tool identity even when a model supplied a
    // semantic `description` argument; that argument is data, not a display label.
    if (lower.startsWith('mcp__')) {
        subject = humanizeToolActivityName(name);
        mono = false;
    } else {
        const summary = toolActivitySummarySubject(name, tool.input);
        if (summary) {
            verb = '';
            mono = false;
            const plan = presentation === null ? planProgress(tool.input) : null;
            const compact = normalizeToolWordText(summary);
            if (compact.length > 0) subject = compact;
            if (plan) {
                subject = `${translate('tools.activity.planProgress', plan)} · ${subject}`;
            }
        }
        const normalized = normalizeToolWordText(subject);
        subject = normalized;
    }

    const openableFilePath = toolActivityOpenableFilePath({
        name,
        input: tool.input,
    } as Pick<ToolCall, 'name' | 'input'>) ?? undefined;

    return {
        verb: normalizeToolWordText(verb),
        subject,
        mono,
        glyph: glyphBase,
        ...(added !== undefined ? { added } : {}),
        ...(deleted !== undefined ? { deleted } : {}),
        ...(openableFilePath ? { openableFilePath } : {}),
    };
}

/** Spoken row text (iOS `ToolLine.spoken` / Android `TurnRows`). */
export function happyHarnessToolWordsSpoken(
    tool: Pick<ToolCall, 'name' | 'state'>,
    words: HappyHarnessToolWords,
    translate: HappyHarnessToolTranslator,
): string {
    if (tool.state === 'running') {
        const name = humanizeToolActivityName(tool.name);
        const running = translate('tools.activity.isRunning', { tool: name });
        return words.subject.length > 0 ? `${running}, ${words.subject}` : running;
    }
    return [words.verb, words.subject].filter((part) => part.length > 0).join(' ');
}
