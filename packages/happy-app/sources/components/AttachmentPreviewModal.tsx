import * as React from 'react';
import { Pressable, ScrollView, Text, useWindowDimensions, View } from 'react-native';
import { Image } from 'expo-image';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Typography } from '@/constants/Typography';
import { t } from '@/text';
import { decodeBase64 } from '@/encryption/base64';
import { MessageFile } from '@/sync/typesMessage';

export const IMAGE_ATTACHMENT_MIME_TYPES = new Set([
    'image/png',
    'image/jpeg',
    'image/gif',
    'image/webp',
]);

export function isImageAttachment(file: MessageFile): boolean {
    return IMAGE_ATTACHMENT_MIME_TYPES.has((file.mimeType ?? '').toLowerCase());
}

export function formatAttachmentSize(size: number): string {
    if (!Number.isFinite(size) || size <= 0) return '';
    if (size >= 1024 * 1024) return `${(size / (1024 * 1024)).toFixed(1)} MB`;
    if (size >= 1024) return `${Math.round(size / 1024)} KB`;
    return `${size} B`;
}

export function attachmentIcon(file: MessageFile): keyof typeof Ionicons.glyphMap {
    const mime = (file.mimeType ?? '').toLowerCase();
    if (mime === 'application/pdf') return 'document-text-outline';
    if (mime.includes('zip') || mime.includes('compressed') || mime.includes('tar')) return 'archive-outline';
    if (mime.startsWith('text/') || mime.includes('json') || mime.includes('xml')) return 'document-outline';
    return 'document-attach-outline';
}

const TEXT_EXTENSIONS = new Set([
    'txt', 'md', 'markdown', 'json', 'jsonc', 'yaml', 'yml', 'xml', 'csv', 'tsv',
    'log', 'sh', 'bash', 'zsh', 'py', 'swift', 'rs', 'go', 'ts', 'tsx', 'js', 'jsx',
    'css', 'html', 'htm', 'sql', 'toml', 'ini', 'cfg', 'conf', 'env',
]);

function isTextAttachment(file: MessageFile): boolean {
    const mime = (file.mimeType ?? '').toLowerCase();
    if (mime.startsWith('text/')) return true;
    if (
        mime.includes('json') ||
        mime.includes('xml') ||
        mime.includes('yaml') ||
        mime.includes('javascript') ||
        mime.includes('typescript') ||
        mime.includes('x-sh') ||
        mime.includes('x-shellscript') ||
        mime.includes('csv') ||
        mime.includes('markdown')
    ) {
        return true;
    }
    const ext = file.name?.split('.').pop()?.toLowerCase() ?? '';
    return TEXT_EXTENSIONS.has(ext);
}

const MAX_TEXT_PREVIEW_BYTES = 256 * 1024;

function decodeAttachmentText(file: MessageFile): { text: string; truncated: boolean } | null {
    if (!file.data) return { text: '', truncated: false };
    try {
        const estimatedBytes = Math.floor((file.data.length * 3) / 4);
        const truncated = estimatedBytes > MAX_TEXT_PREVIEW_BYTES;
        let payload = file.data;
        if (truncated) {
            const maxChars = Math.floor(MAX_TEXT_PREVIEW_BYTES / 3) * 4;
            payload = file.data.slice(0, maxChars);
        }
        const bytes = decodeBase64(payload);
        const text = new TextDecoder().decode(bytes);
        return { text, truncated };
    } catch {
        return null;
    }
}

/**
 * Preview for an attachment carried inline in a user message. Images render in a
 * bounded viewport; text-like files are decoded and shown as selectable text; other
 * binaries get the file card treatment instead of a broken preview.
 */
