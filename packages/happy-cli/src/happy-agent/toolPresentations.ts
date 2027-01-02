import type { AgentWirePresentation } from '@slopus/happy-wire';

/**
 * Derive an AgentWire typed presentation from one Happy Harness tool call.
 *
 * The Agent API is the primary client model, while the durable mirror is still the legacy
 * session log (name/arguments/result envelopes). This pure mapper turns both live tool events
 * and projected history into the official presentation shapes, and also accepts a producer's
 * explicit `presentation` object so future rich tools stay forward compatible.
 *
 * Unknown tools return undefined and are rendered as plain tool calls.
 */

type UnknownRecord = Record<string, unknown>;
type ToolStatus = 'running' | 'completed' | 'failed';

export type ToolPresentationInput = {
    name: string;
    args?: unknown;
    result?: unknown;
    status?: ToolStatus;
};

const KNOWN_TYPES = new Set([
    'exploration', 'exec_command', 'background_terminal_interaction', 'file_diff',
    'search', 'agent_spawn', 'media', 'gen_ui', 'artifact', 'page', 'user_input',
]);

function asRecord(value: unknown): UnknownRecord | null {
    return value && typeof value === 'object' && !Array.isArray(value)
        ? value as UnknownRecord
        : null;
}

function stringValue(value: unknown): string | undefined {
    return typeof value === 'string' && value.length > 0 ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function resultRecord(result: unknown): UnknownRecord | null {
    const record = asRecord(result);
    if (record) return record;
    if (typeof result === 'string') {
        const trimmed = result.trim();
        if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
            try {
                return asRecord(JSON.parse(trimmed));
            } catch {
                return null;
            }
        }
    }
    return null;
}

function resultText(result: unknown): string {
    if (typeof result === 'string') return result;
    const record = asRecord(result);
    if (!record) return '';
    return stringValue(record.text)
        ?? stringValue(record.output)
        ?? stringValue(record.content)
        ?? '';
}

function basename(path: string): string {
    const parts = path.split(/[\\/]/).filter((part) => part.length > 0);
    return parts[parts.length - 1] ?? path;
}

function languageForPath(path: string): string | undefined {
    const ext = path.split('.').pop()?.toLowerCase();
    switch (ext) {
        case 'ts': case 'tsx': return 'typescript';
        case 'js': case 'jsx': return 'javascript';
        case 'py': return 'python';
        case 'go': return 'go';
        case 'rs': return 'rust';
        case 'md': return 'markdown';
        case 'json': return 'json';
        case 'html': case 'htm': return 'html';
        case 'css': return 'css';
        case 'sh': return 'bash';
        default: return ext;
    }
}

function explicitPresentation(args: UnknownRecord | null, result: UnknownRecord | null): AgentWirePresentation | undefined {
    for (const source of [result, args]) {
        const candidate = asRecord(source?.presentation);
        const type = stringValue(candidate?.type);
        if (candidate && type && KNOWN_TYPES.has(type)) {
            return candidate as AgentWirePresentation;
        }
    }
    return undefined;
}

/** Read intrinsic pixel size from the common image headers; 1x1 when unknown. */
export function imageSize(data: string | undefined): { width: number; height: number } {
    if (!data) return { width: 1, height: 1 };
    try {
        const buffer = Buffer.from(data, 'base64');
        if (buffer.length >= 24 && buffer[0] === 0x89 && buffer[1] === 0x50 && buffer[2] === 0x4e && buffer[3] === 0x47) {
            return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
        }
        if (buffer.length >= 10 && buffer.subarray(0, 3).toString('ascii') === 'GIF') {
            return { width: buffer.readUInt16LE(6), height: buffer.readUInt16LE(8) };
        }
        if (buffer.length >= 4 && buffer[0] === 0xff && buffer[1] === 0xd8) {
            let offset = 2;
            while (offset + 9 < buffer.length) {
                if (buffer[offset] !== 0xff) break;
                const marker = buffer[offset + 1]!;
                const length = buffer.readUInt16BE(offset + 2);
                if (marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc) {
                    return { width: buffer.readUInt16BE(offset + 7), height: buffer.readUInt16BE(offset + 5) };
                }
                offset += 2 + Math.max(2, length);
            }
        }
        if (buffer.length >= 30 && buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') {
            const kind = buffer.subarray(12, 16).toString('ascii');
            if (kind === 'VP8X') {
                const width = 1 + (buffer[24]! | (buffer[25]! << 8) | (buffer[26]! << 16));
                const height = 1 + (buffer[27]! | (buffer[28]! << 8) | (buffer[29]! << 16));
                return { width, height };
            }
            if (kind === 'VP8 ' && buffer.length >= 30) {
                return { width: buffer.readUInt16LE(26) & 0x3fff, height: buffer.readUInt16LE(28) & 0x3fff };
            }
            if (kind === 'VP8L' && buffer.length >= 25) {
                const bits = buffer.readUInt32LE(21);
                return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
            }
        }
    } catch {
        // A malformed inline image still leaves a presentable media card.
    }
    return { width: 1, height: 1 };
}

