import * as React from 'react';
import { Text, View } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';
import { AgentInput } from '@/components/AgentInput';
import { useSetting } from '@/sync/storage';

/**
 * Composer fixture for the built-in Smart Profile. A development page, not a product surface.
 * Profiles come from the seeded settings in localStorage.
 */
export default function SmartProfileComposerDemo() {
    const { theme } = useUnistyles();
    const [value, setValue] = React.useState('');
    const profiles = useSetting('profiles');
    const [profileId, setProfileId] = React.useState<string | null>(null);
    const [smartProfileId, setSmartProfileId] = React.useState<string | null>(null);
    const activeSmartProfileProfileId = smartProfileId
        ? (profiles.find((profile) => profile.id !== 'no-profile')?.id ?? null)
        : null;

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
                smartProfileActiveProfileId={activeSmartProfileProfileId}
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
