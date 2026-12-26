import { getHappyMacOSNativeModule } from '../../modules/happy-macos-native';

export async function getDocumentAsync(options?: Record<string, unknown>): Promise<{
    canceled: boolean;
    assets: {
        uri: string;
        base64?: string;
        mimeType?: string;
        name: string;
        size: number;
    }[] | null;
}> {
    const native = getHappyMacOSNativeModule();
    if (!native) {
        return { canceled: true, assets: null };
    }
    try {
        const result = await native.pickFile(options ?? {});
        if (result.canceled || !result.assets || result.assets.length === 0) {
            return { canceled: true, assets: null };
        }
        return {
            canceled: false,
            assets: result.assets.map((asset) => ({
                uri: asset.uri,
                base64: asset.base64,
                mimeType: asset.mimeType,
                name: asset.name,
                size: asset.size,
            })),
        };
    } catch {
        return { canceled: true, assets: null };
    }
}

export const DocumentPicker = { getDocumentAsync };
