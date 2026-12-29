import { useEffect } from 'react';
import { sessionMessagesLive } from '@/sync/storage';
import { Message } from '@/sync/typesMessage';
import { createReducer } from '@/sync/reducer/reducer';

const DEMO_SESSION_ID = 'demo-messages-session';

export function useDemoMessages(messages: Message[], sessionId: string = DEMO_SESSION_ID) {
    useEffect(() => {
        // Create messages map
        const messagesMap: Record<string, Message> = {};
        messages.forEach(msg => {
            messagesMap[msg.id] = msg;
        });

        // Sort messages by createdAt
        const sortedMessages = [...messages].sort((a, b) => b.createdAt - a.createdAt);

        // Write the demo messages to the fixture session
        sessionMessagesLive.set(sessionId, {
            messages: sortedMessages,
            messagesMap: messagesMap,
            reducerState: createReducer(),
            isLoaded: true,
            oldestSeq: 0,
            newestSeq: 0,
            cachedBitmap: 0,
            hasOlderMessages: false,
            isLoadingOlder: false,
            isFetching: false,
        });

        // Cleanup function to remove the demo session
        return () => {
            sessionMessagesLive.delete(sessionId);
        };
    }, [messages, sessionId]);

    return sessionId;
}