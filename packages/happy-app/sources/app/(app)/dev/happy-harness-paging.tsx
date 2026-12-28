import * as React from 'react';
import { View } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';
import { HappyHarnessChatList } from '@/components/happyHarness/HappyHarnessChatList';
import type { AgentApiSessionState } from '@/sync/agentApi/store';
import type { AgentApiSessionController } from '@/sync/agentApi/controller';
import type { Session } from '@/sync/storageTypes';

/**
 * Development fixture for Happy Harness Agent API older-history paging. The transcript starts
 * with a failed older page so the retry footer is visible; pressing it prepends an older run
 * and closes the paging control.
 */
const now = Date.now();
const sessionId = 'happy-harness-paging-fixture';

const mode = {
    providerId: 'happy',
    modelId: 'deepseek-flash',
    effort: 'medium',
    serviceTier: null,
    permissionMode: 'auto' as const,
};

function userContent(text: string) {
    return [{ type: 'text' as const, text }];
}

const olderRun = {
    id: 'turn:older',
    status: 'completed' as const,
    startedAt: now - 60_000,
    endedAt: now - 55_000,
    messages: [
        {
            id: 'older-user',
            role: 'user' as const,
            createdAt: now - 60_000,
            metadata: {},
            content: userContent('Older prompt from history.'),
            status: 'accepted' as const,
            delivery: 'queue' as const,
            mode: null,
            runId: 'turn:older',
        },
        {
            id: 'older-agent',
            role: 'agent' as const,
            createdAt: now - 59_000,
            metadata: {},
            content: [{ type: 'text' as const, text: 'Older answer from history.' }],
            runId: 'turn:older',
        },
    ],
};

const initialRun = {
    id: 'turn:newer',
    status: 'completed' as const,
    startedAt: now - 8_000,
    endedAt: now - 4_000,
    messages: [
        {
            id: 'newer-user',
            role: 'user' as const,
            createdAt: now - 8_000,
            metadata: {},
            content: userContent('Newest prompt.'),
            status: 'accepted' as const,
            delivery: 'queue' as const,
            mode: null,
            runId: 'turn:newer',
        },
        {
            id: 'newer-agent',
            role: 'agent' as const,
            createdAt: now - 7_000,
            metadata: {},
            content: [{ type: 'text' as const, text: 'Newest answer.' }],
            runId: 'turn:newer',
        },
    ],
};

const initialState: AgentApiSessionState = {
    sessionId,
    availability: 'available',
    bootstrap: {
        agent: {
            id: sessionId,
            workspaceId: '/demo',
            status: 'idle',
            title: 'Happy Harness history',
            canSendMessages: true,
            updatedAt: now - 4_000,
        },
        mode,
        draft: null,
        pending: [],
        subagents: [],
        context: null,
        slashCommands: [],
    },
    pending: [],
    runs: [initialRun],
    questions: {},
    loading: false,
    error: null,
    lastCursor: '5',
    lastSyncedAt: now,
    messageEventSeq: {},
    hasMore: true,
    loadingOlder: false,
    olderError: 'Previous page failed',
};

const session: Session = {
    id: sessionId,
    seq: 5,
    createdAt: now - 70_000,
    updatedAt: now,
    active: true,
    activeAt: now,
    metadata: { path: '/demo', host: 'demo', flavor: 'happy-agent' } as Session['metadata'],
    metadataVersion: 0,
    agentState: null,
    agentStateVersion: 0,
    thinking: false,
    thinkingAt: 0,
    presence: 'online',
};

export default React.memo(function HappyHarnessPagingFixture() {
    const { theme } = useUnistyles();
    const [state, setState] = React.useState<AgentApiSessionState>(initialState);
    const timerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
    React.useEffect(() => () => {
        if (timerRef.current !== null) clearTimeout(timerRef.current);
    }, []);
    const controller = React.useMemo<AgentApiSessionController>(() => ({
        loadOlder: async () => {
            if (timerRef.current !== null) return;
            setState((previous) => ({
                ...previous,
                loadingOlder: true,
                olderError: null,
            }));
            await new Promise<void>((resolve) => {
                timerRef.current = setTimeout(() => {
                    timerRef.current = null;
                    resolve();
                }, 300);
            });
            setState((previous) => ({
                ...previous,
                runs: [olderRun, ...previous.runs.filter((run) => run.id !== olderRun.id)],
                loadingOlder: false,
                olderError: null,
                hasMore: false,
            }));
        },
    } as unknown as AgentApiSessionController), []);

    return (
        <View testID="happy-harness-paging-fixture" style={{ flex: 1, backgroundColor: theme.colors.surface }}>
            <HappyHarnessChatList
                session={session}
                state={state}
                agentApiController={controller}
                hideTopSpacer
            />
        </View>
    );
});
