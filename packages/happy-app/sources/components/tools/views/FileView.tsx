/**
 * View for `file` tool calls (attachments carried as session `file` events).
 *
 * Images download and decrypt the encrypted blob via apiAttachments + the
 * session blob key, then render inline with the wire thumbhash as placeholder.
 * Non-image files show an icon, name and size row.
 */
import * as React from 'react';
import { View, Text } from 'react-native';
import { Image } from 'expo-image';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { z } from 'zod';
import type { ToolViewProps } from './_all';
import { useAttachmentImage } from '@/hooks/useAttachmentImage';
import { attachmentIcon, formatAttachmentSize } from '@/components/AttachmentPreviewModal';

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
    const { uri, error } = useAttachmentImage(
        sessionId ?? '',
        sessionId && looksLikeImage && data ? data.ref : undefined,
    );
    const [rowWidth, setRowWidth] = React.useState<number | null>(null);
    if (!data) return null;

    const { name, image, mimeType, size } = data;
    if (!looksLikeImage) {
        const icon = attachmentIcon({ name, mimeType: mimeType ?? '', size: size ?? 0, data: '' });
        const sizeLabel = size !== undefined ? formatAttachmentSize(size) : '';
        return (
            <View testID={tool.callId ? `file-attachment-${tool.callId}` : undefined} style={styles.fileRow}>
                <Ionicons name={icon} size={22} color={theme.colors.textSecondary} />
                <View style={styles.fileText}>
                    <Text
                        testID={tool.callId ? `file-attachment-${tool.callId}-name` : undefined}
                        style={[styles.filename, { color: theme.colors.text }]}
                        numberOfLines={1}
                    >
                        {name}
                    </Text>
                    {sizeLabel ? (
                        <Text style={[styles.fileSize, { color: theme.colors.textSecondary }]}>{sizeLabel}</Text>
                    ) : null}
                </View>
            </View>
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

    return (
        <View
            testID={tool.callId ? `file-attachment-${tool.callId}` : undefined}
            style={styles.inlineContainer}
            onLayout={(event) => {
                const width = event.nativeEvent.layout.width;
                if (width > 0 && (rowWidth === null || Math.abs(rowWidth - width) > 0.5)) {
                    setRowWidth(width);
                }
            }}
        >
            <View style={[styles.inlineWrapper, { backgroundColor: theme.colors.surfaceHigh }]}>
                <Image
                    testID={tool.callId ? `file-attachment-${tool.callId}-image` : undefined}
                    source={uri ? { uri } : undefined}
                    placeholder={placeholder}
                    style={[{ width: displayW, height: displayH }, styles.inlineImage]}
                    contentFit="cover"
                    transition={150}
                    accessibilityLabel={name}
                />
                {error && !uri && (
                    <View style={[styles.errorOverlay, { backgroundColor: theme.colors.surfaceHigh }]}>
                        <Ionicons name="alert-circle-outline" size={20} color={theme.colors.textSecondary} />
                    </View>
                )}
            </View>
            <Text
                testID={tool.callId ? `file-attachment-${tool.callId}-name` : undefined}
                style={[styles.filename, { color: theme.colors.textSecondary }]}
                numberOfLines={1}
            >
                {name}
            </Text>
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
    errorOverlay: {
        position: 'absolute',
        top: 4,
        right: 4,
        width: 24,
        height: 24,
        borderRadius: 12,
        alignItems: 'center',
        justifyContent: 'center',
    },
    filename: {
        fontSize: 13,
        fontWeight: '500',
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
}));
