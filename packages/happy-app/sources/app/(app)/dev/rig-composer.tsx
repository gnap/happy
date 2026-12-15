import * as React from 'react';
import { View, Text } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';
import { AgentInput } from '@/components/AgentInput';
import { getAvailableModels, getAvailablePermissionModes, resolveCurrentOption } from '@/components/modelModeOptions';
import type { Metadata } from '@/sync/storageTypes';
import { MetadataSchema } from '@/sync/storageTypes';
import {
    getRigReasoningLevels,
    getRigReasoningSelection,
    getRigSelectedModelKey,
    getRigSelectedPermissionMode,
    getRigSelectedServiceTier,
    getRigServiceTiers,
} from '@/sync/rigMetadata';
import { t } from '@/text';

/**
 * The composer as a Happy Agent (rig) session draws it, on a fixed catalog.
 *
 * A rig session is not reachable from the isolated dev-loop account, so this page is the only
 * way to exercise its model, permission and reasoning pickers with real geometry. The values
 * mirror what `createHappySessionMetadata` publishes, including the retired permission modes
 * that must not be offered.
 */
const RIG_METADATA: Metadata = MetadataSchema.parse({
    client: { id: 'rig', name: 'Happy Agent', version: '0.0.0-fixture' },
    rigMetadataVersion: 1,
    flavor: 'deepseek',
    providers: [
        { id: 'deepseek', kind: 'custom', name: 'DeepSeek' },
        { id: 'openai', kind: 'built-in', name: 'OpenAI' },
    ],
    provider: { id: 'deepseek', kind: 'custom', name: 'DeepSeek' },
    models: [
        {
            code: 'claude-code/default',
            value: 'DeepSeek V4',
            id: 'claude-code/default',
            name: 'DeepSeek V4',
            providerId: 'deepseek',
            providerName: 'DeepSeek',
            providerKind: 'custom',
            provider: { id: 'deepseek', kind: 'custom', name: 'DeepSeek' },
            contextWindow: 1_000_000,
            serviceTiers: [],
            thinkingLevels: ['low', 'medium', 'high'],
            defaultThinkingLevel: 'medium',
        },
        {
            code: 'gpt-6-astra',
            value: 'GPT-6 Astra',
            id: 'gpt-6-astra',
            name: 'GPT-6 Astra',
            providerId: 'openai',
            providerName: 'OpenAI',
            providerKind: 'built-in',
            provider: { id: 'openai', kind: 'built-in', name: 'OpenAI' },
            serviceTiers: ['priority'],
            thinkingLevels: ['low', 'high'],
            defaultThinkingLevel: 'high',
        },
    ],
    operatingModes: [
        { code: 'auto', value: 'Auto', description: 'Uses the workspace sandbox and reviews actions that need full access.', kind: 'safe-yolo' },
        { code: 'workspace_write', value: 'Workspace write', description: 'Retired; must not be offered.', kind: 'default' },
        { code: 'read_only', value: 'Read only', description: 'Retired; must not be offered.', kind: 'read-only' },
        { code: 'full_access', value: 'Full access', description: 'Removes filesystem, shell and network restrictions.', kind: 'yolo' },
    ],
    currentModelCode: 'claude-code/default',
    currentModelProviderId: 'deepseek',
    currentOperatingModeCode: 'auto',
    permissionMode: 'auto',
    draft: {
        effort: 'medium',
        modelId: 'claude-code/default',
        permissionMode: 'auto',
        providerId: 'deepseek',
        serviceTier: null,
    },
    session: { status: 'idle', modelLocked: false, permissionMode: 'auto' },
    capabilities: {
        modelSelection: true,
        reasoningSelection: true,
        permissionModeSelection: true,
    },
    path: '/tmp/rig-fixture',
    host: 'fixture',
});

