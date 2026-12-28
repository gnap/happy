import { Platform } from 'react-native';
import { t } from '@/text';

function safeAttachmentName(name: string): string {
    return name.replace(/[^A-Za-z0-9._-]/g, '_') || 'attachment';
}

/**
 * Hand decrypted attachment bytes to the system: a browser save on the web,
 * the share sheet (open in / save to Files) on native. The same delivery the
 * file viewer uses for a machine's files, without making a caller import the
 * file route's private helpers.
 */
export async function presentAttachmentBytes(
    bytes: Uint8Array,
    name: string,
    mimeType?: string,
): Promise<void> {
    const fileName = name.trim() || 'attachment';
    const type = mimeType?.trim() || 'application/octet-stream';
    if (Platform.OS === 'web') {
        const browser = (globalThis as unknown as {
            document?: { createElement: (tag: string) => { href: string; download: string; click: () => void } };
        }).document;
        const createUrl = (globalThis as unknown as {
            URL?: { createObjectURL?: (blob: Blob) => string; revokeObjectURL?: (url: string) => void };
        }).URL;
        if (!browser || !createUrl?.createObjectURL) {
            throw new Error(t('files.cannotOpenFile'));
        }
        const url = createUrl.createObjectURL(new Blob([bytes as BlobPart], { type }));
        try {
            const anchor = browser.createElement('a');
            anchor.href = url;
            anchor.download = fileName;
            anchor.click();
        } finally {
            setTimeout(() => createUrl.revokeObjectURL?.(url), 0);
        }
        return;
    }

    const fs = await import('expo-file-system');
    const directory = new fs.Directory(fs.Paths.cache, 'happy-attachments');
    directory.create({ intermediates: true, idempotent: true });
    const file = new fs.File(directory, safeAttachmentName(fileName));
    if (file.exists) {
        file.delete();
    }
    file.write(bytes);

    const Sharing = await import('expo-sharing');
    if (!(await Sharing.isAvailableAsync())) {
        throw new Error(t('files.cannotOpenFile'));
    }
    await Sharing.shareAsync(file.uri, {
        mimeType: type,
        dialogTitle: fileName,
    });
}
