import { getHappyMacOSNativeModule } from '../../modules/happy-macos-native';

const native = getHappyMacOSNativeModule();

type RecordingPermission = {
    granted: boolean;
    canAskAgain: boolean;
    status: 'granted' | 'denied' | 'undetermined';
};

function mapPermission(status: string): RecordingPermission {
    return {
        granted: status === 'granted',
        canAskAgain: status === 'undetermined',
        status: status === 'granted' ? 'granted' : status === 'denied' ? 'denied' : 'undetermined',
    };
}

export const AudioModule = {
    async getRecordingPermissionsAsync(): Promise<RecordingPermission> {
        if (!native) {
            return { granted: false, canAskAgain: true, status: 'undetermined' };
        }
        return mapPermission(native.getAudioPermission());
    },

    async requestRecordingPermissionsAsync(): Promise<RecordingPermission> {
        if (!native) {
            return { granted: false, canAskAgain: true, status: 'undetermined' };
        }
        return mapPermission(await native.requestAudioPermission());
    },

    async setAudioModeAsync(mode: Record<string, unknown>): Promise<void> {
        native?.setAudioMode(mode);
    },
};

export const Audio = AudioModule;
