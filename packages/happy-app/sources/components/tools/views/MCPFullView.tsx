import * as React from 'react';
import { ActivityIndicator, Platform, Text, View } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { ToolViewProps } from './_all';
import { toolFullViewStyles } from '../ToolFullView';
import { CodeView } from '@/components/CodeView';
import { useLazyToolInput } from './useLazyToolInput';
import { formatMCPTitle } from './MCPToolView';
import { toolErrorMessage } from '../toolErrorText';
import { t } from '@/text';

const MAX_RESULT_LINES = 5;

function resultText(result: unknown): string | null {
    if (result === undefined || result === null) return null;
    if (typeof result === 'string') return result;
    if (typeof result === 'object') {
        const record = result as Record<string, unknown>;
        if (typeof record.output === 'string') return record.output;
        if (typeof record.text === 'string') return record.text;
        return JSON.stringify(result, null, 2);
    }
    return String(result);
}

export const MCPFullView = React.memo<ToolViewProps>(({ tool, sessionId, messageId }) => {
    const { theme } = useUnistyles();
    const { loading, resolvedInput, resolvedResult } = useLazyToolInput(tool, sessionId, messageId);
    const input = resolvedInput ?? tool.input;
    const result = resolvedResult !== undefined ? resolvedResult : tool.result;
    const errorText = tool.state === 'error' ? toolErrorMessage(result) : null;
    const output = resultText(result);
    const lines = output !== null && output.length > 0 ? output.replace(/\n+$/, '').split('\n') : [];
    const visibleLines = lines.slice(0, MAX_RESULT_LINES);
    const omitted = Math.max(0, lines.length - MAX_RESULT_LINES);

    return (
        <View testID="mcp-full" style={toolFullViewStyles.section}>
            {loading && <ActivityIndicator size="small" style={styles.loading} />}
            <Text testID="mcp-full-title" style={[styles.title, { color: theme.colors.text }]}>
                {formatMCPTitle(tool.name)}
            </Text>
            {errorText ? (
                <View testID="mcp-full-error" style={[toolFullViewStyles.errorContainer, styles.block]}>
                    <Text style={toolFullViewStyles.errorText}>{errorText}</Text>
                </View>
            ) : (
                <>
                    {input && (
                        <View testID="mcp-full-input" style={styles.block}>
                            <Text style={styles.label}>{t('tools.fullView.inputParams')}</Text>
                            <CodeView code={JSON.stringify(input, null, 2)} />
                        </View>
                    )}
                    {visibleLines.length > 0 ? (
                        <View testID="mcp-full-output" style={styles.block}>
                            <Text style={styles.label}>{t('tools.fullView.output')}</Text>
                            {visibleLines.map((line, index) => (
                                <Text
                                    key={index}
                                    testID={`mcp-result-line-${index}`}
                                    selectable
                                    style={[styles.outputLine, { color: theme.colors.text }]}
                                >
                                    {line}
                                </Text>
                            ))}
                            {omitted > 0 ? (
                                <Text testID="mcp-result-more" style={styles.more}>
                                    {t('tools.fullView.moreLines', { count: omitted })}
                                </Text>
                            ) : null}
                        </View>
                    ) : null}
                </>
            )}
        </View>
    );
});

const mono = Platform.select({ ios: 'Menlo', android: 'monospace', default: 'monospace' });

const styles = StyleSheet.create({
    loading: { marginBottom: 8, alignSelf: 'flex-start' },
    title: {
        fontSize: 15,
        fontWeight: '600',
        marginBottom: 12,
    },
    block: { marginBottom: 16 },
    label: {
        fontSize: 12,
        fontWeight: '600',
        color: '#8E8E93',
        marginBottom: 6,
        textTransform: 'uppercase',
    },
    outputLine: {
        fontSize: 13,
        lineHeight: 19,
        fontFamily: mono,
    },
    more: {
        fontSize: 12,
        color: '#8E8E93',
        marginTop: 4,
    },
});
