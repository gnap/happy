import * as React from 'react';
import { ActivityIndicator, Platform, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet } from 'react-native-unistyles';
import { ToolViewProps } from './_all';
import { toolFullViewStyles } from '../ToolFullView';
import { useLazyToolInput } from './useLazyToolInput';
import { parseReadToolDetail } from './toolResultParsing';
import { CodeView } from '@/components/CodeView';
import { resolvePath } from '@/utils/pathUtils';
import { t } from '@/text';
import { toolErrorMessage } from '../toolErrorText';

export const ReadViewFull = React.memo<ToolViewProps>(({ tool, metadata, sessionId, messageId }) => {
    const { loading, resolvedInput, resolvedResult } = useLazyToolInput(tool, sessionId, messageId);
    const result = resolvedResult !== undefined ? resolvedResult : tool.result;
    const detail = parseReadToolDetail(resolvedInput, result);
    const errorText = tool.state === 'error' ? toolErrorMessage(result) : null;
    const path = detail.path ? resolvePath(detail.path, metadata) : null;
    const lines = detail.lines
        ? `${String(detail.lines.start)}–${String(detail.lines.end)}${detail.lines.total !== undefined ? ` / ${String(detail.lines.total)}` : ''}`
        : null;

    return (
        <View testID="read-tool-full" style={toolFullViewStyles.section}>
            {loading && <ActivityIndicator size="small" style={styles.loading} />}
            {errorText ? (
                <View style={toolFullViewStyles.errorContainer}>
                    <Text style={toolFullViewStyles.errorText}>{errorText}</Text>
                </View>
            ) : (
                <>
                    {path && (
                        <View style={styles.factRow}>
                            <Text style={styles.label}>{t('tools.fullView.file')}</Text>
                            <Text testID="read-tool-file" selectable style={styles.monoValue}>{path}</Text>
                        </View>
                    )}
                    {lines && (
                        <View style={styles.factRow}>
                            <Text style={styles.label}>{t('tools.fullView.lines')}</Text>
                            <Text testID="read-tool-lines" style={styles.value}>{lines}</Text>
                        </View>
                    )}
                    {detail.truncated && (
                        <View style={styles.truncatedRow}>
                            <Ionicons name="alert-circle-outline" size={14} color="#FF9500" />
                            <Text testID="read-tool-truncated" style={styles.truncatedText}>{t('tools.fullView.truncated')}</Text>
                        </View>
                    )}
                    <View style={toolFullViewStyles.sectionHeader}>
                        <Ionicons name="document-text-outline" size={20} color="#5856D6" />
                        <Text style={toolFullViewStyles.sectionTitle}>{t('tools.fullView.content')}</Text>
                    </View>
                    <View testID="read-tool-content">
                        <CodeView code={detail.content || t('tools.fullView.emptyFile')} />
                    </View>
                </>
            )}
        </View>
    );
});

const styles = StyleSheet.create((theme) => ({
    loading: { marginBottom: 8, alignSelf: 'flex-start' },
    factRow: {
        flexDirection: 'row',
        alignItems: 'baseline',
        gap: 10,
        marginBottom: 8,
    },
    label: {
        minWidth: 64,
        fontSize: 12,
        color: theme.colors.textSecondary,
        textTransform: 'uppercase',
    },
    value: {
        flex: 1,
        fontSize: 14,
        color: theme.colors.text,
    },
    monoValue: {
        flex: 1,
        fontSize: 13,
        color: theme.colors.text,
        fontFamily: Platform.select({ ios: 'Menlo', android: 'monospace', default: 'monospace' }),
    },
    truncatedRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        marginBottom: 12,
    },
    truncatedText: {
        fontSize: 12,
        color: theme.colors.textSecondary,
    },
}));