type DiffLine = { kind: 'context' | 'add' | 'delete'; text: string };
type DiffHunk = { oldStart: number; newStart: number; lines: DiffLine[] };
type DiffFile = {
    path: string;
    kind: 'add' | 'delete' | 'update';
    added: number;
    deleted: number;
    language?: string;
    hunks: DiffHunk[];
};

const MAX_DIFF_LINES = 400;

function pushDiffLine(hunks: DiffHunk[], kind: DiffLine['kind'], text: string): void {
    const current = hunks[hunks.length - 1];
    if (!current || current.lines.length >= MAX_DIFF_LINES) return;
    current.lines.push({ kind, text });
}

function parseApplyPatch(patch: string): DiffFile[] {
    const files: DiffFile[] = [];
    let current: DiffFile | null = null;
    let currentHunk: DiffHunk | null = null;
    const finishFile = () => {
        if (!current) return;
        const added = current.hunks.reduce((count, hunk) => count + hunk.lines.filter((line) => line.kind === 'add').length, 0);
        const deleted = current.hunks.reduce((count, hunk) => count + hunk.lines.filter((line) => line.kind === 'delete').length, 0);
        files.push({ ...current, added, deleted, ...(languageForPath(current.path) ? { language: languageForPath(current.path) } : {}) });
        current = null;
        currentHunk = null;
    };
    for (const rawLine of patch.split(/\r?\n/)) {
        const line = rawLine;
        const fileMatch = /^\*\*\* (Add|Update|Delete) File: (.+)$/.exec(line);
        if (fileMatch) {
            finishFile();
            const verb = fileMatch[1]!;
            const path = fileMatch[2]!.trim();
            current = {
                path,
                kind: verb === 'Add' ? 'add' : verb === 'Delete' ? 'delete' : 'update',
                added: 0,
                deleted: 0,
                hunks: [],
            };
            continue;
        }
        if (/^\*\*\* (Begin Patch|End Patch)/.test(line)) continue;
        if (!current) continue;
        if (line.startsWith('@@')) {
            const match = /^@@\s*-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?/.exec(line);
            currentHunk = {
                oldStart: match ? Number(match[1]) : 1,
                newStart: match ? Number(match[2]) : 1,
                lines: [],
            };
            current.hunks.push(currentHunk);
            continue;
        }
        if (!currentHunk) {
            currentHunk = { oldStart: 1, newStart: 1, lines: [] };
            current.hunks.push(currentHunk);
        }
        if (line.startsWith('+')) pushDiffLine(current.hunks, 'add', line.slice(1));
        else if (line.startsWith('-')) pushDiffLine(current.hunks, 'delete', line.slice(1));
        else if (line.startsWith(' ')) pushDiffLine(current.hunks, 'context', line.slice(1));
    }
    finishFile();
    return files;
}

