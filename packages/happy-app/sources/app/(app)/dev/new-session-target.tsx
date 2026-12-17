import * as React from 'react';
import { View, Text } from 'react-native';
import { useLocalSearchParams } from 'expo-router';
import { useUnistyles } from 'react-native-unistyles';
import { NewSessionTarget } from '@/components/NewSessionTarget';
import { t } from '@/text';

/**
 * The Batch A target-summary states, as a development page.
 *
 * The composer itself is hard to place in the offline and missing-CLI states from the isolated
 * account, so this page feeds the same component those states directly.
 */
export default React.memo(function NewSessionTargetDemo() {
    const { theme } = useUnistyles();
    const { state } = useLocalSearchParams<{ state?: string }>();
    const offline = state === 'offline';
    const agentMissing = state === 'agent';
    return (
        <View style={{ flex: 1, backgroundColor: theme.colors.surface, padding: 16 }}>
            <Text style={{ color: theme.colors.textSecondary, fontSize: 12, marginBottom: 12 }}>
                New session target
            </Text>
            <NewSessionTarget
                machineName="Georges-MacBook-Pro"
                machineOnline={!offline}
                pathLabel="~/Projects/happy"
                agentLabel="Claude"
                sessionTypeLabel={state === 'worktree' ? t('newSession.sessionType.worktree') : undefined}
                blockReason={offline
                    ? t('newSession.failedToStart')
                    : agentMissing
                        ? t('newSession.failedToStart')
                        : undefined}
            />
        </View>
    );
});
