/**
 * View for `file` tool calls (attachments carried as session `file` events).
 *
 * Images download and decrypt the encrypted blob via apiAttachments + the
 * session blob key, then render inline with the wire thumbhash as placeholder.
 * Non-image files show an icon, name and size row and download on tap. Both
 * paths expose loading, failed/retry and downloaded states so an attachment
 * never looks like a blank card.
 */
import * as React from 'react';
import { ActivityIndicator, Pressable, View, Text } from 'react-native';
import { Image } from 'expo-image';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { z } from 'zod';
import type { ToolViewProps } from './_all';
import { useAttachmentImage } from '@/hooks/useAttachmentImage';
import { useAttachmentDownload } from '@/hooks/useAttachmentDownload';
import { attachmentIcon, formatAttachmentSize } from '@/components/AttachmentPreviewModal';
import { presentAttachmentBytes } from '@/utils/attachmentFile';
import { Modal } from '@/modal';
import { t } from '@/text';

const fileInputSchema = z.object({
    ref: z.string(),
    name: z.string(),
    size: z.number().optional(),
    mimeType: z.string().optional(),
    image: z.object({
        width: z.number(),
        height: z.number(),
        thumbhash: z.string().optional(),
    }).optional(),
});

const BORDER_RADIUS = 8;
const MAX_IMAGE_WIDTH = 280;
const MAX_IMAGE_HEIGHT = 360;
const DEFAULT_ASPECT = 4 / 3;

