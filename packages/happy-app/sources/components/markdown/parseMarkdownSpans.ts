import type { MarkdownSpan } from "./parseMarkdown";

// Pattern: $$...$$ (1-2), $...$ (3-4), **bold** (5-6), *italic* (7-8), [link](url) (9-11), `code` (12-13)
// Inline math $...$ accepts 1+ non-$ chars (single-char like $x$ now works)
/**
 * Markdown spans, one pattern, tried left to right.
 *
 * The asterisks are where this used to go wrong. `*italic*` accepted *any* star as its closer and
 * could end at the end of the line, so a list marker — `* an item with **bold** in it` — opened an
 * italic that swallowed one of the bold's two stars, and the bold came out as plain text. Bold's
 * closer was optional in the same way, so an unclosed `**` made the rest of the line bold.
 *
 * Both now require their own delimiters and nothing else's: `**` closes bold, a star that is not the
 * first of a pair closes italic (`(?!\*)`), and neither may contain a star. Text with an unmatched
 * delimiter stays plain, which is what it is.
 *
 * Emphasis and links nest: a common assistant shape is a bold list item whose link target sits
 * inside the bold run — `- **`r1102`（[body.md](file:///…））**：…`. Emphasis content is parsed
 * again so the link and inline code inside it keep their own spans instead of being rendered as
 * literal Markdown.
 */
const patternSource = /(\$\$([^$]+)\$\$)|(\$([^$\s]?[^$]*?[^$\s]?)\$)|(\*\*((?:[^*]|\*(?!\*))+?)\*\*)|(\*(?!\*)((?:\*\*|[^*])+?)\*(?!\*))|(\[([^\]]+)\](?:\(([^)]+)\))?)|(`(.*?)(?:`|$))/g;

type SpanStyle = MarkdownSpan['styles'][number];

function parseSegment(markdown: string, header: boolean, inherited: SpanStyle[]): MarkdownSpan[] {
    const spans: MarkdownSpan[] = [];
    const pattern = new RegExp(patternSource.source, 'g');
    let lastIndex = 0;
    let match: RegExpExecArray | null;

    while ((match = pattern.exec(markdown)) !== null) {
        const plainText = markdown.slice(lastIndex, match.index);
        if (plainText) {
            spans.push({ styles: [...inherited], text: plainText, url: null });
        }

        if (match[1]) {
            spans.push({ styles: [...inherited, 'math'], text: match[2], url: null });
        } else if (match[3]) {
            spans.push({ styles: [...inherited, 'math'], text: match[4], url: null });
        } else if (match[5]) {
            const style: SpanStyle[] = header ? [...inherited] : [...inherited, 'bold'];
            spans.push(...parseSegment(match[6], header, style));
        } else if (match[7]) {
            const style: SpanStyle[] = header ? [...inherited] : [...inherited, 'italic'];
            spans.push(...parseSegment(match[8], header, style));
        } else if (match[9]) {
            if (match[11]) {
                const text = match[10];
                const inner = parseSegment(text, header, inherited);
                for (const span of inner) {
                    spans.push({ ...span, url: match[11] });
                }
            } else {
                // If no URL part, treat as plain text with brackets
                spans.push({ styles: [...inherited], text: `[${match[10]}]`, url: null });
            }
        } else if (match[12]) {
            spans.push({ styles: [...inherited, 'code'], text: match[13], url: null });
        }

        lastIndex = pattern.lastIndex;
    }

    if (lastIndex < markdown.length) {
        spans.push({ styles: [...inherited], text: markdown.slice(lastIndex), url: null });
    }
    return spans;
}

export function parseMarkdownSpans(markdown: string, header: boolean): MarkdownSpan[] {
    return parseSegment(markdown, header, []);
}
