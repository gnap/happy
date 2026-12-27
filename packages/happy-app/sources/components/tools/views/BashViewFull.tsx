import * as React from 'react';
import { View, ScrollView, StyleSheet, ActivityIndicator } from 'react-native';
import { ToolCall } from '@/sync/typesMessage';
import { Metadata } from '@/sync/storageTypes';
import { toolFullViewStyles } from '../ToolFullView';
import { CommandView } from '@/components/CommandView';
import { useLazyToolInput } from './useLazyToolInput';
import { toolActivityTerminalCommand } from '../toolActivity';

interface BashViewFullProps {
    tool: ToolCall;
    metadata: Metadata | null;
    sessionId?: string;
    messageId?: string;
}

export const BashViewFull = React.memo<BashViewFullProps>(({ tool, metadata, sessionId, messageId }) => {
    // A long command's output is truncated on the wire and fetched here, when the detail view is
    // what the user asked for — the transcript's card never shows stdout at all.
    const { loading, resolvedInput, resolvedResult } = useLazyToolInput(tool, sessionId, messageId);
    const input = resolvedInput;
    const result = resolvedResult !== undefined ? resolvedResult : tool.result;
    const command = toolActivityTerminalCommand(tool)
        ?? (typeof input.command === 'string'
            ? input.command
            : Array.isArray(input.command)
                ? input.command.join(' ')
                : typeof input.cmd === 'string'
                    ? input.cmd
                    : '');
    const { state } = tool;

    // Parse the result: Bash's {stdout, stderr}, CodexBash's {output, stderr}, a plain string,
    // or an arbitrary JSON value.
    let parsedResult: { stdout?: string; stderr?: string } | null = null;
    let unparsedOutput: string | null = null;
    let error: string | null = null;

    if (state === 'completed' && result) {
        if (typeof result === 'string') {
            unparsedOutput = result;
        } else if (typeof result === 'object') {
            const record = result as Record<string, unknown>;
            const stdout = typeof record.stdout === 'string'
                ? record.stdout
                : typeof record.output === 'string'
                    ? record.output
                    : undefined;
            const stderr = typeof record.stderr === 'string' ? record.stderr : undefined;
            if (stdout !== undefined || stderr !== undefined) {
                parsedResult = { stdout, stderr };
            } else {
                unparsedOutput = JSON.stringify(result);
            }
        } else {
            unparsedOutput = String(result);
        }
    } else if (state === 'error') {
        if (typeof result === 'string') {
            error = result;
        } else if (result && typeof result === 'object' && typeof (result as Record<string, unknown>).error === 'string') {
            error = String((result as Record<string, unknown>).error);
        }
    }

    return (
        <View testID="bash-full" style={styles.container}>
            {loading && (
                <ActivityIndicator size="small" style={{ marginBottom: 8 }} />
            )}
            <View style={styles.terminalContainer}>
                <ScrollView 
                    horizontal
                    showsHorizontalScrollIndicator={true}
                    contentContainerStyle={styles.scrollContent}
                >
                    <View style={styles.commandWrapper}>
                        <CommandView
                            command={command}
                            stdout={parsedResult?.stdout || unparsedOutput}
                            stderr={parsedResult?.stderr}
                            error={error}
                            fullWidth
                        />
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
        marginBottom: 0,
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
});