export const FileView = React.memo<ToolViewProps>(({ tool, sessionId }) => {
    const { theme } = useUnistyles();
    const parsed = fileInputSchema.safeParse(tool.input);
    const data = parsed.success ? parsed.data : null;
    const looksLikeImage = !!data && (
        !!data.image || !data.mimeType || data.mimeType.toLowerCase().startsWith('image/')
    );
    const { uri, loading, error, retry } = useAttachmentImage(
        sessionId ?? '',
        sessionId && looksLikeImage && data ? data.ref : undefined,
    );
    const documentDownload = useAttachmentDownload(sessionId, data?.ref);
    const [rowWidth, setRowWidth] = React.useState<number | null>(null);
    const documentName = data?.name;
    const documentRef = data?.ref;
    const documentMimeType = data?.mimeType;
    const documentDownloading = documentDownload.status === 'downloading';

    const openDocument = React.useCallback(async () => {
        if (!documentRef || !documentName || documentDownloading) {
            return;
        }
        try {
            const bytes = documentDownload.bytes ?? await documentDownload.load();
            if (!bytes) {
                return;
            }
            await presentAttachmentBytes(bytes, documentName, documentMimeType);
        } catch (presentError) {
            Modal.alert(
                t('common.error'),
                presentError instanceof Error ? presentError.message : t('files.cannotOpenFile'),
            );
        }
    }, [documentRef, documentName, documentMimeType, documentDownload, documentDownloading]);

    if (!data) return null;

    const { name, image, mimeType, size } = data;
    const baseTestID = tool.callId ? `file-attachment-${tool.callId}` : undefined;

    if (!looksLikeImage) {
        const icon = attachmentIcon({ name, mimeType: mimeType ?? '', size: size ?? 0, data: '' });
        const sizeLabel = size !== undefined ? formatAttachmentSize(size) : '';
        const status = documentDownload.status;
        const statusLabel = status === 'downloading'
            ? t('files.downloading')
            : status === 'failed'
                ? t('files.downloadFailed')
                : status === 'downloaded'
                    ? t('files.downloaded')
                    : null;
        const meta = [sizeLabel, statusLabel].filter(Boolean).join(' · ');
        const canDownload = !!sessionId && !!data.ref;
        const accessibilityLabel = status === 'failed'
            ? `${name}${sizeLabel ? `, ${sizeLabel}` : ''}, ${t('files.downloadFailed')}, ${t('common.retry')}`
            : status === 'downloading'
                ? `${name}${sizeLabel ? `, ${sizeLabel}` : ''}, ${t('files.downloading')}`
                : `${name}${sizeLabel ? `, ${sizeLabel}` : ''}${canDownload ? `, ${t('files.download')}` : ''}`;

        const actionIcon = status === 'downloading'
            ? <ActivityIndicator size="small" color={theme.colors.textSecondary} />
            : status === 'failed'
                ? (
                    <>
                        <Ionicons name="alert-circle-outline" size={18} color={theme.colors.textDestructive} />
                        <Text style={[styles.retryText, { color: theme.colors.textLink }]}>
                            {t('common.retry')}
                        </Text>
                    </>
                )
                : status === 'downloaded'
                    ? <Ionicons name="checkmark-circle-outline" size={20} color={theme.colors.success} />
                    : <Ionicons name="download-outline" size={18} color={theme.colors.textLink} />;

        return (
            <Pressable
                testID={baseTestID}
                onPress={(event) => {
                    event.stopPropagation?.();
                    void openDocument();
                }}
                disabled={!canDownload || documentDownloading}
                accessibilityRole={canDownload ? 'button' : undefined}
                accessibilityLabel={canDownload ? accessibilityLabel : undefined}
                accessibilityState={canDownload ? { busy: status === 'downloading' } : undefined}
                style={({ pressed }) => [styles.fileRow, { opacity: pressed ? 0.7 : 1 }]}
            >
                <Ionicons name={icon} size={22} color={theme.colors.textSecondary} />
                <View style={styles.fileText}>
                    <Text
                        testID={tool.callId ? `file-attachment-${tool.callId}-name` : undefined}
                        style={[styles.filename, { color: theme.colors.text }]}
                        numberOfLines={1}
                    >
                        {name}
                    </Text>
                    {meta ? (
                        <Text
                            testID={tool.callId ? `file-attachment-${tool.callId}-status` : undefined}
                            style={[
                                styles.fileSize,
                                { color: status === 'failed' ? theme.colors.textDestructive : theme.colors.textSecondary },
                            ]}
                        >
                            {meta}
                        </Text>
                    ) : null}
                </View>
                {canDownload ? (
                    <View
                        testID={tool.callId ? `file-attachment-${tool.callId}-action` : undefined}
                        style={styles.downloadAction}
                    >
                        {actionIcon}
                    </View>
                ) : null}
            </Pressable>
        );
    }

    const placeholder = image?.thumbhash ? { thumbhash: image.thumbhash } : undefined;
    const aspect = image && image.width > 0 && image.height > 0
        ? image.width / image.height
        : DEFAULT_ASPECT;
    let displayW = Math.min(image?.width && image.width > 0 ? image.width : MAX_IMAGE_WIDTH, MAX_IMAGE_WIDTH);
    let displayH = displayW / aspect;
    if (displayH > MAX_IMAGE_HEIGHT) {
        displayH = MAX_IMAGE_HEIGHT;
        displayW = displayH * aspect;
    }
    // Never wider than the row: the picture shrinks to the container's inner width.
    const availableWidth = rowWidth !== null ? Math.max(0, rowWidth - 24) : MAX_IMAGE_WIDTH;
    if (displayW > availableWidth) {
        displayW = availableWidth;
        displayH = displayW / aspect;
    }
    const imageStatusLabel = loading
        ? t('files.downloading')
        : error
            ? t('files.downloadFailed')
            : null;

    return (
        <View
            testID={baseTestID}
            style={styles.inlineContainer}
            onLayout={(event) => {
                const width = event.nativeEvent.layout.width;
                if (width > 0 && (rowWidth === null || Math.abs(rowWidth - width) > 0.5)) {
                    setRowWidth(width);
                }
            }}
            accessibilityState={{ busy: loading }}
        >
            <View style={[styles.inlineWrapper, { backgroundColor: theme.colors.surfaceHigh, width: displayW, height: displayH }]}>
                <Image
                    testID={tool.callId ? `file-attachment-${tool.callId}-image` : undefined}
                    source={uri ? { uri } : undefined}
                    placeholder={placeholder}
                    style={[{ width: displayW, height: displayH }, styles.inlineImage]}
                    contentFit="cover"
                    transition={150}
                    accessibilityLabel={name}
                />
                {loading && !uri ? (
                    <View
                        testID={tool.callId ? `file-attachment-${tool.callId}-loading` : undefined}
                        style={[styles.imageOverlay, { backgroundColor: theme.colors.surfaceHigh }]}
                    >
                        <ActivityIndicator
                            testID={tool.callId ? `file-attachment-${tool.callId}-spinner` : undefined}
                            size="small"
                            color={theme.colors.textSecondary}
                        />
                    </View>
                ) : null}
                {error && !uri && !loading ? (
                    <View
                        testID={tool.callId ? `file-attachment-${tool.callId}-failed` : undefined}
                        style={[styles.imageOverlay, styles.errorOverlay, { backgroundColor: theme.colors.surfaceHigh }]}
                    >
                        <Ionicons name="alert-circle-outline" size={22} color={theme.colors.textDestructive} />
                        <Text
                            testID={tool.callId ? `file-attachment-${tool.callId}-failed-text` : undefined}
                            style={[styles.errorText, { color: theme.colors.textSecondary }]}
                        >
                            {t('files.downloadFailed')}
                        </Text>
                        <Pressable
                            testID={tool.callId ? `file-attachment-${tool.callId}-retry` : undefined}
                            accessibilityRole="button"
                            accessibilityLabel={t('common.retry')}
                            onPress={(event) => {
                                event.stopPropagation?.();
                                retry();
                            }}
                            hitSlop={8}
                            style={({ pressed }) => [styles.retryButton, { opacity: pressed ? 0.6 : 1 }]}
                        >
                            <Ionicons name="refresh-outline" size={14} color={theme.colors.textLink} />
                            <Text style={[styles.retryText, { color: theme.colors.textLink }]}>
                                {t('common.retry')}
                            </Text>
                        </Pressable>
                    </View>
                ) : null}
            </View>
            <Text
                testID={tool.callId ? `file-attachment-${tool.callId}-name` : undefined}
                style={[styles.filename, { color: theme.colors.textSecondary }]}
                numberOfLines={1}
            >
                {name}
            </Text>
            {imageStatusLabel && !error ? (
                <Text
                    testID={tool.callId ? `file-attachment-${tool.callId}-status` : undefined}
                    style={[styles.statusText, { color: theme.colors.textSecondary }]}
                >
                    {imageStatusLabel}
                </Text>
            ) : null}
        </View>
    );
});

