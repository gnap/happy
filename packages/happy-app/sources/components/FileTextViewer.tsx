import * as React from 'react';
import { ScrollView, Text, View } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';
import { SimpleSyntaxHighlighter } from '@/components/SimpleSyntaxHighlighter';
import { Typography } from '@/constants/Typography';
import { countTextLines, splitCodeChunks } from '@/utils/textLines';

/**
 * The file viewer's text: a line-number gutter beside the highlighted code.
 *
 * The unified viewer keeps the file's lines as the reader sees them; this is the smallest
 * renderer that does that without replacing the syntax highlighter. In wrap mode the wrapped
 * lines are the width's, so the gutter is not drawn (the header still reports the line count);
 * with wrap off the code scrolls horizontally and the numbers stay aligned with their lines.
 */
export const FileTextViewer = React.memo(function FileTextViewer(props: {
    code: string;
    language: string | null;
    wrap: boolean;
    selectable?: boolean;
}) {
    const { theme } = useUnistyles();
    const lineCount = React.useMemo(() => countTextLines(props.code), [props.code]);
    const gutter = React.useMemo(
        () => Array.from({ length: lineCount }, (_, index) => String(index + 1)).join('\n'),
        [lineCount],
    );
    /** Wide enough for the longest line, so the code lays out on one line and the numbers stay true. */
    const codeWidth = React.useMemo(() => {
        const longest = props.code.split('\n').reduce((max, line) => Math.max(max, line.length), 0);
        return Math.max(320, Math.ceil(longest * 8.4) + 32);
    }, [props.code]);
    const gutterWidth = Math.max(28, String(lineCount).length * 8 + 12);
    /**
     * The preview is drawn as a stack of line-boundary blocks.
     *
     * A single native Text stops drawing once it carries tens of kilobytes (its gutter would
     * still show and the code area would be blank); each block is small on its own and the stack
     * reads as one continuous text because the blocks break only at newlines.
     */
    const highlighted = (
        <View>
            {splitCodeChunks(props.code).map((chunk, index) => (
                <SimpleSyntaxHighlighter
                    key={index}
                    code={chunk}
                    language={props.language}
                    selectable={props.selectable ?? true}
                />
            ))}
        </View>
    );

    if (props.wrap) {
        return highlighted;
    }

    return (
        <ScrollView
            testID="file-text-viewer"
            horizontal
            showsHorizontalScrollIndicator
            style={{ flexGrow: 0 }}
            contentContainerStyle={{ flexDirection: 'row', alignItems: 'flex-start' }}
        >
            <Text
                testID="file-line-gutter"
                selectable={false}
                style={{
                    width: gutterWidth,
                    paddingRight: 12,
                    textAlign: 'right',
                    fontFamily: Typography.mono().fontFamily,
                    fontSize: 14,
                    lineHeight: 20,
                    color: theme.colors.textSecondary,
                }}
            >
                {gutter}
            </Text>
            <View style={{ width: codeWidth }}>
                {highlighted}
            </View>
        </ScrollView>
    );
});
