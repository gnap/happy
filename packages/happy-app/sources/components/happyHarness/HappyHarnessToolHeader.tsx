import * as React from 'react';
import { Text, View } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { t } from '@/text';
import { toolTranslate } from './toolTranslate';
import { Typography } from '@/constants/Typography';
import type { HappyHarnessToolCallMessage } from './adapter';
import { HappyHarnessToolGlyph } from './HappyHarnessToolGlyph';
import { buildHappyHarnessToolWords } from './toolWords';
import { happyHarnessToolFullTitle } from './toolDetail';

/**
 * Navigation header for an untyped Happy Harness tool call's own screen.
 * The title follows official ToolFullPresentation.title: a shell control's
 * localized action, a terminal's command, a provider title, then the call's
 * file/pattern/query or humanized tool name.
 */
export const HappyHarnessToolHeader = React.memo(function HappyHarnessToolHeader(props: {
    message: HappyHarnessToolCallMessage;
    root?: string | null;
}) {
    const { theme } = useUnistyles();
    const words = React.useMemo(
        () => buildHappyHarnessToolWords({ tool: props.message.tool, presentation: props.message.presentation }, toolTranslate),
        [props.message.tool, props.message.presentation],
    );
    const title = React.useMemo(() => happyHarnessToolFullTitle({
        name: props.message.tool.name,
        input: props.message.tool.input,
        title: props.message.tool.title,
        description: props.message.tool.description,
        presentation: props.message.presentation,
        state: props.message.tool.state,
    }, toolTranslate, props.root), [props.message.tool, props.message.presentation, props.root]);
    return (
        <View testID="happy-harness-tool-header" style={styles.container}>
            <HappyHarnessToolGlyph glyph={words.glyph} size={18} color={theme.colors.text} />
            <Text testID="happy-harness-tool-header-title" style={[styles.title, { color: theme.colors.text }]} numberOfLines={1}>
                {title}
            </Text>
        </View>
    );
});

const styles = StyleSheet.create(() => ({
    container: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 6,
        paddingHorizontal: 8,
        maxWidth: '100%',
    },
    title: {
        flexShrink: 1,
        fontSize: 15,
        lineHeight: 20,
        ...Typography.ui('semiBold'),
    },
}));