const styles = StyleSheet.create(() => ({
    inlineContainer: {
        paddingHorizontal: 12,
        paddingVertical: 8,
        gap: 4,
    },
    inlineWrapper: {
        borderRadius: BORDER_RADIUS,
        overflow: 'hidden',
        alignSelf: 'flex-start',
        position: 'relative',
    },
    inlineImage: {
        borderRadius: BORDER_RADIUS,
    },
    imageOverlay: {
        position: 'absolute',
        top: 0,
        right: 0,
        bottom: 0,
        left: 0,
        alignItems: 'center',
        justifyContent: 'center',
    },
    errorOverlay: {
        paddingHorizontal: 12,
        gap: 4,
    },
    errorText: {
        fontSize: 12,
    },
    retryButton: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 3,
        paddingHorizontal: 8,
        paddingVertical: 4,
    },
    retryText: {
        fontSize: 12,
        fontWeight: '600',
    },
    filename: {
        fontSize: 13,
        fontWeight: '500',
    },
    statusText: {
        fontSize: 12,
    },
    fileRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 10,
        paddingHorizontal: 12,
        paddingVertical: 10,
    },
    fileText: {
        flex: 1,
        minWidth: 0,
    },
    fileSize: {
        fontSize: 12,
        marginTop: 1,
    },
    downloadAction: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
        minWidth: 24,
        justifyContent: 'flex-end',
    },
}));
