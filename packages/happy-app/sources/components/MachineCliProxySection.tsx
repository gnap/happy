import React, { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import * as Clipboard from 'expo-clipboard';
import { Item } from '@/components/Item';
import { ItemGroup } from '@/components/ItemGroup';
import { Modal } from '@/modal';
import { t } from '@/text';
import { sync } from '@/sync/sync';
import type { CliProxyServiceSnapshot } from '@/sync/lan/types';

export type MachineCliProxyControl = {
    status: (machineId: string) => Promise<CliProxyServiceSnapshot | null>;
};

const SYNC_CONTROL: MachineCliProxyControl = {
    status: (machineId) => sync.cliProxyStatus(machineId),
};

const STATE_KEYS: Record<string, string> = {
    stopped: 'machine.cliProxy.stateStopped',
    starting: 'machine.cliProxy.stateStarting',
    ready: 'machine.cliProxy.stateReady',
    error: 'machine.cliProxy.stateError',
};

const ENDPOINT_KEYS: Record<string, string> = {
    anthropic: 'machine.cliProxy.endpointAnthropic',
    openai: 'machine.cliProxy.endpointOpenAI',
    gemini: 'machine.cliProxy.endpointGemini',
};

function stateLabel(state: string): string {
    return STATE_KEYS[state] ? t(STATE_KEYS[state] as never) : t('machine.cliProxy.stateUnknown');
}

function endpointLabel(id: string): string {
    return ENDPOINT_KEYS[id] ? t(ENDPOINT_KEYS[id] as never) : id;
}

/**
 * Read-only view of the CLI proxy service deployed on this machine.
 *
 * The daemon owns deployment, lifecycle, config and keys; each machine reports its own service.
 * The App only surfaces the service's protocol base URLs and client keys so they can be copied
 * into external CLIs. Nothing here starts, stops or reconfigures the service.
 */
export const MachineCliProxySection = React.memo(function MachineCliProxySection(props: {
    machineId: string;
    reachable: boolean;
    refreshKey?: number;
    /** Injectable status reader for fixtures/tests; defaults to the real daemon client. */
    control?: MachineCliProxyControl;
}) {
    const control = props.control ?? SYNC_CONTROL;
    const [service, setService] = useState<CliProxyServiceSnapshot | null>(null);
    const [loading, setLoading] = useState(false);

    const load = useCallback(async () => {
        if (!props.reachable) {
            setService(null);
            return;
        }
        setLoading(true);
        try {
            setService(await control.status(props.machineId));
        } finally {
            setLoading(false);
        }
    }, [control, props.machineId, props.reachable]);

    useEffect(() => {
        void load();
    }, [load, props.refreshKey]);

    const copy = useCallback(async (value: string, message: string) => {
        try {
            await Clipboard.setStringAsync(value);
            Modal.alert(t('common.success'), message);
        } catch {
            Modal.alert(t('common.error'), t('machine.cliProxy.copyFailed'));
        }
    }, []);

    if (!props.reachable || !service || service.state === 'not-installed') {
        return null;
    }

    return (
        <>
            <ItemGroup title={t('machine.cliProxy.title')}>
                <Item
                    testID="machine-cli-proxy-status"
                    title={t('machine.cliProxy.status')}
                    detail={stateLabel(service.state)}
                    detailStyle={{
                        color: service.state === 'ready'
                            ? '#34C759'
                            : service.state === 'error' ? '#FF9500' : undefined,
                    }}
                    showChevron={false}
                    rightElement={loading ? <ActivityIndicator size="small" /> : undefined}
                />
                {service.lastError && service.state === 'error' ? (
                    <Item
                        title={t('machine.cliProxy.lastError')}
                        subtitle={service.lastError}
                        subtitleLines={0}
                        showChevron={false}
                    />
                ) : null}
                {service.endpoints.map((endpoint) => (
                    <Item
                        key={endpoint.id}
                        testID={`machine-cli-proxy-endpoint-${endpoint.id}`}
                        title={endpointLabel(endpoint.id)}
                        subtitle={endpoint.baseUrl}
                        subtitleStyle={{ fontFamily: 'Menlo', fontSize: 13 }}
                        onPress={() => { void copy(endpoint.baseUrl, t('machine.cliProxy.addressCopied')); }}
                        icon={<Ionicons name="link-outline" size={24} color="#5856D6" />}
                    />
                ))}
            </ItemGroup>
            {service.apiKeys.length > 0 ? (
                <ItemGroup title={t('machine.cliProxy.apiKeys')}>
                    {service.apiKeys.map((key) => (
                        <Item
                            key={key.id}
                            testID={`machine-cli-proxy-key-${key.id}`}
                            title={key.label}
                            subtitle={key.key}
                            subtitleStyle={{ fontFamily: 'Menlo', fontSize: 12 }}
                            subtitleLines={0}
                            onPress={() => { void copy(key.key, t('machine.cliProxy.keyCopied')); }}
                            icon={<Ionicons name="key-outline" size={24} color="#5856D6" />}
                        />
                    ))}
                </ItemGroup>
            ) : null}
        </>
    );
});
