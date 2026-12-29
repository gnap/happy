import { Metadata } from '@/sync/storageTypes';

/**
 * Resolves a path relative to the root path from metadata.
 * ALL paths are treated as relative to the metadata root, regardless of their format.
 * If metadata is not provided, returns the original path.
 * 
 * @param path - The path to resolve (always treated as relative to the metadata root)
 * @param metadata - Optional metadata containing the root path
 * @returns The resolved absolute path
 */
export function resolvePath(path: string, metadata: Metadata | null): string {
    if (!metadata) {
        return path;
    }
    if (path.toLowerCase().startsWith(metadata.path.toLowerCase())) {
        // Check that the path is actually within the metadata path by ensuring
        // there's either an exact match or a path separator after the metadata path
        const remainder = path.slice(metadata.path.length);
        if (remainder === '' || remainder.startsWith('/')) {
            let out = remainder;
            if (out.startsWith('/')) {
                out = out.slice(1);
            }
            if (out === '') {
                return '<root>';
            }
            return out;
        }
    }
    return path;
}

function stripTrailingSeparator(path: string): string {
    return path.endsWith('/') || path.endsWith('\\') ? path.slice(0, -1) : path;
}

function separatorFor(homeDir: string): '/' | '\\' {
    return homeDir.lastIndexOf('\\') > homeDir.lastIndexOf('/') ? '\\' : '/';
}

/**
 * Resolves paths starting with ~ or $HOME to absolute paths using the provided home directory.
 * Non-home paths are returned unchanged.
 *
 * @param path - The path to resolve (may start with ~, $HOME or ${HOME})
 * @param homeDir - The user's home directory (e.g., '/Users/steve' or 'C:\Users\steve')
 * @returns The resolved absolute path
 */
export function resolveAbsolutePath(path: string, homeDir?: string): string {
    if (!path || !homeDir) {
        return path;
    }

    // The shell's home forms name the same directory as ~; expand them the same way so a path
    // typed as $HOME/project and one typed as ~/project cannot reach a daemon differently.
    let expanded = path;
    if (path === '$HOME' || path === '${HOME}') {
        return stripTrailingSeparator(homeDir);
    }
    if (/^\$HOME[\\/]/.test(path)) {
        expanded = '~' + path.slice(5);
    } else if (/^\$\{HOME\}[\\/]/.test(path)) {
        expanded = '~' + path.slice(7);
    }

    // Return original path if it isn't a supported tilde form
    if (!expanded.startsWith('~')) {
        return path;
    }

    // Handle exact ~ (home directory)
    if (expanded === '~') {
        return stripTrailingSeparator(homeDir);
    }

    // Handle ~/ and ~/path (home directory with subdirectory)
    if (expanded.startsWith('~/') || expanded.startsWith('~\\')) {
        const relativePart = expanded.slice(2); // Remove the leading ~ and separator
        return stripTrailingSeparator(homeDir) + separatorFor(homeDir) + relativePart;
    }

    // Handle ~username paths (not supported, return original)
    return path;
}

/**
 * The single workspace path sent to a daemon or stored as a recent-directory entry.
 *
 * Expands ~ / $HOME against the machine's home, then drops trailing separators so two spellings
 * of the same directory compare equal and the CLI never receives a literal `~` component. The
 * display side keeps the inverse (home prefix -> ~) in formatPathRelativeToHome.
 */
export function normalizeWorkspacePath(path: string, homeDir?: string): string {
    const trimmed = path.trim();
    if (!trimmed) {
        return '';
    }
    const expanded = resolveAbsolutePath(trimmed, homeDir);
    if (expanded.length > 1 && !/^[A-Za-z]:[\\/]$/.test(expanded)) {
        return expanded.replace(/[\\/]+$/, '');
    }
    return expanded;
}

/**
 * Formats a path relative to home directory if possible. If the path starts with the home
 * directory at a separator boundary, replaces it with ~. Otherwise returns the full path.
 */
export function formatPathRelativeToHome(path: string, homeDir?: string): string {
    if (!homeDir) return path;

    // Normalize trailing separators on both sides so ~ and /Users/steve name the same directory,
    // and require a separator boundary so /Users/steve2 is not shown as ~/2.
    const normalizedHome = homeDir.replace(/[\\/]+$/, '');
    const normalizedPath = path.replace(/[\\/]+$/, '');
    if (normalizedPath === normalizedHome) {
        return '~';
    }
    if (normalizedPath.startsWith(`${normalizedHome}/`) || normalizedPath.startsWith(`${normalizedHome}\\`)) {
        return '~' + normalizedPath.slice(normalizedHome.length);
    }

    return path;
}
