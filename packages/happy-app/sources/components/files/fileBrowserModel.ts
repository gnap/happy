import type { FileItem } from '@/sync/suggestionFile';
import type { GitFileStatus, GitStatusFiles } from '@/sync/gitStatusFiles';

/**
 * The Desktop file browser's data model, narrowed to the facts our machine serves.
 *
 * A checkout listing is a tree: directories are what give a path its depth, and a flat run of
 * paths loses the one relationship a reader is looking for. The index arrives flat, so the tree
 * is built here once and the visible rows are flattened again for the list that draws them.
 */

export type FileBrowserScope = 'all' | 'changed';
export type FileBrowserLayout = 'flat' | 'tree';

export type BrowserFile = {
    /** Project-relative path. Directories use the path without a trailing slash. */
    path: string;
    name: string;
    /** The containing directory, empty at the root; shown in a flat listing. */
    directory: string;
    status?: GitFileStatus['status'];
    added?: number;
    removed?: number;
};

export type BrowserRow =
    | { kind: 'folder'; id: string; name: string; depth: number; expanded: boolean; changed: number }
    | {
        kind: 'file';
        id: string;
        name: string;
        depth: number;
        directory: string;
        status?: GitFileStatus['status'];
        added?: number;
        removed?: number;
    };

/** The files of the machine's index, each joined to its git state when it has one. */
export function browserFiles(
    items: readonly FileItem[],
    changes: GitStatusFiles | null,
): BrowserFile[] {
    const byPath = new Map<string, GitFileStatus>();
    for (const file of [...(changes?.stagedFiles ?? []), ...(changes?.unstagedFiles ?? [])]) {
        byPath.set(file.fullPath, file);
    }
    const seen = new Set<string>();
    const files: BrowserFile[] = [];
    for (const item of items) {
        if (item.fileType !== 'file') continue;
        const path = item.fullPath.replace(/^\.?\//, '');
        if (path.length === 0 || seen.has(path)) continue;
        seen.add(path);
        const slash = path.lastIndexOf('/');
        const change = byPath.get(path);
        files.push({
            path,
            name: slash === -1 ? path : path.slice(slash + 1),
            directory: slash === -1 ? '' : path.slice(0, slash),
            ...(change ? { status: change.status } : {}),
            ...(change && change.linesAdded > 0 ? { added: change.linesAdded } : {}),
            ...(change && change.linesRemoved > 0 ? { removed: change.linesRemoved } : {}),
        });
    }
    return files;
}

/** Only the files git reports, in the same shape. */
export function changedFiles(changes: GitStatusFiles | null): BrowserFile[] {
    const seen = new Set<string>();
    const files: BrowserFile[] = [];
    for (const file of [...(changes?.stagedFiles ?? []), ...(changes?.unstagedFiles ?? [])]) {
        if (seen.has(file.fullPath)) continue;
        seen.add(file.fullPath);
        const slash = file.fullPath.lastIndexOf('/');
        files.push({
            path: file.fullPath,
            name: slash === -1 ? file.fullPath : file.fullPath.slice(slash + 1),
            directory: slash === -1 ? '' : file.fullPath.slice(0, slash),
            status: file.status,
            ...(file.linesAdded > 0 ? { added: file.linesAdded } : {}),
            ...(file.linesRemoved > 0 ? { removed: file.linesRemoved } : {}),
        });
    }
    return files.sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * The rows a tree draws, in drawing order.
 *
 * Directories come before files at every level. A closed directory contributes one row and hides
 * its children; the default expansion is the caller's, so a listing can land one level open.
 */
export function browserTreeRows(
    files: readonly BrowserFile[],
    expanded: ReadonlySet<string>,
): BrowserRow[] {
    interface Dir {
        name: string;
        path: string;
        children: Map<string, Dir>;
        files: BrowserFile[];
    }
    const makeDir = (name: string, path: string): Dir => ({
        name,
        path,
        children: new Map(),
        files: [],
    });
    const root = makeDir('', '');
    for (const file of files) {
        const parts = file.path.split('/').filter(Boolean);
        const name = parts.pop();
        if (name === undefined) continue;
        let dir = root;
        let path = '';
        for (const part of parts) {
            path = path === '' ? part : `${path}/${part}`;
            let child = dir.children.get(path);
            if (!child) {
                child = makeDir(part, path);
                dir.children.set(path, child);
            }
            dir = child;
        }
        dir.files.push(file);
    }

    /** A folder's count is every changed file below it, counted once. */
    const countChanged = (dir: Dir): number =>
        dir.files.reduce((total, file) => total + (file.status ? 1 : 0), 0)
        + [...dir.children.values()].reduce((total, child) => total + countChanged(child), 0);

    const rows: BrowserRow[] = [];
    const emit = (dir: Dir, depth: number) => {
        const dirs = [...dir.children.values()].sort((a, b) => a.name.localeCompare(b.name));
        for (const child of dirs) {
            const open = expanded.has(child.path);
            rows.push({
                kind: 'folder',
                id: child.path,
                name: child.name,
                depth,
                expanded: open,
                changed: countChanged(child),
            });
            if (open) emit(child, depth + 1);
        }
        const files = [...dir.files].sort((a, b) => a.name.localeCompare(b.name));
        for (const file of files) {
            rows.push({
                kind: 'file',
                id: file.path,
                name: file.name,
                depth,
                directory: file.directory,
                ...(file.status ? { status: file.status } : {}),
                ...(file.added ? { added: file.added } : {}),
                ...(file.removed ? { removed: file.removed } : {}),
            });
        }
    };
    emit(root, 0);
    return rows;
}

/** The same files as one row each, with the containing directory beside the name. */
export function browserFlatRows(files: readonly BrowserFile[]): BrowserRow[] {
    return [...files]
        .sort((a, b) => a.path.localeCompare(b.path))
        .map((file) => ({
            kind: 'file' as const,
            id: file.path,
            name: file.name,
            depth: 0,
            directory: file.directory,
            ...(file.status ? { status: file.status } : {}),
            ...(file.added ? { added: file.added } : {}),
            ...(file.removed ? { removed: file.removed } : {}),
        }));
}

/** A case-insensitive match over the name or the directory that holds it. */
export function filterBrowserFiles(files: readonly BrowserFile[], query: string): BrowserFile[] {
    const needle = query.trim().toLowerCase();
    if (needle.length === 0) return [...files];
    return files.filter((file) =>
        file.name.toLowerCase().includes(needle)
        || file.path.toLowerCase().includes(needle));
}

/** The totals a Changes scope states above its rows. */
export function browserChangeStats(files: readonly BrowserFile[]): { added: number; removed: number } {
    let added = 0;
    let removed = 0;
    for (const file of files) {
        added += file.added ?? 0;
        removed += file.removed ?? 0;
    }
    return { added, removed };
}
