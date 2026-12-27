import * as React from 'react';
import { ActivityIndicator, ScrollView, Text, View } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { ToolViewProps } from './_all';
import { toolFullViewStyles } from '../ToolFullView';
import { CommandView } from '@/components/CommandView';
import { CodeView } from '@/components/CodeView';
import { shellControlDetail } from '../shellControl';
import { useLazyToolInput } from './useLazyToolInput';
import { t } from '@/text';

function shellControlLabel(kind: NonNullable<ReturnType<typeof shellControlDetail>>['kind'], target: string): string {
    return t(`tools.shellControl.${kind}` as const, { target });
}

export const ShellControlFull = React.memo<ToolViewProps>(({ tool, sessionId, messageId }) => {
    const { theme } = useUnistyles();
    const { loading, resolvedResult } = useLazyToolInput(tool, sessionId, messageId);
    const result = resolvedResult !== undefined ? resolvedResult : tool.result;
    const control = shellControlDetail(tool);
    if (!control) {
        return null;
    }
    const command = shellControlLabel(control.kind, control.target);
    const output = tool.state === 'error'
        ? null
        : typeof result === 'string'
            ? result
            : result && typeof result === 'object' && typeof (result as Record<string, unknown>).output === 'string'
                ? String((result as Record<string, unknown>).output)
                : result
                    ? JSON.stringify(result)
                    : null;
    const error = tool.state === 'error'
        ? typeof result === 'string'
            ? result
            : 'Error'
        : null;

    return (
        <View testID="shell-control-full" style={toolFullViewStyles.section}>
            {loading && <ActivityIndicator size="small" style={styles.loading} />}
            <View testID="shell-control-command" style={styles.terminalContainer}>
                <ScrollView horizontal showsHorizontalScrollIndicator contentContainerStyle={styles.scrollContent}>
                    <View style={styles.commandWrapper}>
                        <CommandView
                            command={command}
                            stdout={output}
                            stderr={null}
                            error={error}
                            fullWidth
                        />
                    </View>
                </ScrollView>
            </View>
            {control.chars !== undefined && (
                <View testID="shell-control-input" style={styles.inputSection}>
                    <Text style={[styles.inputLabel, { color: theme.colors.textSecondary }]}>{t('tools.fullView.input')}</Text>
                    <CodeView code={control.chars} />
                </View>
            )}
        </View>
    );
});

const styles = StyleSheet.create({
    loading: { marginBottom: 8, alignSelf: 'flex-start' },
    terminalContainer: {
        paddingTop: 8,
        paddingBottom: 16,
    },
    scrollContent: {
        flexGrow: 1,
    },
    commandWrapper: {
        flex: 1,
        minWidth: '100%',
    },
    inputSection: {
        marginTop: 16,
    },
    inputLabel: {
        fontSize: 13,
        fontWeight: '600',
        marginBottom: 6,
        textTransform: 'uppercase',
    },
});
