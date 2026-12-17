import * as React from 'react';
import { View } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';
import { Text } from '@/components/StyledText';
import { SessionActivityRail } from '@/components/SessionActivityRail';

/**
 * A fixed, populated activity rail.
 *
 * The real rail is normally empty or changes as work starts; this page keeps one of each section
 * on screen so the ordering, type scale and card spacing can be inspected without a model or a
 * running task. It is a development page, not a product surface.
 */
export default function ActivityRailDemo() {
    const { theme } = useUnistyles();
    const now = Date.now();

    const tasks = [
        {
            id: 'demo-shell',
            type: 'shell',
            status: 'running',
            description: 'Bake the vendor kernels',
            command: './v79vend.sh --bake',
            startedAt: now - 120_000,
            deadlineAt: now + 300_000,
        },
        {
            id: 'demo-monitor',
            type: 'monitor',
            status: 'running',
            description: 'Watch the CI build',
            server: 'github',
            tool: 'ci',
            startedAt: now - 60_000,
        },
        {
            id: 'demo-wakeup',
            type: 'wakeup',
            status: 'running',
            description: 'Nightly benchmark check',
            startedAt: now - 10_000,
        },
    ];

    const subagents = [
        {
            id: 'demo-agent-1',
            status: 'running' as const,
            description: 'Audit the V79 profile',
            agentType: 'Explore',
            startedAt: now - 90_000,
            updatedAt: now - 1_000,
        },
        {
            id: 'demo-agent-2',
            status: 'running' as const,
            description: 'Check the attention fallback',
            agentType: 'general-purpose',
            startedAt: now - 45_000,
            updatedAt: now - 1_000,
        },
        {
            id: 'demo-agent-paused',
            status: 'paused' as const,
            description: 'Hold the benchmark sweep',
            agentType: 'Explore',
            startedAt: now - 120_000,
            updatedAt: now - 30_000,
        },
        {
            id: 'demo-agent-done',
            status: 'completed' as const,
            description: 'Summarize the old results',
            agentType: 'Explore',
            startedAt: now - 600_000,
            updatedAt: now - 300_000,
            model: 'claude-sonnet-4-5',
        },
    ];

    const goal = {
        condition: 'Ship a vendor-only V79 graph that runs at 16K and 32K',
        status: 'pending' as const,
        reason: 'Waiting on the final profile pass',
        iterations: 2,
    };

    const crons = {
        nightly: {
            schedule: '0 2 * * *',
            recurring: true,
            nextFireAt: now + 6 * 60 * 60 * 1000,
            prompt: 'Run the nightly benchmark',
        },
    };

    const changes = {
        branch: 'worktree/v79-graph',
        isDirty: true,
        modifiedCount: 4,
        untrackedCount: 2,
        stagedCount: 1,
        lastUpdatedAt: now,
        stagedLinesAdded: 12,
        stagedLinesRemoved: 2,
        unstagedLinesAdded: 30,
        unstagedLinesRemoved: 5,
        linesAdded: 42,
        linesRemoved: 7,
        linesChanged: 49,
    };

    return (
        <View style={{ flex: 1, flexDirection: 'row', backgroundColor: theme.colors.surface }}>
            <View style={{ flex: 1, padding: 24 }}>
                <Text style={{ color: theme.colors.text, fontSize: 20, fontWeight: '600' }}>
                    Activity rail fixture
                </Text>
                <Text style={{ color: theme.colors.textSecondary, marginTop: 8, fontSize: 14, lineHeight: 20 }}>
                    Populated working tree, goal, scheduled work, background tasks and sub-agents.
                </Text>
                <Text style={{ color: theme.colors.textSecondary, marginTop: 24, fontSize: 13 }}>
                    Changes first, then the goal, scheduled work, agents and background tasks. Long-press
                    the composer badges on a phone to open the same rail as a drawer.
                </Text>
            </View>
            <SessionActivityRail
                tasks={tasks}
                subagents={subagents}
                goal={goal}
                crons={crons}
                changes={changes}
                onOpenChanges={() => undefined}
            />
        </View>
    );
}
