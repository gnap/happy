/**
 * The line numbers a unified diff's rows stand for.
 *
 * A patch names its ranges only on `@@` lines; every row below one advances one side or both.
 * Drawing a fixed gutter means computing those numbers once, from the patch itself, rather than
 * formatting them into the text and hoping the font lines them up.
 */

export type AnnotatedDiffLine = {
    /** The row exactly as the patch wrote it, including its `+`/`-`/space marker. */
    content: string;
    kind: 'header' | 'hunk' | 'context' | 'added' | 'removed' | 'meta';
    /** The line in the old file, or null when this row adds one. */
    oldLine: number | null;
    /** The line in the new file, or null when this row removes one. */
    newLine: number | null;
};

const HUNK_HEADER = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/;

export type DiffChangeState = 'added' | 'removed' | 'renamed' | 'modified';

/**
 * What the patch does to the file, from git's own extended headers.
 *
 * The file screen and the inspector both label a diff with the same letter; deriving it from the
 * patch means the label cannot disagree with the rows below it. A plain modification carries only
 * hunks; a new/deleted/renamed file names itself in the header.
 */
export function diffChangeState(diffContent: string): DiffChangeState | null {
    if (diffContent.trim().length === 0) {
        return null;
    }
    if (/^new file mode /m.test(diffContent)) {
        return 'added';
    }
    if (/^deleted file mode /m.test(diffContent)) {
        return 'removed';
    }
    if (/^rename from /m.test(diffContent) || /^rename to /m.test(diffContent)) {
        return 'renamed';
    }
    if (/^@@ /m.test(diffContent)) {
        return 'modified';
    }
    return null;
}

/** The letter git status uses for the same change. */
export function diffChangeStateLetter(state: DiffChangeState): string {
    switch (state) {
        case 'added': return 'A';
        case 'removed': return 'D';
        case 'renamed': return 'R';
        case 'modified': return 'M';
    }
}

/**
 * Annotates every row of a unified diff with the old/new line it describes.
 *
 * Rows outside a hunk (`diff --git`, `index`, `---`, `+++`, and the `\ No newline` marker) carry
 * no line number. The hunk's own counts say when it ends, so a later file header is not mistaken
 * for a removed line — a removed line may itself begin with `---`.
 */
/**
 * How many rows a patch adds and removes.
 *
 * The same annotation the gutter draws from, so a header's `+n −m` and the rows it labels cannot
 * disagree.
 */
export function diffStats(diffContent: string): { added: number; removed: number } {
    let added = 0;
    let removed = 0;
    for (const line of annotateUnifiedDiff(diffContent)) {
        if (line.kind === 'added') added += 1;
        else if (line.kind === 'removed') removed += 1;
    }
    return { added, removed };
}

export function annotateUnifiedDiff(diffContent: string): AnnotatedDiffLine[] {
    const raw = diffContent.split('\n');
    if (raw.length > 0 && raw[raw.length - 1] === '') {
        raw.pop();
    }

    let oldLine: number | null = null;
    let newLine: number | null = null;
    let oldRemaining = 0;
    let newRemaining = 0;
    const lines: AnnotatedDiffLine[] = [];

    for (const content of raw) {
        const hunk = HUNK_HEADER.exec(content);
        if (hunk) {
            oldLine = Number.parseInt(hunk[1], 10);
            newLine = Number.parseInt(hunk[3], 10);
            // A hunk with no count means one line on that side.
            oldRemaining = hunk[2] === undefined ? 1 : Number.parseInt(hunk[2], 10);
            newRemaining = hunk[4] === undefined ? 1 : Number.parseInt(hunk[4], 10);
            lines.push({ content, kind: 'hunk', oldLine: null, newLine: null });
            continue;
        }
        if (content.startsWith('\\')) {
            lines.push({ content, kind: 'meta', oldLine: null, newLine: null });
            continue;
        }
        if (oldLine === null || newLine === null || (oldRemaining <= 0 && newRemaining <= 0)) {
            lines.push({ content, kind: 'header', oldLine: null, newLine: null });
            continue;
        }
        if (content.startsWith('+')) {
            lines.push({ content, kind: 'added', oldLine: null, newLine });
            newLine += 1;
            newRemaining -= 1;
            continue;
        }
        if (content.startsWith('-')) {
            lines.push({ content, kind: 'removed', oldLine, newLine: null });
            oldLine += 1;
            oldRemaining -= 1;
            continue;
        }
        // The patch's context rows start with a space; an empty row is the same thing after an
        // editor stripped the trailing space.
        lines.push({ content, kind: 'context', oldLine, newLine });
        oldLine += 1;
        newLine += 1;
        oldRemaining -= 1;
        newRemaining -= 1;
    }

    return lines;
}

/** How far past the collapse limit a change block may run so a cut never splits it. */
export const DIFF_COLLAPSE_MAX_SNAP = 200;

/**
 * The rows a diff shows before "show more", keeping removals and the additions
 * that replaced them together (official `DiffRowSelection.select`). Hunk and
 * file headers may be filtered by the caller before this, matching the chat
 * diff's single-hunk rule.
 */
export function selectVisibleDiffLines(
    lines: readonly AnnotatedDiffLine[],
    options: { expanded: boolean; collapseAfter?: number | null },
): { lines: AnnotatedDiffLine[]; hiddenCount: number } {
    const collapseAfter = options.collapseAfter;
    if (
        options.expanded
        || collapseAfter === undefined
        || collapseAfter === null
        || collapseAfter <= 0
        || lines.length <= collapseAfter
    ) {
        return { lines: [...lines], hiddenCount: 0 };
    }
    const isChange = (line: AnnotatedDiffLine | undefined): boolean =>
        line !== undefined && (line.kind === 'added' || line.kind === 'removed');
    let end = collapseAfter;
    if (isChange(lines[end - 1]) && isChange(lines[end])) {
        const limit = Math.min(lines.length, end + DIFF_COLLAPSE_MAX_SNAP);
        while (end < limit && isChange(lines[end])) end += 1;
    }
    return {
        lines: lines.slice(0, end),
        hiddenCount: lines.length - end,
    };
}
