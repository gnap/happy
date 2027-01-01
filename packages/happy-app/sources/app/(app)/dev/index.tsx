import { channelEnabled } from '@/utils/enabledChannels';
import * as React from 'react';
import { ActivityIndicator, Platform } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { Item } from '@/components/Item';
import { ItemGroup } from '@/components/ItemGroup';
import { ChannelBlock } from './lan';
import { ItemList } from '@/components/ItemList';
import { useRouter } from 'expo-router';
import Constants from 'expo-constants';
import * as Application from 'expo-application';
import { metrics, ratesSince, type MetricRates } from '@/sync/metrics';
import type { DaemonConnectionState } from '@/sync/lan/daemonConnections';
import { useDaemonSockets, useLanSightings, useLocalSettingMutable, useRelayDirectory, useRelayHubConnected, useRelayUnknownTags, useSocketStatus } from '@/sync/storage';
import { Modal } from '@/modal';
import { sync } from '@/sync/sync';
import {
    doesIosNativeNetworkSettingNeedRestart,
    getIosNativeNetworkDiagnostics,
    isIosNativeNetworkingApplied,
    isIosNativeNetworkingAvailable,
} from '@/sync/iosNativeNetwork';
import { getServerUrl, setServerUrl, validateServerUrl } from '@/sync/serverConfig';
import { Switch } from '@/components/Switch';
import { useUnistyles } from 'react-native-unistyles';
import { setLastViewedVersion, getLatestVersion } from '@/changelog';
import { storeTempText } from '@/sync/persistence';

/** One decimal for small rates, none for large: enough to tell "idle" from "working". */
function formatRate(rate: number | undefined): string {
    if (rate === undefined) return '·';
    return rate >= 10 ? String(Math.round(rate)) : rate.toFixed(1);
}

/**
 * The channel's state for whatever session is open, sampled like the rest.
 *
 * The point is to answer "why is this conversation missing messages" without guessing: whether the
 * window covers the session, where the reader has read to, and where pushes have carried it.
 */
function useChannelDiagnostics(): ReturnType<typeof sync.channelDiagnostics> {
    const [state, setState] = React.useState<ReturnType<typeof sync.channelDiagnostics>>(null);
    React.useEffect(() => {
        const sample = () => setState(sync.channelDiagnostics(sync.currentVisibleSessionId));
        sample();
        const timer = setInterval(sample, 1_000);
        return () => clearInterval(timer);
    }, []);
    return state;
}

/**
 * The fetch pool, sampled with the same beat as the counters. Fetches that never release are what
 * stop a session refreshing after a suspension, and they are invisible from the outside: this is
 * what makes them show up as a number rather than as "the app is being weird".
 */
function useFetchPoolStats(): { inFlight: number; queued: number; oldestMs: number } | null {
    const [stats, setStats] = React.useState<{ inFlight: number; queued: number; oldestMs: number } | null>(null);
    React.useEffect(() => {
        const sample = () => setStats(sync.fetchSlotStats());
        sample();
        const timer = setInterval(sample, 1_000);
        return () => clearInterval(timer);
    }, []);
    return stats;
}

/**
 * Samples the sync counters once a second and reports per-second rates.
 *
 * Rates rather than totals: a total says how long the App has been running, a rate says what it is
 * doing now — which is the question a device that gets warm raises.
 */
function useMetricRates(): MetricRates | null {
    const [rates, setRates] = React.useState<MetricRates | null>(null);
    React.useEffect(() => {
        let previous = { ...metrics };
        let at = Date.now();
        const timer = setInterval(() => {
            const now = Date.now();
            setRates(ratesSince(previous, metrics, now - at));
            previous = { ...metrics };
            at = now;
        }, 1_000);
        return () => clearInterval(timer);
    }, []);
    return rates;
}

