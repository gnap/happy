/**
 * A Write's new-file facts, matching upstream `ChatToolPresentation.newFileLines`:
 * the input names a file and carries its contents. The badge counts the lines
 * of what was written, dropping the empty piece a final newline leaves.
 */
export function countNewFileLines(input: unknown): number | null {
    if (!input || typeof input !== 'object' || Array.isArray(input)) return null;
    const record = input as Record<string, unknown>;
    if (typeof record.file_path !== 'string' || record.file_path.length === 0) return null;
    if (typeof record.content !== 'string') return null;
    if (record.content.length === 0) return 0;
    const lines = record.content.split('\n');
    if (lines[lines.length - 1] === '') lines.pop();
    return lines.length;
}
