import type { ToolCall } from '@/sync/typesMessage';

export type ToolActivityVerbKey =
    | 'tools.activity.read'
    | 'tools.activity.reading'
    | 'tools.activity.edit'
    | 'tools.activity.editing'
    | 'tools.activity.edited'
    | 'tools.activity.explore'
    | 'tools.activity.exploring'
    | 'tools.activity.explored'
    | 'tools.activity.bash'
    | 'tools.activity.shell'
    | 'tools.activity.powerShell'
    | 'tools.activity.spawned'
    | 'tools.activity.spawning'
    | 'tools.activity.failedToSpawn'
    | 'tools.activity.tool'
    | 'tools.activity.used';

/** One compact tool row's verb key, as official clients derive it from the call and its state. */
export function toolActivityVerbKey(name: string, state: ToolCall['state']): ToolActivityVerbKey {
    const lower = name.toLowerCase();
    const active = state === 'running';
    if (/^(create_agent|spawn_agent|create_subtask|create_task|create_bot)$/.test(lower)) {
        if (state === 'error') return 'tools.activity.failedToSpawn';
        return active ? 'tools.activity.spawning' : 'tools.activity.spawned';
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
    if (/(write|edit|patch|update|apply)/.test(lower)) {
        return active ? 'tools.activity.editing' : 'tools.activity.edited';
    }
    return active ? 'tools.activity.tool' : 'tools.activity.used';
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
    if (lower === 'apply_patch' || lower === 'codexpatch') {
        const patch = typeof input.patch === 'string'
            ? input.patch
            : typeof input.input === 'string'
                ? input.input
                : undefined;
        return patch === undefined ? {} : patchStats(patch);
    }
    return {};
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
