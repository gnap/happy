export function setOptions(_options: unknown): void {}
export function preventAutoHideAsync(): Promise<boolean> {
    return Promise.resolve(true);
}
export function hideAsync(): Promise<boolean> {
    return Promise.resolve(true);
}
export function hide(): void {}
