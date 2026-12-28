/**
 * A file reference written the way people write code locations — `path:line`,
 * `path:line:column`, `path:start-end`, or a copied `path#Lline` fragment.
 *
 * The iOS client's `SessionFilePaths` and the desktop's `fileReferenceSplit`
 * both read the same syntax; the viewer needs three things from it: the file
 * that opens, the header that names the place, and where to scroll. Kept pure
 * so every surface (messages, tool output, deep links) agrees about the shape.
 */

export interface SessionFileReference {
    path: string;
    /** 1-based first requested line, when the reference names one. */
    line?: number;
    /** 1-based end line, when the reference names a range; equal to `line` otherwise. */
    endLine?: number;
    /** 1-based column, when the reference names one. */
    column?: number;
}

/** Lines counted from 1; a file nobody would write about is this long. */
const LINE_MAX = 10_000_000;

function parseLinePair(startText: string, endText: string | undefined): { line: number; endLine: number } | null {
    const start = Number.parseInt(startText, 10);
    const end = endText === undefined ? start : Number.parseInt(endText, 10);
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 1 || start > LINE_MAX || end < 1 || end > LINE_MAX) {
        return null;
    }
    return { line: Math.min(start, end), endLine: Math.max(start, end) };
}

/**
 * Split a line/column tail off a written path.
 *
 * A column says where in a line something sits; the viewer scrolls to the
 * line, and the header still shows the column when one was given. A malformed
 * or out-of-range tail leaves the whole string as the path, matching the
 * official readers rather than silently cutting a real file name.
 */
export function parseSessionFileReference(value: string): SessionFileReference {
    const text = value.trim();
    if (!text) {
        return { path: text };
    }

    const hash = /^(.*?)#L(\d{1,8})(?:-L?(\d{1,8}))?$/u.exec(text);
    if (hash && hash[1]) {
        const lines = parseLinePair(hash[2], hash[3]);
        if (lines) {
            return { path: hash[1], line: lines.line, endLine: lines.endLine };
        }
        return { path: text };
    }

    const colon = /^(.*?):(\d{1,8})(?:-(\d{1,8}))?(?::(\d{1,8}))?$/u.exec(text);
    if (colon && colon[1]) {
        const lines = parseLinePair(colon[2], colon[3]);
        if (lines) {
            const column = colon[4] === undefined ? undefined : Number.parseInt(colon[4], 10);
            const validColumn = column !== undefined && Number.isFinite(column) && column >= 1 && column <= LINE_MAX
                ? column
                : undefined;
            return {
                path: colon[1],
                line: lines.line,
                endLine: lines.endLine,
                ...(validColumn !== undefined ? { column: validColumn } : {}),
            };
        }
    }

    return { path: text };
}

/** The header's path, with the requested line and column (`/a.ts:12:4`). */
export function formatSessionFileHeaderPath(
    filePath: string,
    line?: number | null,
    column?: number | null,
): string {
    if (line === undefined || line === null || line <= 0) {
        return filePath;
    }
    if (column !== undefined && column !== null && column > 0) {
        return `${filePath}:${line}:${column}`;
    }
    return `${filePath}:${line}`;
}

/**
 * The view a file screen opens on: the file when a line was asked for, else
 * the diff when there is one, else the file once it has loaded (iOS
 * `FileViewer.displayMode`).
 */
export function nextSessionFileDisplayMode(
    requestedLine: number | null | undefined,
    hasDiff: boolean,
    hasContent: boolean,
    current: 'file' | 'diff',
): 'file' | 'diff' {
    if (requestedLine !== undefined && requestedLine !== null && requestedLine > 0) {
        return 'file';
    }
    if (hasDiff) {
        return 'diff';
    }
    if (hasContent) {
        return 'file';
    }
    return current;
}

/**
 * Where a requested line scrolls to: two lines above it, at 20pt a line
 * (iOS `FileViewer.scrollOffset`). `contentTop` is the scroll content's top
 * padding, since the line's position includes it.
 */
export function sessionFileLineScrollOffset(
    line: number,
    contentTop = 0,
    lineHeight = 20,
): number {
    if (!Number.isFinite(line) || line <= 0) {
        return 0;
    }
    return Math.max(0, contentTop + (line - 1) * lineHeight - 40);
}
