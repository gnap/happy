type PermissionResult = {
    granted: boolean;
    canAskAgain: boolean;
    status: 'granted' | 'denied' | 'undetermined';
};

const denied: PermissionResult = { granted: false, canAskAgain: true, status: 'undetermined' };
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
    return denied;
}

export async function getCameraPermissionsAsync(): Promise<PermissionResult> {
    return denied;
}

export async function getMediaLibraryPermissionsAsync(): Promise<PermissionResult> {
    return denied;
}

export async function launchImageLibraryAsync(_options?: unknown): Promise<typeof canceled> {
    return canceled;
}

export async function launchCameraAsync(_options?: unknown): Promise<typeof canceled> {
    return canceled;
}
