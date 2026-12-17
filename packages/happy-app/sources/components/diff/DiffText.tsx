import * as React from 'react';
import { View } from 'react-native';
import { Text } from '@/components/StyledText';
import { Typography } from '@/constants/Typography';
import { useUnistyles } from 'react-native-unistyles';
import { annotateUnifiedDiff, type AnnotatedDiffLine } from './annotateDiff';
import { DIFF_FONT_SIZE, DIFF_LINE_HEIGHT, DIFF_LINE_NUMBER_WIDTH } from './diffMetrics';

/**
 * A unified diff drawn line by line, with the palette the file viewer uses.
 *
 * Shared by the full file screen and the session inspector's Diff tab: both are showing the same
 * machine diff, and a second renderer would drift from the first. The old/new line numbers live in
 * a fixed gutter rather than inside the text, so a proportional change in the code font cannot
 * misalign them. The hit's own hunks are the source of the numbers (`annotateDiff.ts`).
 */
export const DiffText = React.memo(function DiffText({ diffContent, wrapLines = false }: {
    diffContent: string;
    /** Wrap the code instead of letting it extend for a horizontal scroll. */
    wrapLines?: boolean;
}) {
    const { theme } = useUnistyles();
    const lines = React.useMemo(() => annotateUnifiedDiff(diffContent), [diffContent]);
    const baseStyle = { ...Typography.mono(), fontSize: DIFF_FONT_SIZE, lineHeight: DIFF_LINE_HEIGHT };

    return (
        <View testID="diff-text">
            {lines.map((line, index) => {
                let lineStyle: any = baseStyle;
                let backgroundColor = 'transparent';

                if (line.kind === 'added') {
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

                return (
                    <View
                        key={index}
                        testID={`diff-row-${index}`}
                        style={{
                            flexDirection: 'row',
                            alignItems: 'flex-start',
                            backgroundColor,
                            paddingRight: 8,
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
                            {line.content || ' '}
                        </Text>
                    </View>
                );
            })}
        </View>
    );
});

export type { AnnotatedDiffLine };