export const AttachmentPreviewModal = React.memo(function AttachmentPreviewModal(props: {
    file: MessageFile;
    onClose?: () => void;
}) {
    const { file } = props;
    const { theme } = useUnistyles();
    const { width: windowWidth, height: windowHeight } = useWindowDimensions();
    const cardWidth = Math.max(240, Math.min(windowWidth - 32, 900));
    const mediaHeight = Math.min(Math.max(200, windowHeight * 0.65), 620);
    const isImage = isImageAttachment(file);
    const textPreview = React.useMemo(
        () => (!isImage && isTextAttachment(file) ? decodeAttachmentText(file) : null),
        [file, isImage],
    );

    return (
        <View
            testID="attachment-preview"
            style={[styles.card, { width: cardWidth, backgroundColor: theme.colors.surface }]}
        >
            <View style={styles.header}>
                <Ionicons
                    name={isImage ? 'image-outline' : attachmentIcon(file)}
                    size={20}
                    color={theme.colors.textSecondary}
                />
                <View style={styles.headerText}>
                    <Text numberOfLines={1} ellipsizeMode="middle" style={styles.name}>
                        {file.name}
                    </Text>
                    <Text numberOfLines={1} style={styles.meta}>
                        {[file.mimeType, formatAttachmentSize(file.size)].filter(Boolean).join(' · ')}
                    </Text>
                </View>
                {props.onClose ? (
                    <Pressable
                        testID="attachment-preview-close"
                        accessibilityRole="button"
                        accessibilityLabel={t('common.cancel')}
                        onPress={props.onClose}
                        hitSlop={8}
                        style={styles.close}
                    >
                        <Ionicons name="close" size={20} color={theme.colors.textSecondary} />
                    </Pressable>
                ) : null}
            </View>
            {isImage ? (
                <View style={[styles.imageBox, { height: mediaHeight }]}>
                    <Image
                        testID="attachment-preview-image"
                        source={{ uri: `data:${file.mimeType};base64,${file.data}` }}
                        style={{ width: cardWidth - 32, height: mediaHeight }}
                        contentFit="contain"
                    />
                </View>
            ) : textPreview ? (
                <ScrollView
                    style={[styles.textScroll, { maxHeight: mediaHeight }]}
                    contentContainerStyle={styles.textContent}
                >
                    <Text testID="attachment-preview-text" selectable style={styles.text}>
                        {textPreview.text}
                    </Text>
                    {textPreview.truncated ? (
                        <Text style={styles.truncated}>{t('files.truncated')}</Text>
                    ) : null}
                </ScrollView>
            ) : (
                <View style={[styles.binary, { minHeight: 180 }]}>
                    <Ionicons name={attachmentIcon(file)} size={44} color={theme.colors.textSecondary} />
                    <Text style={styles.binaryTitle}>{t('files.binaryFile')}</Text>
                    <Text style={styles.binaryBody}>{t('files.cannotDisplayBinary')}</Text>
                </View>
            )}
        </View>
    );
});

const styles = StyleSheet.create((theme) => ({
    card: {
        borderRadius: 16,
        overflow: 'hidden',
        maxWidth: '100%',
    },
    header: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 10,
        paddingHorizontal: 16,
        paddingVertical: 12,
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: theme.colors.divider,
    },
    headerText: {
        flex: 1,
        minWidth: 0,
    },
    name: {
        fontSize: 15,
        color: theme.colors.text,
        ...Typography.ui('medium'),
    },
    meta: {
        marginTop: 2,
        fontSize: 12,
        color: theme.colors.textSecondary,
        ...Typography.ui('regular'),
    },
    close: {
        width: 30,
        height: 30,
        borderRadius: 15,
        alignItems: 'center',
        justifyContent: 'center',
    },
    imageBox: {
        width: '100%',
        backgroundColor: theme.colors.groupped.background,
        alignItems: 'center',
        justifyContent: 'center',
    },
    textScroll: {
        width: '100%',
    },
    textContent: {
        padding: 16,
    },
    text: {
        fontSize: 13,
        lineHeight: 19,
        color: theme.colors.text,
        ...Typography.mono(),
    },
    truncated: {
        marginTop: 12,
        fontSize: 12,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    binary: {
        alignItems: 'center',
        justifyContent: 'center',
        padding: 24,
        gap: 8,
    },
    binaryTitle: {
        fontSize: 16,
        color: theme.colors.text,
        ...Typography.ui('medium'),
    },
    binaryBody: {
        fontSize: 13,
        color: theme.colors.textSecondary,
        textAlign: 'center',
        ...Typography.default(),
    },
}));
