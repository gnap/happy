export async function isAvailableAsync(): Promise<boolean> {
    return false;
}

export async function shareAsync(_url: string, _options?: unknown): Promise<void> {
    throw new Error('Sharing is not available in the macOS target yet');
}