function parseUnifiedDiff(diff: string): DiffFile[] {
    const files: DiffFile[] = [];
    let current: DiffFile | null = null;
    let currentHunk: DiffHunk | null = null;
    const finish = () => {
        if (!current) return;
        const added = current.hunks.reduce((count, hunk) => count + hunk.lines.filter((line) => line.kind === 'add').length, 0);
        const deleted = current.hunks.reduce((count, hunk) => count + hunk.lines.filter((line) => line.kind === 'delete').length, 0);
        files.push({ ...current, added, deleted, ...(languageForPath(current.path) ? { language: languageForPath(current.path) } : {}) });
        current = null;
        currentHunk = null;
    };
    for (const line of diff.split(/\r?\n/)) {
        const header = /^\+\+\+ (?:b\/)?(.+)$/.exec(line);
        if (header && !header[1]!.startsWith('/dev/null')) {
            finish();
            current = { path: header[1]!.trim(), kind: 'update', added: 0, deleted: 0, hunks: [] };
            continue;
        }
        if (/^--- (?:a\/)?(.+)$/.test(line) && !current) {
            current = { path: line.replace(/^--- (?:a\/)?/, '').trim(), kind: 'update', added: 0, deleted: 0, hunks: [] };
            continue;
        }
        if (!current) continue;
        if (line.startsWith('@@')) {
            const match = /^@@\s*-(\d+)(?:,\d+)?\s+\+(\d+)(?:,\d+)?/.exec(line);
            currentHunk = { oldStart: match ? Number(match[1]) : 1, newStart: match ? Number(match[2]) : 1, lines: [] };
            current.hunks.push(currentHunk);
            continue;
        }
        if (!currentHunk) {
            currentHunk = { oldStart: 1, newStart: 1, lines: [] };
            current.hunks.push(currentHunk);
        }
        if (line.startsWith('+')) pushDiffLine(current.hunks, 'add', line.slice(1));
        else if (line.startsWith('-')) pushDiffLine(current.hunks, 'delete', line.slice(1));
        else if (line.startsWith(' ')) pushDiffLine(current.hunks, 'context', line.slice(1));
    }
    finish();
    return files;
}

function fileDiffPresentation(input: ToolPresentationInput, args: UnknownRecord | null, result: UnknownRecord | null, name: string): AgentWirePresentation | undefined {
    const lower = name.toLowerCase();
    const text = resultText(input.result);
    let files: DiffFile[] = [];
    if (lower === 'apply_patch') {
        const patch = stringValue(args?.input) ?? stringValue(args?.patch) ?? (typeof args?.value === 'string' ? args.value : '');
        if (patch) files = parseApplyPatch(patch);
        if (files.length === 0 && patch) files = parseUnifiedDiff(patch);
        if (files.length === 0) {
            const resultFiles = Array.isArray(result?.files) ? result.files : [];
            files = resultFiles.flatMap((raw) => {
                const entry = asRecord(raw);
                const path = stringValue(entry?.path);
                if (!path) return [];
                return [{
                    path,
                    kind: entry?.action === 'add' ? 'add' as const : entry?.action === 'delete' ? 'delete' as const : 'update' as const,
                    added: 0,
                    deleted: 0,
                    hunks: [],
                }];
            });
            if (files.length === 0) {
                for (const match of text.matchAll(/^([AMD])\s+(.+)$/gm)) {
                    files.push({
                        path: match[2]!.trim(),
                        kind: match[1] === 'A' ? 'add' : match[1] === 'D' ? 'delete' : 'update',
                        added: 0,
                        deleted: 0,
                        hunks: [],
                    });
                }
            }
        }
    } else if (lower === 'edit_file' || lower === 'edit' || lower === 'str_replace_editor') {
        const path = stringValue(args?.path) ?? stringValue(args?.file_path) ?? stringValue(result?.path);
        const oldString = stringValue(args?.old_string) ?? stringValue(args?.old_str) ?? stringValue(args?.search);
        const newString = stringValue(args?.new_string) ?? stringValue(args?.new_str) ?? stringValue(args?.replace);
        if (path && (oldString !== undefined || newString !== undefined)) {
            const lines: DiffLine[] = [
                ...(oldString ?? '').split('\n').filter((line) => line.length > 0).map((textLine) => ({ kind: 'delete' as const, text: textLine })),
                ...(newString ?? '').split('\n').filter((line) => line.length > 0).map((textLine) => ({ kind: 'add' as const, text: textLine })),
            ];
            files = [{
                path,
                kind: 'update',
                added: newString ? newString.split('\n').length : 0,
                deleted: oldString ? oldString.split('\n').length : 0,
                ...(languageForPath(path) ? { language: languageForPath(path) } : {}),
                hunks: [{ oldStart: 1, newStart: 1, lines }],
            }];
        }
    } else if (lower === 'multi_edit' || lower === 'multiedit') {
        const path = stringValue(args?.path) ?? stringValue(args?.file_path);
        const edits = Array.isArray(args?.edits) ? args.edits : [];
        if (path && edits.length > 0) {
            const hunks: DiffHunk[] = [];
            for (const raw of edits.slice(0, 20)) {
                const edit = asRecord(raw);
                const oldString = stringValue(edit?.old_string);
                const newString = stringValue(edit?.new_string);
                hunks.push({
                    oldStart: 1,
                    newStart: 1,
                    lines: [
                        ...(oldString ?? '').split('\n').filter((line) => line.length > 0).map((textLine) => ({ kind: 'delete' as const, text: textLine })),
                        ...(newString ?? '').split('\n').filter((line) => line.length > 0).map((textLine) => ({ kind: 'add' as const, text: textLine })),
                    ],
                });
            }
            files = [{
                path,
                kind: 'update',
                added: hunks.reduce((count, hunk) => count + hunk.lines.filter((line) => line.kind === 'add').length, 0),
                deleted: hunks.reduce((count, hunk) => count + hunk.lines.filter((line) => line.kind === 'delete').length, 0),
                ...(languageForPath(path) ? { language: languageForPath(path) } : {}),
                hunks,
            }];
        }
    } else if (lower === 'write_file' || lower === 'write') {
        const path = stringValue(args?.path) ?? stringValue(args?.file_path) ?? stringValue(result?.path);
        const content = stringValue(args?.content) ?? stringValue(args?.contents) ?? '';
        if (path) {
            const created = result?.created === true || /^Created\b/i.test(text);
            const lines = content.split(/\r?\n/).slice(0, MAX_DIFF_LINES).map((textLine) => ({ kind: 'add' as const, text: textLine }));
            files = [{
                path,
                kind: created ? 'add' : 'update',
                added: content.length === 0 ? 0 : content.split(/\r?\n/).length,
                deleted: 0,
                ...(languageForPath(path) ? { language: languageForPath(path) } : {}),
                hunks: lines.length > 0 ? [{ oldStart: 1, newStart: 1, lines }] : [],
            }];
        }
    }
    if (files.length === 0) return undefined;
    const omittedFiles = Array.isArray(result?.files) && result.files.length > files.length
        ? result.files.length - files.length
        : undefined;
    return {
        type: 'file_diff',
        files,
        ...(omittedFiles !== undefined && omittedFiles > 0 ? { omittedFiles } : {}),
    } as AgentWirePresentation;
}

