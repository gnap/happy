import * as React from 'react';
import { Pressable, View } from 'react-native';
import { Text } from '@/components/StyledText';
import { Typography } from '@/constants/Typography';
import { useUnistyles } from 'react-native-unistyles';
import { annotateUnifiedDiff, selectVisibleDiffLines, type AnnotatedDiffLine } from './annotateDiff';
import { DIFF_FONT_SIZE, DIFF_LINE_HEIGHT, DIFF_LINE_NUMBER_WIDTH } from './diffMetrics';
import { diffLanguageForPath } from './diffLanguage';
import { getSyntaxColors, syntaxColorForType, tokenizeCode } from '@/components/SimpleSyntaxHighlighter';
import { t } from '@/text';

type SyntaxToken = { text: string; type: string; nestLevel?: number };

const SYNTAX_COLORED_TYPES = new Set([
    'keyword', 'controlFlow', 'type', 'modifier', 'string', 'regex', 'number', 'boolean',
    'function', 'method', 'comment', 'docstring', 'decorator', 'import', 'bracket',
]);

function isCodeLine(line: AnnotatedDiffLine): boolean {
    return line.kind === 'added' || line.kind === 'removed' || line.kind === 'context';
}

/**
 * A unified diff drawn line by line, with the palette the file viewer uses.
 *
 * Shared by the full file screen, tool details and the session inspector: all
 * frames showing the same machine diff use the same gutter rhythm and line
 * numbers. Optional live-diff parity adds syntax colour, a show-more collapse
 * after a bounded row count (never splitting a change block), single-hunk
 * header suppression and new-file listings.
 */
