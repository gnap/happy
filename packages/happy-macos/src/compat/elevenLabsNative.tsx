import React from 'react';

export function ElevenLabsProvider({ children }: { children: React.ReactNode }) {
    return React.createElement(React.Fragment, null, children);
}

const conversation = {
    status: 'disconnected',
    isSpeaking: false,
    canSendFeedback: false,
    startSession: async (_options?: unknown) => {
        throw new Error('Voice conversations are not supported in the macOS target yet');
    },
    endSession: async (_reason?: string) => {},
    getId: () => '',
    setMicMuted: (_muted?: boolean) => {},
    sendFeedback: (_liked: boolean) => {},
    sendContextualUpdate: (_text: string) => {},
    sendUserMessage: (_text: string) => {},
    sendUserActivity: () => {},
    sendMultimodalMessage: (_message: unknown) => {},
};

export function useConversation(_callbacks?: unknown) {
    return conversation;
}

export default { ElevenLabsProvider, useConversation };
