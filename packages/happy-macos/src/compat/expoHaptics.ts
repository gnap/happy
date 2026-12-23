export const ImpactFeedbackStyle = {
    Light: 'light',
    Medium: 'medium',
    Heavy: 'heavy',
    Soft: 'soft',
    Rigid: 'rigid',
} as const;

export const NotificationFeedbackType = {
    Success: 'success',
    Warning: 'warning',
    Error: 'error',
} as const;

export async function impactAsync(_style?: unknown): Promise<void> {}
export async function notificationAsync(_type?: unknown): Promise<void> {}
export async function selectionAsync(): Promise<void> {}
export async function performAndroidHapticsAsync(_type?: unknown): Promise<void> {}

export default { ImpactFeedbackStyle, NotificationFeedbackType, impactAsync, notificationAsync, selectionAsync };
