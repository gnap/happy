import * as React from 'react';
import { Text, View } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';
import { AgentInput } from '@/components/AgentInput';
import type { AgentProviderChoice } from '@/sync/agentApi/config';
import type { ModelMode } from '@/components/PermissionModeSelector';

const claudeModels = [
    { key: 'claude-sonnet-5', name: 'Sonnet', description: null },
    { key: 'claude-opus-4-8', name: 'Opus', description: null },
];

const codexModels = [
    { key: 'gpt-5.5', name: 'Sol', description: null },
    { key: 'gpt-5.5-mini', name: 'Luna', description: null },
];

/** Composer fixture for the Happy Harness provider selector. A development surface. */
const PROVIDER_CHOICES: AgentProviderChoice[] = [
    {
        id: 'happy-smart:claude',
        name: 'Smart Claude',
        providerType: 'smart_profile',
        harness: 'happy',
        compatibility: 'claude',
        kind: 'smart_profile',
        available: true,
        models: claudeModels,
        memberProfileIds: ['claude-work', 'claude-personal'],
        memberProviderIds: ['happy-profile:claude-work', 'happy-profile:claude-personal'],
        legacyAliases: [],
    },
    {
        id: 'happy-profile:claude-work',
        name: 'Claude Work',
        providerType: 'claude',
        harness: 'happy',
        compatibility: 'claude',
        kind: 'profile',
        profileId: 'claude-work',
        available: true,
        models: claudeModels,
        memberProfileIds: [],
        memberProviderIds: [],
        legacyAliases: ['happy'],
    },
    {
        id: 'happy-profile:claude-personal',
        name: 'Claude Personal',
        providerType: 'claude',
        harness: 'happy',
        compatibility: 'claude',
        kind: 'profile',
        profileId: 'claude-personal',
        available: true,
        models: claudeModels,
        memberProfileIds: [],
        memberProviderIds: [],
        legacyAliases: [],
    },
    {
        id: 'happy-profile:codex-work',
        name: 'Codex Work',
        providerType: 'codex',
        harness: 'happy',
        compatibility: 'codex',
        kind: 'profile',
        profileId: 'codex-work',
        available: true,
        models: codexModels,
        memberProfileIds: [],
        memberProviderIds: [],
        legacyAliases: [],
    },
    {
        id: 'happy-profile:broken',
        name: 'Broken Profile',
        providerType: 'claude',
        harness: 'happy',
        compatibility: 'claude',
        kind: 'profile',
        profileId: 'broken',
        available: false,
        unavailableReason: 'Missing ANTHROPIC_API_KEY.',
        models: [],
        memberProfileIds: [],
        memberProviderIds: [],
        legacyAliases: [],
    },
];

export default function HappyProviderComposerDemo() {
    const { theme } = useUnistyles();
    const [value, setValue] = React.useState('');
    const [providerId, setProviderId] = React.useState('happy-profile:claude-work');
    const [modelMode, setModelMode] = React.useState<ModelMode>(claudeModels[0]!);
    const selectedProvider = PROVIDER_CHOICES.find((choice) => choice.id === providerId) ?? null;
    const activeMemberId = providerId === 'happy-profile:codex-work'
        ? 'codex-work'
        : providerId === 'happy-profile:claude-personal'
            ? 'claude-personal'
            : 'claude-work';
    const activeMemberName = activeMemberId === 'claude-personal'
        ? 'Claude Personal'
        : activeMemberId === 'codex-work'
            ? 'Codex Work'
            : 'Claude Work';

    const handleProviderChange = React.useCallback((nextProviderId: string) => {
        setProviderId(nextProviderId);
        const next = PROVIDER_CHOICES.find((choice) => choice.id === nextProviderId);
        if (next && next.models.length > 0) setModelMode(next.models[0]!);
    }, []);

    return (
        <View style={{ flex: 1, justifyContent: 'flex-end', backgroundColor: theme.colors.groupped.background }}>
            <Text
                testID="happy-provider-selection"
                style={{
                    alignSelf: 'center',
                    marginBottom: 12,
                    color: theme.colors.textSecondary,
                    fontSize: 14,
                }}
            >
                {`Provider: ${providerId} · Model: ${modelMode.key}`}
            </Text>
            <AgentInput
                value={value}
                onChangeText={setValue}
                onSend={() => undefined}
                placeholder="Type a message ..."
                sessionId="dev-happy-provider"
                providerId={providerId}
                providerName={selectedProvider?.name ?? null}
                providerChoices={PROVIDER_CHOICES}
                onProviderChange={handleProviderChange}
                providerActiveMemberId={activeMemberId}
                providerActiveMemberName={activeMemberName}
                availableModels={selectedProvider?.models ?? claudeModels}
                modelMode={modelMode}
                onModelModeChange={setModelMode}
                thinkingLevel="medium"
                onThinkingLevelChange={() => undefined}
                availableEffortLevels={['low', 'medium', 'high']}
                permissionMode={{ key: 'default', name: 'Default', description: null }}
                onPermissionModeChange={() => undefined}
                smartProfileSupported={false}
                autocompletePrefixes={[]}
                autocompleteSuggestions={async () => []}
            />
        </View>
    );
}
