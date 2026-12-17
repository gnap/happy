import * as React from 'react';
import { View } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';
import { ChatHeaderView } from '@/components/ChatHeaderView';
import { SessionRowStatusIndicators } from '@/components/SessionRowStatusIndicators';
import type { Session } from '@/sync/storageTypes';

/**
 * Fixture for the session-list and chat-header status marks.
 *
 * It exercises the two edge states that are hard to reproduce on a seeded server session:
 * a foreground turn with background work (the title keeps its live sheen, no background glyph),
 * a session with only background work (the row shows the activity glyph), and a goal that must
 * not draw in the session list.
 */
function fakeSession(id: string, overrides: Partial<Session> = {}): Session {
    const now = Date.now();
    return {
        id,
        seq: 1,
        createdAt: now - 60_000,
        updatedAt: now,
        active: true,
        activeAt: now,
        metadata: {
            path: '/tmp/status-fixture',
            host: 'fixture',
            version: '0.0.0',
            os: 'web',
            machineId: '00000000-0000-4000-8000-000000000000',
            flavor: 'claude',
        } as Session['metadata'],
        metadataVersion: 0,
        agentState: null,
        agentStateVersion: 0,
        thinking: false,
        thinkingAt: 0,
        presence: 'online',
        ...overrides,
    };
}

export default function SessionStatusDemo() {
    const { theme } = useUnistyles();
    const now = Date.now();
    const backgroundTasks = [{
        id: 'fixture-monitor',
        type: 'monitor',
        status: 'running',
        description: 'Watch the board run',
        startedAt: now - 30_000,
        deadlineAt: now + 300_000,
    }];
    const working = fakeSession('fixture-working', {
        thinking: true,
        thinkingAt: now,
        agentState: { backgroundTasks } as Session['agentState'],
    });
    const backgroundOnly = fakeSession('fixture-background', {
        agentState: { backgroundTasks } as Session['agentState'],
    });
    const goalSession = fakeSession('fixture-goal', {
        agentState: {
            activeGoal: { condition: 'Ship the fixture', status: 'pending', updatedAt: now },
        } as Session['agentState'],
    });

    return (
        <View style={{ flex: 1, backgroundColor: theme.colors.surface }}>
            <ChatHeaderView
                title="Working chat"
                isLive
                working
                channel={{ kind: 'server', pinned: false, link: 'connected' }}
            />
            <ChatHeaderView
                title="Resting chat"
                isLive
                working={false}
                channel={{ kind: 'server', pinned: false, link: 'connected' }}
            />
            <View testID="status-fixture-rows" style={{ padding: 16, gap: 16 }}>
                <View testID="status-fixture-background">
                    <SessionRowStatusIndicators session={backgroundOnly} state="background" />
                </View>
                <View testID="status-fixture-working">
                    <SessionRowStatusIndicators session={working} state="thinking" />
                </View>
                <View testID="status-fixture-goal">
                    <SessionRowStatusIndicators session={goalSession} state="waiting" />
                </View>
            </View>
        </View>
    );
}
