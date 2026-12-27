import * as React from 'react';
import { ActivityIndicator, View, Text } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';
import { ToolSectionView } from '../../tools/ToolSectionView';
import { ToolViewProps } from './_all';
import { CommandView } from '@/components/CommandView';
import { toolActivityTerminalCommand } from '../toolActivity';
import { useLazyToolInput } from './useLazyToolInput';

/**
 * Extract execute command info from Gemini's nested input format.
 */
function extractExecuteInfo(input: any): { command: string; description: string; cwd: string } {
    let command = '';
    let description = '';
    let cwd = '';
    
    // Try to get title from toolCall.title
    // Format: "rm file.txt [current working directory /path] (description)"
    if (input?.toolCall?.title) {
        const fullTitle = input.toolCall.title;
        
        // Extract command (before [)
        const bracketIdx = fullTitle.indexOf(' [');
        if (bracketIdx > 0) {
            command = fullTitle.substring(0, bracketIdx);
        } else {
            command = fullTitle;
        }
        
        // Extract cwd from [current working directory /path]
        const cwdMatch = fullTitle.match(/\[current working directory ([^\]]+)\]/);
        if (cwdMatch) {
            cwd = cwdMatch[1];
        }
        
        // Extract description from (...)
        const descMatch = fullTitle.match(/\(([^)]+)\)$/);
        if (descMatch) {
            description = descMatch[1];
        }
    }
    
    return { command, description, cwd };
}

/**
 * Gemini Execute View
 * 
 * Displays shell/terminal commands from Gemini's execute tool.
 */
export const GeminiExecuteView = React.memo<ToolViewProps>(({ tool, sessionId, messageId }) => {
    const { loading, resolvedResult } = useLazyToolInput(tool, sessionId, messageId);
    const result = resolvedResult !== undefined ? resolvedResult : tool.result;
    const { command: parsedCommand, description, cwd } = extractExecuteInfo(tool.input);
    const command = toolActivityTerminalCommand(tool) ?? parsedCommand;

    if (!command) {
        return null;
    }

    let stdout: string | null = null;
    let stderr: string | null = null;
    let error: string | null = null;
    if (tool.state === 'error') {
        error = typeof result === 'string'
            ? result
            : result && typeof result === 'object' && typeof (result as Record<string, unknown>).error === 'string'
                ? String((result as Record<string, unknown>).error)
                : 'Error';
    } else if (result !== undefined && result !== null) {
        if (typeof result === 'string') {
            stdout = result;
        } else if (typeof result === 'object') {
            const record = result as Record<string, unknown>;
            stdout = typeof record.stdout === 'string'
                ? record.stdout
                : typeof record.output === 'string'
                    ? record.output
                    : null;
            stderr = typeof record.stderr === 'string' ? record.stderr : null;
        }
    }

    return (
        <View testID="gemini-execute-full">
            {loading && <ActivityIndicator size="small" style={styles.loading} />}
            <ToolSectionView fullWidth>
                <CommandView
                    command={command}
                    stdout={stdout}
                    stderr={stderr}
                    error={error}
                    fullWidth
                />
            </ToolSectionView>
            {(description || cwd) && (
                <View style={styles.infoContainer}>
                    {cwd && (
                        <Text style={styles.cwdText}>📁 {cwd}</Text>
                    )}
                    {description && (
                        <Text style={styles.descriptionText}>{description}</Text>
                    )}
                </View>
            )}
        </View>
    );
});

const styles = StyleSheet.create((theme) => ({
    loading: {
        marginVertical: 8,
        alignSelf: 'flex-start',
    },
    infoContainer: {
        paddingHorizontal: 12,
        paddingBottom: 8,
    },
    cwdText: {
        fontSize: 12,
        color: theme.colors.textSecondary,
        marginBottom: 4,
    },
    descriptionText: {
        fontSize: 13,
        color: theme.colors.textSecondary,
        fontStyle: 'italic',
    },
}));

