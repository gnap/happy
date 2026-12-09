import * as React from 'react';
import { Text, View } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';
import { AgentInput } from '@/components/AgentInput';

/**
 * A resting composer on a running turn, for the Stop control's shape and its
 * long-press guard. A development page, not a product surface.
 */
export default function ComposerStopDemo() {
    const { theme } = useUnistyles();
    const [value, setValue] = React.useState('');
    const [stopped, setStopped] = React.useState(false);

    return (
        <View style={{ flex: 1, justifyContent: 'flex-end', backgroundColor: theme.colors.groupped.background }}>
            <Text
                style={{
                    alignSelf: 'center',
                    marginBottom: 12,
                    color: stopped ? theme.colors.status.connected : theme.colors.textSecondary,
                    fontSize: 14,
                }}
            >
                {stopped ? 'Stopped' : 'Hold the stop control to stop'}
            </Text>
            <AgentInput
                value={value}
                onChangeText={setValue}
                onSend={() => undefined}
                placeholder="Type a message ..."
                sessionId="dev-composer-stop"
                agentType="claude"
                showAbortButton
                onAbort={() => setStopped(true)}
                profileId={null}
                onProfileChange={() => undefined}
                availableModels={[
                    { key: 'opus', name: 'Opus' },
                    { key: 'default', name: 'Default' },
                ]}
                modelMode={{ key: 'opus', name: 'Opus' }}
                onModelModeChange={() => undefined}
                thinkingLevel="auto"
                onThinkingLevelChange={() => undefined}
                permissionMode={{ key: 'default', name: 'Default', description: null }}
                onPermissionModeChange={() => undefined}
                connectionStatus={{
                    text: 'online',
                    color: '#34C759',
                    dotColor: '#34C759',
                    backgroundTasks: [{
                        id: 'bg-build',
                        type: 'shell',
                        status: 'running',
                        description: 'Build all packages',
                        command: 'bun run build',
                        startedAt: Date.now() - 60_000,
                    }],
                    subagents: [{
                        id: 'sa-audit',
                        description: 'Audit the composer',
                        status: 'running',
                        startedAt: Date.now() - 30_000,
                        updatedAt: Date.now() - 5_000,
                    }],
                    goal: { status: 'pending', condition: 'Ship the composer layout' },
                }}
                usageData={{ contextSize: 120_000, contextWindowTokens: 200_000, contextPct: 60 }}
                autocompletePrefixes={[]}
                autocompleteSuggestions={async () => []}
            />
        </View>
    );
}
