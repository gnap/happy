import * as React from 'react';
import { View } from 'react-native';
import { Stack, useLocalSearchParams } from 'expo-router';
import { ToolFullView } from '@/components/tools/ToolFullView';
import type { ToolCall } from '@/sync/typesMessage';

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
    const { kind = 'read' } = useLocalSearchParams<{ kind?: string }>();
    const tool = fixtures[typeof kind === 'string' ? kind : 'read'] ?? fixtures.read!;
    return (
        <>
            <Stack.Screen options={{ headerTitle: `Tool Detail: ${String(kind)}` }} />
            <View testID={`tool-detail-fixture-${String(kind)}`} style={{ flex: 1 }}>
                <ToolFullView tool={tool} messages={[]} />
            </View>
        </>
    );
});
