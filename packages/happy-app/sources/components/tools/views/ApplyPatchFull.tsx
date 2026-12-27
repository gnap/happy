import * as React from 'react';
import { ActivityIndicator, Text, View } from 'react-native';
import { Octicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { ToolViewProps } from './_all';
import { toolFullViewStyles } from '../ToolFullView';
import { ToolDiffView } from '@/components/tools/ToolDiffView';
import { useLazyToolInput } from './useLazyToolInput';
import { applyPatchResultFiles, applyPatchText, parseApplyPatch, parseCodexPatchChanges } from './applyPatchParsing';
import { resolvePath } from '@/utils/pathUtils';
import { toolErrorMessage } from '../toolErrorText';

export const ApplyPatchFull = React.memo<ToolViewProps>(({ tool, metadata, sessionId, messageId }) => {
    const { theme } = useUnistyles();
    const { loading, resolvedInput, resolvedResult } = useLazyToolInput(tool, sessionId, messageId);
    const input = resolvedInput ?? tool.input;
    const result = resolvedResult !== undefined ? resolvedResult : tool.result;
    const patch = applyPatchText(input);
    const parsedFiles = patch ? parseApplyPatch(patch) : parseCodexPatchChanges(input);
    const resultFiles = applyPatchResultFiles(result);
    const files = parsedFiles.length > 0
        ? parsedFiles
        : resultFiles.map((file) => ({
            path: file.path,
            action: file.action === 'add' ? 'add' : file.action === 'delete' ? 'delete' : 'update',
            oldText: '',
            newText: '',
        }));
    const errorText = tool.state === 'error' ? toolErrorMessage(result) : null;

    return (
        <View testID="apply-patch-full" style={toolFullViewStyles.section}>
            {loading && <ActivityIndicator size="small" style={styles.loading} />}
            {errorText ? (
                <View testID="apply-patch-error" style={toolFullViewStyles.errorContainer}>
                    <Text style={toolFullViewStyles.errorText}>{errorText}</Text>
                </View>
            ) : files.length === 0 ? (
                <Text style={styles.empty}>{patch ?? ''}</Text>
            ) : files.map((file, index) => {
                const path = resolvePath(file.path, metadata);
                const hasDiff = file.oldText.length > 0 || file.newText.length > 0;
                return (
                    <View key={`${file.path}-${index}`} testID={`apply-patch-file-${index}`} style={styles.fileCard}>
                        <View style={styles.fileHeader}>
                            <Octicons name="file-diff" size={16} color={theme.colors.textSecondary} />
                            <Text selectable style={styles.fileName} numberOfLines={1}>{path}</Text>
                        </View>
                        {hasDiff ? (
                            <View testID={`apply-patch-diff-${index}`} style={styles.diffBody}>
                                <ToolDiffView
                                    oldText={file.oldText}
                                    newText={file.newText}
                                    showLineNumbers={true}
                                    showPlusMinusSymbols={true}
                                    newFile={file.action === 'add'}
                                />
                            </View>
                        ) : null}
                    </View>
                );
            })}
        </View>
    );
});

const styles = StyleSheet.create((theme) => ({
    loading: { marginBottom: 8, alignSelf: 'flex-start' },
    empty: {
        fontSize: 13,
        color: theme.colors.textSecondary,
    },
    fileCard: {
        marginBottom: 14,
        borderRadius: 8,
        overflow: 'hidden',
        backgroundColor: theme.colors.surfaceHigh,
    },
    fileHeader: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        paddingHorizontal: 12,
        paddingVertical: 9,
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: theme.colors.divider,
    },
    fileName: {
        flex: 1,
        fontSize: 13,
        color: theme.colors.text,
        fontWeight: '500',
    },
    diffBody: {
        paddingVertical: 6,
    },
}));
