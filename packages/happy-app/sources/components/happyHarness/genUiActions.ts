/**
 * Which Gen UI actions a message-embedded document may run.
 *
 * A transcript Gen UI has no artifact authority or file namespace, so the
 * official message embed (`GenUiMessage.enables` / iOS `GenUIRuns`) enables
 * only `message`, `copy` and a plain `https` `open`; secret forms, plugin
 * pages and tool actions stay inert unless a host explicitly provides them.
 * Keeping this pure means the renderer and tests agree on the boundary.
 */
export type GenUiActionCheck = {
    type: string;
    text?: unknown;
    url?: unknown;
};

export function isSafeGenUiHttpsUrl(value: string): boolean {
    if (!/^https:\/\//i.test(value)) return false;
    if (/[\s\u0000-\u001f\u007f\\]/.test(value)) return false;
    try {
        const parsed = new URL(value);
        return parsed.protocol === 'https:'
            && parsed.hostname.length > 0
            && parsed.username === ''
            && parsed.password === '';
    } catch {
        return false;
    }
}

export function genUiActionEnabled(
    action: GenUiActionCheck | undefined,
    options: { sessionId?: string } = {},
): boolean {
    if (!action) return false;
    if (action.type === 'message') {
        return !!options.sessionId && typeof action.text === 'string';
    }
    if (action.type === 'copy') {
        return typeof action.text === 'string';
    }
    if (action.type === 'open') {
        return typeof action.url === 'string' && isSafeGenUiHttpsUrl(action.url);
    }
    return false;
}
