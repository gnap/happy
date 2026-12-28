/**
 * A non-image attachment in a user bubble.
 *
 * Inline bytes are the legacy/optimistic shape and open in the preview modal.
 * An Agent API attachment can name only its encrypted ref; those bytes are
 * fetched on tap (or retried after a failure), with the same loading / failed /
 * downloaded states the output file cards show.
 */
import * as React from 'react';
import { ActivityIndicator, Pressable, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Typography } from '@/constants/Typography';
import { t } from '@/text';
import { Modal } from '@/modal';
import { AttachmentPreviewModal, attachmentIcon, formatAttachmentSize } from '@/components/AttachmentPreviewModal';
import { useAttachmentDownload } from '@/hooks/useAttachmentDownload';
import { presentAttachmentBytes } from '@/utils/attachmentFile';
import type { MessageFile } from '@/sync/typesMessage';

export const AttachmentFileCard = React.memo(function AttachmentFileCard(props: {
    file: MessageFile;
    sessionId?: string;
    testID?: string;
    width?: number;
    sending?: boolean;
}) {
    const { theme } = useUnistyles();
    const { file } = props;
    const hasInline = !!file.data;
    const download = useAttachmentDownload(
        !hasInline && file.ref ? props.sessionId : undefined,
        !hasInline ? file.ref : undefined,
    );
    const status = download.status;
    const downloading = status === 'downloading';
    const sizeLabel = formatAttachmentSize(file.size);
    const statusLabel = downloading
        ? t('files.downloading')
        : status === 'failed'
            ? t('files.downloadFailed')
            : status === 'downloaded'
                ? t('files.downloaded')
                : null;
    const meta = [sizeLabel, statusLabel].filter(Boolean).join(' · ');
    const canDownloadRef = !hasInline && !!file.ref && !!props.sessionId;

    const open = React.useCallback(async () => {
        if (props.sending || downloading) {
            return;
        }
        if (hasInline || !file.ref) {
            Modal.show({ component: AttachmentPreviewModal, props: { file } });
            return;
        }
        try {
            const bytes = download.bytes ?? await download.load();
            if (!bytes) {
                return;
            }
            await presentAttachmentBytes(bytes, file.name, file.mimeType);
        } catch (error) {
            Modal.alert(
                t('common.error'),
                error instanceof Error ? error.message : t('files.cannotOpenFile'),
            );
        }
    }, [props.sending, downloading, hasInline, file, download]);

    const accessibilityLabel = status === 'failed'
        ? `${file.name}${sizeLabel ? `, ${sizeLabel}` : ''}, ${t('files.downloadFailed')}, ${t('common.retry')}`
        : status === 'downloading'
            ? `${file.name}${sizeLabel ? `, ${sizeLabel}` : ''}, ${t('files.downloading')}`
            : canDownloadRef
                ? `${file.name}${sizeLabel ? `, ${sizeLabel}` : ''}, ${t('files.download')}`
                : file.name || t('files.file');

    return (
        <Pressable
            testID={props.testID}
            accessibilityRole="button"
            accessibilityLabel={accessibilityLabel}
            accessibilityState={{ busy: props.sending || downloading || undefined }}
            onPress={() => void open()}
            disabled={downloading}
            style={({ pressed }) => [{
                width: props.width ?? 240,
                maxWidth: '100%',
                flexDirection: 'row',
                alignItems: 'center',
                gap: 10,
                paddingHorizontal: 10,
                paddingVertical: 8,
                borderRadius: 10,
                backgroundColor: theme.colors.surface,
                opacity: pressed ? 0.75 : 1,
            }]}
        >
            <View style={{
                width: 34,
                height: 34,
                borderRadius: 8,
                alignItems: 'center',
                justifyContent: 'center',
                backgroundColor: theme.colors.surfacePressed,
            }}>
                <Ionicons name={attachmentIcon(file)} size={19} color={theme.colors.textSecondary} />
            </View>
            <View style={{ flex: 1, minWidth: 0 }}>
                <Text numberOfLines={1} ellipsizeMode="middle" style={{ fontSize: 14, color: theme.colors.text, ...Typography.ui('medium') }}>
                    {file.name}
                </Text>
                {meta ? (
                    <Text
                        testID={props.testID ? `${props.testID}-status` : undefined}
                        numberOfLines={1}
                        style={{
                            marginTop: 1,
                            fontSize: 11,
                            color: status === 'failed' ? theme.colors.textDestructive : theme.colors.textSecondary,
                            ...Typography.ui('regular'),
                        }}
                    >
                        {meta}
                    </Text>
                ) : null}
            </View>
            <View testID={props.testID ? `${props.testID}-action` : undefined} style={styles.action}>
                {props.sending ? (
                    <ActivityIndicator testID="user-attachment-sending" size="small" color={theme.colors.textSecondary} />
                ) : downloading ? (
                    <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                ) : status === 'failed' ? (
                    <>
                        <Ionicons name="alert-circle-outline" size={16} color={theme.colors.textDestructive} />
                        <Text style={[styles.retryText, { color: theme.colors.textLink }]}>
                            {t('common.retry')}
                        </Text>
                    </>
                ) : status === 'downloaded' ? (
                    <Ionicons name="checkmark-circle-outline" size={17} color={theme.colors.success} />
                ) : canDownloadRef ? (
                    <Ionicons name="download-outline" size={16} color={theme.colors.textLink} />
                ) : (
                    <Ionicons name="chevron-forward" size={15} color={theme.colors.textSecondary} />
                )}
            </View>
        </Pressable>
    );
});

const styles = StyleSheet.create(() => ({
    action: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 3,
        minWidth: 16,
        justifyContent: 'flex-end',
    },
    retryText: {
        fontSize: 11,
        fontWeight: '600',
    },
}));