function mediaItemsForCall(args: UnknownRecord | null, result: UnknownRecord | null, name: string): UnknownRecord[] {
    const lower = name.toLowerCase();
    const items: UnknownRecord[] = [];
    const addItem = (raw: UnknownRecord): void => {
        const rawMime = stringValue(raw.mimeType) ?? stringValue(raw.mime_type);
        const kind = stringValue(raw.kind) ?? (rawMime?.startsWith('image/') ? 'image' : rawMime?.startsWith('video/') ? 'video' : rawMime?.startsWith('audio/') ? 'audio' : rawMime?.startsWith('text/') || rawMime === 'application/pdf' || rawMime === 'application/json' ? 'document' : 'file');
        const path = stringValue(raw.path) ?? stringValue(asRecord(raw.source)?.path);
        const mimeType = stringValue(raw.mimeType) ?? stringValue(raw.mime_type) ?? (kind === 'image' ? 'image/png' : kind === 'video' ? 'video/mp4' : kind === 'audio' ? 'audio/mpeg' : 'application/octet-stream');
        const data = stringValue(raw.data) ?? stringValue(asRecord(raw.image)?.data);
        const size = numberValue(raw.size) ?? numberValue(raw.bytes) ?? (data ? Math.floor(data.length * 3 / 4) : 0);
        const dimensions = kind === 'image' ? imageSize(data) : { width: undefined, height: undefined };
        const width = numberValue(raw.width) ?? dimensions.width;
        const height = numberValue(raw.height) ?? dimensions.height;
        const item: UnknownRecord = {
            kind,
            name: stringValue(raw.name) ?? (path ? basename(path) : 'file'),
            mimeType,
            size,
            ...(width !== undefined ? { width } : {}),
            ...(height !== undefined ? { height } : {}),
            ...(kind === 'image' ? { thumbhash: stringValue(raw.thumbhash) ?? '' } : {}),
            ...(numberValue(raw.durationMs) !== undefined ? { durationMs: numberValue(raw.durationMs) } : {}),
            ...(data ? { data } : {}),
            ...(path ? { source: { path, absolutePath: stringValue(asRecord(raw.source)?.absolutePath) ?? path } } : {}),
        };
        items.push(item);
    };
    if (lower === 'view_image') {
        const image = asRecord(result?.image);
        const data = stringValue(result?.data) ?? stringValue(image?.data);
        const mimeType = stringValue(result?.mime_type) ?? stringValue(result?.mimeType) ?? stringValue(image?.mime_type) ?? 'image/png';
        const path = stringValue(result?.path) ?? stringValue(args?.path) ?? 'image.png';
        addItem({ kind: 'image', path, mimeType, data, size: result?.bytes, width: image?.width, height: image?.height });
    } else {
        const resultCandidates = [
            ...(Array.isArray(result?.items) ? result.items : []),
            ...(Array.isArray(result?.files) ? result.files : []),
        ];
        const candidates = resultCandidates.length > 0
            ? resultCandidates
            : [
                ...(Array.isArray(args?.items) ? args.items : []),
                ...(Array.isArray(args?.files) ? args.files : []),
                ...(Array.isArray(args?.paths) ? args.paths : []),
            ];
        for (const raw of candidates) {
            if (typeof raw === 'string') {
                const mime = raw.match(/\.(png|jpe?g|gif|webp|mp4|mov|mp3|wav|pdf|txt)$/i)?.[1]?.toLowerCase();
                addItem({ path: raw, mimeType: mime === 'png' ? 'image/png' : mime === 'jpg' || mime === 'jpeg' ? 'image/jpeg' : mime === 'gif' ? 'image/gif' : mime === 'webp' ? 'image/webp' : mime === 'mp4' ? 'video/mp4' : mime === 'mov' ? 'video/quicktime' : mime === 'mp3' ? 'audio/mpeg' : mime === 'wav' ? 'audio/wav' : mime === 'pdf' ? 'application/pdf' : 'text/plain' });
            } else {
                const record = asRecord(raw);
                if (record) addItem(record);
            }
        }
    }
    return items;
}

