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

/** CodexPatch/GeminiPatch input `changes` -> per-file diff inputs. */
export function parseCodexPatchChanges(input: unknown): ParsedPatchFile[] {
    const record = asRecord(input);
    const changes = asRecord(record?.changes);
    if (!changes) return [];
    const files: ParsedPatchFile[] = [];
    for (const [path, rawChange] of Object.entries(changes)) {
        const change = asRecord(rawChange);
        if (!change) continue;
        const add = asRecord(change.add);
        if (add && typeof add.content === 'string') {
            files.push({ path, action: 'add', oldText: '', newText: add.content });
            continue;
        }
        const modify = asRecord(change.modify);
        if (modify && (typeof modify.old_content === 'string' || typeof modify.new_content === 'string')) {
            files.push({
                path,
                action: 'update',
                oldText: typeof modify.old_content === 'string' ? modify.old_content : '',
                newText: typeof modify.new_content === 'string' ? modify.new_content : '',
            });
            continue;
        }
        const remove = asRecord(change.delete);
        if (remove && typeof remove.content === 'string') {
            files.push({ path, action: 'delete', oldText: remove.content, newText: '' });
        }
    }
    return files;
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
