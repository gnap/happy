/**
 * A file path carried in a route parameter.
 *
 * Base64url of the path's UTF-8 bytes. Plain `btoa` throws on any character above U+00FF, so a
 * path with a Chinese directory name could not be opened at all; base64url rather than base64
 * because `+` in a query string reads back as a space in too many parsers.
 */

export function encodeFilePathParam(path: string): string {
    const bytes = new TextEncoder().encode(path);
    let binary = '';
    for (const byte of bytes) {
        binary += String.fromCharCode(byte);
    }
    return btoa(binary)
        .replace(/\+/g, '-')
        .replace(/\//g, '_')
        .replace(/=+$/, '');
}

export function decodeFilePathParam(encoded: string): string {
    try {
        const base64 = encoded.replace(/-/g, '+').replace(/_/g, '/');
        const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
        const binary = atob(padded);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) {
            bytes[i] = binary.charCodeAt(i);
        }
        return new TextDecoder().decode(bytes);
    } catch {
        // Not one of ours: the route also accepts a raw path.
        return encoded;
    }
}

/** The session file route for a path, optionally with the line/column a reference named. */
export function sessionFileHref(
    sessionId: string,
    path: string,
    options?: {
        line?: number | null;
        column?: number | null;
        subagentId?: string | null;
    },
): string {
    let href = `/session/${sessionId}/file?path=${encodeFilePathParam(path)}`;
    if (options?.line !== undefined && options.line !== null && options.line > 0) {
        href += `&line=${options.line}`;
        if (options.column !== undefined && options.column !== null && options.column > 0) {
            href += `&column=${options.column}`;
        }
    }
    if (options?.subagentId) {
        href += `&subagent=${encodeURIComponent(options.subagentId)}`;
    }
    return href;
}
