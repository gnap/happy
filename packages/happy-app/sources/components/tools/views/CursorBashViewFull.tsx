import * as React from 'react';
import { View, Text, ScrollView, StyleSheet } from 'react-native';
import { ToolCall } from '@/sync/typesMessage';
import { Metadata } from '@/sync/storageTypes';
import { CommandView } from '@/components/CommandView';
import { useLazyToolInput } from './useLazyToolInput';

interface CursorBashViewFullProps {
    tool: ToolCall;
    metadata: Metadata | null;
    sessionId?: string;
    messageId?: string;
}

export const CursorBashViewFull = React.memo<CursorBashViewFullProps>(({ tool, sessionId, messageId }) => {
    const { resolvedInput, resolvedResult } = useLazyToolInput(tool, sessionId, messageId);
    const input = resolvedInput as any;
    const result = resolvedResult !== undefined ? resolvedResult : tool.result;
    const { state } = tool;

    const command = typeof input?.command === 'string' ? input.command : '';

    let stdout: string | null = null;
    let stderr: string | null = null;
    let exitCode: number | null = null;
    let error: string | null = null;

    if (state === 'completed' && result) {
        if (typeof result === 'string') {
            stdout = result;
        } else if (result && typeof result === 'object') {
            const r = result as Record<string, unknown>;
            stdout = typeof r.stdout === 'string' ? r.stdout : null;
            stderr = typeof r.stderr === 'string' ? r.stderr : null;
            exitCode = typeof r.exitCode === 'number' ? r.exitCode : null;
        }
    } else if (state === 'error') {
        if (typeof result === 'string') {
            error = result;
        } else if (result && typeof result === 'object') {
            const r = result as Record<string, unknown>;
            stderr = typeof r.stderr === 'string' ? r.stderr : null;
            stdout = typeof r.stdout === 'string' ? r.stdout : null;
            exitCode = typeof r.exitCode === 'number' ? r.exitCode : null;
            error = stderr || stdout;
        }
    }

    return (
        <View style={styles.container}>
            <View style={styles.terminalContainer}>
                <ScrollView
                    horizontal
                    showsHorizontalScrollIndicator={true}
                    contentContainerStyle={styles.scrollContent}
                >
                    <View style={styles.commandWrapper}>
                        <CommandView
                            command={command}
                            stdout={stdout}
                            stderr={stderr}
                            error={error}
                            fullWidth
                        />
                        {exitCode !== null && exitCode !== 0 && (
                            <Text style={styles.exitCode}>exit {exitCode}</Text>
                        )}
                    </View>
                </ScrollView>
            </View>
        </View>
    );
});

const styles = StyleSheet.create({
    container: {
        paddingHorizontal: 0,
        paddingTop: 32,
        paddingBottom: 64,
        flex: 1,
    },
    terminalContainer: {
        flex: 1,
    },
    scrollContent: {
        flexGrow: 1,
    },
    commandWrapper: {
        flex: 1,
        minWidth: '100%',
    },
    exitCode: {
        fontFamily: 'monospace',
        fontSize: 12,
        color: '#FF3B30',
        marginTop: 8,
        paddingHorizontal: 4,
    },
});
