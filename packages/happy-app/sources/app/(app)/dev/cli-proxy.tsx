import * as React from 'react';
import { ScrollView, View } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';
import { MachineCliProxySection, type MachineCliProxyControl } from '@/components/MachineCliProxySection';
import type { CliProxyServiceSnapshot } from '@/sync/lan/types';

const snapshot: CliProxyServiceSnapshot = {
    id: 'cli-proxy',
    kind: 'machine-service',
    state: 'ready',
    enabled: true,
    version: '8.2.0',
    baseUrl: 'http://127.0.0.1:8317',
    listen: { host: '127.0.0.1', port: 8317 },
    endpoints: [
        { id: 'anthropic', baseUrl: 'http://127.0.0.1:8317' },
        { id: 'openai', baseUrl: 'http://127.0.0.1:8317/v1' },
        { id: 'gemini', baseUrl: 'http://127.0.0.1:8317' },
    ],
    apiKeys: [
        { id: 'key_1', label: 'Claude Code', key: 'hpy_demo_key_one', createdAt: Date.UTC(2027, 0, 1) },
        { id: 'key_2', label: 'Codex CLI', key: 'hpy_demo_key_two', createdAt: Date.UTC(2027, 0, 1) },
    ],
    pid: 1234,
    updatedAt: Date.UTC(2027, 0, 1),
};

const control: MachineCliProxyControl = {
    status: async () => snapshot,
};

/** Layout fixture for the daemon-managed CLI proxy machine-service section. */
export default React.memo(function CliProxyFixture() {
    const { theme } = useUnistyles();
    return (
        <ScrollView style={{ flex: 1, backgroundColor: theme.colors.groupped.background }}>
            <View testID="dev-cli-proxy" style={{ paddingVertical: 16 }}>
                <MachineCliProxySection
                    machineId="machine-demo"
                    reachable
                    control={control}
                />
            </View>
        </ScrollView>
    );
});
