import * as React from 'react';
import { View } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';
import { HappyHarnessChatList } from '@/components/happyHarness/HappyHarnessChatList';
import { HappyHarnessSubagentComposer } from '@/components/happyHarness/HappyHarnessSubagentComposer';
import type { AgentApiSessionState } from '@/sync/agentApi/store';
import type { Session } from '@/sync/storageTypes';
import type { AgentWireMessage } from '@slopus/happy-wire';

const now = Date.now();
const mode = {
    providerId: 'happy',
    modelId: 'deepseek-flash',
    effort: 'medium',
    serviceTier: null,
    permissionMode: 'auto' as const,
};

const session = {
    id: 'happy-harness-subagent-fixture',
    seq: 2,
    createdAt: now - 10_000,
    updatedAt: now - 1_000,
    active: true,
    activeAt: now - 1_000,
    thinking: true,
    thinkingAt: now - 2_000,
    metadata: { flavor: 'happy-agent', path: '/demo' },
} as unknown as Session;

const baseState: AgentApiSessionState = {
    sessionId: 'happy-harness-subagent-fixture',
    availability: 'available',
    bootstrap: {
        agent: {
            id: 'child-1',
            workspaceId: '/demo',
            parentAgentId: 'happy-harness-subagent-fixture',
            title: 'Explore the cache module',
            status: 'working',
            canSendMessages: true,
            updatedAt: now - 500,
        },
        mode,
        draft: null,
        pending: [],
        subagents: [],
        context: null,
        slashCommands: [],
        cursor: '4',
    },
    runs: [{
        id: 'turn:child-1:t1',
        status: 'running',
        startedAt: now - 2_000,
        messages: [{
            id: 'turn:child-1:assistant',
            role: 'agent',
            createdAt: now - 2_000,
            metadata: {},
            content: [{ type: 'text', text: 'Reading the cache module and tracing its callers.' }],
            runId: 'turn:child-1:t1',
        }],
    }],
    pending: [{
        id: 'child-steer-1',
        role: 'user',
        createdAt: now - 1_000,
        metadata: {},
        content: [{ type: 'text', text: 'Also check the eviction path before you answer.' }],
        status: 'pending',
        delivery: 'steer',
        mode,
        runId: null,
    }],
    questions: {},
    loading: false,
    error: null,
    lastCursor: '4',
    lastSyncedAt: now,
    messageEventSeq: {},
    hasMore: false,
    loadingOlder: false,
    olderError: null,
};

export default React.memo(function HappyHarnessSubagentFixture() {
    const { theme } = useUnistyles();
    const [draft, setDraft] = React.useState('');
    const [localPending, setLocalPending] = React.useState<AgentWireMessage[]>([]);
    const [working, setWorking] = React.useState(true);
    const state = React.useMemo<AgentApiSessionState>(() => ({
        ...baseState,
        bootstrap: baseState.bootstrap
            ? { ...baseState.bootstrap, agent: { ...baseState.bootstrap.agent, status: working ? 'working' : 'idle' } }
            : null,
        runs: working ? baseState.runs : baseState.runs.map((run) => ({ ...run, status: 'completed', endedAt: now })),
        pending: [...(baseState.pending ?? []), ...localPending],
    }), [localPending, working]);
    const send = React.useCallback(() => {
        const text = draft.trim();
        if (!text) return;
        setLocalPending((previous) => [...previous, {
            id: `local-steer-${previous.length + 1}`,
            role: 'user',
            createdAt: Date.now(),
            metadata: {},
            content: [{ type: 'text', text }],
            status: 'pending',
            delivery: 'steer',
            mode,
            runId: null,
        } as AgentWireMessage]);
        setDraft('');
        setWorking(true);
    }, [draft]);
    return (
        <View testID="happy-harness-subagent-fixture" style={{ flex: 1, backgroundColor: theme.colors.surface }}>
            <HappyHarnessChatList session={session} state={state} subagentId="child-1" hideTopSpacer />
            <HappyHarnessSubagentComposer
                value={draft}
                onChangeText={setDraft}
                onSend={send}
                onAbort={() => setWorking(false)}
                working={working}
            />
        </View>
    );
});
