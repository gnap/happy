export async function getDocumentAsync(_options?: unknown): Promise<{
    canceled: true;
    assets: null;
}> {
    return { canceled: true, assets: null };
}

export const DocumentPicker = { getDocumentAsync };
