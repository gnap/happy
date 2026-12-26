/**
 * Token counts on a compaction activity line. Six-digit counts are rounded to a readable
 * magnitude, matching the official desktop activity row.
 */
export function formatCompactionTokenCount(tokens: number): string {
    const safe = Math.max(0, Math.round(tokens));
    if (safe < 1000) return String(safe);
    const thousands = safe / 1000;
    return `${thousands < 100 ? thousands.toFixed(1).replace(/\.0$/, '') : String(Math.round(thousands))}k`;
}

export type CompactionNoticeSubject =
    | { kind: 'range'; before: string; after: string }
    | { kind: 'from'; before: string }
    | { kind: 'to'; after: string };

/** The token range beside a running or settled compaction row. */
export function compactionNoticeSubject(compaction: {
    tokensBefore?: number;
    tokensAfter?: number;
}): CompactionNoticeSubject | null {
    const before = compaction.tokensBefore === undefined
        ? undefined
        : formatCompactionTokenCount(compaction.tokensBefore);
    const after = compaction.tokensAfter === undefined
        ? undefined
        : formatCompactionTokenCount(compaction.tokensAfter);
    if (before !== undefined && after !== undefined) {
        return { kind: 'range', before, after };
    }
    if (before !== undefined) return { kind: 'from', before };
    if (after !== undefined) return { kind: 'to', after };
    return null;
}
