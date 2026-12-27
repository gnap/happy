import * as React from 'react';
import { Text, View } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Typography } from '@/constants/Typography';
import { ToolCall } from '@/sync/typesMessage';
import { t } from '@/text';
import { countNewFileLines } from './newFile';
import { ToolStatusIndicator } from './ToolStatusIndicator';

/** A Write's `NEW +N` badge, ending the detail header like upstream's right bar item. */
export const NewFileBadge = React.memo(function NewFileBadge({ lines }: { lines: number }) {
    const { theme } = useUnistyles();
    const color = theme.colors.diff.addedBorder;
    return (
        <View style={styles.container}>
            <Text testID="tool-new-file-badge" style={[styles.badge, { color }]}>{t('tools.newFile.badge')}</Text>
            {lines > 0 ? (
                <Text testID="tool-new-file-badge-count" style={[styles.count, { color }]}>{`+${lines}`}</Text>
            ) : null}
        </View>
    );
});

/**
 * The message detail header's right side: a Write that created a file ends in
 * NEW +N; every other tool keeps its state indicator.
 */
export const ToolHeaderRight = React.memo(function ToolHeaderRight({ tool }: { tool: ToolCall }) {
    if (tool.name === 'Write' || tool.name === 'write') {
        const lines = countNewFileLines(tool.input);
        if (lines !== null) return <NewFileBadge lines={lines} />;
    }
    return <ToolStatusIndicator tool={tool} />;
});

const styles = StyleSheet.create(() => ({
    container: {
        flexDirection: 'row',
        alignItems: 'baseline',
        gap: 4,
        paddingHorizontal: 4,
    },
    badge: {
        ...Typography.mono('semiBold'),
        fontSize: 10.5,
        letterSpacing: 0.4,
    },
    count: {
        ...Typography.mono(),
        fontSize: 12,
    },
}));
