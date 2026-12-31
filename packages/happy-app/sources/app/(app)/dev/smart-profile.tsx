import * as React from 'react';
import { Text, View } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';
import { AgentInput } from '@/components/AgentInput';

/**
 * Composer fixture for Smart Profile group selection. A development page, not a product surface.
 * Profiles and groups come from the seeded settings in localStorage.
 */
export default function SmartProfileComposerDemo() {
    const { theme } = useUnistyles();
    const [value, setValue] = React.useState('');
    const [profileId, setProfileId] = React.useState<string | null>(null);
    const [smartProfileId, setSmartProfileId] = React.useState<string | null>(null);

    return (
        <View style={{ flex: 1, justifyContent: 'flex-end', backgroundColor: theme.colors.groupped.background }}>
            <Text
                testID="smart-profile-selection"
                style={{
                    alignSelf: 'center',
                    marginBottom: 12,
                    color: theme.colors.textSecondary,
                    fontSize: 14,
                }}
            >
                {`Profile: ${profileId ?? 'none'} · Smart: ${smartProfileId ?? 'none'}`}
            </Text>
            <AgentInput
                value={value}
                onChangeText={setValue}
                onSend={() => undefined}
                placeholder="Type a message ..."
                sessionId="dev-smart-profile"
                agentType="claude"
                profileId={profileId}
                onProfileChange={setProfileId}
                smartProfileId={smartProfileId}
                onSmartProfileChange={setSmartProfileId}
                smartProfileSupported
                availableModels={[
                    { key: 'opus', name: 'Opus' },
                    { key: 'sonnet', name: 'Sonnet' },
                ]}
                modelMode={{ key: 'opus', name: 'Opus' }}
                onModelModeChange={() => undefined}
                permissionMode={{ key: 'default', name: 'Default', description: null }}
                onPermissionModeChange={() => undefined}
                autocompletePrefixes={[]}
                autocompleteSuggestions={async () => []}
            />
        </View>
    );
}
