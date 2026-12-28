import React, { useMemo } from 'react';
import { View, Text, ViewStyle } from 'react-native';
import { calculateUnifiedDiff, DiffToken, DiffResult } from '@/components/diff/calculateDiff';
import { Typography } from '@/constants/Typography';
import { useUnistyles } from 'react-native-unistyles';
import { DIFF_FONT_SIZE, DIFF_LINE_HEIGHT, DIFF_LINE_NUMBER_WIDTH } from './diffMetrics';


interface DiffViewProps {
    oldText?: string;
    newText?: string;
    /** Pre-parsed diff result. When provided, oldText/newText are ignored and no diff is computed. */
    parsedDiff?: DiffResult;
    contextLines?: number;
    showLineNumbers?: boolean;
    showPlusMinusSymbols?: boolean;
    showDiffStats?: boolean;
    oldTitle?: string;
    newTitle?: string;
    style?: ViewStyle;
    maxHeight?: number;
    /** When set (e.g. list/card view), only render this many diff lines; detail view shows full. */
    maxLines?: number;
    wrapLines?: boolean;
    fontScaleX?: number;
    /** A new file (Write): draw its lines as a plain listing, no `+` markers or hunk bars. */
    newFile?: boolean;
}

export const DiffView: React.FC<DiffViewProps> = ({
    oldText = '',
    newText = '',
    parsedDiff,
    contextLines = 3,
    showLineNumbers = true,
    showPlusMinusSymbols = true,
    wrapLines = false,
    style,
    maxLines,
    fontScaleX = 1,
    newFile = false,
}) => {
    // Always use light theme colors
    const { theme } = useUnistyles();
    const colors = theme.colors.diff;

    // Use pre-parsed diff when provided (e.g. from Cursor's diffString); otherwise compute.
    const { hunks } = useMemo(() => {
        if (parsedDiff) return parsedDiff;
        return calculateUnifiedDiff(oldText, newText, contextLines);
    }, [parsedDiff, oldText, newText, contextLines]);

    // A new file is drawn as the file itself (desktop's created-file listing):
    // its added lines become plain context rows, with no markers or hunk bars.
    const renderHunks = useMemo(() => {
        if (!newFile) return hunks;
        return hunks.map((hunk) => ({
            ...hunk,
            lines: hunk.lines.map((line) => (
                line.type === 'add' ? { ...line, type: 'normal' as const } : line
            )),
        }));
    }, [hunks, newFile]);

    // Styles
    const containerStyle: ViewStyle = {
        backgroundColor: theme.colors.surface,
        borderWidth: 0,
        ...style,
    };


    // Helper function to format line content
    const formatLineContent = (content: string) => {
        // Just trim trailing spaces, we'll handle leading spaces in rendering
        return content.trimEnd();
    };

    // Helper function to render line content with styled leading space dots and inline highlighting
    const renderLineContent = (content: string, baseColor: string, tokens?: DiffToken[]) => {
        const formatted = formatLineContent(content);

        if (tokens && tokens.length > 0) {
            // Render with inline highlighting
            let processedLeadingSpaces = false;

            return tokens.map((token, idx) => {
                // Process leading spaces in the first token only
                if (!processedLeadingSpaces && token.value) {
                    const leadingMatch = token.value.match(/^( +)/);
                    if (leadingMatch) {
                        processedLeadingSpaces = true;
                        const leadingDots = '\u00b7'.repeat(leadingMatch[0].length);
                        const restOfToken = token.value.slice(leadingMatch[0].length);

                        if (token.added || token.removed) {
                            return (
                                <Text key={idx}>
                                    <Text style={{ color: colors.leadingSpaceDot }}>{leadingDots}</Text>
                                    <Text style={{
                                        backgroundColor: token.added ? colors.inlineAddedBg : colors.inlineRemovedBg,
                                        color: token.added ? colors.inlineAddedText : colors.inlineRemovedText,
                                    }}>
                                        {restOfToken}
                                    </Text>
                                </Text>
                            );
                        }
                        return (
                            <Text key={idx}>
                                <Text style={{ color: colors.leadingSpaceDot }}>{leadingDots}</Text>
                                <Text style={{ color: baseColor }}>{restOfToken}</Text>
                            </Text>
                        );
                    }
                    processedLeadingSpaces = true;
                }

                if (token.added || token.removed) {
                    return (
                        <Text
                            key={idx}
                            style={{
                                backgroundColor: token.added ? colors.inlineAddedBg : colors.inlineRemovedBg,
                                color: token.added ? colors.inlineAddedText : colors.inlineRemovedText,
                            }}
                        >
                            {token.value}
                        </Text>
                    );
                }
                return <Text key={idx} style={{ color: baseColor }}>{token.value}</Text>;
            });
        }

        // Regular rendering without tokens
        const leadingSpaces = formatted.match(/^( +)/);
        const leadingDots = leadingSpaces ? '\u00b7'.repeat(leadingSpaces[0].length) : '';
        const mainContent = leadingSpaces ? formatted.slice(leadingSpaces[0].length) : formatted;

        return (
            <>
                {leadingDots && <Text style={{ color: colors.leadingSpaceDot }}>{leadingDots}</Text>}
                <Text style={{ color: baseColor }}>{mainContent}</Text>
            </>
        );
    };

    // In non-wrapLines mode each line is wrapped in a row View so Text extends
    // horizontally without wrapping or truncation, enabling correct horizontal scroll.
    const lineRowStyle: ViewStyle = { flexDirection: 'row' };
    /**
     * The two line-number columns, fixed and outside the code's own Text.
     *
     * The number used to be a padded string inside the line, so a change in the code font or the
     * inline tokens moved it; on a wrapped line it also sat only beside the first visual row. A
     * gutter is the same width on every row and carries the old and new numbers separately.
     */
    const gutterStyle: ViewStyle = {
        flexDirection: 'row',
        width: DIFF_LINE_NUMBER_WIDTH * 2 + 8,
        flexShrink: 0,
        paddingRight: 8,
        alignSelf: 'stretch',
        backgroundColor: colors.lineNumberBg,
    };
    const lineNumberStyle = {
        width: DIFF_LINE_NUMBER_WIDTH,
        textAlign: 'right' as const,
        fontFamily: Typography.mono().fontFamily,
        fontSize: 11,
        lineHeight: DIFF_LINE_HEIGHT,
        color: colors.lineNumberText,
    };

    // Render diff content as separate lines to prevent wrapping
    const renderDiffContent = () => {
        const lines: React.ReactNode[] = [];
        let contentLineCount = 0;

        for (let hunkIndex = 0; hunkIndex < renderHunks.length; hunkIndex++) {
            const hunk = renderHunks[hunkIndex];
            if (maxLines != null && contentLineCount >= maxLines) break;

            // Add hunk header for non-first hunks (never on a new-file listing).
            if (hunkIndex > 0 && !newFile) {
                const hunkHeaderText = (
                    <Text 
                        key={wrapLines ? `hunk-header-${hunkIndex}` : `hunk-header-text-${hunkIndex}`}
                        numberOfLines={wrapLines ? undefined : 1}
                        style={{
                            ...Typography.mono(),
                            fontSize: 12,
                            lineHeight: DIFF_LINE_HEIGHT,
                            color: colors.hunkHeaderText,
                            backgroundColor: colors.hunkHeaderBg,
                            paddingVertical: 6,
                            paddingHorizontal: 12,
                            transform: [{ scaleX: fontScaleX }],
                        }}
                    >
                        {`@@ -${hunk.oldStart},${hunk.oldLines} +${hunk.newStart},${hunk.newLines} @@`}
                    </Text>
                );
                lines.push(wrapLines ? hunkHeaderText : (
                    <View key={`hunk-header-${hunkIndex}`} style={lineRowStyle}>
                        {hunkHeaderText}
                    </View>
                ));
            }

            for (let lineIndex = 0; lineIndex < hunk.lines.length; lineIndex++) {
                if (maxLines != null && contentLineCount >= maxLines) break;
                const line = hunk.lines[lineIndex];
                const isAdded = line.type === 'add';
                const isRemoved = line.type === 'remove';
                const textColor = isAdded ? colors.addedText : isRemoved ? colors.removedText : colors.contextText;
                const bgColor = isAdded ? colors.addedBg : isRemoved ? colors.removedBg : colors.contextBg;

                const lineText = (
                    <Text
                        key={wrapLines ? `line-${hunkIndex}-${lineIndex}` : `line-text-${hunkIndex}-${lineIndex}`}
                        selectable
                        numberOfLines={wrapLines ? undefined : 1}
                        style={{
                            ...Typography.mono(),
                            fontSize: DIFF_FONT_SIZE,
                            lineHeight: DIFF_LINE_HEIGHT,
                            transform: [{ scaleX: fontScaleX }],
                            paddingLeft: 8,
                            paddingRight: 8,
                            ...(wrapLines ? { flex: 1, minWidth: 0 } : { flexShrink: 0 }),
                        }}
                    >
                        {showPlusMinusSymbols && (
                            <Text style={{ color: textColor }}>
                                {` ${isAdded ? '+' : isRemoved ? '-' : ' '} `}
                            </Text>
                        )}
                        {renderLineContent(line.content, textColor, line.tokens)}
                    </Text>
                );

                // Every row keeps the same shape: the fixed gutter, then the code. In
                // non-wrap mode the code keeps its intrinsic width so the caller's horizontal
                // scroll can carry it; in wrap mode it takes the remaining width and wraps.
                lines.push(
                    <View
                        key={`line-${hunkIndex}-${lineIndex}`}
                        testID={`diffview-row-${hunkIndex}-${lineIndex}`}
                        style={[
                            lineRowStyle,
                            { backgroundColor: bgColor },
                            ...(!wrapLines ? [{ height: DIFF_LINE_HEIGHT }] : []),
                        ]}
                    >
                        {showLineNumbers && (
                            <View testID={`diffview-gutter-${hunkIndex}-${lineIndex}`} style={gutterStyle}>
                                <Text testID={`diffview-old-${hunkIndex}-${lineIndex}`} style={lineNumberStyle}>
                                    {line.type !== 'add' && line.oldLineNumber !== undefined ? line.oldLineNumber : ''}
                                </Text>
                                <Text testID={`diffview-new-${hunkIndex}-${lineIndex}`} style={lineNumberStyle}>
                                    {line.type !== 'remove' && line.newLineNumber !== undefined ? line.newLineNumber : ''}
                                </Text>
                            </View>
                        )}
                        {lineText}
                    </View>
                );
                contentLineCount++;
            }
        }

        return lines;
    };

    return (
        <View style={containerStyle}>
            {renderDiffContent()}
        </View>
    );

    // return (
    //     <View style={containerStyle}>
    //         {/* Header */}
    //         <View style={headerStyle}>
    //             <Text style={titleStyle}>
    //                 {`${oldTitle} → ${newTitle}`}
    //             </Text>

    //             {showDiffStats && (
    //                 <View style={{ flexDirection: 'row', gap: 8 }}>
    //                     <Text style={[statsStyle, { color: colors.success }]}>
    //                         +{stats.additions}
    //                     </Text>
    //                     <Text style={[statsStyle, { color: colors.error }]}>
    //                         -{stats.deletions}
    //                     </Text>
    //                 </View>
    //             )}
    //         </View>

    //         {/* Diff content */}
    //         <ScrollView
    //             style={{ flex: 1 }}
    //             nestedScrollEnabled
    //             showsVerticalScrollIndicator={true}
    //         >
    //             <ScrollView
    //                 ref={scrollRef}
    //                 horizontal={!wrapLines}
    //                 showsHorizontalScrollIndicator={!wrapLines}
    //                 contentContainerStyle={{ flexGrow: 1 }}
    //             >
    //                 {content}
    //             </ScrollView>
    //         </ScrollView>
    //     </View>
    // );
};