function userInputPresentation(args: UnknownRecord | null, rawResult: unknown): AgentWirePresentation | undefined {
    const rawQuestions = Array.isArray(args?.questions) ? args.questions : [];
    const questions = rawQuestions.flatMap((raw, index) => {
        const question = asRecord(raw);
        if (!question) return [];
        const prompt = stringValue(question.question);
        if (!prompt) return [];
        const options = Array.isArray(question.options)
            ? question.options.flatMap((rawOption) => {
                const option = asRecord(rawOption);
                const label = stringValue(option?.label);
                if (!label) return [];
                return [{ label, description: stringValue(option?.description) ?? '' }];
            })
            : [];
        return [{
            id: stringValue(question.id) ?? `q${index}`,
            header: stringValue(question.header) ?? '',
            question: prompt,
            multiSelect: question.multiSelect === true,
            options,
        }];
    });
    if (questions.length === 0) return undefined;
    const answers: Record<string, string[]> = {};
    const resultObject = asRecord(rawResult);
    const resultAnswers = asRecord(resultObject?.answers);
    if (resultAnswers) {
        for (const [key, value] of Object.entries(resultAnswers)) {
            if (Array.isArray(value)) answers[key] = value.filter((entry): entry is string => typeof entry === 'string');
            else if (typeof value === 'string') answers[key] = [value];
        }
    } else {
        const text = resultText(rawResult);
        for (const line of text.split(/\r?\n/)) {
            const match = /^(.*?):\s*(.+)$/.exec(line.trim());
            if (!match) continue;
            const label = match[1]!.trim();
            const prompt = questions.find((question) => question.header === label || question.question === label || question.id === label);
            if (prompt) answers[prompt.id] = [match[2]!.trim()];
        }
    }
    return { type: 'user_input', questions, answers } as AgentWirePresentation;
}

function agentSpawnPresentation(input: ToolPresentationInput, args: UnknownRecord | null): AgentWirePresentation | undefined {
    const text = resultText(input.result);
    const result = asRecord(input.result);
    const agentId = stringValue(result?.agent_id)
        ?? stringValue(result?.agentId)
        ?? /Sub-agent\s+([a-z0-9]{8,})/i.exec(text)?.[1]
        ?? /agent_id="([^"]+)"/.exec(text)?.[1];
    const harness = stringValue(args?.harness) ?? stringValue(args?.providerId) ?? 'happy';
    const requestedModel = stringValue(args?.model);
    const modelMatch = /\(([^)]*?)\s*·\s*([^)]*?)\)/.exec(text);
    const modelId = requestedModel ?? modelMatch?.[2]?.trim();
    const providerId = harness;
    const modelName = modelId ?? harness;
    const background = args?.background === true
        || result?.background === true
        || /started in background|still running as background/i.test(text);
    return {
        type: 'agent_spawn',
        model: modelId
            ? { providerId, modelId, name: modelName }
            : null,
        ...(agentId ? { agentId } : {}),
        ...(background ? { background: true } : {}),
    } as AgentWirePresentation;
}

