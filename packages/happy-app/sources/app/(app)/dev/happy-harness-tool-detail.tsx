import * as React from 'react';
import { Pressable, Text, View } from 'react-native';
import { useLocalSearchParams, useRouter } from 'expo-router';
import { useUnistyles } from 'react-native-unistyles';
import type { AgentWireReview } from '@slopus/happy-wire';
import { HappyHarnessToolDetail } from '@/components/happyHarness/HappyHarnessToolDetail';
import type { HappyHarnessToolCallMessage } from '@/components/happyHarness/adapter';

/**
 * Development fixture for untyped Happy Harness tool rows/details. Each case builds the same
 * Agent-API-shaped tool call the transcript adapter would produce and renders the dedicated
 * ToolDetail screen with its header card, sections and review.
 */
const now = Date.now();

type FixtureCase = {
    id: string;
    label: string;
    name: string;
    status: 'running' | 'completed' | 'failed';
    input: Record<string, unknown>;
    result?: unknown;
    presentation?: unknown;
    review?: AgentWireReview;
    elevated?: boolean;
};

const cases: FixtureCase[] = [
    {
        id: 'plan',
        label: 'Plan',
        name: 'TodoWrite',
        status: 'completed',
        input: {
            explanation: 'Investigate startup',
            todos: [
                { content: 'Read the cache module', status: 'completed' },
                { content: 'Fix the eviction path', status: 'in_progress' },
                { content: 'Old approach', status: 'cancelled' },
                { content: 'Run the suite', status: 'pending' },
            ],
        },
        result: {},
    },
    {
        id: 'mcp',
        label: 'MCP',
        name: 'mcp__linear__create_issue',
        status: 'completed',
        input: { title: 'Fix cache eviction', team: 'ENG' },
        result: { content: [{ type: 'text', text: 'Created ENG-42' }] },
    },
    {
        id: 'terminal',
        label: 'Bash',
        name: 'Bash',
        status: 'completed',
        input: { command: ['bash', '-lc', 'npm test'], description: 'Run tests' },
        result: { stdout: '2 tests passed', stderr: 'warning: deprecated flag' },
    },
    {
        id: 'edit',
        label: 'Edit',
        name: 'Edit',
        status: 'completed',
        input: {
            file_path: '/demo/src/a.ts',
            old_string: 'const a = 1;',
            new_string: 'const a = 2;',
        },
        result: 'updated',
    },
    {
        id: 'read',
        label: 'Read',
        name: 'Read',
        status: 'completed',
        input: { file_path: '/demo/src/first.ts' },
        result: { content: 'export const demo = 1;\n', total_lines: 1, truncated: false },
    },
    {
        id: 'review',
        label: 'Review',
        name: 'mcp__docs__lookup',
        status: 'failed',
        input: { title: 'Missing file', nested: { retries: 2, mode: 'read' } },
        result: { error: 'No such document' },
        review: {
            outcome: 'denied',
            reason: 'Outside the workspace boundary',
            risk: 'high',
            userAuthorization: 'low',
        },
        elevated: false,
    },
];

const sessionId = 'happy-harness-tool-detail-fixture';

function messageFor(item: FixtureCase): HappyHarnessToolCallMessage {
    return {
        kind: 'tool-call',
        id: `fixture-tool-detail-${item.id}`,
        localId: null,
        createdAt: now - 2_000,
        children: [],
        agentApi: true,
        tool: {
            name: item.name,
            callId: `detail-${item.id}`,
            state: item.status === 'failed' ? 'error' : item.status,
            input: item.input,
            description: null,
            createdAt: now - 2_000,
            startedAt: now - 2_000,
            completedAt: item.status === 'running' ? null : now - 1_000,
            ...(item.result !== undefined ? { result: item.result } : {}),
        },
        ...(item.presentation ? { presentation: item.presentation as HappyHarnessToolCallMessage['presentation'] } : {}),
        ...(item.review ? { review: item.review } : {}),
        ...(item.elevated !== undefined ? { elevated: item.elevated } : {}),
    };
}

export default React.memo(function HappyHarnessToolDetailFixture() {
    const { theme } = useUnistyles();
    const router = useRouter();
    const { case: selected } = useLocalSearchParams<{ case?: string }>();
    const current = cases.find((item) => item.id === selected) ?? cases[0]!;
    return (
        <View testID="happy-harness-tool-detail-fixture" style={{ flex: 1, backgroundColor: theme.colors.surface }}>
            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, paddingHorizontal: 12, paddingVertical: 8 }}>
                {cases.map((item) => (
                    <Pressable
                        key={item.id}
                        testID={`happy-harness-tool-detail-case-${item.id}`}
                        onPress={() => router.push((`/dev/happy-harness-tool-detail?case=${item.id}`) as any)}
                        accessibilityRole="button"
                        accessibilityState={{ selected: item.id === current.id }}
                        style={{
                            paddingHorizontal: 10,
                            paddingVertical: 6,
                            borderRadius: 8,
                            backgroundColor: item.id === current.id ? theme.colors.button.primary.background : theme.colors.surfaceHigh,
                        }}
                    >
                        <Text style={{
                            color: item.id === current.id ? theme.colors.button.primary.tint : theme.colors.text,
                            fontSize: 12,
                        }}>
                            {item.label}
                        </Text>
                    </Pressable>
                ))}
            </View>
            <HappyHarnessToolDetail
                key={current.id}
                message={messageFor(current)}
                sessionId={sessionId}
            />
        </View>
    );
});
