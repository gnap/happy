/**
 * Whether an inline-code span on a message names a file in the session's working tree.
 *
 * The agent writes paths the way a person reads them — `` `src/sync/sync.ts` ``, `` `README.md` ``,
 * sometimes with a line number — and the App has everything it needs to open one, but nothing
 * turned the text into something to press. This is the recognition half, kept pure so the rules
 * are testable without a message or a renderer.
 *
 * Deliberately conservative: a false positive is a piece of prose that opens an error screen, so
 * a candidate needs either a directory part or a known file extension, and anything with a space,
 * a URL, or shell punctuation is prose about code rather than a path.
 */

import { parseSessionFileReference, type SessionFileReference } from '@/utils/sessionFileLinks';

const KNOWN_EXTENSIONS = new Set([
    'ts', 'tsx', 'js', 'jsx', 'mjs', 'cjs', 'mts', 'cts',
    'py', 'rb', 'go', 'rs', 'java', 'kt', 'kts', 'swift', 'c', 'h', 'cc', 'cpp', 'hpp', 'cs', 'php',
    'sh', 'bash', 'zsh', 'fish', 'bat', 'ps1',
    'md', 'mdx', 'txt', 'rst', 'json', 'jsonl', 'yaml', 'yml', 'toml', 'ini', 'conf', 'cfg', 'lock',
    'xml', 'html', 'htm', 'css', 'scss', 'sass', 'less', 'sql', 'graphql', 'gql', 'proto',
    'pdf', 'png', 'jpg', 'jpeg', 'gif', 'webp', 'svg', 'bmp', 'ico',
    'mp4', 'mov', 'webm', 'mp3', 'wav',
    'zip', 'gz', 'tgz', 'tar', '7z', 'rar', 'dmg',
    'plist', 'pbxproj', 'gradle', 'mk', 'cmake', 'env',
]);

/** Files people name without an extension, and that are worth opening. */
const KNOWN_NAMES = new Set([
    'README', 'LICENSE', 'LICENCE', 'Makefile', 'Dockerfile', 'Procfile', 'Justfile',
    '.gitignore', '.gitattributes', '.npmrc', '.nvmrc', '.env', '.env.local',
]);

const UNSAFE = /[\s<>*?|"'`:;,()[\]{}]/;

/**
 * An inline-code span that names a file, together with the line/column the
 * writer pointed at (`src/a.ts:12:5`). The location is carried through to the
 * viewer so a reference opens where it meant, not merely at the file.
 */
export function fileReferenceFromInlineCode(raw: string): SessionFileReference | null {
    const text = raw.trim();
    if (!text || text.length > 300) {
        return null;
    }
    if (text.includes('://')) {
        return null;
    }
    // `src/a.ts:12` and `src/a.ts:12:5` point at a location inside a file, which is the file.
    // Parsed before the punctuation check, because the suffix itself is full of colons.
    const reference = parseSessionFileReference(text);
    // Prose about code ("run `git status`", "the `foo bar` case") is not a path.
    if (UNSAFE.test(reference.path)) {
        return null;
    }
    const candidate = reference.path.replace(/^\.\//, '');
    if (!candidate || candidate.startsWith('~')) {
        return null;
    }
    const base = candidate.split('/').pop() ?? '';
    if (!base) {
        return null;
    }
    const extension = base.includes('.') ? base.split('.').pop()!.toLowerCase() : '';
    const named = KNOWN_EXTENSIONS.has(extension) || KNOWN_NAMES.has(base);
    if (!named) {
        return null;
    }
    // A trailing slash is a directory, and directories are not opened in the file viewer.
    if (candidate.endsWith('/')) {
        return null;
    }
    return {
        ...reference,
        path: candidate,
    };
}

export function filePathFromInlineCode(raw: string): string | null {
    return fileReferenceFromInlineCode(raw)?.path ?? null;
}

/**
 * A `file://` Markdown link as a session file reference.
 *
 * Assistants link evidence files as `[name](file:///home/.../evidence.md)`, with paths in the
 * session machine's working tree. Those should open the session file viewer rather than being
 * handed to the platform as an external URL (which cannot reach another machine's filesystem).
 * Only absolute local file URLs are accepted; remote-host file URLs and other schemes fall back
 * to the normal link handling.
 */
export function fileReferenceFromFileUrl(url: string): SessionFileReference | null {
    const match = /^file:\/\/([^/]*)(\/.*)$/i.exec(url.trim());
    if (!match) {
        return null;
    }
    const host = match[1].toLowerCase();
    if (host && host !== 'localhost') {
        return null;
    }
    const raw = match[2];
    const hashAt = raw.indexOf('#');
    const encodedPath = hashAt >= 0 ? raw.slice(0, hashAt) : raw;
    const fragment = hashAt >= 0 ? raw.slice(hashAt) : '';
    let path: string;
    try {
        path = decodeURIComponent(encodedPath);
    } catch {
        return null;
    }
    if (!path.startsWith('/') || path.includes('\0')) {
        return null;
    }
    const lineFragment = /^#L\d{1,8}(?:-L?\d{1,8})?$/.test(fragment) ? fragment : '';
    return parseSessionFileReference(`${path}${lineFragment}`);
}