export const DiffText = React.memo(function DiffText({
    diffContent,
    wrapLines = false,
    language,
    fileName,
    collapseAfter,
    showHunkHeaders = true,
    hideFileHeaders = false,
    newFile = false,
    testID = 'diff-text',
}: {
    diffContent: string;
    /** Wrap the code instead of letting it extend for a horizontal scroll. */
    wrapLines?: boolean;
    /** Highlighter language; when omitted it is derived from `fileName`. */
    language?: string | null;
    fileName?: string | null;
    /** Show this many rows first and a "Show N more lines" bar; undefined shows all. */
    collapseAfter?: number;
    /** A single-hunk chat diff hides its `@@` bar; pass false to match. */
    showHunkHeaders?: boolean;
    /** Tool detail/card headers already name the file; omit repeated git header rows. */
    hideFileHeaders?: boolean;
    /** A newly created file reads as its content, without +/- markers or hunk bars. */
    newFile?: boolean;
    /** Stable anchor for fixtures/tests; defaults to the shared `diff-text`. */
    testID?: string;
}) {
    const { theme } = useUnistyles();
    const syntaxColors = React.useMemo(() => getSyntaxColors(theme), [theme]);
    const annotated = React.useMemo(() => annotateUnifiedDiff(diffContent), [diffContent]);
    const prepared = React.useMemo(() => {
        let lines = annotated;
        if (newFile) {
            return annotated
                .filter((line) => line.kind === 'added' || line.kind === 'context')
                .map((line) => (line.kind === 'added' ? { ...line, kind: 'context' as const } : line));
        }
        if (hideFileHeaders) {
            lines = lines.filter((line) => line.kind !== 'header' && line.kind !== 'meta');
        }
        if (!showHunkHeaders) {
            lines = lines.filter((line) => line.kind !== 'hunk');
        }
        return lines;
    }, [annotated, newFile, hideFileHeaders, showHunkHeaders]);
    const [expanded, setExpanded] = React.useState(false);
    React.useEffect(() => {
        setExpanded(false);
    }, [diffContent]);
    const { lines, hiddenCount } = React.useMemo(
        () => selectVisibleDiffLines(prepared, { expanded, collapseAfter }),
        [prepared, expanded, collapseAfter],
    );
    const syntaxLanguage = language !== undefined ? language : diffLanguageForPath(fileName);
    const tokensByLine = React.useMemo(() => {
        if (!syntaxLanguage || syntaxLanguage === 'plain') return lines.map(() => null);
        return lines.map((line) => (
            isCodeLine(line)
                ? tokenizeCode(line.content.slice(1), syntaxLanguage) as SyntaxToken[]
                : null
        ));
    }, [lines, syntaxLanguage]);

    const baseStyle = { ...Typography.mono(), fontSize: DIFF_FONT_SIZE, lineHeight: DIFF_LINE_HEIGHT };

    return (
        <View testID={testID}>
            {lines.map((line, index) => {
                let lineStyle: any = baseStyle;
                let backgroundColor = 'transparent';

                if (newFile && isCodeLine(line)) {
                    lineStyle = { ...baseStyle, color: theme.colors.diff.contextText };
                } else if (line.kind === 'added') {
                    lineStyle = { ...baseStyle, color: theme.colors.diff.addedText };
                    backgroundColor = theme.colors.diff.addedBg;
                } else if (line.kind === 'removed') {
                    lineStyle = { ...baseStyle, color: theme.colors.diff.removedText };
                    backgroundColor = theme.colors.diff.removedBg;
                } else if (line.kind === 'hunk') {
                    // The same band the tool-diff renderer draws, so a multi-hunk patch is the
                    // same height in both frames.
                    lineStyle = { ...baseStyle, fontSize: 12, color: theme.colors.diff.hunkHeaderText, fontWeight: '600' };
                    backgroundColor = theme.colors.diff.hunkHeaderBg;
                } else if (line.kind === 'header') {
                    lineStyle = { ...baseStyle, color: theme.colors.text, fontWeight: '600' };
                } else {
                    lineStyle = { ...baseStyle, color: theme.colors.diff.contextText };
                }

                const codeLine = isCodeLine(line);
                const marker = codeLine && !newFile ? line.content.slice(0, 1) : '';
                const code = codeLine ? line.content.slice(1) : line.content;
                const tokens = tokensByLine[index];

                return (
                    <View
                        key={index}
                        testID={`diff-row-${index}`}
                        style={{
                            flexDirection: 'row',
                            alignItems: 'flex-start',
                            backgroundColor,
                            paddingRight: 8,
                            // Lock the shared row rhythm outside wrap mode so browser font metrics
                            // cannot round one line to 21px and break the inspector/tool parity.
                            ...(!wrapLines && codeLine ? { height: DIFF_LINE_HEIGHT } : {}),
                            ...(line.kind === 'hunk' ? { paddingVertical: 6 } : {}),
                            borderLeftWidth: line.kind === 'added' || line.kind === 'removed' ? 3 : 0,
                            borderLeftColor: line.kind === 'added'
                                ? theme.colors.diff.addedBorder
                                : theme.colors.diff.removedBorder,
                        }}
                    >
                        <View style={{
                            flexDirection: 'row',
                            width: DIFF_LINE_NUMBER_WIDTH * 2 + 10,
                            paddingRight: 10,
                            flexShrink: 0,
                        }}>
                            <Text
                                testID={`diff-old-${index}`}
                                selectable={false}
                                style={{
                                    width: DIFF_LINE_NUMBER_WIDTH,
                                    textAlign: 'right',
                                    fontFamily: Typography.mono().fontFamily,
                                    fontSize: 11,
                                    lineHeight: DIFF_LINE_HEIGHT,
                                    color: theme.colors.textSecondary,
                                }}
                            >
                                {line.oldLine ?? ''}
                            </Text>
                            <Text
                                testID={`diff-new-${index}`}
                                selectable={false}
                                style={{
                                    width: DIFF_LINE_NUMBER_WIDTH,
                                    textAlign: 'right',
                                    fontFamily: Typography.mono().fontFamily,
                                    fontSize: 11,
                                    lineHeight: DIFF_LINE_HEIGHT,
                                    color: theme.colors.textSecondary,
                                }}
                            >
                                {line.newLine ?? ''}
                            </Text>
                        </View>
                        <Text
                            testID={`diff-line-${index}`}
                            selectable
                            style={[lineStyle, wrapLines ? { flex: 1 } : { flexShrink: 0 }]}
                        >
                            {!codeLine ? (
                                line.content || ' '
                            ) : (
                                <>
                                    {marker ? <Text style={{ color: lineStyle.color }}>{marker}</Text> : null}
                                    {tokens ? tokens.map((token, tokenIndex) => (
                                        <Text
                                            key={tokenIndex}
                                            style={{
                                                color: SYNTAX_COLORED_TYPES.has(token.type)
                                                    ? syntaxColorForType(syntaxColors, token.type, token.nestLevel)
                                                    : lineStyle.color,
                                                fontWeight: ['keyword', 'controlFlow', 'type', 'function'].includes(token.type)
                                                    ? '600'
                                                    : undefined,
                                            }}
                                        >
                                            {token.text}
                                        </Text>
                                    )) : (code || ' ')}
                                </>
                            )}
                        </Text>
                    </View>
                );
            })}
            {hiddenCount > 0 ? (
                <Pressable
                    testID="diff-show-more"
                    accessibilityRole="button"
                    accessibilityLabel={t('session.showMoreLines', { count: hiddenCount })}
                    onPress={() => setExpanded(true)}
                    style={({ pressed }) => ({
                        paddingVertical: 8,
                        paddingHorizontal: 12,
                        backgroundColor: theme.colors.diff.hunkHeaderBg,
                        borderTopWidth: 1,
                        borderTopColor: theme.colors.divider,
                        opacity: pressed ? 0.65 : 1,
                    })}
                >
                    <Text style={{
                        fontFamily: Typography.mono().fontFamily,
                        fontSize: 12,
                        color: theme.colors.diff.hunkHeaderText,
                    }}>
                        {t('session.showMoreLines', { count: hiddenCount })}
                    </Text>
                </Pressable>
            ) : null}
        </View>
    );
});

export type { AnnotatedDiffLine };
