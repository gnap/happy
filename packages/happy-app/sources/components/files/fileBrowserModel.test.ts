import { describe, expect, it } from 'vitest';
import {
    browserChangeStats,
    browserFiles,
    browserFlatRows,
    browserTreeRows,
    changedFiles,
    filterBrowserFiles,
} from './fileBrowserModel';
import type { FileItem } from '@/sync/suggestionFile';
import type { GitStatusFiles } from '@/sync/gitStatusFiles';

const item = (fullPath: string, fileType: 'file' | 'folder' = 'file'): FileItem => {
    const parts = fullPath.replace(/\/$/, '').split('/');
    const name = parts[parts.length - 1] ?? fullPath;
    return {
        fileName: fileType === 'folder' ? `${name}/` : name,
        filePath: parts.slice(0, -1).join('/') + (parts.length > 1 ? '/' : ''),
        fullPath: fileType === 'folder' ? fullPath.replace(/\/?$/, '/') : fullPath,
        fileType,
    };
};

const changes: GitStatusFiles = {
    branch: 'main',
    totalStaged: 0,
    totalUnstaged: 2,
    stagedFiles: [],
    unstagedFiles: [
        {
            fileName: 'app.tsx', filePath: 'src/', fullPath: 'src/app.tsx',
            status: 'modified', isStaged: false, linesAdded: 3, linesRemoved: 1,
        },
        {
            fileName: 'deep.ts', filePath: 'src/nested/', fullPath: 'src/nested/deep.ts',
            status: 'untracked', isStaged: false, linesAdded: 12, linesRemoved: 0,
        },
    ],
};

describe('browserFiles', () => {
    it('joins git state to the flat index and keeps the path tree', () => {
        const files = browserFiles([
            item('src/', 'folder'),
            item('src/app.tsx'),
            item('src/nested/', 'folder'),
            item('src/nested/deep.ts'),
            item('README.md'),
        ], changes);
        expect(files.map((file) => file.path)).toEqual(['src/app.tsx', 'src/nested/deep.ts', 'README.md']);
        expect(files[0]).toMatchObject({ name: 'app.tsx', directory: 'src', status: 'modified', added: 3, removed: 1 });
    });
});

describe('changedFiles', () => {
    it('lists only files git reports, sorted by path', () => {
        expect(changedFiles(changes).map((file) => file.path)).toEqual(['src/app.tsx', 'src/nested/deep.ts']);
        expect(browserChangeStats(changedFiles(changes))).toEqual({ added: 15, removed: 1 });
    });
});

describe('browserTreeRows', () => {
    const files = browserFiles([
        item('src/app.tsx'),
        item('src/nested/deep.ts'),
        item('README.md'),
    ], changes);

    it('opens root directories and hides the depth until it is asked for', () => {
        const rows = browserTreeRows(files, new Set(['src']));
        expect(rows.map((row) => [row.kind, row.id, row.depth])).toEqual([
            ['folder', 'src', 0],
            ['folder', 'src/nested', 1],
            ['file', 'src/app.tsx', 1],
            ['file', 'README.md', 0],
        ]);
        expect(rows.filter((row) => row.kind === 'folder').map((row) => row.kind === 'folder' ? row.changed : 0))
            .toEqual([2, 1]);
    });

    it('nests a directory when it is open, at one more level of depth', () => {
        const rows = browserTreeRows(files, new Set(['src', 'src/nested']));
        expect(rows.map((row) => [row.kind, row.id, row.depth])).toEqual([
            ['folder', 'src', 0],
            ['folder', 'src/nested', 1],
            ['file', 'src/nested/deep.ts', 2],
            ['file', 'src/app.tsx', 1],
            ['file', 'README.md', 0],
        ]);
    });
});

describe('browserFlatRows', () => {
    it('names the directory beside the file', () => {
        const rows = browserFlatRows(changedFiles(changes));
        expect(rows[0]).toMatchObject({ kind: 'file', id: 'src/app.tsx', directory: 'src', status: 'modified' });
    });
});

describe('filterBrowserFiles', () => {
    it('matches the name or the path, case-insensitively', () => {
        const files = changedFiles(changes);
        expect(filterBrowserFiles(files, 'APP').map((file) => file.path)).toEqual(['src/app.tsx']);
        expect(filterBrowserFiles(files, 'nested').map((file) => file.path)).toEqual(['src/nested/deep.ts']);
    });
});
