/** Normalize legacy view_image / media tool results into the fields the image views draw. */
export type ViewImagePayload = {
    path: string | null;
    mimeType: string | null;
    data: string | null;
    bytes: number | null;
};

type ImageRecord = {
    path?: unknown;
    mime_type?: unknown;
    mimeType?: unknown;
    data?: unknown;
    bytes?: unknown;
    images?: unknown;
};

function asRecord(value: unknown): Record<string, unknown> | null {
    return value && typeof value === 'object' && !Array.isArray(value)
        ? value as Record<string, unknown>
        : null;
}

export function parseViewImagePayload(input: unknown, result: unknown): ViewImagePayload {
    const inputRecord = asRecord(input) ?? {};
    const resultRecord = asRecord(result) as ImageRecord | null;
    const nested = resultRecord && Array.isArray(resultRecord.images)
        ? asRecord(resultRecord.images.find((item) => asRecord(item) !== null))
        : null;

    const rawPath = typeof resultRecord?.path === 'string' && resultRecord.path.length > 0
        ? resultRecord.path
        : typeof inputRecord.path === 'string' && inputRecord.path.length > 0
            ? inputRecord.path
            : null;
    const mimeType = typeof resultRecord?.mime_type === 'string'
        ? resultRecord.mime_type
        : typeof resultRecord?.mimeType === 'string'
            ? resultRecord.mimeType
            : typeof nested?.mime_type === 'string'
                ? nested.mime_type
                : typeof nested?.mimeType === 'string'
                    ? nested.mimeType
                    : typeof inputRecord.mime_type === 'string'
                        ? inputRecord.mime_type
                        : typeof inputRecord.mimeType === 'string'
                            ? inputRecord.mimeType
                            : null;
    const data = typeof resultRecord?.data === 'string' && resultRecord.data.length > 0
        ? resultRecord.data
        : typeof nested?.data === 'string' && nested.data.length > 0
            ? nested.data
            : null;
    const bytes = typeof resultRecord?.bytes === 'number' && Number.isFinite(resultRecord.bytes)
        ? Math.max(0, Math.round(resultRecord.bytes))
        : data
            ? Math.max(0, Math.floor(data.length * 3 / 4))
            : null;

    return { path: rawPath, mimeType, data, bytes };
}
