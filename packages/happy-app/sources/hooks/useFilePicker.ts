/**
 * Cross-platform file picker hook.
 *
 * A picked file is carried to the session as the same attachment shape images
 * use: base64 bytes, MIME type, name and size. Width/height stay absent; the
 * transcript draws a file tile for anything that is not an image.
 */

import * as DocumentPicker from 'expo-document-picker';
import * as FileSystem from 'expo-file-system/legacy';

export type PickedFile = {
    data: string;
    mimeType: string;
    name: string;
    size: number;
};

function stripDataUrl(value: string): string {
    const comma = value.indexOf(',');
    return value.startsWith('data:') && comma !== -1 ? value.slice(comma + 1) : value;
}

export function useFilePicker() {
    const pickFile = async (): Promise<PickedFile | null> => {
        try {
            const result = await DocumentPicker.getDocumentAsync({
                type: '*/*',
                copyToCacheDirectory: true,
                multiple: false,
                base64: true,
            });
            if (result.canceled || !result.assets[0]) return null;
            const asset = result.assets[0];
            const data = asset.base64
                ? stripDataUrl(asset.base64)
                : await FileSystem.readAsStringAsync(asset.uri, {
                      encoding: FileSystem.EncodingType.Base64,
                  });
            return {
                data,
                mimeType: asset.mimeType ?? 'application/octet-stream',
                name: asset.name || 'file',
                size: asset.size ?? Math.floor(data.length * 0.75),
            };
        } catch {
            return null;
        }
    };
    return { pickFile } as const;
}
