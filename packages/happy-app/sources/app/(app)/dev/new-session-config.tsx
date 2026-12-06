import * as React from 'react';
import { View, Text } from 'react-native';
import { useLocalSearchParams } from 'expo-router';
import { useUnistyles } from 'react-native-unistyles';
import { NewSessionConfigRows } from '@/components/NewSessionConfigRows';
import { t } from '@/text';

/** The new iOS phone rows in their online, offline and worktree states. */
export default React.memo(function NewSessionConfigDemo() {
    const { theme } = useUnistyles();
    const { state } = useLocalSearchParams<{ state?: string }>();
    const offline = state === 'offline';
    return (
        <View style={{ flex: 1, backgroundColor: theme.colors.surface, padding: 16 }}>
            <Text style={{ color: theme.colors.textSecondary, fontSize: 12, marginBottom: 12 }}>
                New session places
            </Text>
            <View style={{ width: '100%', maxWidth: 256, alignSelf: 'center' }}>
                <NewSessionConfigRows
                    machineName="Georges-MacBook-Pro"
                    machineOnline={!offline}
                    onMachinePress={() => {}}
                    pathLabel="~/Projects/happy"
                    onPathPress={() => {}}
                    worktreeLabel={state === 'worktree' ? t('newSession.sessionType.worktree') : t('newSession.noWorktree')}
                    onWorktreePress={() => {}}
                    agentLabel={t('agentInput.agent.claude')}
                    onAgentPress={() => {}}
                />
            </View>
        </View>
    );
});
