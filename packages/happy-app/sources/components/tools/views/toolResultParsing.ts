import { unwrapToolResult } from './toolResult';

type JsonRecord = Record<string, unknown>;

function asRecord(value: unknown): JsonRecord | null {
    return value !== null && typeof value === 'object' && !Array.isArray(value)
        ? value as JsonRecord
        : null;
}

function stringValue(value: unknown): string | undefined {
    return typeof value === 'string' ? value : undefined;
}

function numberValue(value: unknown): number | undefined {
    return typeof value === 'number' && Number.isFinite(value) ? value : undefined;
}

function booleanValue(value: unknown): boolean {
    return value === true;
}

/** Peel a provider's `{ success, result }` envelope when its payload has no hint keys. */
function unwrapStructured(result: unknown): unknown {
    let current = unwrapToolResult(result);
    for (let depth = 0; depth < 3; depth += 1) {
        const record = asRecord(current);
        if (!record || record.success !== true || !asRecord(record.result)) break;
        current = record.result;
    }
    return current;
}

function firstString(record: JsonRecord | null | undefined, keys: readonly string[]): string | undefined {
    if (!record) return undefined;
    for (const key of keys) {
        const value = stringValue(record[key]);
        if (value !== undefined) return value;
    }
    return undefined;
}

function firstNumber(record: JsonRecord | null | undefined, keys: readonly string[]): number | undefined {
    if (!record) return undefined;
    for (const key of keys) {
        const value = numberValue(record[key]);
        if (value !== undefined) return value;
    }
    return undefined;
}

export type ReadToolDetail = {
    path: string | null;
    content: string;
    lines: { start: number; end: number; total?: number } | null;
    truncated: boolean;
};

/**
 * The Read detail body, from the shapes our readers and upstream tools use: the Happy Harness
 * structured result (`start_line`/`returned_lines`/`total_lines`), Gemini's `file` wrapper, or
 * a plain numbered text result with the upstream "Showing lines …" footer.
 */
export function parseReadToolDetail(input: JsonRecord | undefined, result: unknown): ReadToolDetail {
    const args = input ?? {};
    const unwrapped = unwrapStructured(result);
    const resultRecord = asRecord(unwrapped);
    const file = asRecord(resultRecord?.file);
    const resultText = stringValue(unwrapped);

    const path = firstString(args, ['file_path', 'path', 'filePath', 'target_file'])
        ?? firstString(file, ['filePath', 'path'])
        ?? firstString(resultRecord, ['path', 'file_path', 'filePath'])
        ?? null;

    let content: string;
    if (file && typeof file.content === 'string') content = file.content;
    else if (resultRecord && typeof resultRecord.content === 'string') content = resultRecord.content;
    else if (resultRecord && typeof resultRecord.text === 'string') content = resultRecord.text;
    else if (resultRecord && typeof resultRecord.output === 'string') content = resultRecord.output;
    else if (resultText !== undefined) content = resultText;
    else if (unwrapped === undefined || unwrapped === null) content = '';
    else content = JSON.stringify(unwrapped, null, 2);

    let start = firstNumber(resultRecord, ['start_line', 'startLine'])
        ?? firstNumber(file, ['startLine']);
    let returned = firstNumber(resultRecord, ['returned_lines', 'returnedLines'])
        ?? firstNumber(file, ['numLines']);
    let total = firstNumber(resultRecord, ['total_lines', 'totalLines'])
        ?? firstNumber(file, ['totalLines']);
    let truncated = booleanValue(resultRecord?.truncated) || booleanValue(file?.truncated);

    if (resultText !== undefined) {
        const footer = /\[Showing lines (\d+) to (\d+) of (\d+)[^\]]*\]/.exec(resultText);
        if (footer) {
            const footerStart = Number(footer[1]);
            const footerEnd = Number(footer[2]);
            start = footerStart;
            returned = Math.max(0, footerEnd - footerStart + 1);
            total = Number(footer[3]);
            truncated = true;
        }
    }

    if (start === undefined && returned === undefined) {
        start = numberValue(args.offset);
        returned = numberValue(args.limit);
    }

    const lines = start !== undefined && returned !== undefined && returned > 0
        ? { start, end: start + returned - 1, ...(total !== undefined ? { total } : {}) }
        : total !== undefined
            ? { start: start ?? 1, end: total, total }
            : null;

    return { path, content, lines, truncated };
}

export type SearchToolDetail = {
    pattern: string | null;
    path: string | null;
    filesFilter: string | null;
    fileType: string | null;
    outputMode: string | null;
    found: string;
    filesCount?: number;
    matchesCount?: number;
    truncated: boolean;
};

/**
 * The Glob/Grep detail body: arguments the search ran with, the text it found, and the counts
 * upstream reports (`numFiles` for Glob, `matched_files`/`match_count` for Grep).
 */
export function parseSearchToolDetail(input: JsonRecord | undefined, result: unknown): SearchToolDetail {
    const args = input ?? {};
    const unwrapped = unwrapStructured(result);
    const resultRecord = asRecord(unwrapped);
    const resultText = stringValue(unwrapped);
    const files = Array.isArray(resultRecord?.files)
        ? resultRecord.files.filter((item): item is string => typeof item === 'string')
        : undefined;
    const matches = Array.isArray(resultRecord?.matches)
        ? resultRecord.matches.filter((item): item is string => typeof item === 'string')
        : undefined;
    const entries = Array.isArray(resultRecord?.entries)
        ? resultRecord.entries.filter((item): item is string => typeof item === 'string')
        : undefined;

    const found = resultText
        ?? firstString(resultRecord, ['text', 'output'])
        ?? matches?.join('\n')
        ?? files?.join('\n')
        ?? entries?.join('\n')
        ?? (unwrapped === undefined || unwrapped === null ? '' : JSON.stringify(unwrapped, null, 2));

    const filesCount = firstNumber(resultRecord, ['numFiles', 'matched_files', 'matchedFiles'])
        ?? files?.length
        ?? entries?.length;
    const matchesCount = firstNumber(resultRecord, ['match_count', 'matchCount'])
        ?? (entries === undefined ? matches?.length : undefined);

    return {
        pattern: firstString(args, ['pattern']) ?? null,
        path: firstString(args, ['path']) ?? null,
        filesFilter: firstString(args, ['glob']) ?? null,
        fileType: firstString(args, ['type']) ?? null,
        outputMode: firstString(args, ['output_mode']) ?? null,
        found,
        ...(filesCount !== undefined ? { filesCount } : {}),
        ...(matchesCount !== undefined ? { matchesCount } : {}),
        truncated: booleanValue(resultRecord?.truncated),
    };
}
