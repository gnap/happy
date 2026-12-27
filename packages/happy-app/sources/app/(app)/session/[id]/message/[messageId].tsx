import * as React from 'react';
import { useLocalSearchParams, Stack, useRouter } from "expo-router";
import { Text, View, ActivityIndicator } from "react-native";
import { useMessage, useSession, useSessionMessages } from "@/sync/storage";
import { useHappyHarnessAgentApiState, useHappyHarnessSubagentAgentApiState } from '@/hooks/useHappyHarnessAgentApi';
import { findHappyHarnessMessage, type HappyHarnessToolCallMessage } from '@/components/happyHarness/adapter';
import { HappyHarnessOpaqueBlock, HappyHarnessPresentationDetail, HappyHarnessPresentationHeader, supportsHappyHarnessPresentation } from '@/components/happyHarness/HappyHarnessPresentation';
import { HappyHarnessToolDetail } from '@/components/happyHarness/HappyHarnessToolDetail';
import { HappyHarnessToolHeader } from '@/components/happyHarness/HappyHarnessToolHeader';
import type { Session } from "@/sync/storageTypes";
import { sync } from '@/sync/sync';
import { Deferred } from "@/components/Deferred";
import { CompactionFullView, CompactionStatusIndicator } from '@/components/tools/CompactionFullView';
import { t } from '@/text';
import { ToolFullView } from '@/components/tools/ToolFullView';
import { ToolHeader } from '@/components/tools/ToolHeader';
import { ToolHeaderRight } from '@/components/tools/NewFileBadge';
import { Message } from '@/sync/typesMessage';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Typography } from '@/constants/Typography';

const stylesheet = StyleSheet.create((theme) => ({
    loadingContainer: {
        flex: 1,
        justifyContent: 'center',
        alignItems: 'center',
    },
    fullViewContainer: {
        flex: 1,
        padding: 16,
    },
    messageText: {
        color: theme.colors.text,
        fontSize: 16,
        lineHeight: 24,
        ...Typography.default(),
    },
}));

