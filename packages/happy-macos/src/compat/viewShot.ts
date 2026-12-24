export async function captureRef(_view: unknown, _options?: unknown): Promise<string> {
    throw new Error('react-native-view-shot is not available in the macOS target yet');
}

export async function captureScreen(_options?: unknown): Promise<string> {
    throw new Error('react-native-view-shot is not available in the macOS target yet');
}

export async function releaseCapture(_uri: string): Promise<void> {}

export default { captureRef, captureScreen, releaseCapture };