export function presentationForToolCall(input: ToolPresentationInput): AgentWirePresentation | undefined {
    const args = asRecord(input.args);
    const result = resultRecord(input.result);
    const explicit = explicitPresentation(args, result);
    if (explicit) return explicit;
    const name = input.name;
    const lower = name.toLowerCase();
    if (lower === 'create_agent' || lower === 'agent_spawn' || lower === 'spawn_agent' || lower === 'spawn_subagent') {
        return agentSpawnPresentation(input, args);
    }
    if (lower === 'apply_patch' || lower === 'edit_file' || lower === 'edit' || lower === 'str_replace_editor'
        || lower === 'write_file' || lower === 'write' || lower === 'search_replace' || lower === 'multi_edit' || lower === 'multiedit') {
        const diff = fileDiffPresentation(input, args, result, name);
        if (diff) return diff;
    }
    if (lower === 'view_image' || lower === 'present_files' || lower === 'present_media' || lower === 'preview_media') {
        const items = mediaItemsForCall(args, result, name);
        if (items.length > 0) {
            const explicitLayout = asRecord(result?.layout) ?? asRecord(args?.layout);
            const layout = explicitLayout && (explicitLayout.type === 'columns' || explicitLayout.type === 'tree')
                ? explicitLayout
                : { type: 'columns', columns: items.length === 1 ? 1 : 2 };
            return {
                type: 'media',
                items,
                layout,
            } as AgentWirePresentation;
        }
    }
    if (lower === 'askuserquestion' || lower === 'request_user_input' || lower === 'ask_user_question') {
        return userInputPresentation(args, input.result);
    }
    if (lower === 'exec_command' || lower === 'bash' || lower === 'shell' || lower === 'run_terminal_command') {
        const command = stringValue(args?.cmd) ?? stringValue(args?.command) ?? '';
        if (!command) return undefined;
        const resultObj = result;
        const output = stringValue(resultObj?.output) ?? resultText(input.result);
        const terminalId = resultObj?.session_id !== undefined ? String(resultObj.session_id)
            : resultObj?.terminalId !== undefined ? String(resultObj.terminalId)
                : args?.session_id !== undefined ? String(args.session_id) : null;
        return {
            type: 'exec_command',
            command,
            output: output.length > 0 ? output : null,
            terminalId,
        } as AgentWirePresentation;
    }
    if (lower === 'write_stdin' || lower === 'kill_session' || lower === 'send_input'
        || lower === 'bashinput' || lower === 'bash_input' || lower === 'background_terminal_interaction'
        || lower === 'get_command_or_subagent_output' || lower === 'kill_command_or_subagent') {
        const resultObj = result;
        const sessionId = args?.session_id ?? resultObj?.session_id
            ?? args?.bash_id ?? resultObj?.bash_id ?? args?.task_id ?? resultObj?.task_id
            ?? args?.terminalId ?? resultObj?.terminalId;
        const terminalId = sessionId !== undefined ? String(sessionId) : 'terminal';
        const command = stringValue(args?.cmd) ?? stringValue(args?.command)
            ?? stringValue(resultObj?.command) ?? `terminal ${terminalId}`;
        const inputText = stringValue(args?.chars) ?? stringValue(args?.input) ?? '';
        const output = stringValue(resultObj?.output) ?? resultText(input.result);
        return {
            type: 'background_terminal_interaction',
            command,
            input: inputText,
            terminalId,
            ...(output.length > 0 ? { output } : {}),
        } as AgentWirePresentation;
    }
    if (lower === 'read_file' || lower === 'read' || lower === 'list_files' || lower === 'list_dir' || lower === 'ls'
        || lower === 'search_files' || lower === 'grep' || lower === 'glob') {
        const path = stringValue(args?.path) ?? stringValue(args?.file_path) ?? stringValue(args?.target_file) ?? stringValue(result?.path);
        if (lower === 'list_files' || lower === 'list_dir' || lower === 'ls') {
            const target = stringValue(args?.target_directory) ?? path ?? stringValue(args?.pattern) ?? '.';
            return {
                type: 'exploration',
                operations: [{ kind: 'list', target }],
                ...(Array.isArray(result?.entries) ? { entries: result.entries } : {}),
            } as AgentWirePresentation;
        }
        if (lower === 'search_files' || lower === 'grep' || lower === 'glob') {
            const query = stringValue(args?.pattern) ?? stringValue(args?.query) ?? stringValue(args?.command) ?? '';
            return {
                type: 'exploration',
                operations: [{
                    kind: 'search',
                    command: stringValue(args?.command) ?? `rg ${query}`.trim(),
                    ...(path ? { path } : {}),
                    ...(query ? { query } : {}),
                }],
            } as AgentWirePresentation;
        }
        if (path) {
            return {
                type: 'exploration',
                operations: [{ kind: 'read', name: path }],
                ...(typeof result?.total_lines === 'number' ? { totalLines: result.total_lines } : {}),
            } as AgentWirePresentation;
        }
        return undefined;
    }
    if (lower === 'web_search' || lower === 'search_web' || lower === 'x_search' || lower === 'web_fetch') {
        const query = stringValue(args?.query) ?? stringValue(args?.q) ?? stringValue(args?.url) ?? resultText(input.result).split(/\r?\n/)[0] ?? '';
        if (!query) return undefined;
        const rawSources = [
            ...(Array.isArray(result?.sources) ? result.sources : []),
            ...(Array.isArray(args?.sources) ? args.sources : []),
        ];
        const sources = rawSources.flatMap((raw) => {
            const source = asRecord(raw);
            const url = stringValue(source?.url);
            if (!url) return [];
            return [{ title: stringValue(source?.title) ?? url, url }];
        });
        if (sources.length === 0) {
            for (const match of resultText(input.result).matchAll(/https?:\/\/[^\s)]+/g)) {
                sources.push({ title: match[0], url: match[0] });
                if (sources.length >= 8) break;
            }
        }
        return {
            type: 'search',
            query,
            target: lower === 'x_search' ? 'x' : 'web',
            ...(sources.length > 0 ? { sources } : {}),
        } as AgentWirePresentation;
    }
    if (lower === 'create_artifact' || lower === 'update_artifact' || lower === 'show_artifact' || lower === 'write_artifact') {
        const artifactId = stringValue(result?.artifactId) ?? stringValue(result?.id) ?? stringValue(args?.artifactId) ?? stringValue(args?.id);
        if (!artifactId) return undefined;
        const rawType = stringValue(result?.artifactType) ?? stringValue(result?.type) ?? stringValue(args?.artifactType) ?? stringValue(args?.type) ?? 'markdown';
        const artifactType = ['markdown', 'html', 'image', 'image_series', 'video', 'document', 'gen_ui'].includes(rawType) ? rawType : 'markdown';
        const version = numberValue(result?.version) ?? numberValue(args?.version) ?? 1;
        const title = stringValue(result?.title) ?? stringValue(args?.title) ?? artifactId;
        const shows = stringValue(result?.shows) ?? stringValue(args?.shows);
        return {
            type: 'artifact',
            artifactId,
            version,
            artifactType,
            title,
            ...(shows ? { shows } : {}),
        } as AgentWirePresentation;
    }
    if (lower === 'gen_ui' || lower === 'render_ui' || lower === 'show_gen_ui') {
        let document = asRecord(result?.document) ?? asRecord(args?.document);
        if (!document) {
            const raw = stringValue(result?.document) ?? stringValue(args?.document);
            if (raw) {
                try { document = asRecord(JSON.parse(raw)); } catch { /* not JSON */ }
            }
        }
        if (!document) return undefined;
        return { type: 'gen_ui', document } as AgentWirePresentation;
    }
    if (lower === 'show_page' || lower === 'open_page' || lower === 'preview_page') {
        const url = stringValue(result?.url) ?? stringValue(args?.url);
        if (!url) return undefined;
        const display = args?.display === 'inline_compact' || args?.display === 'inline_expanded' || args?.display === 'side'
            ? args.display
            : null;
        return {
            type: 'page',
            url,
            title: stringValue(result?.title) ?? stringValue(args?.title) ?? url,
            display,
        } as AgentWirePresentation;
    }
    return undefined;
}