export default React.memo(() => {
    const { id: sessionId, messageId, subagent } = useLocalSearchParams<{ id: string; messageId: string; subagent?: string }>();
    const router = useRouter();
    const session = useSession(sessionId!);
    const { isLoaded: legacyMessagesLoaded } = useSessionMessages(sessionId!);
    const legacyMessage = useMessage(sessionId!, messageId!);
    const mainAgentApiState = useHappyHarnessAgentApiState(sessionId!);
    const subagentApiState = useHappyHarnessSubagentAgentApiState(
        sessionId,
        subagent,
        !!session && !!subagent,
    );
    const agentApiState = subagent ? subagentApiState : mainAgentApiState;
    const agentApiMessage = React.useMemo(() => {
        if (agentApiState?.availability !== 'available') return null;
        return findHappyHarnessMessage(agentApiState, messageId);
    }, [agentApiState, messageId]);
    const message = legacyMessage ?? agentApiMessage;
    const messagesLoaded = legacyMessagesLoaded
        || (agentApiState?.availability === 'available' && agentApiState.bootstrap !== null);
    const { theme } = useUnistyles();
    const styles = stylesheet;
    
    // Trigger session visibility when component mounts
    React.useEffect(() => {
        if (sessionId) {
            sync.onSessionVisible(sessionId);
        }
    }, [sessionId]);
    
    // Navigate back if message doesn't exist after messages are loaded
    React.useEffect(() => {
        if (messagesLoaded && !message) {
            router.back();
        }
    }, [messagesLoaded, message, router]);
    
    // Configure header for tool messages
    React.useLayoutEffect(() => {
        if (message && message.kind === 'tool-call' && message.tool) {
            // Header is configured in the Stack.Screen options
        }
    }, [message]);
    
    // Show loader while waiting for session and messages to load
    if (!session || !messagesLoaded) {
        return (
            <View style={styles.loadingContainer}>
                <ActivityIndicator size="small" color={theme.colors.textSecondary} />
            </View>
        );
    }
    
    // If messages are loaded but specific message not found, show loader briefly
    // The useEffect above will navigate back
    if (!message) {
        return (
            <View style={styles.loadingContainer}>
                <ActivityIndicator size="small" color={theme.colors.textSecondary} />
            </View>
        );
    }
    
    const compactionEvent = message.kind === 'agent-event' && message.event.type === 'compaction'
        ? message.event
        : null;
    return (
        <>
            {compactionEvent && (
                <Stack.Screen
                    options={{
                        headerTitle: t('tools.compactionDetail.title'),
                        headerRight: () => <CompactionStatusIndicator status={compactionEvent.status} />,
                        headerStyle: {
                            backgroundColor: theme.colors.header.background,
                        },
                        headerTintColor: theme.colors.header.tint,
                        headerShadowVisible: false,
                    }}
                />
            )}
            {message && message.kind === 'tool-call' && message.tool && (() => {
                const toolMessage = message as HappyHarnessToolCallMessage;
                const presentation = supportsHappyHarnessPresentation(toolMessage.presentation);
                const agentApiTool = toolMessage.agentApi === true;
                return (
                    <Stack.Screen
                        options={{
                            headerTitle: () => (
                                presentation
                                    ? <HappyHarnessPresentationHeader message={toolMessage} />
                                    : agentApiTool
                                        ? <HappyHarnessToolHeader message={toolMessage} root={session.metadata?.path ?? null} />
                                        : <ToolHeader tool={message.tool} metadata={session.metadata} />
                            ),
                            headerRight: () => (
                                presentation || agentApiTool
                                    ? null
                                    : <ToolHeaderRight tool={message.tool} />
                            ),
                            headerStyle: {
                                backgroundColor: theme.colors.header.background,
                            },
                            headerTintColor: theme.colors.header.tint,
                            headerShadowVisible: false,
                        }}
                    />
                );
            })()}
            <Deferred>
                <FullView message={message} sessionId={sessionId!} subagentId={subagent} metadata={session.metadata} />
            </Deferred>
        </>
    );
});

function FullView(props: { message: Message; sessionId: string; subagentId?: string; metadata: Session['metadata'] }) {
    const { theme } = useUnistyles();
    const styles = stylesheet;
    
    if (props.message.kind === 'tool-call') {
        const toolMessage = props.message as HappyHarnessToolCallMessage;
        if (toolMessage.opaqueBlock) {
            return (
                <View style={styles.fullViewContainer}>
                    <HappyHarnessOpaqueBlock message={toolMessage} expanded />
                </View>
            );
        }
        if (supportsHappyHarnessPresentation(toolMessage.presentation)) {
            return (
                <View style={styles.fullViewContainer}>
                    <HappyHarnessPresentationDetail
                        message={toolMessage}
                        sessionId={props.sessionId}
                        subagentId={props.subagentId}
                    />
                </View>
            );
        }
        if (toolMessage.agentApi) {
            return (
                <HappyHarnessToolDetail
                    message={toolMessage}
                    sessionId={props.sessionId}
                    subagentId={props.subagentId}
                />
            );
        }
        return <ToolFullView tool={props.message.tool} metadata={props.metadata} messages={props.message.children} sessionId={props.sessionId} messageId={props.message.id} />
    }
    if (props.message.kind === 'agent-event' && props.message.event.type === 'compaction') {
        return <CompactionFullView event={props.message.event} />
    }
    if (props.message.kind === 'agent-text') {
        return (
            <View style={styles.fullViewContainer}>
                <Text style={styles.messageText}>{props.message.text}</Text>
            </View>
        )
    }
    if (props.message.kind === 'user-text') {
        return (
            <View style={styles.fullViewContainer}>
                <Text style={styles.messageText}>{props.message.text}</Text>
            </View>
        )
    }
    return null;
}