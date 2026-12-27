import { parseUnifiedDiff } from '@/components/diff/calculateDiff';

type JsonRecord = Record<string, unknown>;

export type ParsedPatchFile = {
    path: string;
    action: 'add' | 'update' | 'delete';
    oldText: string;
    newText: string;
};

function asRecord(value: unknown): JsonRecord | null {
    return value && typeof value === 'object' && !Array.isArray(value)
        ? value as JsonRecord
        : null;
}

export function applyPatchText(input: unknown): string | null {
    const record = asRecord(input);
    if (!record) return null;
    if (typeof record.patch === 'string') return record.patch;
    if (typeof record.input === 'string') return record.input;
    return null;
}

/**
 * Parse the Codex/Happy Harness freeform apply_patch format into per-file diff inputs.
 * The patch grammar prefixes every body line with `+`, `-`, or a space; hunk headers
 * and Begin/End markers carry no content.
 */
export function parseApplyPatch(patch: string): ParsedPatchFile[] {
    const files: ParsedPatchFile[] = [];
    let current: ParsedPatchFile | null = null;
    let oldLines: string[] = [];
    let newLines: string[] = [];
    const flush = () => {
        if (!current) return;
        files.push({
            ...current,
            oldText: oldLines.join('\n'),
            newText: newLines.join('\n'),
        });
        current = null;
        oldLines = [];
        newLines = [];
    };

    for (const line of patch.split('\n')) {
        const header = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(line);
        if (header) {
            flush();
            current = {
                path: header[2]!.trim(),
                action: header[1] === 'Add' ? 'add' : header[1] === 'Delete' ? 'delete' : 'update',
                oldText: '',
                newText: '',
            };
            continue;
        }
        if (!current) continue;
        if (line.startsWith('*** End')) {
            flush();
            continue;
        }
        if (line.startsWith('@@') || line.startsWith('*** ')) continue;
        if (current.action === 'add') {
            newLines.push(line.startsWith('+') ? line.slice(1) : line);
            continue;
        }
        if (current.action === 'delete') {
            oldLines.push(line.startsWith('-') ? line.slice(1) : line);
            continue;
        }
        if (line.startsWith('+')) {
            newLines.push(line.slice(1));
        } else if (line.startsWith('-')) {
            oldLines.push(line.slice(1));
        } else if (line.startsWith(' ')) {
            const value = line.slice(1);
            oldLines.push(value);
            newLines.push(value);
        } else {
            oldLines.push(line);
            newLines.push(line);
        }
    }
    flush();
    return files;
}

export type ParsedCodexPatchFile = ParsedPatchFile & { added: number; deleted: number };

function lineStats(oldText: string, newText: string): { added: number; deleted: number } {
    const oldLines = oldText.length === 0 ? [] : (oldText.endsWith('\n') ? oldText.slice(0, -1) : oldText).split('\n');
    const newLines = newText.length === 0 ? [] : (newText.endsWith('\n') ? newText.slice(0, -1) : newText).split('\n');
    let prefix = 0;
    while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) prefix += 1;
    let suffix = 0;
    while (
        suffix < oldLines.length - prefix
        && suffix < newLines.length - prefix
        && oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
    ) suffix += 1;
    return {
        added: newLines.length - prefix - suffix,
        deleted: oldLines.length - prefix - suffix,
    };
}

