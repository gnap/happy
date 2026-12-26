import * as React from 'react';
import { ActivityIndicator, Platform, Text, View, useWindowDimensions } from 'react-native';
import { Image } from 'expo-image';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { ToolViewProps } from './_all';
import { toolFullViewStyles } from '../ToolFullView';
import { useLazyToolInput } from './useLazyToolInput';
import { resolvePath } from '@/utils/pathUtils';
import { t } from '@/text';
import { toolErrorMessage } from '../toolErrorText';

type ImageResult = {
    path?: unknown;
    mime_type?: unknown;
    mimeType?: unknown;
    data?: unknown;
    bytes?: unknown;
};

export const ViewImageFull = React.memo<ToolViewProps>(({ tool, metadata, sessionId, messageId }) => {
    const { theme } = useUnistyles();
    const { width: screenWidth } = useWindowDimensions();
    const { loading, resolvedInput, resolvedResult } = useLazyToolInput(tool, sessionId, messageId);
    const input = (resolvedInput ?? tool.input ?? {}) as Record<string, unknown>;
    const result = resolvedResult !== undefined ? resolvedResult : tool.result;
    const record = result && typeof result === 'object' && !Array.isArray(result)
        ? result as ImageResult
        : null;
    const errorText = tool.state === 'error' ? toolErrorMessage(result) : null;

    const rawPath = typeof record?.path === 'string' && record.path.length > 0
        ? record.path
        : typeof input.path === 'string' && input.path.length > 0
            ? input.path
            : null;
    const path = rawPath ? resolvePath(rawPath, metadata) : null;
    const mimeType = typeof record?.mime_type === 'string'
        ? record.mime_type
        : typeof record?.mimeType === 'string'
            ? record.mimeType
            : typeof input.mime_type === 'string'
                ? input.mime_type
                : null;
    const data = typeof record?.data === 'string' && record.data.length > 0 ? record.data : null;
    const bytes = typeof record?.bytes === 'number' && Number.isFinite(record.bytes)
        ? Math.max(0, Math.round(record.bytes))
        : data
            ? Math.max(0, Math.floor(data.length * 3 / 4))
            : null;

    return (
        <View testID="view-image-full" style={toolFullViewStyles.section}>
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
                            <Text testID="view-image-file" selectable style={styles.value}>{path}</Text>
                        </View>
                    )}
                    {mimeType && (
                        <View style={styles.factRow}>
                            <Text style={styles.label}>{t('tools.fullView.fileType')}</Text>
                            <Text testID="view-image-type" selectable style={styles.value}>{mimeType}</Text>
                        </View>
                    )}
                    {bytes !== null && (
                        <View style={styles.factRow}>
                            <Text style={styles.label}>{t('tools.fullView.size')}</Text>
                            <Text testID="view-image-size" style={styles.value}>{bytes} bytes</Text>
                        </View>
                    )}
                    {data ? (
                        <View testID="view-image-preview" style={[styles.preview, { backgroundColor: theme.colors.surfaceHigh }]}>
                            <Image
                                testID="view-image-preview-image"
                                source={{ uri: `data:${mimeType ?? 'image/png'};base64,${data}` }}
                                style={{ width: Math.min(360, Math.max(120, screenWidth - 64)), height: 240, borderRadius: 6 }}
                                contentFit="contain"
                                accessibilityLabel={path ?? t('tools.fullView.file')}
                            />
                        </View>
                    ) : (
                        <View style={styles.emptyRow}>
                            <Ionicons name="image-outline" size={16} color={theme.colors.textSecondary} />
                            <Text style={styles.emptyText}>{t('tools.fullView.noOutput')}</Text>
                        </View>
                    )}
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
        ...Platform.select({
            ios: { fontFamily: 'Menlo' },
            android: { fontFamily: 'monospace' },
            default: { fontFamily: 'monospace' },
        }),
    },
    preview: {
        marginTop: 8,
        padding: 8,
        borderRadius: 10,
        alignItems: 'center',
    },
    emptyRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        marginTop: 4,
    },
    emptyText: {
        fontSize: 13,
        color: theme.colors.textSecondary,
    },
}));