export default React.memo(function RigComposerFixture() {
    const [value, setValue] = React.useState('');
    const availableModels = React.useMemo(
        () => getAvailableModels(RIG_METADATA.flavor, RIG_METADATA, t),
        [],
    );
    const availableModes = React.useMemo(
        () => getAvailablePermissionModes(RIG_METADATA.flavor, RIG_METADATA, t),
        [],
    );
    const [modelMode, setModelMode] = React.useState(() =>
        resolveCurrentOption(availableModels, [getRigSelectedModelKey(RIG_METADATA)]),
    );
    const [permissionMode, setPermissionMode] = React.useState(() =>
        resolveCurrentOption(availableModes, [getRigSelectedPermissionMode(RIG_METADATA)]),
    );
    const [thinkingLevel, setThinkingLevel] = React.useState<string | null>(() =>
        getRigReasoningSelection(RIG_METADATA, getRigSelectedModelKey(RIG_METADATA)) ?? null,
    );
    const [serviceTier, setServiceTier] = React.useState<string | null | undefined>(() =>
        getRigSelectedServiceTier(RIG_METADATA, getRigSelectedModelKey(RIG_METADATA)),
    );
    const effortLevels = React.useMemo(
        () => getRigReasoningLevels(RIG_METADATA, modelMode?.key),
        [modelMode?.key],
    );
    const serviceTiers = React.useMemo(
        () => getRigServiceTiers(RIG_METADATA, modelMode?.key),
        [modelMode?.key],
    );
    // A level belongs to its model; the session view falls back to the new model's default when
    // the local pick is no longer offered, and the fixture does the same.
    const handleModelModeChange = React.useCallback((mode: typeof modelMode) => {
        setModelMode(mode);
        const levels = getRigReasoningLevels(RIG_METADATA, mode?.key);
        if (!thinkingLevel || !levels.includes(thinkingLevel)) {
            setThinkingLevel(levels[0] ?? null);
        }
        const tiers = getRigServiceTiers(RIG_METADATA, mode?.key);
        setServiceTier(tiers.length > 0 ? getRigSelectedServiceTier(RIG_METADATA, mode?.key) ?? null : undefined);
    }, [thinkingLevel]);

    return (
        <View style={styles.screen} testID="rig-composer-fixture">
            <View style={styles.summary}>
                <Text style={styles.summaryLine} testID="rig-fixture-model">
                    model: {modelMode?.key ?? 'none'}
                </Text>
                <Text style={styles.summaryLine} testID="rig-fixture-permission">
                    permission: {permissionMode?.key ?? 'none'}
                </Text>
                <Text style={styles.summaryLine} testID="rig-fixture-effort">
                    effort: {thinkingLevel ?? 'none'} · levels: {effortLevels.join(',') || 'none'}
                </Text>
                <Text style={styles.summaryLine} testID="rig-fixture-service-tier">
                    service tier: {serviceTier === undefined ? 'none' : serviceTier === null ? 'regular' : serviceTier}
                </Text>
            </View>
            <AgentInput
                value={value}
                onChangeText={setValue}
                placeholder="Ask Happy Agent"
                onSend={() => setValue('')}
                autocompletePrefixes={[]}
                autocompleteSuggestions={async () => []}
                permissionMode={permissionMode}
                availableModes={availableModes}
                onPermissionModeChange={setPermissionMode}
                modelMode={modelMode}
                availableModels={availableModels}
                onModelModeChange={handleModelModeChange}
                thinkingLevel={thinkingLevel}
                availableEffortLevels={effortLevels}
                onThinkingLevelChange={setThinkingLevel}
                serviceTier={serviceTier}
                availableServiceTiers={serviceTiers}
                onServiceTierChange={setServiceTier}
                metadata={RIG_METADATA}
                isSendDisabled={false}
                connectionStatus={{
                    text: 'online',
                    color: '#34C759',
                    dotColor: '#34C759',
                }}
            />
        </View>
    );
});

const styles = StyleSheet.create((theme) => ({
    screen: {
        flex: 1,
        backgroundColor: theme.colors.surface,
        justifyContent: 'flex-end',
    },
    summary: {
        padding: 16,
        gap: 4,
    },
    summaryLine: {
        fontSize: 12,
        color: theme.colors.textSecondary,
        fontVariant: ['tabular-nums'],
    },
}));
