import * as React from 'react';
import { View } from 'react-native';
import { Stack, useLocalSearchParams } from 'expo-router';
import { ToolFullView } from '@/components/tools/ToolFullView';
import { ToolHeader } from '@/components/tools/ToolHeader';
import type { ToolCall } from '@/sync/typesMessage';
import type { Metadata } from '@/sync/storageTypes';

const now = Date.now();

const fixtures: Record<string, ToolCall> = {
    read: {
        name: 'Read',
        callId: 'fixture-read-1',
        state: 'completed',
        input: { file_path: '/demo/Cache.swift', offset: 100, limit: 3 },
        createdAt: now - 3_000,
        startedAt: now - 2_900,
        completedAt: now - 2_000,
        description: null,
        result: {
            path: 'Cache.swift',
            content: 'let cache = Cache()\nreturn cache.load()\ncache.invalidate()',
            start_line: 100,
            returned_lines: 3,
            total_lines: 240,
            truncated: true,
        },
    },
    glob: {
        name: 'Glob',
        callId: 'fixture-glob-1',
        state: 'completed',
        input: { pattern: 'src/**/*.ts', path: '/demo' },
        createdAt: now - 3_000,
        startedAt: now - 2_900,
        completedAt: now - 2_000,
        description: null,
        result: {
            text: '/demo/src/a.ts\n/demo/src/b.ts',
            numFiles: 2,
            files: ['/demo/src/a.ts', '/demo/src/b.ts'],
            truncated: false,
        },
    },
    'read-absolute': {
        name: 'Read',
        callId: 'fixture-read-absolute-1',
        state: 'completed',
        input: { file_path: '/demo/Cache.swift', offset: 1, limit: 2 },
        createdAt: now - 3_000,
        startedAt: now - 2_900,
        completedAt: now - 2_000,
        description: null,
        result: {
            path: '/demo/Cache.swift',
            content: 'let cache = Cache()\nreturn cache.load()',
            start_line: 1,
            returned_lines: 2,
            total_lines: 2,
            truncated: false,
        },
    },
    'read-file': {
        name: 'read_file',
        callId: 'fixture-read-file-1',
        state: 'completed',
        input: { path: '/demo/Cache.swift', offset: 12, limit: 2 },
        createdAt: now - 3_000,
        startedAt: now - 2_900,
        completedAt: now - 2_000,
        description: null,
        result: {
            path: 'Cache.swift',
            content: 'let cache = Cache()\nreturn cache.load()',
            total_lines: 50,
            truncated: true,
        },
    },
    'write-file': {
        name: 'write_file',
        callId: 'fixture-write-file-1',
        state: 'completed',
        input: { path: '/demo/New.swift', content: 'let cache = Cache()\n' },
        createdAt: now - 3_000,
        startedAt: now - 2_900,
        completedAt: now - 2_000,
        description: null,
        result: { path: 'New.swift', bytes: 18, created: true },
    },
    'edit-file': {
        name: 'edit_file',
        callId: 'fixture-edit-file-1',
        state: 'completed',
        input: { path: '/demo/Cache.swift', old_string: 'return nil', new_string: 'return cached', replace_all: false },
        createdAt: now - 3_000,
        startedAt: now - 2_900,
        completedAt: now - 2_000,
        description: null,
        result: { path: 'Cache.swift', replacements: 1 },
    },
    'apply-patch': {
        name: 'apply_patch',
        callId: 'fixture-apply-patch-1',
        state: 'completed',
        input: {
            patch: [
                '*** Begin Patch',
                '*** Update File: src/a.ts',
                '@@',
                '-old',
                '+new',
                '*** Add File: src/b.ts',
                '+one',
                '+two',
                '*** End Patch',
            ].join('\n'),
        },
        createdAt: now - 3_000,
        startedAt: now - 2_900,
        completedAt: now - 2_000,
        description: null,
        result: {
            files: [
                { path: 'src/a.ts', action: 'update' },
                { path: 'src/b.ts', action: 'add' },
            ],
        },
    },
    'view-image': {
        name: 'view_image',
        callId: 'fixture-view-image-1',
        state: 'completed',
        input: { path: '/demo/pixel.png', detail: 'high' },
        createdAt: now - 3_000,
        startedAt: now - 2_900,
        completedAt: now - 2_000,
        description: null,
        result: {
            path: 'pixel.png',
            mime_type: 'image/png',
            bytes: 448,
            data: 'iVBORw0KGgoAAAANSUhEUgAAABgAAAAYCAIAAABvFaqvAAAAgklEQVR42q3VDQqAIAyG4feU0cm7jkWSiD9z7ksK08mDaE7SW87jEh/SV1ToeX+xyJVuUb5Ei7qhWDTtsEXfFbMY9gYsZoFdCyO2ZWGH/RbLEU4Lz7Q9Fs61XFr4N9i22PrrDIvdozCzCJzPoUUsafQW4UzWWCjptbYQc36x0C+iDN3cudBEn2JJPwAAAABJRU5ErkJggg==' },
    },
    'list-files': {
        name: 'list_files',
        callId: 'fixture-list-files-1',
        state: 'completed',
        input: { path: '/demo', depth: 2 },
        createdAt: now - 3_000,
        startedAt: now - 2_900,
        completedAt: now - 2_000,
        description: null,
        result: { path: '/demo', entries: ['src/a.ts', 'src/b.ts'], truncated: true },
    },
    'search-files': {
        name: 'search_files',
        callId: 'fixture-search-files-1',
        state: 'completed',
        input: { pattern: 'TODO', path: '/demo' },
        createdAt: now - 3_000,
        startedAt: now - 2_900,
        completedAt: now - 2_000,
        description: null,
        result: { pattern: 'TODO', matches: ['src/a.ts:10:TODO first'], truncated: false },
    },
    'read-named': {
        name: 'Read',
        callId: 'fixture-read-named-1',
        state: 'completed',
        input: { file_path: '/demo/Cache.swift' },
        title: 'Read the config',
        createdAt: now - 3_000,
        startedAt: now - 2_900,
        completedAt: now - 2_000,
        description: null,
        result: { path: '/demo/Cache.swift', content: 'let cache = Cache()' },
    },
    bash: {
        name: 'Bash',
        callId: 'fixture-bash-1',
        state: 'completed',
        input: { command: 'ls -la' },
        createdAt: now - 3_000,
        startedAt: now - 2_900,
        completedAt: now - 2_000,
        description: 'List files',
        result: { stdout: 'a.ts', stderr: '' },
    },
    'codex-patch': {
        name: 'CodexPatch',
        callId: 'fixture-codex-patch-1',
        state: 'completed',
        input: {
            changes: {
                '/demo/a.ts': { modify: { old_content: 'old\nkeep', new_content: 'new\nkeep' } },
                '/demo/b.ts': { add: { content: '# B\n' } },
            },
        },
        createdAt: now - 3_000,
        startedAt: now - 2_900,
        completedAt: now - 2_000,
        description: null,
        result: { status: 'completed' },
    },
    'codex-bash': {
        name: 'CodexBash',
        callId: 'fixture-codex-bash-1',
        state: 'completed',
        input: { parsed_cmd: [{ type: 'bash', cmd: 'make' }], command: ['bash', '-lc', 'make'] },
        createdAt: now - 3_000,
        startedAt: now - 2_900,
        completedAt: now - 2_000,
        description: null,
        result: { output: 'built', stderr: 'warning: x' },
    },
    execute: {
        name: 'execute',
        callId: 'fixture-execute-1',
        state: 'completed',
        input: {
            toolCall: { title: 'rm a [current working directory /w] (Remove it)' },
        },
        createdAt: now - 3_000,
        startedAt: now - 2_900,
        completedAt: now - 2_000,
        description: null,
        result: { output: 'removed', stderr: 'warning: x' },
    },
    mcp: {
        name: 'mcp__linear__create_issue',
        callId: 'fixture-mcp-1',
        state: 'completed',
        input: { team: 'core' },
        createdAt: now - 3_000,
        startedAt: now - 2_900,
        completedAt: now - 2_000,
        description: null,
        result: { id: 'LIN-1' },
    },
    unknown: {
        name: 'read_agent_history',
        callId: 'fixture-unknown-1',
        state: 'completed',
        input: { agent_id: 'sub-1' },
        createdAt: now - 3_000,
        startedAt: now - 2_900,
        completedAt: now - 2_000,
        description: null,
        result: 'history',
    },
    'unknown-titled': {
        name: 'deploy_preview',
        callId: 'fixture-unknown-titled-1',
        state: 'completed',
        input: { env: 'staging' },
        title: 'Deploy preview',
        createdAt: now - 3_000,
        startedAt: now - 2_900,
        completedAt: now - 2_000,
        description: null,
        result: { url: 'https://x' },
    },
    'shell-control': {
        name: 'write_stdin',
        callId: 'fixture-shell-control-1',
        state: 'completed',
        input: { session_id: 7, chars: 'y\n' },
        createdAt: now - 3_000,
        startedAt: now - 2_900,
        completedAt: now - 2_000,
        description: null,
        result: 'ok',
    },
    todo: {
        name: 'TodoWrite',
        callId: 'fixture-todo-1',
        state: 'completed',
        input: {
            todos: [
                { id: '1', content: 'Write tests', status: 'pending' },
                { id: '2', content: 'Fix cache', status: 'in_progress' },
                { id: '3', content: 'Ship it', status: 'pending' },
            ],
        },
        createdAt: now - 3_000,
        startedAt: now - 2_900,
        completedAt: now - 2_000,
        description: null,
        result: {
            newTodos: [
                { id: '1', content: 'Write tests', status: 'completed' },
                { id: '2', content: 'Fix cache', status: 'in_progress' },
                { id: '3', content: 'Ship it', status: 'pending' },
            ],
        },
    },
    plan: {
        name: 'ExitPlanMode',
        callId: 'fixture-plan-1',
        state: 'completed',
        input: {
            plan: '# Migration plan\n\n1. Update the schema\n2. Run the cache checks',
        },
        createdAt: now - 3_000,
        startedAt: now - 2_900,
        completedAt: now - 2_000,
        description: null,
        result: 'Plan approved',
    },
    grep: {
        name: 'Grep',
        callId: 'fixture-grep-1',
        state: 'completed',
        input: { pattern: 'TODO', path: '/demo', glob: '*.ts', output_mode: 'content' },
        createdAt: now - 3_000,
        startedAt: now - 2_900,
        completedAt: now - 2_000,
        description: null,
        result: {
            text: 'src/a.ts:10:TODO first\nsrc/b.ts:4:TODO second',
            matched_files: 2,
            match_count: 2,
            matches: ['src/a.ts:10:TODO first', 'src/b.ts:4:TODO second'],
            truncated: true,
        },
    },
};

export default React.memo(function ToolDetailFixture() {
    const { kind = 'read', root } = useLocalSearchParams<{ kind?: string; root?: string }>();
    const tool = fixtures[typeof kind === 'string' ? kind : 'read'] ?? fixtures.read!;
    const metadata = typeof root === 'string' && root.length > 0
        ? ({ path: root, host: 'demo', flavor: 'claude' } as Metadata)
        : null;
    return (
        <>
            <Stack.Screen options={{ headerTitle: () => <ToolHeader tool={tool} metadata={metadata} /> }} />
            <View testID={`tool-detail-fixture-${String(kind)}`} style={{ flex: 1 }}>
                <ToolFullView tool={tool} metadata={metadata} messages={[]} />
            </View>
        </>
    );
});
