import { getHappyMacOSNativeModule } from '../../modules/happy-macos-native';

const native = getHappyMacOSNativeModule();

export const AndroidImportance = {
    MIN: 1,
    LOW: 2,
    DEFAULT: 3,
    HIGH: 4,
    MAX: 5,
} as const;

export const SchedulableTriggerInputTypes = {
    TIME_INTERVAL: 'timeInterval',
    DATE: 'date',
    DAILY: 'daily',
    WEEKLY: 'weekly',
    MONTHLY: 'monthly',
    YEARLY: 'yearly',
    CALENDAR: 'calendar',
} as const;

function mapStatus(status: string): 'granted' | 'denied' | 'undetermined' {
    switch (status) {
        case 'authorized':
            return 'granted';
        case 'denied':
            return 'denied';
        case 'provisional':
            return 'granted';
        default:
            return 'undetermined';
    }
}

async function permissionResult(): Promise<{
    status: 'granted' | 'denied' | 'undetermined';
    granted: boolean;
    canAskAgain: boolean;
}> {
    if (!native) {
        return { status: 'undetermined', granted: false, canAskAgain: true };
    }
    const settings = await native.getNotificationPermission();
    const status = mapStatus(settings.status);
    return { status, granted: status === 'granted', canAskAgain: status === 'undetermined' };
}

export function setNotificationHandler(_handler: unknown): void {}

export async function setNotificationChannelAsync(_id: string, _channel: unknown): Promise<void> {}

export async function getPermissionsAsync() {
    return permissionResult();
}

export async function requestPermissionsAsync() {
    if (!native) {
        return permissionResult();
    }
    const settings = await native.requestNotificationPermission();
    const status = mapStatus(settings.status);
    return { status, granted: status === 'granted', canAskAgain: status === 'undetermined' };
}

export async function scheduleNotificationAsync(request: {
    identifier?: string;
    content: {
        title?: string;
        subtitle?: string;
        body?: string;
        sound?: boolean | string;
        badge?: number;
    };
    trigger?: { type?: string; seconds?: number; timeInterval?: number } | null;
}): Promise<string> {
    if (!native) {
        throw new Error('HappyMacOSNative notification bridge is unavailable');
    }
    const title = request.content?.title ?? '';
    const body = request.content?.body ?? request.content?.subtitle ?? '';
    const seconds = Number(request.trigger?.seconds ?? request.trigger?.timeInterval ?? 0);
    const sound = typeof request.content?.sound === 'string'
        ? request.content.sound !== ''
        : request.content?.sound !== false;
    const badge = typeof request.content?.badge === 'number' ? request.content.badge : -1;
    return native.scheduleNotification(title, body, Number.isFinite(seconds) ? seconds : 0, sound, badge);
}

export async function cancelScheduledNotificationAsync(identifier: string): Promise<void> {
    native?.cancelNotification(identifier);
}

export async function cancelAllScheduledNotificationsAsync(): Promise<void> {
    native?.cancelAllNotifications();
}

export async function getExpoPushTokenAsync(_options?: unknown): Promise<{ data: string; type: string }> {
    throw new Error('Push notifications are not supported by the macOS target yet');
}
