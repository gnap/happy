import * as React from 'react';
import { ActivityIndicator, Platform, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet } from 'react-native-unistyles';
import { ToolViewProps } from './_all';
import { toolFullViewStyles } from '../ToolFullView';
import { useLazyToolInput } from './useLazyToolInput';
import { parseSearchToolDetail } from './toolResultParsing';
import { CodeView } from '@/components/CodeView';
import { t } from '@/text';
import { toolErrorMessage } from '../toolErrorText';

export const SearchViewFull = React.memo<ToolViewProps>(({ tool, sessionId, messageId }) => {
    const { loading, resolvedInput, resolvedResult } = useLazyToolInput(tool, sessionId, messageId);
    const result = resolvedResult !== undefined ? resolvedResult : tool.result;
    const detail = parseSearchToolDetail(resolvedInput, result);
    const errorText = tool.state === 'error' ? toolErrorMessage(result) : null;
    const facts = [
        detail.path ? { key: 'in', label: t('tools.fullView.in'), value: detail.path } : null,
        detail.filesFilter ? { key: 'files-filter', label: t('tools.fullView.filesFilter'), value: detail.filesFilter } : null,
        detail.fileType ? { key: 'file-type', label: t('tools.fullView.fileType'), value: detail.fileType } : null,
        detail.outputMode ? { key: 'show', label: t('tools.fullView.show'), value: detail.outputMode } : null,
        detail.filesCount !== undefined ? { key: 'files-count', label: t('tools.fullView.filesCount'), value: String(detail.filesCount) } : null,
        detail.matchesCount !== undefined ? { key: 'matches-count', label: t('tools.fullView.matchesCount'), value: String(detail.matchesCount) } : null,
    ].filter((item): item is { key: string; label: string; value: string } => item !== null);

    return (
        <View testID="search-tool-full" style={toolFullViewStyles.section}>
            {loading && <ActivityIndicator size="small" style={styles.loading} />}
            {errorText ? (
                <View style={toolFullViewStyles.errorContainer}>
                    <Text style={toolFullViewStyles.errorText}>{errorText}</Text>
                </View>
            ) : (
                <>
                    {detail.pattern !== null && (
                        <View style={toolFullViewStyles.sectionHeader}>
                            <Ionicons name="search-outline" size={20} color="#5856D6" />
                            <Text style={toolFullViewStyles.sectionTitle}>{t('tools.fullView.pattern')}</Text>
                        </View>
                    )}
                    {detail.pattern !== null && (
                        <View testID="search-tool-pattern">
                            <CodeView code={detail.pattern} />
                        </View>
                    )}
                    {facts.length > 0 && (
                        <View testID="search-tool-facts" style={styles.facts}>
                            {facts.map((fact) => (
                                <View key={fact.key} style={styles.factRow}>
                                    <Text style={styles.label}>{fact.label}</Text>
                                    <Text selectable style={styles.value}>{fact.value}</Text>
                                </View>
                            ))}
                        </View>
                    )}
                    {detail.truncated && (
                        <View style={styles.truncatedRow}>
                            <Ionicons name="alert-circle-outline" size={14} color="#FF9500" />
                            <Text testID="search-tool-truncated" style={styles.truncatedText}>{t('tools.fullView.truncated')}</Text>
                        </View>
                    )}
                    {detail.found.length > 0 && (
                        <>
                            <View style={toolFullViewStyles.sectionHeader}>
                                <Ionicons name="list-outline" size={20} color="#34C759" />
                                <Text style={toolFullViewStyles.sectionTitle}>{t('tools.fullView.found')}</Text>
                            </View>
                            <View testID="search-tool-found">
                                <CodeView code={detail.found} />
                            </View>
                        </>
                    )}
                </>
            )}
        </View>
    );
});

const styles = StyleSheet.create((theme) => ({
    loading: { marginBottom: 8, alignSelf: 'flex-start' },
    facts: { marginTop: 12, gap: 8 },
    factRow: {
        flexDirection: 'row',
        alignItems: 'baseline',
        gap: 10,
    },
    label: {
        minWidth: 72,
        fontSize: 12,
        color: theme.colors.textSecondary,
        textTransform: 'uppercase',
    },
    value: {
        flex: 1,
        fontSize: 13,
        color: theme.colors.text,
        fontFamily: Platform.select({ ios: 'Menlo', android: 'monospace', default: 'monospace' }),
    },
    truncatedRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        marginTop: 10,
        marginBottom: 8,
    },
    truncatedText: {
        fontSize: 12,
        color: theme.colors.textSecondary,
    },
}));
