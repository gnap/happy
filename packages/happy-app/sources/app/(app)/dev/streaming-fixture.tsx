import * as React from 'react';
import { View } from 'react-native';
import { useLocalSearchParams } from 'expo-router';
import { useUnistyles } from 'react-native-unistyles';
import { ChatList } from '@/components/ChatList';
import { sessionMessagesLive } from '@/sync/storage';
import { createReducer, reducer } from '@/sync/reducer/reducer';
import type { Session } from '@/sync/storageTypes';
import type { Message } from '@/sync/typesMessage';
import type { NormalizedMessage } from '@/sync/typesRaw';

const SESSION_ID = 'demo-streaming-session';
const STREAM_ID = 'demo-stream-1';

/**
 * A development page that feeds reducer-normalized streamed chunks into a real
 * transcript at a readable pace: one growing bubble, and a reset mode where a
 * provider retry replaces tentative text.
 */
export default React.memo(function StreamingFixture() {
    const { theme } = useUnistyles();
    const { mode } = useLocalSearchParams<{ mode?: string }>();
    const session = React.useMemo<Session>(() => {
        const now = Date.now();
        return {
            id: SESSION_ID,
            seq: 1,
            createdAt: now - 10_000,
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
    }, []);

    React.useEffect(() => {
        const state = createReducer();
        const messagesMap: Record<string, Message> = {};
        let sequence = 0;
        let createdAt = Date.now() - 75_000;
        const apply = (message: NormalizedMessage) => {
            const result = reducer(state, [message]);
            for (const changed of result.messages) {
                messagesMap[changed.id] = changed;
            }
            sessionMessagesLive.set(SESSION_ID, {
                messages: Object.values(messagesMap).sort((a, b) => b.createdAt - a.createdAt),
                messagesMap,
                reducerState: state,
                isLoaded: true,
                oldestSeq: 0,
                newestSeq: 0,
                cachedBitmap: 0,
                hasOlderMessages: false,
                isLoadingOlder: false,
                isFetching: false,
            });
        };
        const chunk = (text: string, reset = false) => {
            sequence += 1;
            createdAt += 1;
            apply({
                id: `stream-env-${sequence}`,
                localId: null,
                createdAt,
                role: 'agent',
                isSidechain: false,
                stream: STREAM_ID,
                ...(reset ? { reset: true } : {}),
                content: [{ type: 'text', text, uuid: `stream-uuid-${sequence}`, parentUUID: null }],
            });
        };
        apply({
            id: 'stream-user',
            localId: null,
            createdAt: createdAt - 1_000,
            role: 'user',
            isSidechain: false,
            content: { type: 'text', text: 'Stream an answer.' },
        });
        const timers: ReturnType<typeof setTimeout>[] = [];
        const at = (ms: number, run: () => void) => {
            timers.push(setTimeout(run, ms));
        };
        if (mode === 'reset') {
            at(100, () => chunk('Broken'));
            at(400, () => chunk('', true));
            at(700, () => chunk('Fixed'));
            at(1_000, () => chunk(' answer.'));
        } else {
            at(100, () => chunk('Streaming '));
            at(400, () => chunk('text '));
            at(700, () => chunk('into '));
            at(1_000, () => chunk('one '));
            at(1_300, () => chunk('bubble.'));
        }
        return () => {
            timers.forEach(clearTimeout);
            sessionMessagesLive.delete(SESSION_ID);
        };
    }, [mode]);

    return (
        <View style={{ flex: 1, backgroundColor: theme.colors.surface }}>
            <ChatList session={session} />
        </View>
    );
});