function parseCodexChangeEntry(path: string, record: JsonRecord): ParsedCodexPatchFile | null {
    const add = asRecord(record.add);
    if (add && typeof add.content === 'string') {
        return { path, action: 'add', oldText: '', newText: add.content, ...lineStats('', add.content) };
    }
    const modify = asRecord(record.modify);
    if (modify && (typeof modify.old_content === 'string' || typeof modify.new_content === 'string')) {
        const oldText = typeof modify.old_content === 'string' ? modify.old_content : '';
        const newText = typeof modify.new_content === 'string' ? modify.new_content : '';
        return { path, action: 'update', oldText, newText, ...lineStats(oldText, newText) };
    }
    const remove = asRecord(record.delete);
    if (remove && typeof remove.content === 'string') {
        return { path, action: 'delete', oldText: remove.content, newText: '', ...lineStats(remove.content, '') };
    }

    const kind = asRecord(record.kind);
    const kindType = typeof kind?.type === 'string'
        ? kind.type
        : typeof record.type === 'string'
            ? record.type
            : typeof record.action === 'string'
                ? record.action
                : undefined;
    const content = typeof record.content === 'string' ? record.content : undefined;
    if (kindType === 'add' && content !== undefined) {
        return { path, action: 'add', oldText: '', newText: content, ...lineStats('', content) };
    }
    if (kindType === 'delete' && content !== undefined) {
        return { path, action: 'delete', oldText: content, newText: '', ...lineStats(content, '') };
    }
    const diff = typeof record.diff === 'string'
        ? record.diff
        : typeof record.unified_diff === 'string'
            ? record.unified_diff
            : undefined;
    if (diff !== undefined) {
        const looksUnified = diff.startsWith('--- ') || diff.startsWith('diff --git ') || diff.includes('\n@@ ') || diff.startsWith('@@ ');
        if (looksUnified) {
            const parsed = parseUnifiedDiff(diff);
            const oldLines: string[] = [];
            const newLines: string[] = [];
            for (const hunk of parsed.hunks) {
                for (const line of hunk.lines) {
                    if (line.type !== 'add') oldLines.push(line.content);
                    if (line.type !== 'remove') newLines.push(line.content);
                }
            }
            const oldText = oldLines.join('\n');
            const newText = newLines.join('\n');
            return {
                path,
                action: kindType === 'add' ? 'add' : kindType === 'delete' ? 'delete' : 'update',
                oldText,
                newText,
                added: parsed.stats.additions,
                deleted: parsed.stats.deletions,
            };
        }
        const oldText = kindType === 'delete' ? diff : '';
        const newText = kindType === 'delete' ? '' : diff;
        return {
            path,
            action: kindType === 'add' ? 'add' : kindType === 'delete' ? 'delete' : 'update',
            oldText,
            newText,
            ...lineStats(oldText, newText),
        };
    }
    return null;
}

/** CodexPatch/GeminiPatch files, supporting map and list `changes` shapes plus stats. */
export function parseCodexPatchFiles(input: unknown): ParsedCodexPatchFile[] {
    const record = asRecord(input);
    const changes = record?.changes;
    if (!changes) return [];
    const entries: Array<[string, JsonRecord]> = [];
    if (Array.isArray(changes)) {
        for (const item of changes) {
            const entry = asRecord(item);
            if (entry && typeof entry.path === 'string' && entry.path.length > 0) {
                entries.push([entry.path, entry]);
            }
        }
    } else {
        const map = asRecord(changes);
        if (map) {
            for (const [path, value] of Object.entries(map)) {
                const entry = asRecord(value);
                if (entry) entries.push([path, entry]);
            }
        }
    }
    const files: ParsedCodexPatchFile[] = [];
    for (const [path, entry] of entries) {
        const parsed = parseCodexChangeEntry(path, entry);
        if (parsed) files.push(parsed);
    }
    return files;
}

/** CodexPatch/GeminiPatch input `changes` -> per-file diff inputs. */
export function parseCodexPatchChanges(input: unknown): ParsedPatchFile[] {
    return parseCodexPatchFiles(input).map(({ added: _added, deleted: _deleted, ...file }) => file);
}

/** Result files from apply_patch's `{ files: [{ path, action }] }` shape. */
export function applyPatchResultFiles(result: unknown): Array<{ path: string; action: string }> {
    const record = asRecord(result);
    if (!record || !Array.isArray(record.files)) return [];
    return record.files.flatMap((item) => {
        const entry = asRecord(item);
        if (!entry || typeof entry.path !== 'string') return [];
        return [{ path: entry.path, action: typeof entry.action === 'string' ? entry.action : 'update' }];
    });
}
