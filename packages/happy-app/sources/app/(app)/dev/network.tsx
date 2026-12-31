import * as React from 'react';
import { Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import * as Clipboard from 'expo-clipboard';
import { useUnistyles } from 'react-native-unistyles';
import { Item } from '@/components/Item';
import { ItemGroup } from '@/components/ItemGroup';
import { ItemList } from '@/components/ItemList';
import { apiSocket } from '@/sync/apiSocket';
import { clearNetworkEvents } from '@/sync/networkDiagnostics';
import { isIosNativeNetworkingApplied } from '@/sync/iosNativeNetwork';
import { sync } from '@/sync/sync';
import { Modal } from '@/modal';

type Diagnostics = ReturnType<typeof sync.networkDiagnostics>;

function pad(value: number): string {
    return String(value).padStart(2, '0');
}

function formatClock(timestamp: number | null): string {
    if (!timestamp) return '—';
    const date = new Date(timestamp);
    return `${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}.${String(date.getMilliseconds()).padStart(3, '0')}`;
}

function formatAge(timestamp: number | null, now: number): string {
    if (!timestamp) return 'never';
    const elapsed = Math.max(0, now - timestamp);
    if (elapsed < 1000) return `${elapsed}ms ago`;
    const seconds = Math.round(elapsed / 1000);
    if (seconds < 60) return `${seconds}s ago`;
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `${minutes}m ${seconds % 60}s ago`;
    return `${Math.floor(minutes / 60)}h ${minutes % 60}m ago`;
}

function formatAgeOrClock(timestamp: number | null, now: number): string {
    return timestamp ? `${formatAge(timestamp, now)} · ${formatClock(timestamp)}` : '—';
}

export default React.memo(function NetworkDiagnosticsScreen() {
    const { theme } = useUnistyles();
    const [diagnostics, setDiagnostics] = React.useState<Diagnostics>(() => sync.networkDiagnostics());
    const [busy, setBusy] = React.useState<'probe' | 'reconnect' | 'relay' | null>(null);

    React.useEffect(() => {
        const sample = () => setDiagnostics(sync.networkDiagnostics());
        sample();
        const timer = setInterval(sample, 500);
        return () => clearInterval(timer);
    }, []);

    const now = diagnostics.now;
    const server = diagnostics.server;
    const relay = diagnostics.relay;
    const agentApiStreams = diagnostics.agentApi;
    const agentWireStreams = diagnostics.agentWire;
    const lanSockets = Object.values(diagnostics.daemonSockets).filter((socket) => socket.route === 'lan');
    const lanLive = lanSockets.filter((socket) => socket.phase === 'live').length;
    const lanRetrying = lanSockets.filter((socket) => socket.phase === 'retrying').length;
    const lanOpening = lanSockets.filter((socket) => socket.phase === 'opening').length;
    const nativePath = diagnostics.nativePath;
    const nativeNetwork = diagnostics.nativeNetwork;
    const background = diagnostics.backgroundedAt
        ? `background for ${formatAge(diagnostics.backgroundedAt, now).replace(' ago', '')}`
        : 'no active background period';

    const handleProbe = React.useCallback(async () => {
        setBusy('probe');
        try {
            const ok = await apiSocket.probeNow();
            setDiagnostics(sync.networkDiagnostics());
            Modal.alert('Server probe', ok ? 'ACK received from the server socket.' : 'No ACK — the socket was not connected, or was reset after the probe timed out.');
        } finally {
            setBusy(null);
        }
    }, []);

    const handleForceReconnect = React.useCallback(async () => {
        const confirmed = await Modal.confirm(
            'Force fresh reconnect',
            'Drop the server socket and dial a fresh connection — the same reset a background wake performs?',
            { confirmText: 'Reconnect', destructive: true },
        );
        if (!confirmed) return;
        setBusy('reconnect');
        try {
            apiSocket.forceReconnectNow('dev tools');
            setDiagnostics(sync.networkDiagnostics());
        } finally {
            setBusy(null);
        }
    }, []);

    const handleRelayReconnect = React.useCallback(async () => {
        const confirmed = await Modal.confirm(
            'Force relay hub reconnect',
            'Drop the relay hub WebSocket and all relay streams, then dial fresh — the same reset a background wake performs?',
            { confirmText: 'Reconnect', destructive: true },
        );
        if (!confirmed) return;
        setBusy('relay');
        try {
            const reset = sync.forceRelayReconnect('dev tools');
            setDiagnostics(sync.networkDiagnostics());
            Modal.alert('Relay hub', reset ? 'Relay hub reset requested.' : 'Relay hub is not configured.');
        } finally {
            setBusy(null);
        }
    }, []);

    const handleCopy = React.useCallback(async () => {
        const snapshot = sync.networkDiagnostics();
        const report = {
            capturedAt: new Date().toISOString(),
            ...snapshot,
            events: snapshot.events.map((event) => ({
                at: new Date(event.at).toISOString(),
                kind: event.kind,
                detail: event.detail,
            })),
        };
        await Clipboard.setStringAsync(JSON.stringify(report, null, 2));
        Modal.alert('Copied', `${snapshot.events.length} network events and the live state were copied.`);
    }, []);

    const handleClear = React.useCallback(async () => {
        const confirmed = await Modal.confirm('Clear network events', 'Clear the in-memory network event trace?', { confirmText: 'Clear', destructive: true });
        if (!confirmed) return;
        clearNetworkEvents();
        setDiagnostics(sync.networkDiagnostics());
    }, []);

    return (
        <ItemList testID="dev-network-diagnostics">
            <ItemGroup title="Device network">
                <Item
                    title="App state"
                    subtitle={background}
                    detail={diagnostics.appState}
                    showChevron={false}
                />
                <Item
                    title="Expo network"
                    subtitle={`connected=${diagnostics.lastNetworkConnected ?? 'unknown'} · type=${diagnostics.lastNetworkType ?? 'unknown'}`}
                    detail={diagnostics.lanNetworkAvailable ? 'LAN allowed' : 'LAN disabled'}
                    showChevron={false}
                />
                <Item
                    title="Native path"
                    subtitle={nativePath
                        ? `satisfied=${nativePath.satisfied} · ${nativePath.interface}${nativePath.route ? ` · ${nativePath.route}` : ''}${nativePath.expensive ? ' · expensive' : ''}${nativePath.constrained ? ' · constrained' : ''}`
                        : 'native path monitor unavailable'}
                    detail={nativePath ? `moves=${nativePath.moves} · native network ${isIosNativeNetworkingApplied() ? 'on' : 'off'}` : undefined}
                    showChevron={false}
                />
                <Item
                    title="Native transport"
                    subtitle={nativeNetwork
                        ? `applied=${isIosNativeNetworkingApplied()} · configured=${nativeNetwork.configured} · enabled=${nativeNetwork.enabled} · URLSession task sockets=${nativeNetwork.sockets}`
                        : 'native module unavailable'}
                    detail={nativeNetwork
                        ? 'HTTP fetch → NSURLSession; RelayHub / LAN / server WebSockets → URLSessionWebSocketTask'
                        : undefined}
                    showChevron={false}
                />
                <Item
                    title="Last network change"
                    subtitle={diagnostics.lastNetworkChangeReason
                        ? `${diagnostics.lastNetworkChangeReason} · ${formatAge(diagnostics.lastNetworkChangeHandledAt, now)}`
                        : 'none this run'}
                    detail={diagnostics.lastTransportResetAt ? `transport reset ${formatAge(diagnostics.lastTransportResetAt, now)}` : undefined}
                    showChevron={false}
                />
                <Item
                    title="Last resume"
                    subtitle={`${server.lastResumeMode ?? 'none'} · ${formatAge(server.lastResumeAt, now)}`}
                    detail={server.lastBackgroundAt ? `backgrounded ${formatClock(server.lastBackgroundAt)}` : undefined}
                    showChevron={false}
                />
            </ItemGroup>

            <ItemGroup
                title="Server socket"
                footer="Both background resume and the foreground watchdog now drop and re-dial a fresh socket after a failed/stale reconnect or an unanswered probe. Compare last resume, last fresh reconnect, probe and watchdog timestamps here."
            >
                <Item
                    title="Status"
                    subtitle={`${server.status} · connected=${server.connected} · active=${server.active}${server.manualReconnectPending ? ' · manual retry pending' : ''}`}
                    detail={server.transport ?? 'no transport'}
                    showChevron={false}
                />
                <Item
                    title="Last connected"
                    subtitle={formatAgeOrClock(server.lastConnectedAt, now)}
                    showChevron={false}
                />
                <Item
                    title="Last disconnected"
                    subtitle={`${server.lastDisconnectReason ?? '—'} · ${formatAge(server.lastDisconnectedAt, now)}`}
                    showChevron={false}
                />
                <Item
                    title="Last message"
                    subtitle={formatAgeOrClock(server.lastMessageReceivedAt, now)}
                    showChevron={false}
                />
                <Item
                    title="Last probe"
                    subtitle={server.lastProbeAt
                        ? `${server.lastProbeOk ? 'ok' : 'timeout'} · ${formatAge(server.lastProbeAt, now)}`
                        : 'no probe this run'}
                    detail={server.lastProbeAt ? formatClock(server.lastProbeAt) : undefined}
                    showChevron={false}
                />
                <Item
                    title="Reconnect attempts"
                    subtitle={`current #${server.reconnectAttempt} · last ${formatAge(server.lastReconnectAttemptAt, now)}`}
                    showChevron={false}
                />
                <Item
                    title="Last connect error"
                    subtitle={server.lastConnectError ?? 'none'}
                    detail={server.lastConnectErrorAt ? formatAge(server.lastConnectErrorAt, now) : undefined}
                    subtitleLines={3}
                    showChevron={false}
                />
                <Item
                    title="Watchdog"
                    subtitle={`last check ${formatAge(server.lastMaintenanceAt, now)} · fresh reconnects ${server.freshReconnectCount}`}
                    detail={server.lastFreshReconnectAt
                        ? `last fresh ${formatAge(server.lastFreshReconnectAt, now)}${server.notConnectedSince ? ` · offline ${formatAge(server.notConnectedSince, now).replace(' ago', '')}` : ''}`
                        : `not connected ${formatAge(server.notConnectedSince, now)} · suspended ${formatAge(server.suspendedAt, now)}`}
                    showChevron={false}
                />
            </ItemGroup>

            <ItemGroup title="Relay hub">
                <Item
                    title="Status"
                    subtitle={relay
                        ? `connected=${relay.connected} · socket=${relay.socketReadyState ?? 'none'} · machines=${relay.machines} · streams=${relay.streams} · http=${relay.httpRequests} · sse=${relay.httpStreams}`
                        : 'relay hub not configured'}
                    detail={relay ? `features ${relay.features.join(', ') || 'none'} · backoff ${relay.backoff}ms${relay.reconnectScheduled ? ' · retry scheduled' : ''}` : undefined}
                    showChevron={false}
                />
                <Item
                    title="Heartbeat"
                    subtitle={relay
                        ? `${relay.awaitingBeatSince ? `awaiting pong ${formatAge(relay.awaitingBeatSince, now)}` : 'answered'} · beat timer ${relay.beatTimerArmed ? 'armed' : 'off'}`
                        : '—'}
                    detail={relay ? `accept pending=${relay.acceptPending} · timeout timer=${relay.beatTimeoutArmed ? 'armed' : 'off'} · directory http=${relay.directoryOverHttp}` : undefined}
                    showChevron={false}
                />
                <Item
                    title="Watchdog"
                    subtitle={relay
                        ? `fresh resets ${relay.freshResetCount} · last ${formatAge(relay.lastFreshResetAt, now)} · reconnect attempts ${relay.reconnectAttempts}`
                        : '—'}
                    detail={relay
                        ? `connected ${formatAge(relay.lastConnectedAt, now)} · disconnected ${formatAge(relay.lastDisconnectedAt, now)} · offline ${formatAge(relay.notConnectedSince, now)}`
                        : undefined}
                    showChevron={false}
                />
            </ItemGroup>

            <ItemGroup
                title="Agent SSE streams"
                footer="Agent API and AgentWire are independent fetch/SSE connections today. The foreground watchdog now hard-resets a silent stream and reconciles pending sends from a snapshot; relay recovery resets both streams."
            >
                {agentApiStreams.length === 0 ? (
                    <Item
                        title="Agent API streams"
                        subtitle="none active"
                        showChevron={false}
                    />
                ) : agentApiStreams.map((entry) => {
                    const controller = entry.controller;
                    const stream = controller?.stream ?? null;
                    return (
                        <Item
                            key={`agent-api-${entry.sessionId}`}
                            title={`Agent API · ${entry.sessionId.slice(-8)}`}
                            subtitle={`${stream?.state ?? controller?.state ?? 'unknown'} · pending=${controller?.pending ?? 0} · byte ${formatAge(stream?.lastByteAt ?? null, now)} · resets=${stream?.maintenanceResets ?? 0}`}
                            detail={`${entry.route} · ${entry.baseUrl}${stream?.cursor ? ` · cursor=${stream.cursor}` : ''}${controller?.pendingReconcileScheduled ? ' · reconcile scheduled' : ''}`}
                            subtitleLines={3}
                            showChevron={false}
                        />
                    );
                })}
                {agentWireStreams.length === 0 ? (
                    <Item
                        title="AgentWire streams"
                        subtitle="none active"
                        showChevron={false}
                    />
                ) : agentWireStreams.map((entry) => {
                    const stream = entry.stream;
                    return (
                        <Item
                            key={`agent-wire-${entry.sessionId}`}
                            title={`AgentWire · ${entry.sessionId.slice(-8)}`}
                            subtitle={`${stream?.state ?? (entry.live ? 'live' : 'offline')} · byte ${formatAge(stream?.lastByteAt ?? null, now)} · resets=${stream?.maintenanceResets ?? 0}`}
                            detail={`${entry.route} · ${entry.baseUrl}${stream?.cursor ? ` · cursor=${stream.cursor}` : ''}`}
                            subtitleLines={3}
                            showChevron={false}
                        />
                    );
                })}
            </ItemGroup>

            <ItemGroup title="LAN channel">
                <Item
                    title="Local network"
                    subtitle={diagnostics.lanNetworkAvailable
                        ? 'Wi-Fi / Ethernet — LAN eligible'
                        : 'not a local network — LAN disabled'}
                    detail={`sockets live=${lanLive} opening=${lanOpening} retrying=${lanRetrying}`}
                    showChevron={false}
                />
                <Item
                    title="Discovery"
                    subtitle={`${Object.keys(diagnostics.lanSightings).length} sighting(s) · ${Object.keys(diagnostics.lanEndpoints).length} published endpoint(s)`}
                    detail={`daemon sockets total=${Object.keys(diagnostics.daemonSockets).length}`}
                    showChevron={false}
                />
            </ItemGroup>

            <ItemGroup title="Actions">
                <Item
                    testID="network-probe-now"
                    title="Probe server now"
                    subtitle="Send an application-level ping and wait for the ACK"
                    icon={<Ionicons name="pulse-outline" size={28} color="#007AFF" />}
                    onPress={handleProbe}
                    disabled={busy !== null}
                    loading={busy === 'probe'}
                />
                <Item
                    testID="network-force-reconnect"
                    title="Force fresh reconnect (server)"
                    subtitle="Backup server socket: drop and re-dial socket.io"
                    icon={<Ionicons name="refresh-outline" size={28} color="#FF9500" />}
                    onPress={handleForceReconnect}
                    disabled={busy !== null}
                    loading={busy === 'reconnect'}
                />
                <Item
                    testID="network-relay-force-reconnect"
                    title="Force fresh reconnect (relay hub)"
                    subtitle="Primary relay transport: drop hub + streams and dial fresh"
                    icon={<Ionicons name="git-network-outline" size={28} color="#FF9500" />}
                    onPress={handleRelayReconnect}
                    disabled={busy !== null}
                    loading={busy === 'relay'}
                />
                <Item
                    testID="network-copy-diagnostics"
                    title="Copy diagnostics"
                    subtitle="Live state plus the event trace as JSON"
                    icon={<Ionicons name="copy-outline" size={28} color="#5856D6" />}
                    onPress={handleCopy}
                />
                <Item
                    title="Clear event trace"
                    subtitle={`${diagnostics.events.length} event(s) in memory`}
                    icon={<Ionicons name="trash-outline" size={28} color="#FF3B30" />}
                    onPress={handleClear}
                    destructive
                />
            </ItemGroup>

            <ItemGroup
                title={`Event trace (${diagnostics.events.length})`}
                footer="Newest first. Captures network transitions, app wake/sleep, socket dials/errors/reconnect attempts, probes, watchdog resets, relay hub events and LAN availability changes."
            >
                {diagnostics.events.length === 0 ? (
                    <View style={{ padding: 16 }}>
                        <Text style={{ color: theme.colors.textSecondary, fontSize: 13 }}>No events recorded yet.</Text>
                    </View>
                ) : (
                    [...diagnostics.events].reverse().map((event) => (
                        <View
                            key={event.id}
                            style={{ paddingHorizontal: 16, paddingVertical: 6, borderBottomWidth: 0.5, borderBottomColor: theme.colors.divider }}
                        >
                            <Text style={{ fontSize: 11, color: theme.colors.textSecondary }}>
                                {`${formatClock(event.at)}  ${event.kind}`}
                            </Text>
                            <Text style={{ fontSize: 12, color: theme.colors.text }}>
                                {event.detail}
                            </Text>
                        </View>
                    ))
                )}
            </ItemGroup>
        </ItemList>
    );
});