/** How long ago, for a timestamp that may be missing. */
function formatTimeAgo(timestamp: number | null | undefined): string {
    if (!timestamp) {
        return '';
    }
    const seconds = Math.floor((Date.now() - timestamp) / 1000);
    if (seconds < 10) return 'Just now';
    if (seconds < 60) return `${seconds}s ago`;
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `${minutes}m ago`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours}h ago`;
    const days = Math.floor(hours / 24);
    return days < 7 ? `${days}d ago` : new Date(timestamp).toLocaleDateString();
}

/** The same indicator for every channel's connection state, so the rows can be compared. */
const PhaseIndicator = React.memo(function PhaseIndicator({ phase }: { phase: DaemonConnectionState['phase'] }) {
    const { theme } = useUnistyles();
    switch (phase) {
        case 'live':
            return <Ionicons name="checkmark-circle" size={22} color="#34C759" />;
        case 'opening':
            return <ActivityIndicator size="small" color={theme.colors.textSecondary} />;
        case 'retrying':
            return <Ionicons name="close-circle" size={22} color="#FF9500" />;
        default:
            return <Ionicons name="ellipse-outline" size={22} color="#8E8E93" />;
    }
});

/** What a set of connections amounts to, for a row that speaks for the whole route. */
function aggregatePhase(connections: DaemonConnectionState[]): DaemonConnectionState['phase'] {
    if (connections.some((state) => state.phase === 'live')) return 'live';
    if (connections.some((state) => state.phase === 'opening')) return 'opening';
    if (connections.some((state) => state.phase === 'retrying')) return 'retrying';
    return 'idle';
}

/** What a connection is doing, in words short enough for a row. */
function describePhase(state: DaemonConnectionState): string {
    switch (state.phase) {
        case 'live':
            return `up ${formatTimeAgo(state.connectedAt)}`;
        case 'retrying':
            return `dropped ${state.attempt ?? 0}×`;
        default:
            return state.phase;
    }
}

/** The relay itself: one connection, and what it is holding. */
/** A tag the relay holds that no key on this device matches. */
const RelayUnknownRow = React.memo(function RelayUnknownRow({ tag }: { tag: string }) {
    return (
        <Item
            title={`Relay · ${tag.slice(0, 8)}`}
            subtitle="Held by the relay, but this device has no key for it"
            detail="no key"
            rightElement={<Ionicons name="help-circle" size={22} color="#FF9500" />}
            showChevron={false}
        />
    );
});

export default function DevScreen() {
    const router = useRouter();
    const [debugMode, setDebugMode] = useLocalSettingMutable('debugMode');
    const [perfFrameProbe, setPerfFrameProbe] = useLocalSettingMutable('perfFrameProbe');
    const [iosNativeNetwork, setIosNativeNetwork] = useLocalSettingMutable('iosNativeNetwork');
    const iosNativeAvailable = isIosNativeNetworkingAvailable();
    const iosNativeApplied = isIosNativeNetworkingApplied();
    const iosNativeDiagnostics = React.useMemo(
        () => getIosNativeNetworkDiagnostics(),
        [iosNativeNetwork],
    );
    const [verboseLogging, setVerboseLogging] = React.useState(false);
    // The one LAN socket this device is holding, for the transport line under the LAN block.
    const lanSocket = Object.entries(useDaemonSockets()).find(([key, socket]) => key.endsWith(':lan') && socket.phase === 'live')?.[1];
    const socketStatus = useSocketStatus();
    const daemonSockets = useDaemonSockets();
    const lanSightingCount = Object.keys(useLanSightings()).length;
    const lanConnections = Object.values(daemonSockets).filter((state) => state.route === 'lan');
    const lanConnectedCount = lanConnections.filter((state) => state.phase === 'live').length;
    const lanPhase = aggregatePhase(lanConnections);
    const [channelPriority] = useLocalSettingMutable('channelPriority');
    const rates = useMetricRates();
    const fetchPool = useFetchPoolStats();
    const diagnostics = useChannelDiagnostics();
    const relayDirectory = useRelayDirectory();
    const relayUnknownTags = useRelayUnknownTags();
    const relayHubConnected = useRelayHubConnected();
    const relayEnabled = channelEnabled(channelPriority, 'relay');
    const anonymousId = sync.encryption!.anonID;
    const { theme } = useUnistyles();

    const handleEditServerUrl = async () => {
        const currentUrl = getServerUrl();

        const newUrl = await Modal.prompt(
            'Edit API Endpoint',
            'Enter the server URL:',
            {
                defaultValue: currentUrl,
                confirmText: 'Save'
            }
        );

        if (newUrl && newUrl !== currentUrl) {
            const validation = validateServerUrl(newUrl);
            if (validation.valid) {
                setServerUrl(newUrl);
                Modal.alert('Success', 'Server URL updated. Please restart the app for changes to take effect.');
            } else {
                Modal.alert('Invalid URL', validation.error || 'Please enter a valid URL');
            }
        }
    };

    const handleClearCache = async () => {
        const confirmed = await Modal.confirm(
            'Clear Cache',
            'Are you sure you want to clear all cached data?',
            { confirmText: 'Clear', destructive: true }
        );
        if (confirmed) {
            console.log('Cache cleared');
            Modal.alert('Success', 'Cache has been cleared');
        }
    };

    // Helper function to get socket status subtitle
    const getSocketStatusSubtitle = (): string => {
        const { status, lastConnectedAt, lastDisconnectedAt } = socketStatus;

        if (status === 'connected' && lastConnectedAt) {
            return `Connected ${formatTimeAgo(lastConnectedAt)}`;
        } else if ((status === 'disconnected' || status === 'error') && lastDisconnectedAt) {
            return `Last connected ${formatTimeAgo(lastDisconnectedAt)}`;
        } else if (status === 'connecting') {
            return 'Connecting to server...';
        }

        return 'No connection info';
    };

    // Socket status indicator component
    const SocketStatusIndicator = () => {
        switch (socketStatus.status) {
            case 'connected':
                return <Ionicons name="checkmark-circle" size={22} color="#34C759" />;
            case 'connecting':
                return <ActivityIndicator size="small" color={theme.colors.textSecondary} />;
            case 'error':
                return <Ionicons name="close-circle" size={22} color="#FF3B30" />;
            case 'disconnected':
                return <Ionicons name="close-circle" size={22} color="#FF9500" />;
            default:
                return <Ionicons name="help-circle" size={22} color="#8E8E93" />;
        }
    };

    const relayMachineCount = Object.keys(relayDirectory).length + relayUnknownTags.length;
    const relaySessionCount = Object.values(relayDirectory).reduce((total, entry) => total + entry.sessions.length, 0);

    return (
        <ItemList>
            {/* App Information */}
            <ItemGroup title="App Information">
                <Item
                    title="Version"
                    detail={Constants.expoConfig?.version || '1.0.0'}
                />
                <Item
                    title="Build Number"
                    detail={Application.nativeBuildVersion || 'N/A'}
                />
                <Item
                    title="SDK Version"
                    detail={Constants.expoConfig?.sdkVersion || 'Unknown'}
                />
                <Item
                    title="Platform"
                    detail={`${Constants.platform?.ios ? 'iOS' : 'Android'} ${Constants.systemVersion || ''}`}
                />
                <Item
                    title="Anonymous ID"
                    detail={anonymousId}
                />
            </ItemGroup>

            {/* Debug Options */}
            <ItemGroup title="Debug Options">
                <Item
                    title="Debug Mode"
                    rightElement={
                        <Switch
                            value={debugMode}
                            onValueChange={setDebugMode}
                        />
                    }
                    showChevron={false}
                />
                <Item
                    title="Verbose Logging"
                    subtitle="Log all network requests and responses"
                    rightElement={
                        <Switch
                            value={verboseLogging}
                            onValueChange={setVerboseLogging}
                        />
                    }
                    showChevron={false}
                />
                <Item
                    title="Frame Probe"
                    subtitle="Log frame pacing while a conversation is open"
                    rightElement={
                        <Switch
                            testID="dev-frame-probe"
                            value={perfFrameProbe}
                            onValueChange={setPerfFrameProbe}
                        />
                    }
                    showChevron={false}
                />
                <Item
                    title="View Logs"
                    icon={<Ionicons name="document-text-outline" size={28} color="#007AFF" />}
                    onPress={() => router.push('/dev/logs')}
                />
            </ItemGroup>

            {/* Component Demos */}
            <ItemGroup title="Component Demos">
                <Item
                    title="Device Info"
                    subtitle="Safe area insets and device parameters"
                    icon={<Ionicons name="phone-portrait-outline" size={28} color="#007AFF" />}
                    onPress={() => router.push('/dev/device-info')}
                />
                <Item
                    title="List Components"
                    subtitle="Demo of Item, ItemGroup, and ItemList"
                    icon={<Ionicons name="list-outline" size={28} color="#007AFF" />}
                    onPress={() => router.push('/dev/list-demo')}
                />
                <Item
                    title="Typography"
                    subtitle="All typography styles"
                    icon={<Ionicons name="text-outline" size={28} color="#007AFF" />}
                    onPress={() => router.push('/dev/typography')}
                />
                <Item
                    title="Colors"
                    subtitle="Color palette and themes"
                    icon={<Ionicons name="color-palette-outline" size={28} color="#007AFF" />}
                    onPress={() => router.push('/dev/colors')}
                />
                <Item
                    title="Message Demos"
                    subtitle="Various message types and components"
                    icon={<Ionicons name="chatbubbles-outline" size={28} color="#007AFF" />}
                    onPress={() => router.push('/dev/messages-demo')}
                    testID="dev-message-demos"
                />
                <Item
                    title="Chat Turns"
                    subtitle="Settled summaries, trace folding and capped tool runs"
                    icon={<Ionicons name="layers-outline" size={28} color="#007AFF" />}
                    onPress={() => router.push('/dev/chat-turns')}
                    testID="dev-chat-turns"
                />
                <Item
                    title="Orphan Turn History"
                    subtitle="Turn whose prompt fell outside the loaded window"
                    icon={<Ionicons name="layers-outline" size={28} color="#5856D6" />}
                    onPress={() => router.push('/dev/chat-turns?orphan=1')}
                    testID="dev-chat-turns-orphan"
                />
                <Item
                    title="TurnFold Baseline"
                    subtitle="Finished turn with tools, intermediate prose and a final answer"
                    icon={<Ionicons name="layers-outline" size={28} color="#5856D6" />}
                    onPress={() => router.push('/dev/turn-fold-baseline')}
                    testID="dev-turn-fold-baseline"
                />
                <Item
                    title="TurnFold Tool-only"
                    subtitle="Finished turn with no answer, for the last-step anchor"
                    icon={<Ionicons name="layers-outline" size={28} color="#5856D6" />}
                    onPress={() => router.push('/dev/turn-fold-baseline?state=tool-only')}
                    testID="dev-turn-fold-tool-only"
                />
                <Item
                    title="TurnFold Running"
                    subtitle="Live turn with an open tool call and no fold"
                    icon={<Ionicons name="layers-outline" size={28} color="#5856D6" />}
                    onPress={() => router.push('/dev/turn-fold-baseline?state=running')}
                    testID="dev-turn-fold-running"
                />
                <Item
                    title="TurnFold Waiting"
                    subtitle="A running wait keeps the clock in the live line"
                    icon={<Ionicons name="time-outline" size={28} color="#007AFF" />}
                    onPress={() => router.push('/dev/turn-fold-baseline?state=waiting')}
                    testID="dev-turn-fold-waiting"
                />
                <Item
                    title="TurnFold Mixed Summary"
                    subtitle="Searched / Fetched / Typed / Waited section kinds"
                    icon={<Ionicons name="git-network-outline" size={28} color="#007AFF" />}
                    onPress={() => router.push('/dev/turn-fold-baseline?state=mixed-summary')}
                    testID="dev-turn-fold-mixed-summary"
                />
                <Item
                    title="TurnFold Context Failure"
                    subtitle="Context overflow with the New chat action"
                    icon={<Ionicons name="layers-outline" size={28} color="#5856D6" />}
                    onPress={() => router.push('/dev/turn-fold-baseline?state=context-failure')}
                    testID="dev-turn-fold-context-failure"
                />
                <Item
                    title="TurnFold Switch Failure"
                    subtitle="Another composer model offers Switch and continue"
                    icon={<Ionicons name="layers-outline" size={28} color="#5856D6" />}
                    onPress={() => router.push('/dev/turn-fold-baseline?state=switch-failure')}
                    testID="dev-turn-fold-switch-failure"
                />
                <Item
                    title="TurnFold Shared Failure"
                    subtitle="Resolution shared from another device via metadata"
                    icon={<Ionicons name="layers-outline" size={28} color="#5856D6" />}
                    onPress={() => router.push('/dev/turn-fold-baseline?state=shared-failure')}
                    testID="dev-turn-fold-shared-failure"
                />
                <Item
                    title="TurnFold Question Alias"
                    subtitle="request_user_input renders and never folds"
                    icon={<Ionicons name="layers-outline" size={28} color="#5856D6" />}
                    onPress={() => router.push('/dev/turn-fold-baseline?state=question')}
                    testID="dev-turn-fold-question"
                />
                <Item
                    title="TurnFold Configuration"
                    subtitle="Mode-change notices before the answer"
                    icon={<Ionicons name="layers-outline" size={28} color="#5856D6" />}
                    onPress={() => router.push('/dev/turn-fold-baseline?state=configuration')}
                    testID="dev-turn-fold-configuration"
                />
                <Item
                    title="TurnFold Compaction"
                    subtitle="Standalone compaction activity and worked-for summary"
                    icon={<Ionicons name="layers-outline" size={28} color="#5856D6" />}
                    onPress={() => router.push('/dev/turn-fold-baseline?state=compaction')}
                    testID="dev-turn-fold-compaction"
                />
                <Item
                    title="Turn Fold: Failure outside window"
                    subtitle="Retry remains available without the opening prompt"
                    icon={<Ionicons name="alert-circle-outline" size={28} color="#007AFF" />}
                    onPress={() => router.push('/dev/turn-fold-baseline?state=outside-failure')}
                    testID="dev-turn-fold-outside-failure"
                />
                <Item
                    title="TurnFold Scroll Anchor"
                    subtitle="Opening a trace keeps the tapped control in place"
                    icon={<Ionicons name="layers-outline" size={28} color="#5856D6" />}
                    onPress={() => router.push('/dev/turn-fold-baseline?state=anchor')}
                    testID="dev-turn-fold-anchor"
                />
                <Item
                    title="Composer Status"
                    subtitle="Permission, activity badges and the context bar"
                    icon={<Ionicons name="options-outline" size={28} color="#007AFF" />}
                    onPress={() => router.push('/dev/composer-stop')}
                    testID="dev-composer-stop"
                />
                <Item
                    title="Provider Selector Fixture"
                    subtitle="Happy Harness provider profiles and Smart Profile choices"
                    icon={<Ionicons name="git-branch-outline" size={28} color="#5856D6" />}
                    onPress={() => router.push('/dev/happy-provider' as any)}
                    testID="dev-happy-provider-fixture"
                />
                <Item
                    title="Slash Command Fixture"
                    subtitle="Skill palette, insertion and immediate commands"
                    icon={<Ionicons name="code-slash-outline" size={28} color="#5856D6" />}
                    onPress={() => router.push('/dev/slash-commands')}
                    testID="dev-slash-commands-fixture"
                />
                <Item
                    title="Usage Page"
                    subtitle="Annual activity grid, provider accounts and plan windows"
                    icon={<Ionicons name="stats-chart-outline" size={28} color="#007AFF" />}
                    onPress={() => router.push('/dev/usage')}
                    testID="dev-usage"
                />
                <Item
                    title="Select Text"
                    subtitle="Read-only selectable text card"
                    icon={<Ionicons name="text-outline" size={28} color="#007AFF" />}
                    onPress={() => {
                        const textId = storeTempText(
                            'The quick brown fox jumps over the lazy dog.\n\n' +
                            'Select any part of this text; Copy in the header takes all of it.',
                        );
                        router.push(`/text-selection?textId=${textId}`);
                    }}
                    testID="dev-text-selection"
                />
                <Item
                    title="Inverted List Test"
                    subtitle="Test inverted FlatList with keyboard"
                    icon={<Ionicons name="swap-vertical-outline" size={28} color="#007AFF" />}
                    onPress={() => router.push('/dev/inverted-list')}
                />
                <Item
                    title="Tool Views"
                    subtitle="Tool call visualization components"
                    icon={<Ionicons name="construct-outline" size={28} color="#007AFF" />}
                    onPress={() => router.push('/dev/tools2')}
                    testID="dev-tools2"
                />
                <Item
                    title="Happy Harness Transcript"
                    subtitle="Agent API runs, grouped tools, turn summary and live turn"
                    icon={<Ionicons name="layers-outline" size={28} color="#5856D6" />}
                    onPress={() => router.push('/dev/happy-harness-transcript')}
                    testID="dev-happy-harness-transcript"
                />
                <Item
                    title="Happy Harness Presentations"
                    subtitle="All typed AgentWire presentation cards"
                    icon={<Ionicons name="sparkles-outline" size={28} color="#5856D6" />}
                    onPress={() => router.push('/dev/happy-harness-transcript?presentations=1')}
                    testID="dev-happy-harness-presentations"
                />
                <Item
                    title="Happy Harness Tool Detail"
                    subtitle="ToolWords rows and ToolDetail screens for untyped calls"
                    icon={<Ionicons name="construct-outline" size={28} color="#5856D6" />}
                    onPress={() => router.push('/dev/happy-harness-tool-detail' as any)}
                    testID="dev-happy-harness-tool-detail"
                />
                <Item
                    title="Happy Harness Question"
                    subtitle="Pending Agent API question card"
                    icon={<Ionicons name="help-circle-outline" size={28} color="#5856D6" />}
                    onPress={() => router.push('/dev/happy-harness-transcript?question=1')}
                    testID="dev-happy-harness-question"
                />
                <Item
                    title="Happy Harness Permission"
                    subtitle="Pending Agent API tool approval card"
                    icon={<Ionicons name="shield-checkmark-outline" size={28} color="#5856D6" />}
                    onPress={() => router.push('/dev/happy-harness-transcript?permission=1')}
                    testID="dev-happy-harness-permission"
                />
                <Item
                    title="Happy Harness History Paging"
                    subtitle="Load older Agent API runs from the top of the transcript"
                    icon={<Ionicons name="time-outline" size={28} color="#5856D6" />}
                    onPress={() => router.push('/dev/happy-harness-paging' as any)}
                    testID="dev-happy-harness-paging"
                />
                <Item
                    title="Happy Harness Subagent"
                    subtitle="Child transcript with pending steer and follow-up composer"
                    icon={<Ionicons name="git-branch-outline" size={28} color="#5856D6" />}
                    onPress={() => router.push('/dev/happy-harness-subagent')}
                    testID="dev-happy-harness-subagent"
                />
                <Item
                    title="Streaming Fixture"
                    subtitle="Streamed chunks merge into one bubble; reset replaces tentative text"
                    icon={<Ionicons name="pulse-outline" size={28} color="#007AFF" />}
                    onPress={() => router.push('/dev/streaming-fixture')}
                    testID="dev-streaming-fixture"
                />
                <Item
                    title="Tool Detail: Read"
                    subtitle="Structured file read with lines and truncation"
                    icon={<Ionicons name="document-text-outline" size={28} color="#007AFF" />}
                    onPress={() => router.push('/dev/tool-detail?kind=read')}
                    testID="dev-tool-detail-read"
                />
                <Item
                    title="Tool Detail: Read (session root)"
                    subtitle="Absolute file path resolved against the session root"
                    icon={<Ionicons name="document-text-outline" size={28} color="#007AFF" />}
                    onPress={() => router.push('/dev/tool-detail?kind=read-absolute&root=/demo')}
                    testID="dev-tool-detail-read-root"
                />
                <Item
                    title="Tool Detail: MCP"
                    subtitle="Server, arguments and capped result rows"
                    icon={<Ionicons name="extension-puzzle-outline" size={28} color="#007AFF" />}
                    onPress={() => router.push('/dev/tool-detail?kind=mcp')}
                    testID="dev-tool-detail-mcp"
                />
                <Item
                    title="Tool Detail: Skill"
                    subtitle="Skill name and arguments"
                    icon={<Ionicons name="flash-outline" size={28} color="#007AFF" />}
                    onPress={() => router.push('/dev/tool-detail?kind=skill')}
                    testID="dev-tool-detail-skill"
                />
                <Item
                    title="Tool Detail: read_file"
                    subtitle="Legacy Happy Harness structured read"
                    icon={<Ionicons name="document-text-outline" size={28} color="#007AFF" />}
                    onPress={() => router.push('/dev/tool-detail?kind=read-file')}
                    testID="dev-tool-detail-read-file"
                />
                <Item
                    title="Tool Detail: edit_file"
                    subtitle="Legacy Happy Harness diff detail"
                    icon={<Ionicons name="git-compare-outline" size={28} color="#007AFF" />}
                    onPress={() => router.push('/dev/tool-detail?kind=edit-file')}
                    testID="dev-tool-detail-edit-file"
                />
                <Item
                    title="Tool Detail: Write new file"
                    subtitle="Write listing with NEW +N badge"
                    icon={<Ionicons name="document-text-outline" size={28} color="#007AFF" />}
                    onPress={() => router.push('/dev/tool-detail?kind=write')}
                    testID="dev-tool-detail-write"
                />
                <Item
                    title="Compaction Detail"
                    subtitle="Context compaction before/after tokens and failure"
                    icon={<Ionicons name="funnel-outline" size={28} color="#007AFF" />}
                    onPress={() => router.push('/dev/compaction-detail')}
                    testID="dev-compaction-detail"
                />
                <Item
                    title="Tool Detail: apply_patch"
                    subtitle="Codex-surface freeform patch as per-file diffs"
                    icon={<Ionicons name="git-compare-outline" size={28} color="#007AFF" />}
                    onPress={() => router.push('/dev/tool-detail?kind=apply-patch')}
                    testID="dev-tool-detail-apply-patch"
                />
                <Item
                    title="Tool Detail: view_image"
                    subtitle="Codex-surface image preview with file facts"
                    icon={<Ionicons name="image-outline" size={28} color="#007AFF" />}
                    onPress={() => router.push('/dev/tool-detail?kind=view-image')}
                    testID="dev-tool-detail-view-image"
                />
                <Item
                    title="Tool Detail: search_files"
                    subtitle="Legacy Happy Harness search detail"
                    icon={<Ionicons name="search-outline" size={28} color="#007AFF" />}
                    onPress={() => router.push('/dev/tool-detail?kind=search-files')}
                    testID="dev-tool-detail-search-files"
                />
                <Item
                    title="Tool Detail: Glob"
                    subtitle="Structured file search results"
                    icon={<Ionicons name="search-outline" size={28} color="#007AFF" />}
                    onPress={() => router.push('/dev/tool-detail?kind=glob')}
                    testID="dev-tool-detail-glob"
                />
                <Item
                    title="Tool Detail: Grep"
                    subtitle="Structured content search results"
                    icon={<Ionicons name="search-outline" size={28} color="#007AFF" />}
                    onPress={() => router.push('/dev/tool-detail?kind=grep')}
                    testID="dev-tool-detail-grep"
                />
                <Item
                    title="Tool Detail: execute"
                    subtitle="Gemini shell command with stdout and stderr"
                    icon={<Ionicons name="terminal-outline" size={28} color="#007AFF" />}
                    onPress={() => router.push('/dev/tool-detail?kind=execute')}
                    testID="dev-tool-detail-execute"
                />
                <Item
                    title="Tool Detail: CodexPatch"
                    subtitle="Multi-file changes as per-file diffs"
                    icon={<Ionicons name="git-compare-outline" size={28} color="#007AFF" />}
                    onPress={() => router.push('/dev/tool-detail?kind=codex-patch')}
                    testID="dev-tool-detail-codex-patch"
                />
                <Item
                    title="Tool Detail: CodexBash"
                    subtitle="Terminal command with stdout and stderr"
                    icon={<Ionicons name="terminal-outline" size={28} color="#007AFF" />}
                    onPress={() => router.push('/dev/tool-detail?kind=codex-bash')}
                    testID="dev-tool-detail-codex-bash"
                />
                <Item
                    title="Tool Detail: Task tracking"
                    subtitle="TaskCreate/TaskUpdate checklist row"
                    icon={<Ionicons name="checkbox-outline" size={28} color="#007AFF" />}
                    onPress={() => router.push('/dev/tool-detail?kind=task')}
                    testID="dev-tool-detail-task"
                />
                <Item
                    title="Tool Detail: Task error"
                    subtitle="Failed task shows its error outcome"
                    icon={<Ionicons name="alert-circle-outline" size={28} color="#007AFF" />}
                    onPress={() => router.push('/dev/tool-detail?kind=task-error')}
                    testID="dev-tool-detail-task-error"
                />
                <Item
                    title="Tool Detail: ScheduleWakeup"
                    subtitle="Countdown to the scheduled wake"
                    icon={<Ionicons name="time-outline" size={28} color="#007AFF" />}
                    onPress={() => router.push('/dev/tool-detail?kind=wakeup')}
                    testID="dev-tool-detail-wakeup"
                />
                <Item
                    title="Tool Detail: Shell control"
                    subtitle="Running-shell input and output"
                    icon={<Ionicons name="terminal-outline" size={28} color="#007AFF" />}
                    onPress={() => router.push('/dev/tool-detail?kind=shell-control')}
                    testID="dev-tool-detail-shell-control"
                />
                <Item
                    title="Tool Detail: TodoWrite"
                    subtitle="Structured todo checklist with statuses"
                    icon={<Ionicons name="checkbox-outline" size={28} color="#007AFF" />}
                    onPress={() => router.push('/dev/tool-detail?kind=todo')}
                    testID="dev-tool-detail-todo"
                />
                <Item
                    title="Tool Detail: ExitPlanMode"
                    subtitle="Plan proposal rendered as markdown"
                    icon={<Ionicons name="map-outline" size={28} color="#007AFF" />}
                    onPress={() => router.push('/dev/tool-detail?kind=plan')}
                    testID="dev-tool-detail-plan"
                />
                <Item
                    title="Session Status Fixture"
                    subtitle="Live title sheen, background glyph and goal-free rows"
                    icon={<Ionicons name="pulse-outline" size={28} color="#007AFF" />}
                    onPress={() => router.push('/dev/session-status')}
                    testID="dev-session-status-fixture"
                />
                <Item
                    title="Shimmer View"
                    subtitle="Shimmer loading effects with masks"
                    icon={<Ionicons name="sparkles-outline" size={28} color="#007AFF" />}
                    onPress={() => router.push('/dev/shimmer-demo')}
                />
                <Item
                    title="Multi Text Input"
                    subtitle="Auto-growing multiline text input"
                    icon={<Ionicons name="create-outline" size={28} color="#007AFF" />}
                    onPress={() => router.push('/dev/multi-text-input')}
                />
                <Item
                    title="Input Styles"
                    subtitle="10+ different input field style variants"
                    icon={<Ionicons name="color-palette-outline" size={28} color="#007AFF" />}
                    onPress={() => router.push('/dev/input-styles')}
                />
                <Item
                    title="Modal System"
                    subtitle="Alert, confirm, and custom modals"
                    icon={<Ionicons name="albums-outline" size={28} color="#007AFF" />}
                    onPress={() => router.push('/dev/modal-demo')}
                />
                <Item
                    title="Unit Tests"
                    subtitle="Run tests in the app environment"
                    icon={<Ionicons name="flask-outline" size={28} color="#34C759" />}
                    onPress={() => router.push('/dev/tests')}
                    testID="dev-unit-tests"
                />
                <Item
                    title="Timeline Clustering"
                    subtitle="Debug task timeline clustering logic"
                    icon={<Ionicons name="git-branch-outline" size={28} color="#007AFF" />}
                    onPress={() => router.push('/dev/timeline-demo')}
                />
                <Item
                    title="Activity Rail Fixture"
                    subtitle="Populated goal, scheduled work, tasks and sub-agents"
                    icon={<Ionicons name="albums-outline" size={28} color="#FF9500" />}
                    onPress={() => router.push('/dev/activity-rail-demo')}
                    testID="dev-activity-rail-fixture"
                />
                <Item
                    title="Machine Git Authorization Fixture"
                    subtitle="Per-machine GitHub and Bitbucket authorization switches"
                    icon={<Ionicons name="key-outline" size={28} color="#5856D6" />}
                    onPress={() => router.push('/dev/git-authorization')}
                    testID="dev-git-authorization-fixture"
                />
                <Item
                    title="Session Inspector Fixture"
                    subtitle="Tabbed Activity / Session / Files / Diff column"
                    icon={<Ionicons name="grid-outline" size={28} color="#5856D6" />}
                    onPress={() => router.push('/dev/inspector-fixture')}
                    testID="dev-inspector-fixture"
                />
                <Item
                    title="Checkout Tabs Fixture"
                    subtitle="Sibling chats with a pending spawn placeholder"
                    icon={<Ionicons name="apps-outline" size={28} color="#5856D6" />}
                    onPress={() => router.push('/dev/checkout-tabs')}
                    testID="dev-checkout-tabs-fixture"
                />
                <Item
                    title="File Viewer Fixture"
                    subtitle="Two thousand lines, line gutter and wrap switch"
                    icon={<Ionicons name="document-text-outline" size={28} color="#5856D6" />}
                    onPress={() => router.push('/dev/file-viewer')}
                    testID="dev-file-viewer-fixture"
                />
                <Item
                    title="File Viewer Line Focus"
                    subtitle="Opens the fixture at line 750, column 12"
                    icon={<Ionicons name="locate-outline" size={28} color="#5856D6" />}
                    onPress={() => router.push('/dev/file-viewer?line=750&column=12')}
                    testID="dev-file-viewer-line"
                />
                <Item
                    title="Diff Text Fixture"
                    subtitle="Syntax colours, collapse show-more and new-file listing"
                    icon={<Ionicons name="git-compare-outline" size={28} color="#5856D6" />}
                    onPress={() => router.push('/dev/diff-text')}
                    testID="dev-diff-text-fixture"
                />
                <Item
                    title="Diff View Fixture"
                    subtitle="Fixed old/new gutters and the wrap switch"
                    icon={<Ionicons name="git-compare-outline" size={28} color="#5856D6" />}
                    onPress={() => router.push('/dev/diff-view')}
                    testID="dev-diff-view-fixture"
                />
                <Item
                    title="Unistyles Demo"
                    subtitle="React Native Unistyles features and capabilities"
                    icon={<Ionicons name="brush-outline" size={28} color="#FF6B6B" />}
                    onPress={() => router.push('/dev/unistyles-demo')}
                />
                <Item
                    title="QR Code Test"
                    subtitle="Test QR code generation with different parameters"
                    icon={<Ionicons name="qr-code-outline" size={28} color="#007AFF" />}
                    onPress={() => router.push('/dev/qr-test')}
                />
            </ItemGroup>

            {/* Test Features */}
            <ItemGroup title="Test Features" footer="These actions may affect app stability">
                <Item
                    title="Claude OAuth Test"
                    subtitle="Test Claude authentication flow"
                    icon={<Ionicons name="key-outline" size={28} color="#007AFF" />}
                    onPress={() => router.push('/settings/connect/claude')}
                />
                <Item
                    title="Test Crash"
                    subtitle="Trigger a test crash"
                    destructive={true}
                    icon={<Ionicons name="warning-outline" size={28} color="#FF3B30" />}
                    onPress={async () => {
                        const confirmed = await Modal.confirm(
                            'Test Crash',
                            'This will crash the app. Continue?',
                            { confirmText: 'Crash', destructive: true }
                        );
                        if (confirmed) {
                            throw new Error('Test crash triggered from dev menu');
                        }
                    }}
                />
                <Item
                    title="Clear Cache"
                    subtitle="Remove all cached data"
                    icon={<Ionicons name="trash-outline" size={28} color="#FF9500" />}
                    onPress={handleClearCache}
                />
                <Item
                    title="Reset Changelog"
                    subtitle="Show 'What's New' banner again"
                    icon={<Ionicons name="sparkles-outline" size={28} color="#007AFF" />}
                    onPress={() => {
                        // Set to latest - 1 so it shows as unread
                        // (setting to 0 triggers first-install logic that auto-marks as read)
                        const latest = getLatestVersion();
                        setLastViewedVersion(Math.max(0, latest - 1));
                        Modal.alert('Done', 'Changelog reset. Restart app to see the banner.');
                    }}
                />
                <Item
                    title="Reset App State"
                    subtitle="Clear all user data and preferences"
                    destructive={true}
                    icon={<Ionicons name="refresh-outline" size={28} color="#FF3B30" />}
                    onPress={async () => {
                        const confirmed = await Modal.confirm(
                            'Reset App',
                            'This will delete all data. Are you sure?',
                            { confirmText: 'Reset', destructive: true }
                        );
                        if (confirmed) {
                            console.log('App state reset');
                        }
                    }}
                />
            </ItemGroup>

            {/* System */}
            <ItemGroup title="System">
                <Item
                    title="Purchases"
                    subtitle="View subscriptions and entitlements"
                    icon={<Ionicons name="card-outline" size={28} color="#007AFF" />}
                    onPress={() => router.push('/dev/purchases')}
                />
                <Item
                    title="Expo Constants"
                    subtitle="View expoConfig, manifests, and system constants"
                    icon={<Ionicons name="information-circle-outline" size={28} color="#007AFF" />}
                    onPress={() => router.push('/dev/expo-constants')}
                />
            </ItemGroup>

            {/* Load: what the sync engine is doing right now, which is what a warm device is
                usually asking about. Counters, not a profiler — small enough to leave on. */}
            <ItemGroup title="Load">
                <Item
                    title="Store writes"
                    subtitle={`${formatRate(rates?.storeWrites)} writes/s · ${formatRate(rates?.messagesApplied)} messages/s applied`}
                    showChevron={false}
                />
                <Item
                    title="Daemon channel"
                    subtitle={`${formatRate(rates?.socketFrames)} socket frames/s · ${formatRate(rates?.entriesDecrypted)} entries/s decrypted`}
                    showChevron={false}
                />
                <Item
                    title="Message cache"
                    subtitle={rates
                        ? `${formatRate(rates.cacheSaves)} saves/s · ${(rates.cacheBytes / 1024).toFixed(1)} KB/s of state serialised`
                        : 'sampling…'}
                    showChevron={false}
                />
                <Item
                    title="Open session channel"
                    subtitle={diagnostics
                        ? `${diagnostics.channel} · window ${diagnostics.window} · ${diagnostics.hasOlder ? 'older available' : 'complete'}`
                        : 'No session is open'}
                    detail={diagnostics
                        ? `head ${diagnostics.logHead ?? '—'} · read ${diagnostics.readTo ?? '—'} · pushed ${diagnostics.pushedTo ?? '—'}`
                        : undefined}
                    showChevron={false}
                />
                <Item
                    title="Fetch pool"
                    subtitle={fetchPool
                        ? `${fetchPool.inFlight}/5 in flight · ${fetchPool.queued} queued${fetchPool.oldestMs > 5_000 ? ` · oldest held ${(fetchPool.oldestMs / 1000).toFixed(0)}s` : ''}`
                        : 'sampling…'}
                    showChevron={false}
                />
            </ItemGroup>

            {/* Network */}
            <ItemGroup
                title="Network"
                footer="Reachability and use are different things: a daemon can be advertising while no session is using it — the socket only opens for a session whose machine is on this network and whose CLI declared it can serve one. So an idle socket is not a broken one."
            >
                <Item
                    testID="dev-network-diagnostics"
                    title="Network Diagnostics"
                    subtitle="Socket, probe, watchdog, network type and connection event trace"
                    icon={<Ionicons name="pulse-outline" size={28} color="#5856D6" />}
                    onPress={() => router.push('/dev/network')}
                />
                <Item
                    testID="dev-channels"
                    title="Channel Priority"
                    subtitle="The order every decision is made in — a channel is on when it is in the list"
                    detail={channelPriority.map((c) => c === 'lan' ? 'LAN' : c === 'relay' ? 'Relay' : 'Server').join(' › ')}
                    icon={<Ionicons name="git-branch-outline" size={28} color="#007AFF" />}
                    onPress={() => router.push('/dev/channels')}
                />
                <Item
                    testID="dev-ios-native-network"
                    title="Native Network"
                    subtitle={
                        (Platform.OS !== 'ios' && Platform.OS !== 'macos')
                            ? 'iOS/macOS only'
                            : !iosNativeAvailable
                                ? 'Native module not linked'
                                : iosNativeNetwork
                                    ? (iosNativeApplied
                                        ? 'Active: NSURLSession + URLSessionWebSocketTask'
                                        : 'Enabled; restart Happy to apply')
                                    : 'Legacy RN network stack'
                    }
                    detail={iosNativeDiagnostics?.path
                        ? `${iosNativeDiagnostics.path.interface}${iosNativeDiagnostics.path.expensive ? ' · expensive' : ''}${iosNativeDiagnostics.path.constrained ? ' · constrained' : ''}`
                        : undefined}
                    icon={<Ionicons name="wifi-outline" size={28} color="#007AFF" />}
                    rightElement={
                        <Switch
                            testID="dev-ios-native-network-toggle"
                            value={iosNativeNetwork}
                            disabled={(Platform.OS !== 'ios' && Platform.OS !== 'macos') || !iosNativeAvailable}
                            onValueChange={(value) => {
                                setIosNativeNetwork(value);
                                if (doesIosNativeNetworkSettingNeedRestart(value)) {
                                    Modal.alert(
                                        'Restart required',
                                        'Native network is applied at app launch. Restart Happy to apply this change.',
                                    );
                                }
                            }}
                        />
                    }
                    showChevron={false}
                />
                <ChannelBlock
                    channel="lan"
                    liveness={
                        <Item
                            title="LAN Socket"
                            subtitle={lanSocket
                                ? `${lanSocket.baseUrl} · up ${formatTimeAgo(lanSocket.connectedAt)}`
                                : 'No daemon on this network is serving an open channel'}
                            detail={lanSocket ? 'live' : 'off'}
                            rightElement={lanSocket
                                ? <Ionicons name="checkmark-circle" size={22} color="#34C759" />
                                : <Ionicons name="close-circle" size={22} color="#8E8E93" />}
                            showChevron={false}
                        />
                    }
                />
                <ChannelBlock channel="relay" />
                <ChannelBlock
                    channel="server"
                    liveness={
                        <Item
                            title="Server Socket"
                            subtitle={getSocketStatusSubtitle()}
                            detail={socketStatus.status}
                            rightElement={<SocketStatusIndicator />}
                            showChevron={false}
                        />
                    }
                >
                    <Item
                        title="API Endpoint"
                        subtitle="The server this device talks to"
                        detail={getServerUrl()}
                        onPress={handleEditServerUrl}
                    />
                </ChannelBlock>
                {relayUnknownTags.map((tag) => (
                    <RelayUnknownRow key={tag} tag={tag} />
                ))}
            </ItemGroup>
        </ItemList>
    );
}
