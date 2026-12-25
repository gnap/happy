import { getHappyMacOSNativeModule } from '../../modules/happy-macos-native';

type PermissionResult = {
    granted: boolean;
    canAskAgain: boolean;
    status: 'granted' | 'denied' | 'undetermined';
};

const denied: PermissionResult = { granted: false, canAskAgain: true, status: 'undetermined' };
const granted: PermissionResult = { granted: true, canAskAgain: true, status: 'granted' };
const canceled = { canceled: true, assets: null };

export const MediaTypeOptions = {
    Images: 'Images',
    Videos: 'Videos',
    All: 'All',
} as const;

export const MediaType = {
    Images: 'images',
    Videos: 'videos',
    LivePhotos: 'livePhotos',
} as const;

export async function requestCameraPermissionsAsync(): Promise<PermissionResult> {
    return denied;
}

export async function requestMediaLibraryPermissionsAsync(): Promise<PermissionResult> {
    return granted;
}

export async function getCameraPermissionsAsync(): Promise<PermissionResult> {
    return denied;
}

export async function getMediaLibraryPermissionsAsync(): Promise<PermissionResult> {
    return granted;
}

export async function launchImageLibraryAsync(options?: Record<string, unknown>) {
    const native = getHappyMacOSNativeModule();
    if (!native) return canceled;
    try {
        const result = await native.pickImage(options ?? {});
        if (result.canceled || !result.assets || result.assets.length === 0) {
            return canceled;
        }
        return {
            canceled: false,
            assets: result.assets.map((asset) => ({
                uri: asset.uri,
                base64: asset.base64 ?? '',
                mimeType: asset.mimeType ?? 'image/png',
                width: asset.width,
                height: asset.height,
                fileName: asset.fileName ?? 'image.png',
                fileSize: asset.fileSize ?? 0,
            })),
        };
    } catch {
        return canceled;
    }
}

export async function launchCameraAsync(_options?: unknown): Promise<typeof canceled> {
    return canceled;
}
