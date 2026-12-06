/**
 * A text file's line count as an editor reports it.
 *
 * A final newline ends the last line; it does not start another one. Counting `split('\n')` made
 * every file saved with a trailing newline show one line too many.
 */
export function countTextLines(code: string): number {
    if (code.length === 0) {
        return 0;
    }
    const lines = code.split('\n');
    return code.endsWith('\n') ? lines.length - 1 : lines.length;
}

/**
 * Splits a preview into blocks small enough for one native Text to lay out.
 *
 * iOS stops drawing a single Text once it carries tens of kilobytes: the file page's preview
 * showed its gutter but an empty code area. Each block ends at a line boundary, so stacking the
 * highlighted blocks reads exactly like one Text.
 */
export function splitCodeChunks(code: string, maxChars = 8_000): string[] {
    if (code.length <= maxChars) {
        return code.length === 0 ? [] : [code];
    }
    const chunks: string[] = [];
    let start = 0;
    while (start < code.length) {
        let end = Math.min(code.length, start + maxChars);
        if (end < code.length) {
            const newline = code.lastIndexOf('\n', end);
            if (newline > start) {
                end = newline + 1;
            }
        }
        chunks.push(code.slice(start, end));
        start = end;
    }
    return chunks;
}
