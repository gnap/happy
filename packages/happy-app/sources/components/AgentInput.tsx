import type { SessionChannel } from '@/sync/lan/types';
import { Ionicons, Octicons } from '@expo/vector-icons';
import * as React from 'react';
import { View, Platform, useWindowDimensions, ViewStyle, Text, ActivityIndicator, TouchableWithoutFeedback, Image as RNImage, Pressable } from 'react-native';
import { Image } from 'expo-image';
import { layout } from './layout';
import { MultiTextInput, KeyPressEvent } from './MultiTextInput';
import { Typography } from '@/constants/Typography';
import { PermissionMode, ModelMode } from './PermissionModeSelector';
import { hapticsLight, hapticsError } from './haptics';
import { StatusDot } from './StatusDot';
import { CHANNEL_ICONS } from '@/sync/machinePresence';
import type { GoalStatus } from '@/utils/goalUtils';
import { SessionActivityBadges } from '@/components/SessionActivityBadges';
import type { ActivityTask } from '@/utils/activityTasks';
import { useActiveWord } from './autocomplete/useActiveWord';
import { useActiveSuggestions } from './autocomplete/useActiveSuggestions';
import { AgentInputAutocomplete } from './AgentInputAutocomplete';
import { FloatingOverlay } from './FloatingOverlay';
import { GlassSurface } from './GlassSurface';
import { Switch } from './Switch';
import { TextInputState, MultiTextInputHandle } from './MultiTextInput';
import { applySuggestion } from './autocomplete/applySuggestion';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { useSetting } from '@/sync/storage';
import { hackMode, hackModes } from '@/sync/modeHacks';
import { Theme } from '@/theme';
import { t } from '@/text';
import type { AgentState } from '@/sync/storageTypes';
import { Metadata } from '@/sync/storageTypes';

import { AIBackendProfile, getProfileEnvironmentVariables, validateProfileForAgent } from '@/sync/settings';
import { getBuiltInProfile, getProfilesForAgent } from '@/sync/profileUtils';
import { useRouter } from 'expo-router';

/** Sandbox isolation level — controls OS-level file system and network sandboxing per-session. */
export type SandboxIsolationLevel = 'off' | 'strict' | 'workspace' | 'custom';

interface AgentInputProps {
    /** True when the wide layout's right rail owns the activity, so the composer badges stay off. */
    activityInRail?: boolean;
    /** Opens the activity sidebar on narrow iOS layouts; badges call this instead of opening bubbles. */
    onOpenActivity?: () => void;
    /** Whether this session runs in the desktop session, and whether one is available now. */
    desktopState?: { required: boolean; available: boolean } | null;
    value: string;
    placeholder: string;
    onChangeText: (text: string) => void;
    sessionId?: string;
    onSend: () => void;
    sendIcon?: React.ReactNode;
    onMicPress?: () => void;
    isMicActive?: boolean;
    permissionMode?: PermissionMode | null;
    availableModes?: PermissionMode[];
    onPermissionModeChange?: (mode: PermissionMode) => void;
    modelMode?: ModelMode | null;
    availableModels?: ModelMode[];
    onModelModeChange?: (mode: ModelMode) => void;
    thinkingLevel?: 'auto' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | null;
    onThinkingLevelChange?: (level: 'auto' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | null) => void;
    /** The effort values the harness advertises; absent keeps the shared scale. */
    availableEffortLevels?: Array<'auto' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'>;
    maxMode?: boolean;
    onMaxModeChange?: (enabled: boolean) => void;
    metadata?: Metadata | null;
    onAbort?: () => void | Promise<void>;
    showAbortButton?: boolean;
    connectionStatus?: {
        text: string;
        color: string;
        dotColor: string;
        isPulsing?: boolean;
        /**
         * How the session is being reached; when given, its glyph replaces the plain dot.
         *
         * `link` is that channel's own connection to the machine. It can be reconnecting while the
         * session still reads over the channel — reachable, not linked — and the glyph is coloured
         * by it so the input bar and the app header cannot say different things about the LAN.
         */
        channel?: { kind: SessionChannel; pinned: boolean; link?: 'connected' | 'connecting' | 'off' | null };
        cliStatus?: {
            claude: boolean | null;
            codex: boolean | null;
            cursor?: boolean | null;
            gemini?: boolean | null;
        };
        /**
         * Background tasks the CLI is still running, so the turn is still open.
         *
         * The status line otherwise says the turn finished, because a result did arrive — the CLI
         * just cannot end the stream while these are live. Showing them is what separates "waiting
         * on something" from "stopped answering".
         *
         * The full task shape, because the kinds differ in what they carry — a shell task has a
         * command, a subagent an agent type — and a narrower type here would read as though those
         * were never sent, when the CLI forwards them.
         */
        backgroundTasks?: ActivityTask[] | null;
        /** Canonical sub-agent records, shown beside the other activity. */
        subagents?: AgentState['subagents'] | null;
        /** Pending scheduled jobs (Claude cron tasks), from agentState. */
        crons?: Record<string, { schedule: string; recurring: boolean; nextFireAt?: number; prompt?: string }> | null;
        /** Whether this session runs in the desktop session, and whether one is available now. */
        desktopState?: { required: boolean; available: boolean } | null;
        /** Current /goal condition, when the session has one. Shown inside the activity badge. */
        goal?: { status: GoalStatus; condition: string } | null;
    };
    autocompletePrefixes: string[];
    autocompleteSuggestions: (query: string) => Promise<{ key: string, text: string, component: React.ElementType }[]>;
    usageData?: {
        inputTokens?: number;
        outputTokens?: number;
        cacheCreation?: number;
        cacheRead?: number;
        /** Cache creation breakdown by TTL tier from Claude API. */
        cacheCreationBreakdown?: {
            ephemeral5m: number;
            ephemeral1h: number;
        };
        contextSize: number;
        /** CLI /context counters — when present, display these instead of turn-end usage. */
        contextWindowTokens?: number;
        contextPct?: number;
        contextBreakdown?: {
            systemPrompt: number;
            systemTools: number;
            customAgents: number;
            skills: number;
            messages: number;
            freeSpace: number;
        };
    };
    alwaysShowContextSize?: boolean;
    maxContextSize?: number;
    agentType?: 'claude' | 'codex' | 'cursor' | 'cursor-acp' | 'gemini' | 'agy';
    onAgentClick?: () => void;
    machineName?: string | null;
    onMachineClick?: () => void;
    currentPath?: string | null;
    onPathClick?: () => void;
    isSendDisabled?: boolean;
    isSending?: boolean;
    minHeight?: number;
    profileId?: string | null;
    onProfileChange?: (profileId: string | null) => void;
    sandboxIsolation?: SandboxIsolationLevel;
    onSandboxIsolationChange?: (level: SandboxIsolationLevel) => void;
    onAttach?: () => void;
    onAttachCamera?: () => void;
    onAttachFile?: () => void;
    attachments?: { name: string; width?: number; height?: number; data: string; mimeType: string; size: number }[];
    onRemoveAttachment?: (index: number) => void;
}

const DEFAULT_MAX_CONTEXT_SIZE = 200000;

const stylesheet = StyleSheet.create((theme, runtime) => ({
    container: {
        alignItems: 'center',
        paddingBottom: 8,
        paddingTop: 8,
    },
    innerContainer: {
        width: '100%',
        position: 'relative',
    },
    unifiedPanel: {
        borderWidth: 1,
        borderColor: 'transparent',
        borderRadius: Platform.select({ default: 16, android: 20 }),
        overflow: 'hidden',
        paddingVertical: 1,
        paddingBottom: 7,
        paddingHorizontal: 7,
    },
    unifiedPanelFocused: {
        borderColor: theme.colors.divider,
    },
    inputContainer: {
        flexDirection: 'row',
        alignItems: 'center',
        borderWidth: 0,
        paddingLeft: 8,
        paddingRight: 8,
        paddingVertical: 4,
        minHeight: 40,
    },

    // Overlay styles
    autocompleteOverlay: {
        position: 'absolute',
        bottom: '100%',
        left: 0,
        right: 0,
        marginBottom: 8,
        zIndex: 1000,
    },
    settingsOverlay: {
        position: 'absolute',
        bottom: '100%',
        right: 0,
        width: 320,
        marginBottom: 8,
        zIndex: 1000,
    },
    attachOverlay: {
        position: 'absolute',
        bottom: '100%',
        left: 0,
        width: 240,
        marginBottom: 10,
        zIndex: 1000,
    },
    modelOverlay: {
        position: 'absolute',
        bottom: '100%',
        right: 0,
        width: 260,
        marginBottom: 10,
        zIndex: 1000,
    },
    modelMenuRow: {
        flexDirection: 'row',
        alignItems: 'center',
        minHeight: 44,
        marginHorizontal: 8,
        borderRadius: 14,
        paddingHorizontal: 12,
        gap: 8,
    },
    modelMenuLabel: {
        fontSize: 17,
        color: theme.colors.text,
        ...Typography.default(),
    },
    modelMenuOption: {
        flexDirection: 'row',
        alignItems: 'center',
        minHeight: 44,
        marginHorizontal: 8,
        borderRadius: 14,
        paddingHorizontal: 12,
    },
    modelMenuCheck: {
        width: 23,
        alignItems: 'center',
        justifyContent: 'center',
    },
    modelMenuOptionText: {
        flex: 1,
        fontSize: 17,
        color: theme.colors.text,
        ...Typography.default(),
    },
    attachRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 12,
        minHeight: 44,
        marginHorizontal: 8,
        borderRadius: 14,
        paddingHorizontal: 12,
    },
    attachRowText: {
        fontSize: 17,
        color: theme.colors.text,
        ...Typography.default(),
    },
    overlayBackdrop: {
        position: 'absolute',
        top: -1000,
        left: -1000,
        right: -1000,
        bottom: -1000,
        zIndex: 999,
    },
    overlaySection: {
        paddingVertical: 8,
    },
    overlaySectionTitle: {
        fontSize: 12,
        fontWeight: '600',
        color: theme.colors.textSecondary,
        paddingHorizontal: 16,
        paddingBottom: 4,
        ...Typography.default('semiBold'),
    },
    overlayDivider: {
        height: 1,
        backgroundColor: theme.colors.divider,
        marginHorizontal: 16,
    },

    // Selection styles
    selectionItem: {
        flexDirection: 'row',
        alignItems: 'center',
        paddingHorizontal: 16,
        paddingVertical: 8,
        backgroundColor: 'transparent',
    },
    selectionItemPressed: {
        backgroundColor: theme.colors.surfacePressed,
    },
    radioButton: {
        width: 16,
        height: 16,
        borderRadius: 8,
        borderWidth: 2,
        alignItems: 'center',
        justifyContent: 'center',
        marginRight: 12,
    },
    radioButtonActive: {
        borderColor: theme.colors.radio.active,
    },
    radioButtonInactive: {
        borderColor: theme.colors.radio.inactive,
    },
    radioButtonDot: {
        width: 6,
        height: 6,
        borderRadius: 3,
        backgroundColor: theme.colors.radio.dot,
    },
    selectionLabel: {
        fontSize: 14,
        ...Typography.default(),
    },
    selectionLabelActive: {
        color: theme.colors.radio.active,
    },
    selectionLabelInactive: {
        color: theme.colors.text,
    },

    // Status styles
    statusContainer: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingHorizontal: 16,
        paddingBottom: 4,
    },
    statusRow: {
        flexDirection: 'row',
        alignItems: 'center',
    },
    statusText: {
        fontSize: 11,
        ...Typography.default(),
    },
    permissionModeContainer: {
        flexDirection: 'column',
        alignItems: 'flex-end',
    },
    permissionModeText: {
        fontSize: 11,
        ...Typography.default(),
    },
    contextWarningText: {
        fontSize: 11,
        marginLeft: 8,
        ...Typography.default(),
    },

    // Button styles
    fileAttachment: {
        width: '100%',
        height: '100%',
        alignItems: 'center',
        justifyContent: 'center',
        paddingHorizontal: 4,
        gap: 3,
    },
    fileAttachmentName: {
        fontSize: 9,
        lineHeight: 11,
        textAlign: 'center',
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    actionButtonsContainer: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingHorizontal: 0,
    },
    actionButtonsLeft: {
        flexDirection: 'row',
        gap: 8,
        flex: 1,
        overflow: 'hidden',
    },
    composerSelectors: {
        flexDirection: 'row',
        alignItems: 'center',
        flexShrink: 0,
        gap: 10,
        marginRight: 6,
    },
    selectorButton: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 3,
        maxWidth: 200,
        height: 32,
        paddingHorizontal: 4,
        borderRadius: 8,
    },
    selectorText: {
        fontSize: 12,
        color: theme.colors.textSecondary,
        ...Typography.default('semiBold'),
    },
    actionButton: {
        flexDirection: 'row',
        alignItems: 'center',
        borderRadius: Platform.select({ default: 16, android: 20 }),
        paddingHorizontal: 8,
        paddingVertical: 6,
        justifyContent: 'center',
        height: 32,
    },
    actionButtonPressed: {
        opacity: 0.7,
    },
    actionButtonIcon: {
        color: theme.colors.button.secondary.tint,
    },
    sendButton: {
        width: 32,
        height: 32,
        borderRadius: 16,
        justifyContent: 'center',
        alignItems: 'center',
        flexShrink: 0,
        marginLeft: 8,
    },
    sendButtonActive: {
        backgroundColor: theme.colors.button.primary.background,
    },
    sendButtonStop: {
        backgroundColor: theme.colors.surfaceHighest,
    },
    stopGlyph: {
        width: 14,
        height: 14,
        borderRadius: 4,
        backgroundColor: theme.colors.text,
    },
    sendButtonInactive: {
        backgroundColor: theme.colors.button.primary.disabled,
    },
    sendButtonInner: {
        width: '100%',
        height: '100%',
        alignItems: 'center',
        justifyContent: 'center',
    },
    sendButtonInnerPressed: {
        opacity: 0.7,
    },
    sendButtonIcon: {
        color: theme.colors.button.primary.tint,
    },
}));

const getContextWarning = (contextSize: number, maxContextSize: number, alwaysShow: boolean = false, theme: Theme, contextPct?: number) => {
    const percentageRemaining = contextPct
        ? Math.max(0, Math.min(100, 100 - contextPct))
        : Math.max(0, Math.min(100, 100 - (contextSize / maxContextSize) * 100));

    if (percentageRemaining <= 5) {
        return { text: t('agentInput.context.remaining', { percent: Math.round(percentageRemaining) }), color: theme.colors.warningCritical };
    } else if (percentageRemaining <= 10) {
        return { text: t('agentInput.context.remaining', { percent: Math.round(percentageRemaining) }), color: theme.colors.warning };
    } else if (alwaysShow) {
        return { text: t('agentInput.context.remaining', { percent: Math.round(percentageRemaining) }), color: theme.colors.warning };
    }
    return null;
};

const formatTokens = (n: number) => n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}K` : String(n);

const BREAKDOWN_LABELS: Record<string, string> = {
    systemPrompt: 'System Prompt',
    systemTools: 'System Tools',
    customAgents: 'Custom Agents',
    skills: 'Skills',
    messages: 'Messages',
    freeSpace: 'Free Space',
};

const ContextBreakdown = React.memo(({ breakdown }: { breakdown: NonNullable<AgentInputProps['usageData']>['contextBreakdown'] }) => {
    const { theme } = useUnistyles();
    if (!breakdown) return null;
    return (
        <View style={{ padding: 12, gap: 5 }}>
            {(Object.keys(BREAKDOWN_LABELS) as (keyof typeof BREAKDOWN_LABELS)[]).map((key) => {
                const value = (breakdown as Record<string, number>)[key];
                if (value === undefined) return null;
                return (
                    <View key={key} style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                        <Text style={{ fontSize: 12, color: theme.colors.textSecondary, ...Typography.default() }}>
                            {BREAKDOWN_LABELS[key]}
                        </Text>
                        <Text style={{ fontSize: 12, color: theme.colors.text, ...Typography.mono(), marginLeft: 16 }}>
                            {formatTokens(value)}
                        </Text>
                    </View>
                );
            })}
        </View>
    );
});

/** The last summary this logged, so the composer's channel appears once per change. */
let lastComposerChannelLogged: string | null = null;

const THINKING_LEVELS = ['auto', 'low', 'medium', 'high', 'xhigh', 'max'] as const;

export const AgentInput = React.memo(React.forwardRef<MultiTextInputHandle, AgentInputProps>((props, ref) => {
    const styles = stylesheet;
    const { theme } = useUnistyles();
    const screenWidth = useWindowDimensions().width;
    /**
     * The channel glyph's own colour: its link, not the session's state.
     *
     * The dot used to be drawn entirely in the session status colour, so a LAN session whose socket
     * was reconnecting looked exactly like a healthy one — while its messages were going out over
     * the server. The text beside it still says what the session is doing; the glyph says how the
     * channel it names is doing.
     */
    const channelLink = props.connectionStatus?.channel?.link ?? null;
    const channelTint = channelLink === 'connected' ? theme.colors.status.connected
        : channelLink === 'connecting' ? theme.colors.status.connecting
            : channelLink === 'off' ? theme.colors.status.disconnected
                : null;
    // What the glyph beside the composer decided, once per change — the same question the header's
    // icons answer, asked about the session on screen. "The icon is blue and the LAN works" is only
    // diagnosable if the glyph says which channel it named and what that channel's link was.
    const channelSummary = props.connectionStatus?.channel
        ? `${props.connectionStatus.channel.kind}=${channelLink ?? 'no-link'}${props.connectionStatus.channel.pinned ? ' (pinned)' : ''}`
        : null;
    if (channelSummary !== null && channelSummary !== lastComposerChannelLogged) {
        lastComposerChannelLogged = channelSummary;
        console.log(`🔌 composer channel: ${channelSummary}`);
    }

    const hasText = props.value.trim().length > 0;
    /** The primary circle is Stop while a turn runs and there is nothing to send. */
    const primaryIsStop = !hasText && !props.isSending && Boolean(props.showAbortButton && props.onAbort);
    /** A live session's composer, where session-level settings live in its info page. */
    const isSessionComposer = Boolean(props.sessionId);
    /** The native split: compact card below 700 points, desktop controls above. */
    const isWideComposer = screenWidth > 700;

    // Use metadata.flavor for existing sessions, agentType prop for new sessions
    const isClaude = props.metadata?.flavor === 'claude' || props.agentType === 'claude';
    const isCodex = props.metadata?.flavor === 'codex' || props.agentType === 'codex';
    const isCursor = props.metadata?.flavor === 'cursor' || props.metadata?.flavor === 'acp-cursor' || props.agentType === 'cursor' || props.agentType === 'cursor-acp';
    const isGemini = props.metadata?.flavor === 'gemini' || props.agentType === 'gemini';
    const isAgy = props.metadata?.flavor === 'agy' || props.agentType === 'agy';
    /**
     * Claude's effort scale belongs to the harness, not to one model: Default
     * defers the model choice to the CLI but still takes an effort, which is
     * why the selector can read `Default · Medium`. Antigravity publishes its
     * own `thought_level` values, so it uses the same selector with the levels
     * the session advertises.
     */
    const modelSupportsEffort = (isClaude || isAgy)
        && props.onThinkingLevelChange !== undefined
        && props.modelMode !== null
        && props.modelMode !== undefined;
    const effortLevels = props.availableEffortLevels && props.availableEffortLevels.length > 0
        ? props.availableEffortLevels
        : THINKING_LEVELS;
    const currentEffortLabel = (props.thinkingLevel ?? 'auto').replace(/^./, (c) => c.toUpperCase());
    const displayPermissionMode = React.useMemo(() => (
        props.permissionMode ? hackMode(props.permissionMode) : null
    ), [props.permissionMode]);
    const permissionModeKey = displayPermissionMode?.key ?? 'default';
    const availableModes = React.useMemo(() => (
        hackModes(props.availableModes ?? [])
    ), [props.availableModes]);
    const availableModels = props.availableModels ?? [];
    const isSandboxEnabled = React.useMemo(() => {
        const sandbox = props.metadata?.sandbox as unknown;
        if (!sandbox) {
            return false;
        }
        if (typeof sandbox === 'object' && sandbox !== null && 'enabled' in sandbox) {
            return Boolean((sandbox as { enabled?: unknown }).enabled);
        }
        return true;
    }, [props.metadata?.sandbox]);
    const withSandboxSuffix = React.useCallback((label: string, modeKey?: string) => {
        if (!isSandboxEnabled) {
            return label;
        }
        // Blue color on the yolo label itself replaces the "(sandboxed)" suffix
        if (modeKey === 'bypassPermissions' || modeKey === 'yolo') {
            return label;
        }
        return label;
    }, [isSandboxEnabled]);

    const router = useRouter();
    const customProfiles = useSetting('profiles');
    const availableProfiles = React.useMemo(
        () => getProfilesForAgent(customProfiles, props.agentType),
        [customProfiles, props.agentType],
    );
    const currentProfile = React.useMemo(() => {
        if (!props.profileId) return null;
        const profile = customProfiles.find(p => p.id === props.profileId)
            ?? getBuiltInProfile(props.profileId);
        // A stored profile can outlive the choice that made sense for it — edited later, or the
        // session's agent changed. Showing it as active would also mean its env keeps going out.
        if (profile && props.agentType && !validateProfileForAgent(profile, props.agentType)) {
            return null;
        }
        return profile;
    }, [customProfiles, props.profileId, props.agentType]);
    // Available even with no profiles yet: "None" and "Manage profiles…" keep
    // the env-profile menu reachable from the composer.
    const showProfileControls = !!props.onProfileChange;
    const hasActiveProfile = !!props.profileId && !!currentProfile;

    // Calculate context warning - use CLI /context pct when available
    const contextPct = props.usageData?.contextPct;
    const effectiveMaxContext = props.usageData?.contextWindowTokens ?? props.maxContextSize ?? DEFAULT_MAX_CONTEXT_SIZE;
    const contextWarning = props.usageData?.contextSize
        ? getContextWarning(props.usageData.contextSize, effectiveMaxContext, props.alwaysShowContextSize ?? false, theme, contextPct)
        : null;

    // Progress bar fill level: use contextPct from CLI, or calculate
    const contextFillPct = contextPct ?? (props.usageData?.contextSize && effectiveMaxContext > 0
        ? Math.min(100, (props.usageData.contextSize / effectiveMaxContext) * 100)
        : 0);
    const showContextBar = contextFillPct > 0 && (props.alwaysShowContextSize || contextFillPct >= 70);
    const contextBarColor = contextFillPct >= 95 ? theme.colors.warningCritical
        : contextFillPct >= 80 ? theme.colors.warning
        : theme.colors.textSecondary;
    const [showContextBreakdown, setShowContextBreakdown] = React.useState(false);
    const contextLeaveTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null);

    const agentInputEnterToSend = useSetting('agentInputEnterToSend');


    // Abort button state
    const [isAborting, setIsAborting] = React.useState(false);
    const inputRef = React.useRef<MultiTextInputHandle>(null);

    // Forward ref to the MultiTextInput
    React.useImperativeHandle(ref, () => inputRef.current!, []);

    // Autocomplete state - track text and selection together
    const [inputState, setInputState] = React.useState<TextInputState>({
        text: props.value,
        selection: { start: 0, end: 0 }
    });
    const [inputFocused, setInputFocused] = React.useState(false);

    // Handle combined text and selection state changes
    const handleInputStateChange = React.useCallback((newState: TextInputState) => {
        // console.log('📝 Input state changed:', JSON.stringify(newState));
        setInputState(newState);
    }, []);

    // Use the tracked selection from inputState
    const activeWord = useActiveWord(inputState.text, inputState.selection, props.autocompletePrefixes);
    // Using default options: clampSelection=true, autoSelectFirst=true, wrapAround=true
    // To customize: useActiveSuggestions(activeWord, props.autocompleteSuggestions, { clampSelection: false, wrapAround: false })
    const [suggestions, selected, moveUp, moveDown] = useActiveSuggestions(activeWord, props.autocompleteSuggestions, { clampSelection: true, wrapAround: true });

    // Debug logging
    // React.useEffect(() => {
    //     console.log('🔍 Autocomplete Debug:', JSON.stringify({
    //         value: props.value,
    //         inputState,
    //         activeWord,
    //         suggestionsCount: suggestions.length,
    //         selected,
    //         prefixes: props.autocompletePrefixes
    //     }, null, 2));
    // }, [props.value, inputState, activeWord, suggestions.length, selected]);

    // Handle suggestion selection
    const handleSuggestionSelect = React.useCallback((index: number) => {
        if (!suggestions[index] || !inputRef.current) return;

        const suggestion = suggestions[index];

        // Apply the suggestion
        const result = applySuggestion(
            inputState.text,
            inputState.selection,
            suggestion.text,
            props.autocompletePrefixes,
            true // add space after
        );

        // Use imperative API to set text and selection
        inputRef.current.setTextAndSelection(result.text, {
            start: result.cursorPosition,
            end: result.cursorPosition
        });

        // console.log('Selected suggestion:', suggestion.text);

        // Small haptic feedback
        hapticsLight();
    }, [suggestions, inputState, props.autocompletePrefixes]);

    // Settings modal state
    const [showSettings, setShowSettings] = React.useState(false);
    const [showModelMenu, setShowModelMenu] = React.useState(false);
    const [modelPanel, setModelPanel] = React.useState<'main' | 'profile' | 'model' | 'effort'>('main');
    const [showAttachMenu, setShowAttachMenu] = React.useState(false);

    // Handle settings button press
    const handleAttachPress = React.useCallback(() => {
        hapticsLight();
        if (!props.onAttachFile && !props.onAttachCamera) {
            props.onAttach?.();
            return;
        }
        setShowAttachMenu((open) => !open);
    }, [props.onAttach, props.onAttachCamera, props.onAttachFile]);

    const choosePhotos = React.useCallback(() => {
        setShowAttachMenu(false);
        props.onAttach?.();
    }, [props.onAttach]);

    const chooseCamera = React.useCallback(() => {
        setShowAttachMenu(false);
        props.onAttachCamera?.();
    }, [props.onAttachCamera]);

    const chooseFiles = React.useCallback(() => {
        setShowAttachMenu(false);
        props.onAttachFile?.();
    }, [props.onAttachFile]);

    const handleSettingsPress = React.useCallback(() => {
        hapticsLight();
        setShowModelMenu(false);
        setShowSettings(prev => !prev);
    }, []);

    const handleModelSettingsPress = () => {
        hapticsLight();
        setShowSettings(false);
        setModelPanel('main');
        setShowModelMenu(prev => !prev);
    };

    // Sandbox isolation picker state
    const [showSandboxIsolation, setShowSandboxIsolation] = React.useState(false);

    const handleSandboxIsolationPress = React.useCallback(() => {
        hapticsLight();
        setShowSandboxIsolation(prev => !prev);
    }, []);

    const handleSandboxIsolationSelect = React.useCallback((level: SandboxIsolationLevel) => {
        hapticsLight();
        props.onSandboxIsolationChange?.(level);
        setShowSandboxIsolation(false);
    }, [props.onSandboxIsolationChange]);

    // Handle settings selection
    const handleSettingsSelect = React.useCallback((mode: PermissionMode) => {
        hapticsLight();
        props.onPermissionModeChange?.(mode);
        // Close the menu after choosing: its backdrop is full-screen and would otherwise keep
        // intercepting the composer — including the stop button during the next turn.
        setShowSettings(false);
    }, [props.onPermissionModeChange]);

    // Handle abort button press
    const handleAbortPress = React.useCallback(async () => {
        if (!props.onAbort) return;

        hapticsError();
        setIsAborting(true);
        const startTime = Date.now();

        try {
            await props.onAbort?.();

            // Ensure minimum 300ms loading time
            const elapsed = Date.now() - startTime;
            if (elapsed < 300) {
                await new Promise(resolve => setTimeout(resolve, 300 - elapsed));
            }
        } catch (error) {
            console.error('Abort RPC call failed:', error);
        } finally {
            setIsAborting(false);
        }
    }, [props.onAbort]);

    // Handle keyboard navigation
    const handleKeyPress = React.useCallback((event: KeyPressEvent): boolean => {
        // Handle autocomplete navigation first
        if (suggestions.length > 0) {
            if (event.key === 'ArrowUp') {
                moveUp();
                return true;
            } else if (event.key === 'ArrowDown') {
                moveDown();
                return true;
            } else if ((event.key === 'Enter' || (event.key === 'Tab' && !event.shiftKey))) {
                // Both Enter and Tab select the current suggestion
                // If none selected (selected === -1), select the first one
                const indexToSelect = selected >= 0 ? selected : 0;
                handleSuggestionSelect(indexToSelect);
                return true;
            } else if (event.key === 'Escape') {
                // Clear suggestions by collapsing selection (triggers activeWord to clear)
                if (inputRef.current) {
                    const cursorPos = inputState.selection.start;
                    inputRef.current.setTextAndSelection(inputState.text, {
                        start: cursorPos,
                        end: cursorPos
                    });
                }
                return true;
            }
        }

        // Handle Escape for abort when no suggestions are visible
        if (event.key === 'Escape' && props.showAbortButton && props.onAbort && !isAborting) {
            handleAbortPress();
            return true;
        }

        // Original key handling
        if (Platform.OS === 'web') {
            if (agentInputEnterToSend && event.key === 'Enter' && !event.shiftKey) {
                if (props.value.trim()) {
                    props.onSend();
                    return true; // Key was handled
                }
            }
            // Handle Shift+Tab for permission mode switching
            if (event.key === 'Tab' && event.shiftKey && props.onPermissionModeChange && availableModes.length > 0) {
                const currentIndex = availableModes.findIndex((mode) => mode.key === permissionModeKey);
                const nextIndex = ((currentIndex >= 0 ? currentIndex : 0) + 1) % availableModes.length;
                props.onPermissionModeChange(availableModes[nextIndex]);
                hapticsLight();
                return true; // Key was handled, prevent default tab behavior
            }

        }
        return false; // Key was not handled
    }, [suggestions, moveUp, moveDown, selected, handleSuggestionSelect, props.showAbortButton, props.onAbort, isAborting, handleAbortPress, agentInputEnterToSend, props.value, props.onSend, props.onPermissionModeChange, availableModes, permissionModeKey]);




    const renderAttachButton = (onPress?: () => void) => (
        <Pressable
            testID="composer-attach"
            onPress={onPress}
            hitSlop={{ top: 5, bottom: 10, left: 4, right: 4 }}
            style={(p) => ({
                flexDirection: 'row',
                alignItems: 'center',
                justifyContent: 'center',
                height: 32,
                width: 32,
                borderRadius: Platform.select({ default: 16, android: 20 }),
                opacity: p.pressed ? 0.7 : 1,
            })}
        >
            <Ionicons name="add" size={20} color={theme.colors.button.secondary.tint} />
            {(props.attachments?.length ?? 0) > 0 && (
                <View
                    testID="composer-attach-count"
                    pointerEvents="none"
                    style={{
                        position: 'absolute',
                        top: -2,
                        right: -2,
                        minWidth: 14,
                        height: 14,
                        paddingHorizontal: 3,
                        borderRadius: 7,
                        alignItems: 'center',
                        justifyContent: 'center',
                        backgroundColor: theme.colors.button.primary.background,
                    }}
                >
                    <Text style={{ fontSize: 9, lineHeight: 11, color: theme.colors.button.primary.tint, ...Typography.default('semiBold') }}>
                        {props.attachments!.length}
                    </Text>
                </View>
            )}
        </Pressable>
    );

    const renderModelSelector = (onPress?: () => void) => (
        <Pressable
            testID="composer-model-selector"
            onPress={onPress}
            hitSlop={{ top: 6, bottom: 6, left: 4, right: 4 }}
            style={(p) => [styles.selectorButton, { opacity: p.pressed ? 0.6 : 1 }]}
        >
            <Text style={styles.selectorText} numberOfLines={1}>
                {[
                    hasActiveProfile ? currentProfile!.name : null,
                    props.modelMode?.name,
                    modelSupportsEffort && props.thinkingLevel != null && props.thinkingLevel !== 'auto'
                        ? currentEffortLabel
                        : null,
                ].filter(Boolean).join(' · ')}
            </Text>
            <Ionicons name="chevron-down" size={10} color={theme.colors.textSecondary} />
        </Pressable>
    );

    return (
        <View style={[
            styles.container,
            { paddingHorizontal: screenWidth > 700 ? 16 : 8 }
        ]}>
            <View style={styles.innerContainer}>
                {/* Autocomplete suggestions overlay */}
                {suggestions.length > 0 && (
                    <View style={[
                        styles.autocompleteOverlay,
                        { paddingHorizontal: screenWidth > 700 ? 0 : 8 }
                    ]}>
                        <AgentInputAutocomplete
                            suggestions={suggestions.map(s => {
                                const Component = s.component;
                                return <Component key={s.key} />;
                            })}
                            selectedIndex={selected}
                            onSelect={handleSuggestionSelect}
                            itemHeight={48}
                        />
                    </View>
                )}

                {/* Attach menu: a small popover over the "+", not a system alert. */}
                {showAttachMenu && (
                    <>
                        <TouchableWithoutFeedback onPress={() => setShowAttachMenu(false)}>
                            <View style={styles.overlayBackdrop} />
                        </TouchableWithoutFeedback>
                        <View style={[styles.attachOverlay, { width: Math.min(240, screenWidth - 16) }]}>
                            <FloatingOverlay variant="glass" maxHeight={180} keyboardShouldPersistTaps="always">
                                {props.onAttach && (
                                    <Pressable
                                        testID="attach-photos"
                                        onPress={choosePhotos}
                                        style={({ pressed }) => [styles.attachRow, pressed && { backgroundColor: theme.colors.surfacePressed }]}
                                    >
                                        <Ionicons name="images-outline" size={19} color={theme.colors.textSecondary} />
                                        <Text style={styles.attachRowText}>{t('agentInput.attachPhotos')}</Text>
                                    </Pressable>
                                )}
                                {props.onAttach && (props.onAttachCamera && Platform.OS !== 'web' || props.onAttachFile) && (
                                    <View style={{ height: StyleSheet.hairlineWidth, backgroundColor: theme.colors.divider, marginLeft: 51, marginRight: 20, marginTop: 5 }} />
                                )}
                                {props.onAttachCamera && Platform.OS !== 'web' && (
                                    <Pressable
                                        testID="attach-camera"
                                        onPress={chooseCamera}
                                        style={({ pressed }) => [styles.attachRow, pressed && { backgroundColor: theme.colors.surfacePressed }]}
                                    >
                                        <Ionicons name="camera-outline" size={19} color={theme.colors.textSecondary} />
                                        <Text style={styles.attachRowText}>{t('agentInput.attachCamera')}</Text>
                                    </Pressable>
                                )}
                                {(props.onAttach || (props.onAttachCamera && Platform.OS !== 'web')) && props.onAttachFile && (
                                    <View style={{ height: StyleSheet.hairlineWidth, backgroundColor: theme.colors.divider, marginLeft: 51, marginRight: 20, marginTop: 5 }} />
                                )}
                                {props.onAttachFile && (
                                    <Pressable
                                        testID="attach-files"
                                        onPress={chooseFiles}
                                        style={({ pressed }) => [styles.attachRow, pressed && { backgroundColor: theme.colors.surfacePressed }]}
                                    >
                                        <Ionicons name="document-outline" size={19} color={theme.colors.textSecondary} />
                                        <Text style={styles.attachRowText}>{t('agentInput.attachFiles')}</Text>
                                    </Pressable>
                                )}
                            </FloatingOverlay>
                        </View>
                    </>
                )}

                {/* Model menu: a two-level menu like desktop's ComposerModelControl.
                    Main shows Model and Effort; each opens its own list. */}
                {showModelMenu && (
                    <>
                        <TouchableWithoutFeedback onPress={() => modelPanel === 'main' ? setShowModelMenu(false) : setModelPanel('main')}>
                            <View style={styles.overlayBackdrop} />
                        </TouchableWithoutFeedback>
                        <View style={[styles.modelOverlay, { width: Math.min(240, screenWidth - 16) }]}>
                            <FloatingOverlay variant="glass" maxHeight={420} keyboardShouldPersistTaps="always">
                                {modelPanel === 'main' ? (
                                    <>
                                        {showProfileControls && (
                                            <>
                                                <Pressable
                                                    testID="model-menu-profile"
                                                    onPress={() => setModelPanel('profile')}
                                                    style={({ pressed }) => [styles.modelMenuRow, pressed && { backgroundColor: theme.colors.surfacePressed }]}
                                                >
                                                    <Text style={styles.modelMenuLabel}>{t('agentInput.profileLabel')}</Text>
                                                    <Ionicons name="chevron-forward" size={13} color={theme.colors.textSecondary} />
                                                </Pressable>
                                            </>
                                        )}
                                        <Pressable
                                            testID="model-menu-model"
                                            onPress={() => setModelPanel('model')}
                                            style={({ pressed }) => [styles.modelMenuRow, pressed && { backgroundColor: theme.colors.surfacePressed }]}
                                        >
                                            <Text style={styles.modelMenuLabel}>{t('agentInput.modelLabel')}</Text>
                                            <Ionicons name="chevron-forward" size={13} color={theme.colors.textSecondary} />
                                        </Pressable>
                                        {modelSupportsEffort && (
                                            <Pressable
                                                testID="model-menu-effort"
                                                onPress={() => setModelPanel('effort')}
                                                style={({ pressed }) => [styles.modelMenuRow, pressed && { backgroundColor: theme.colors.surfacePressed }]}
                                            >
                                                <Text style={styles.modelMenuLabel}>{t('agentInput.effortLabel')}</Text>
                                                <Ionicons name="chevron-forward" size={13} color={theme.colors.textSecondary} />
                                            </Pressable>
                                        )}
                                    </>
                                ) : (
                                    <>
                                        {modelPanel === 'profile' ? (
                                            <>
                                                <Pressable
                                                    testID="profile-option-none"
                                                    onPress={() => {
                                                        hapticsLight();
                                                        props.onProfileChange?.(null);
                                                        setShowModelMenu(false);
                                                    }}
                                                    style={({ pressed }) => [styles.modelMenuOption, pressed && { backgroundColor: theme.colors.surfacePressed }]}
                                                >
                                                    <View style={styles.modelMenuCheck}>
                                                        {!props.profileId && <Ionicons name="checkmark" size={15} color={theme.colors.text} />}
                                                    </View>
                                                    <Text style={styles.modelMenuOptionText}>{t('agentInput.profile.none')}</Text>
                                                </Pressable>
                                                {availableProfiles.map((profile) => (
                                                    <Pressable
                                                        key={profile.id}
                                                        testID={`profile-option-${profile.id}`}
                                                        onPress={() => {
                                                            hapticsLight();
                                                            props.onProfileChange?.(profile.id);
                                                            setShowModelMenu(false);
                                                        }}
                                                        style={({ pressed }) => [styles.modelMenuOption, pressed && { backgroundColor: theme.colors.surfacePressed }]}
                                                    >
                                                        <View style={styles.modelMenuCheck}>
                                                            {props.profileId === profile.id && <Ionicons name="checkmark" size={15} color={theme.colors.text} />}
                                                        </View>
                                                        <Text style={styles.modelMenuOptionText} numberOfLines={1}>{profile.name}</Text>
                                                    </Pressable>
                                                ))}
                                                <View style={{ height: StyleSheet.hairlineWidth, backgroundColor: theme.colors.divider, marginHorizontal: 20, marginTop: 5 }} />
                                                <Pressable
                                                    testID="profile-manage"
                                                    onPress={() => {
                                                        hapticsLight();
                                                        setShowModelMenu(false);
                                                        router.push('/settings/profiles');
                                                    }}
                                                    style={({ pressed }) => [styles.modelMenuOption, pressed && { backgroundColor: theme.colors.surfacePressed }]}
                                                >
                                                    <View style={styles.modelMenuCheck} />
                                                    <Text style={[styles.modelMenuOptionText, { color: theme.colors.textSecondary }]}>
                                                        {t('agentInput.profile.manage')}
                                                    </Text>
                                                </Pressable>
                                            </>
                                        ) : modelPanel === 'model'
                                            ? availableModels.map((model) => {
                                                const selected = props.modelMode?.key === model.key;
                                                return (
                                                    <Pressable
                                                        key={model.key}
                                                        testID={`model-option-${model.key}`}
                                                        onPress={() => {
                                                            hapticsLight();
                                                            props.onModelModeChange?.(model);
                                                            setShowModelMenu(false);
                                                        }}
                                                        style={({ pressed }) => [styles.modelMenuOption, pressed && { backgroundColor: theme.colors.surfacePressed }]}
                                                    >
                                                        <View style={styles.modelMenuCheck}>
                                                            {selected && <Ionicons name="checkmark" size={15} color={theme.colors.text} />}
                                                        </View>
                                                        <Text style={styles.modelMenuOptionText} numberOfLines={1}>{model.name}</Text>
                                                    </Pressable>
                                                );
                                            })
                                            : effortLevels.map((level) => {
                                                const selected = (props.thinkingLevel ?? null) === level || (props.thinkingLevel == null && level === 'auto');
                                                return (
                                                    <Pressable
                                                        key={level}
                                                        testID={`effort-option-${level}`}
                                                        onPress={() => {
                                                            hapticsLight();
                                                            props.onThinkingLevelChange?.(level);
                                                            setShowModelMenu(false);
                                                        }}
                                                        style={({ pressed }) => [styles.modelMenuOption, pressed && { backgroundColor: theme.colors.surfacePressed }]}
                                                    >
                                                        <View style={styles.modelMenuCheck}>
                                                            {selected && <Ionicons name="checkmark" size={15} color={theme.colors.text} />}
                                                        </View>
                                                        <Text style={styles.modelMenuOptionText}>
                                                            {level.replace(/^./, (c) => c.toUpperCase())}
                                                        </Text>
                                                    </Pressable>
                                                );
                                            })}
                                    </>
                                )}
                            </FloatingOverlay>
                        </View>
                    </>
                )}

                {/* Settings overlay */}
                {showSettings && (
                    <>
                        <TouchableWithoutFeedback onPress={() => setShowSettings(false)}>
                            <View style={styles.overlayBackdrop} />
                        </TouchableWithoutFeedback>
                        <View style={[
                            styles.settingsOverlay,
                            {
                                width: Math.min(250, screenWidth - 16),
                                paddingHorizontal: screenWidth > 700 ? 0 : 8,
                            }
                        ]}>
                            <FloatingOverlay maxHeight={400} keyboardShouldPersistTaps="always">
                                {/* Permission Mode Section (the wizard's gear sheet) */}
                                <View style={styles.overlaySection}>
                                    <Text style={styles.overlaySectionTitle}>
                                        {isCodex ? t('agentInput.codexPermissionMode.title') : isCursor ? t('agentInput.cursorPermissionMode.title') : isGemini ? t('agentInput.geminiPermissionMode.title') : t('agentInput.permissionMode.title')}
                                    </Text>
                                    {availableModes.map((mode) => {
                                        const isSelected = permissionModeKey === mode.key;

                                        return (
                                            <Pressable
                                                key={mode.key}
                                                onPress={() => handleSettingsSelect(mode)}
                                                style={({ pressed }) => ({
                                                    flexDirection: 'row',
                                                    alignItems: 'center',
                                                    minHeight: 44,
                                                    marginHorizontal: 8,
                                                    borderRadius: 14,
                                                    paddingHorizontal: 12,
                                                    backgroundColor: pressed ? theme.colors.surfacePressed : 'transparent'
                                                })}
                                            >
                                                <View style={{
                                                    width: 23,
                                                    alignItems: 'center',
                                                    justifyContent: 'center',
                                                }}>
                                                    {isSelected && (
                                                        <Ionicons
                                                            name="checkmark"
                                                            size={15}
                                                            color={theme.colors.text}
                                                        />
                                                    )}
                                                </View>
                                                <View style={{ flex: 1 }}>
                                                    <Text style={{
                                                        fontSize: 17,
                                                        color: theme.colors.text,
                                                        ...Typography.default()
                                                    }}>
                                                        {withSandboxSuffix(mode.name, mode.key)}
                                                    </Text>
                                                    {!!mode.description && (
                                                        <Text style={{
                                                            fontSize: 13,
                                                            color: theme.colors.textSecondary,
                                                            ...Typography.default()
                                                        }}>
                                                            {mode.description}
                                                        </Text>
                                                    )}
                                                </View>
                                            </Pressable>
                                        );
                                    })}
                                </View>

                                {/* A session's model and effort live in the one selector
                                    below the composer; the gear is permission only. The
                                    wizard still needs them in its settings sheet. */}
                                {!isSessionComposer && (
                                <>
                                {/* Divider */}
                                <View style={{
                                    height: 1,
                                    backgroundColor: theme.colors.divider,
                                    marginHorizontal: 16
                                }} />

                                {/* Model Section */}
                                <View style={{ paddingVertical: 6 }}>
                                    <View style={{
                                        flexDirection: 'row',
                                        alignItems: 'center',
                                        justifyContent: 'space-between',
                                        paddingHorizontal: 16,
                                        paddingBottom: 3,
                                    }}>
                                        <Text style={{
                                            fontSize: 11,
                                            fontWeight: '600',
                                            color: theme.colors.textSecondary,
                                            letterSpacing: 0.7,
                                            ...Typography.default('semiBold')
                                        }}>
                                            {t('agentInput.model.title')}
                                        </Text>
                                        {isCursor && props.onMaxModeChange && (
                                            <View style={{
                                                flexDirection: 'row',
                                                alignItems: 'center',
                                                gap: 8,
                                            }}>
                                                <Text style={{
                                                    fontSize: 12,
                                                    color: theme.colors.textSecondary,
                                                    ...Typography.default()
                                                }}>
                                                    {t('agentInput.model.maxMode')}
                                                </Text>
                                                <Switch
                                                    value={props.maxMode ?? false}
                                                    onValueChange={(value) => {
                                                        hapticsLight();
                                                        props.onMaxModeChange?.(value);
                                                    }}
                                                />
                                            </View>
                                        )}
                                    </View>
                                    {availableModels.length > 0 ? (
                                        availableModels.map((model) => {
                                            const isSelected = props.modelMode?.key === model.key;

                                            return (
                                                <Pressable
                                                    key={model.key}
                                                    onPress={() => {
                                                        hapticsLight();
                                                        props.onModelModeChange?.(model);
                                                    }}
                                                    style={({ pressed }) => ({
                                                        flexDirection: 'row',
                                                        alignItems: 'center',
                                                        paddingHorizontal: 16,
                                                        paddingVertical: 9,
                                                        backgroundColor: pressed ? theme.colors.surfacePressed : 'transparent'
                                                    })}
                                                >
                                                    <View style={{
                                                        width: 18,
                                                        height: 18,
                                                        alignItems: 'center',
                                                        justifyContent: 'center',
                                                        marginRight: 8
                                                    }}>
                                                        {isSelected && (
                                                            <Ionicons name="checkmark" size={15} color={theme.colors.text} />
                                                        )}
                                                    </View>
                                                    <Text style={{
                                                        flex: 1,
                                                        fontSize: 15,
                                                        fontWeight: isSelected ? '600' : '400',
                                                        color: theme.colors.text,
                                                        ...Typography.default(isSelected ? 'semiBold' : undefined)
                                                    }} numberOfLines={1}>
                                                        {model.name}
                                                    </Text>
                                                </Pressable>
                                            );
                                        })
                                    ) : (
                                        <Text style={{
                                            fontSize: 13,
                                            color: theme.colors.textSecondary,
                                            paddingHorizontal: 16,
                                            paddingVertical: 8,
                                            ...Typography.default()
                                        }}>
                                            {t('agentInput.model.configureInCli')}
                                        </Text>
                                    )}
                                </View>

                                {modelSupportsEffort && (
                                    <>
                                        <View style={{
                                            height: 1,
                                            backgroundColor: theme.colors.divider,
                                            marginHorizontal: 16
                                        }} />
                                        <View style={{ paddingVertical: 6 }}>
                                            <Text style={{
                                                fontSize: 11,
                                                fontWeight: '600',
                                                color: theme.colors.textSecondary,
                                                paddingHorizontal: 16,
                                                paddingBottom: 3,
                                                letterSpacing: 0.7,
                                                textTransform: 'uppercase',
                                                ...Typography.default('semiBold')
                                            }}>
                                                {t('agentInput.thinkingEffort')}
                                            </Text>
                                            <View style={{ flexDirection: 'row', gap: 8, flexWrap: 'wrap', paddingHorizontal: 16 }}>
                                                {(['auto', 'low', 'medium', 'high', 'xhigh', 'max'] as const).map((level) => {
                                                    const isActive = (props.thinkingLevel ?? null) === level || (props.thinkingLevel == null && level === 'auto');
                                                    return (
                                                        <Pressable
                                                            key={level}
                                                            onPress={() => props.onThinkingLevelChange?.(isActive ? null : level)}
                                                            hitSlop={{ top: 6, bottom: 6, left: 4, right: 4 }}
                                                        >
                                                            <Text style={{
                                                                fontSize: 12,
                                                                fontWeight: isActive ? '600' : '400',
                                                                color: isActive ? theme.colors.text : theme.colors.textSecondary,
                                                                ...Typography.default(isActive ? 'semiBold' : undefined),
                                                            }}>
                                                                {level.replace(/^./, (c) => c.toUpperCase())}
                                                            </Text>
                                                        </Pressable>
                                                    );
                                                })}
                                            </View>
                                        </View>
                                    </>
                                )}
                                </>
                                )}

                            </FloatingOverlay>
                        </View>
                    </>
                )}

                {/* Connection status, context warning, and permission mode */}
                {(props.connectionStatus || contextWarning || props.usageData?.contextSize || displayPermissionMode || props.modelMode) && (
                    <View style={{
                        flexDirection: 'row',
                        alignItems: 'center',
                        justifyContent: 'space-between',
                        paddingHorizontal: 16,
                        paddingBottom: 4,
                        minHeight: 20, // Fixed minimum height to prevent jumping
                    }}>
                        <View style={{ flexDirection: 'row', alignItems: 'center', flex: 1, gap: 11 }}>
                            {props.connectionStatus && (
                                <>
                                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
                                        <StatusDot
                                            color={channelTint ?? props.connectionStatus.dotColor}
                                            isPulsing={props.connectionStatus.isPulsing}
                                            size={props.connectionStatus.channel ? 12 : 6}
                                            icon={props.connectionStatus.channel ? CHANNEL_ICONS[props.connectionStatus.channel.kind] : undefined}
                                        />
                                        {props.connectionStatus.channel?.pinned && (
                                            <Ionicons name="pin" size={9} color={channelTint ?? props.connectionStatus.dotColor} />
                                        )}
                                        <Text style={{
                                            fontSize: 11,
                                            color: props.connectionStatus.color,
                                            ...Typography.default()
                                        }}>
                                            {props.connectionStatus.text}
                                        </Text>
                                    </View>
                                    {/* CLI Status - only shown when provided (wizard only) */}
                                    {props.connectionStatus.cliStatus && (
                                        <>
                                            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
                                                <Text style={{
                                                    fontSize: 11,
                                                    color: props.connectionStatus.cliStatus.claude
                                                        ? theme.colors.success
                                                        : theme.colors.textDestructive,
                                                    ...Typography.default()
                                                }}>
                                                    {props.connectionStatus.cliStatus.claude ? '✓' : '✗'}
                                                </Text>
                                                <Text style={{
                                                    fontSize: 11,
                                                    color: props.connectionStatus.cliStatus.claude
                                                        ? theme.colors.success
                                                        : theme.colors.textDestructive,
                                                    ...Typography.default()
                                                }}>
                                                    claude
                                                </Text>
                                            </View>
                                            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
                                                <Text style={{
                                                    fontSize: 11,
                                                    color: props.connectionStatus.cliStatus.codex
                                                        ? theme.colors.success
                                                        : theme.colors.textDestructive,
                                                    ...Typography.default()
                                                }}>
                                                    {props.connectionStatus.cliStatus.codex ? '✓' : '✗'}
                                                </Text>
                                                <Text style={{
                                                    fontSize: 11,
                                                    color: props.connectionStatus.cliStatus.codex
                                                        ? theme.colors.success
                                                        : theme.colors.textDestructive,
                                                    ...Typography.default()
                                                }}>
                                                    codex
                                                </Text>
                                            </View>
                                            {props.connectionStatus.cliStatus.cursor !== undefined && (
                                                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
                                                    <Text style={{
                                                        fontSize: 11,
                                                        color: props.connectionStatus.cliStatus.cursor
                                                            ? theme.colors.success
                                                            : theme.colors.textDestructive,
                                                        ...Typography.default()
                                                    }}>
                                                        {props.connectionStatus.cliStatus.cursor ? '✓' : '✗'}
                                                    </Text>
                                                    <Text style={{
                                                        fontSize: 11,
                                                        color: props.connectionStatus.cliStatus.cursor
                                                            ? theme.colors.success
                                                            : theme.colors.textDestructive,
                                                        ...Typography.default()
                                                    }}>
                                                        cursor
                                                    </Text>
                                                </View>
                                            )}
                                            {props.connectionStatus.cliStatus.gemini !== undefined && (
                                                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
                                                    <Text style={{
                                                        fontSize: 11,
                                                        color: props.connectionStatus.cliStatus.gemini
                                                            ? theme.colors.success
                                                            : theme.colors.textDestructive,
                                                        ...Typography.default()
                                                    }}>
                                                        {props.connectionStatus.cliStatus.gemini ? '✓' : '✗'}
                                                    </Text>
                                                    <Text style={{
                                                        fontSize: 11,
                                                        color: props.connectionStatus.cliStatus.gemini
                                                            ? theme.colors.success
                                                            : theme.colors.textDestructive,
                                                        ...Typography.default()
                                                    }}>
                                                        gemini
                                                    </Text>
                                                </View>
                                            )}
                                        </>
                                    )}
                                    {/* Everything the session has in flight — the goal it is aiming
                                        at and the work it started — as one count; the details are a
                                        hover (desktop) or a long press (phone) away. */}
                                    {!props.activityInRail ? (
                                        <SessionActivityBadges
                                            tasks={props.connectionStatus.backgroundTasks}
                                            subagents={props.connectionStatus.subagents}
                                            goal={props.connectionStatus.goal}
                                            crons={props.connectionStatus.crons}
                                            interactive
                                            onOpen={props.onOpenActivity}
                                        />
                                    ) : null}
                                </>
                            )}
                            {(contextWarning || props.usageData?.contextSize) && (
                                <>
                                    <View
                                        {...(Platform.OS === 'web' ? {
                                            onMouseEnter: () => {
                                                if (contextLeaveTimer.current) {
                                                    clearTimeout(contextLeaveTimer.current);
                                                    contextLeaveTimer.current = null;
                                                }
                                                setShowContextBreakdown(true);
                                            },
                                            onMouseLeave: () => {
                                                contextLeaveTimer.current = setTimeout(() => {
                                                    setShowContextBreakdown(false);
                                                }, 200);
                                            },
                                        } : {})}
                                    >
                                        <Pressable
                                            onLongPress={Platform.OS !== 'web'
                                                ? () => setShowContextBreakdown(true)
                                                : undefined}
                                            delayLongPress={400}
                                            style={({ pressed }) => ({
                                                opacity: pressed ? 0.6 : 1,
                                            })}
                                        >
                                            <Text style={{
                                                fontSize: 11,
                                                color: contextWarning?.color ?? theme.colors.textSecondary,
                                                marginLeft: props.connectionStatus ? 8 : 0,
                                                ...Typography.default()
                                            }}>
                                                {!props.usageData?.contextSize && props.connectionStatus ? '• ' : ''}
                                                {props.usageData?.contextSize
                                                    ? (props.usageData.contextSize >= 1_000_000
                                                        ? `${(props.usageData.contextSize / 1_000_000).toFixed(1)}M`
                                                        : props.usageData.contextSize >= 1000
                                                        ? `${Math.round(props.usageData.contextSize / 1000)}K`
                                                        : String(props.usageData.contextSize))
                                                    : ''}
                                                {props.usageData?.contextSize && props.usageData?.contextWindowTokens
                                                    ? ` / ${props.usageData.contextWindowTokens >= 1_000_000
                                                        ? `${(props.usageData.contextWindowTokens / 1_000_000).toFixed(1)}M`
                                                        : `${Math.round(props.usageData.contextWindowTokens / 1000)}K`}`
                                                    : ''}
                                                {props.usageData?.contextSize && contextPct ? ` (${contextPct}%)` : ''}
                                            </Text>
                                        </Pressable>
                                    </View>
                                    {showContextBreakdown && (
                                        <>
                                            {Platform.OS !== 'web' && (
                                                <TouchableWithoutFeedback onPress={() => setShowContextBreakdown(false)}>
                                                    <View style={{
                                                        position: 'absolute',
                                                        top: -500, left: -200, right: -200, bottom: -500,
                                                        zIndex: 1000,
                                                    }} />
                                                </TouchableWithoutFeedback>
                                            )}
                                            <View style={{
                                                position: 'absolute',
                                                bottom: '100%',
                                                left: 0,
                                                zIndex: 1001,
                                                width: Math.min(screenWidth - 32, 320),
                                                paddingBottom: 4,
                                            }}
                                                {...(Platform.OS === 'web' ? {
                                                    onMouseEnter: () => {
                                                        if (contextLeaveTimer.current) {
                                                            clearTimeout(contextLeaveTimer.current);
                                                            contextLeaveTimer.current = null;
                                                        }
                                                    },
                                                    onMouseLeave: () => {
                                                        contextLeaveTimer.current = setTimeout(() => {
                                                            setShowContextBreakdown(false);
                                                        }, 200);
                                                    },
                                                } : {})}
                                            >
                                                <FloatingOverlay maxHeight={420}>
                                                    {/* Per-turn usage stats */}
                                                    {(props.usageData?.inputTokens != null || props.usageData?.outputTokens != null) && (
                                                        <View style={{ paddingHorizontal: 12, paddingTop: 12, marginBottom: props.usageData?.contextBreakdown ? 2 : 0 }}>
                                                            <Text style={{ fontSize: 10, fontWeight: '600', color: theme.colors.textSecondary, marginBottom: 4, ...Typography.default('semiBold') }}>
                                                                Turn usage
                                                            </Text>
                                                            <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
                                                                {props.usageData?.inputTokens != null && (
                                                                    <Text style={{ fontSize: 10, color: theme.colors.text, ...Typography.default() }}>
                                                                        in {formatTokens(props.usageData.inputTokens)}
                                                                    </Text>
                                                                )}
                                                                {props.usageData?.outputTokens != null && (
                                                                    <Text style={{ fontSize: 10, color: theme.colors.text, ...Typography.default() }}>
                                                                        out {formatTokens(props.usageData.outputTokens)}
                                                                    </Text>
                                                                )}
                                                                {props.usageData?.cacheRead != null && props.usageData.cacheRead > 0 && (
                                                                    <Text style={{ fontSize: 10, color: theme.colors.textSecondary, ...Typography.default() }}>
                                                                        cache {formatTokens(props.usageData.cacheRead)}
                                                                    </Text>
                                                                )}
                                                            </View>
                                                            {props.usageData?.cacheCreationBreakdown && (
                                                                <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6, marginTop: 4 }}>
                                                                    <Text style={{ fontSize: 10, color: theme.colors.textSecondary, ...Typography.default() }}>
                                                                        5m {formatTokens(props.usageData.cacheCreationBreakdown.ephemeral5m)}
                                                                    </Text>
                                                                    <Text style={{ fontSize: 10, color: theme.colors.textSecondary, ...Typography.default() }}>
                                                                        1h {formatTokens(props.usageData.cacheCreationBreakdown.ephemeral1h)}
                                                                    </Text>
                                                                </View>
                                                            )}
                                                        </View>
                                                    )}
                                                    {props.usageData?.contextBreakdown && (
                                                        <>
                                                            {(props.usageData?.inputTokens != null) && (
                                                                <View style={{ borderTopWidth: 0.5, borderTopColor: theme.colors.textSecondary + '40', marginBottom: 8, marginHorizontal: 12 }} />
                                                            )}
                                                            <ContextBreakdown breakdown={props.usageData.contextBreakdown} />
                                                        </>
                                                    )}
                                                </FloatingOverlay>
                                            </View>
                                        </>
                                    )}
                                </>
                            )}
                        </View>
                        <View style={{
                            flexDirection: 'column',
                            alignItems: 'flex-end',
                            flexShrink: 0,
                        }}>
                            {/* Desktop session, sandbox shield and permission mode in one row */}
                            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 2 }}>
                                {props.desktopState?.required ? (
                                    <Ionicons
                                        name="desktop-outline"
                                        size={13}
                                        color={props.desktopState.available ? theme.colors.textSecondary : '#FF9500'}
                                    />
                                ) : null}
                                {!isSessionComposer && (
                                    <SandboxIndicatorButton
                                        isolation={props.sandboxIsolation ?? 'off'}
                                        onPress={props.onSandboxIsolationChange ? handleSandboxIsolationPress : undefined}
                                    />
                                )}
                            </View>
                        </View>
                    </View>
                )}

                {/* Context usage progress bar */}
                {showContextBar ? (
                    <View style={{
                        height: 2,
                        backgroundColor: theme.colors.surfacePressed,
                        marginHorizontal: 16,
                        marginBottom: 2,
                    }}>
                        <View style={{
                            height: 2,
                            width: `${Math.min(100, contextFillPct)}%`,
                            backgroundColor: contextBarColor,
                        }} />
                    </View>
                ) : null}

                {/* Sandbox isolation picker overlay */}
                {showSandboxIsolation && (
                    <>
                        <TouchableWithoutFeedback onPress={() => setShowSandboxIsolation(false)}>
                            <View style={styles.overlayBackdrop} />
                        </TouchableWithoutFeedback>
                        <View style={[
                            styles.settingsOverlay,
                            {
                                width: Math.min(250, screenWidth - 16),
                                paddingHorizontal: screenWidth > 700 ? 0 : 8,
                            }
                        ]}>
                            <FloatingOverlay maxHeight={300} keyboardShouldPersistTaps="always">
                                <View style={styles.overlaySection}>
                                    <Text style={styles.overlaySectionTitle}>
                                        {t('sandbox.isolationTitle') ?? 'Sandbox Isolation'}
                                    </Text>
                                    {(Object.entries(SANDBOX_ISOLATION_LABELS) as [SandboxIsolationLevel, string][]).map(([level, label]) => {
                                        const isSelected = (props.sandboxIsolation ?? 'off') === level;
                                        return (
                                            <Pressable
                                                key={level}
                                                onPress={() => handleSandboxIsolationSelect(level)}
                                                style={({ pressed }) => ({
                                                    flexDirection: 'row',
                                                    alignItems: 'center',
                                                    paddingHorizontal: 16,
                                                    paddingVertical: 10,
                                                    backgroundColor: pressed ? theme.colors.surfacePressed : 'transparent',
                                                    borderRadius: 8,
                                                })}
                                            >
                                                <View style={{
                                                    width: 16,
                                                    height: 16,
                                                    borderRadius: 8,
                                                    borderWidth: 2,
                                                    borderColor: isSelected ? theme.colors.radio.active : theme.colors.radio.inactive,
                                                    alignItems: 'center',
                                                    justifyContent: 'center',
                                                    marginRight: 12,
                                                }}>
                                                    {isSelected && (
                                                        <View style={{
                                                            width: 8,
                                                            height: 8,
                                                            borderRadius: 4,
                                                            backgroundColor: theme.colors.radio.active,
                                                        }} />
                                                    )}
                                                </View>
                                                <Text style={{
                                                    fontSize: 15,
                                                    fontWeight: isSelected ? '600' : '400',
                                                    color: isSelected ? theme.colors.text : theme.colors.textSecondary,
                                                }}>
                                                    {label}
                                                </Text>
                                            </Pressable>
                                        );
                                    })}
                                </View>
                            </FloatingOverlay>
                        </View>
                    </>
                )}

                {/* Box 1: Context Information (Machine + Path) - Only show if either exists */}
                {(props.machineName !== undefined || props.currentPath) && (
                    <View style={{
                        backgroundColor: theme.colors.surfacePressed,
                        borderRadius: 12,
                        padding: 8,
                        marginBottom: 8,
                        gap: 4,
                    }}>
                        {/* Machine chip */}
                        {props.machineName !== undefined && props.onMachineClick && (
                            <Pressable
                                onPress={() => {
                                    hapticsLight();
                                    props.onMachineClick?.();
                                }}
                                hitSlop={{ top: 5, bottom: 10, left: 0, right: 0 }}
                                style={(p) => ({
                                    flexDirection: 'row',
                                    alignItems: 'center',
                                    borderRadius: Platform.select({ default: 16, android: 20 }),
                                    paddingHorizontal: 10,
                                    paddingVertical: 6,
                                    height: 32,
                                    opacity: p.pressed ? 0.7 : 1,
                                    gap: 6,
                                })}
                            >
                                <Ionicons
                                    name="desktop-outline"
                                    size={14}
                                    color={theme.colors.textSecondary}
                                />
                                <Text style={{
                                    fontSize: 13,
                                    color: theme.colors.text,
                                    fontWeight: '600',
                                    ...Typography.default('semiBold'),
                                }}>
                                    {props.machineName === null ? t('agentInput.noMachinesAvailable') : props.machineName}
                                </Text>
                            </Pressable>
                        )}

                        {/* Path chip */}
                        {props.currentPath && props.onPathClick && (
                            <Pressable
                                onPress={() => {
                                    hapticsLight();
                                    props.onPathClick?.();
                                }}
                                hitSlop={{ top: 5, bottom: 10, left: 0, right: 0 }}
                                style={(p) => ({
                                    flexDirection: 'row',
                                    alignItems: 'center',
                                    borderRadius: Platform.select({ default: 16, android: 20 }),
                                    paddingHorizontal: 10,
                                    paddingVertical: 6,
                                    height: 32,
                                    opacity: p.pressed ? 0.7 : 1,
                                    gap: 6,
                                })}
                            >
                                <Ionicons
                                    name="folder-outline"
                                    size={14}
                                    color={theme.colors.textSecondary}
                                />
                                <Text style={{
                                    fontSize: 13,
                                    color: theme.colors.text,
                                    fontWeight: '600',
                                    ...Typography.default('semiBold'),
                                }}>
                                    {props.currentPath}
                                </Text>
                            </Pressable>
                        )}
                    </View>
                )}

                {/* Box 2: Action Area (Input + Send) */}
                <View
                    testID="composer-panel"
                    style={[styles.unifiedPanel, inputFocused && styles.unifiedPanelFocused]}
                >
                    {/* The composer is floating chrome too: the platform material
                        sits behind the input and the control row, not an opaque fill. */}
                    <GlassSurface
                        testID="composer-glass"
                        pointerEvents="none"
                        radius={Platform.select({ default: 16, android: 20 })}
                        style={{ position: 'absolute', top: 0, right: 0, bottom: 0, left: 0 }}
                    />
                    {/* Input field */}
                    <View style={[styles.inputContainer, props.minHeight ? { minHeight: props.minHeight } : undefined]}>
                        {/* Attachment thumbnails */}
                        {props.attachments && props.attachments.length > 0 && (
                            <View style={{
                                flexDirection: 'row',
                                paddingHorizontal: 8,
                                paddingTop: 4,
                                gap: 8,
                            }}>
                                {props.attachments.map((att, i) => (
                                    <View key={i} style={{
                                        width: 56,
                                        height: 56,
                                        borderRadius: 8,
                                        overflow: 'hidden',
                                        backgroundColor: theme.colors.surfacePressed,
                                    }}>
                                        {att.mimeType.startsWith('image/') ? (
                                            <Image
                                                source={{ uri: `data:${att.mimeType};base64,${att.data}` }}
                                                style={{ width: 56, height: 56, borderRadius: 8 }}
                                                contentFit="cover"
                                            />
                                        ) : (
                                            <View style={styles.fileAttachment}>
                                                <Ionicons name="document-outline" size={20} color={theme.colors.textSecondary} />
                                                <Text style={styles.fileAttachmentName} numberOfLines={2}>
                                                    {att.name}
                                                </Text>
                                            </View>
                                        )}
                                        {props.onRemoveAttachment && (
                                            <Pressable
                                                onPress={() => props.onRemoveAttachment?.(i)}
                                                style={{
                                                    position: 'absolute',
                                                    top: 2,
                                                    right: 2,
                                                    width: 18,
                                                    height: 18,
                                                    borderRadius: 9,
                                                    backgroundColor: 'rgba(0,0,0,0.5)',
                                                    alignItems: 'center',
                                                    justifyContent: 'center',
                                                }}
                                            >
                                                <Ionicons name="close" size={12} color="#fff" />
                                            </Pressable>
                                        )}
                                    </View>
                                ))}
                            </View>
                        )}
                        <MultiTextInput
                            ref={inputRef}
                            testID="composer-input"
                            value={props.value}
                            paddingTop={Platform.OS === 'web' ? 10 : 8}
                            paddingBottom={Platform.OS === 'web' ? 10 : 8}
                            onChangeText={props.onChangeText}
                            placeholder={props.placeholder}
                            onFocusChange={setInputFocused}
                            onKeyPress={handleKeyPress}
                            onStateChange={handleInputStateChange}
                            maxHeight={120}
                        />
                    </View>

                    {/* Action buttons below input */}
                    <View style={styles.actionButtonsContainer}>
                        <View style={{ flexDirection: 'column', flex: 1, gap: 2 }}>
                            {/* Row 1: Settings, Profile (FIRST), Agent, Abort, Git Status */}
                            <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
                                <View style={styles.actionButtonsLeft}>

                                {/* The compact card carries the permission as a chip, as
                                    the new iOS composer does. Wide/desktop keeps one
                                    settings gear instead; the wizard also needs the gear
                                    for model and effort. */}
                                {isSessionComposer && !isWideComposer && displayPermissionMode && props.onPermissionModeChange && (
                                    <Pressable
                                        testID="composer-permission"
                                        onPress={handleSettingsPress}
                                        hitSlop={{ top: 5, bottom: 10, left: 0, right: 0 }}
                                        style={(p) => ({
                                            flexDirection: 'row',
                                            alignItems: 'center',
                                            gap: 4,
                                            maxWidth: 128,
                                            paddingHorizontal: 8,
                                            height: 32,
                                            borderRadius: Platform.select({ default: 16, android: 20 }),
                                            opacity: p.pressed ? 0.7 : 1,
                                        })}
                                    >
                                        <Ionicons
                                            name="shield-checkmark-outline"
                                            size={14}
                                            color={theme.colors.button.secondary.tint}
                                        />
                                        <Text
                                            numberOfLines={1}
                                            style={{
                                                flexShrink: 1,
                                                fontSize: 12,
                                                color: theme.colors.button.secondary.tint,
                                                ...Typography.default('semiBold'),
                                            }}
                                        >
                                            {displayPermissionMode.name}
                                        </Text>
                                    </Pressable>
                                )}
                                {(!isSessionComposer || isWideComposer) && props.onPermissionModeChange && (
                                    <Pressable
                                        testID="composer-settings"
                                        onPress={handleSettingsPress}
                                        hitSlop={{ top: 5, bottom: 10, left: 0, right: 0 }}
                                        style={(p) => ({
                                            flexDirection: 'row',
                                            alignItems: 'center',
                                            borderRadius: Platform.select({ default: 16, android: 20 }),
                                            paddingHorizontal: 8,
                                            paddingVertical: 6,
                                            justifyContent: 'center',
                                            height: 32,
                                            opacity: p.pressed ? 0.7 : 1,
                                        })}
                                    >
                                        <Octicons
                                            name={'gear'}
                                            size={16}
                                            color={theme.colors.button.secondary.tint}
                                        />
                                    </Pressable>
                                )}

                                {/* Agent selector button */}
                                {props.agentType && props.onAgentClick && (
                                    <Pressable
                                        onPress={() => {
                                            hapticsLight();
                                            props.onAgentClick?.();
                                        }}
                                        hitSlop={{ top: 5, bottom: 10, left: 0, right: 0 }}
                                        style={(p) => ({
                                            flexDirection: 'row',
                                            alignItems: 'center',
                                            borderRadius: Platform.select({ default: 16, android: 20 }),
                                            paddingHorizontal: 10,
                                            paddingVertical: 6,
                                            justifyContent: 'center',
                                            height: 32,
                                            opacity: p.pressed ? 0.7 : 1,
                                            gap: 6,
                                        })}
                                    >
                                        <Octicons
                                            name="cpu"
                                            size={14}
                                            color={theme.colors.button.secondary.tint}
                                        />
                                        <Text style={{
                                            fontSize: 13,
                                            color: theme.colors.button.secondary.tint,
                                            fontWeight: '600',
                                            ...Typography.default('semiBold'),
                                        }}>
                                            {props.agentType === 'claude' ? t('agentInput.agent.claude') : props.agentType === 'codex' ? t('agentInput.agent.codex') : props.agentType === 'cursor-acp' ? t('agentInput.agent.cursorAcp') : props.agentType === 'cursor' ? t('agentInput.agent.cursor') : props.agentType === 'agy' ? t('agentInput.agent.agy') : t('agentInput.agent.gemini')}
                                        </Text>
                                    </Pressable>
                                )}

                                {/* Git Status Badge */}

                                {/* One attach control: photos and files behind it, like the
                                    new iOS composer's "+". */}
                                {(props.onAttach || props.onAttachFile) && renderAttachButton(handleAttachPress)}

                                </View>

                                {/* One session-level selector: model and thinking effort are
                                    different settings, so the bottom shows one control and its
                                    menu names both. Effort only appears for models that offer
                                    one; Default and Adaptive Usage have none. */}
                                {props.modelMode && (
                                    <View style={styles.composerSelectors}>
                                        {renderModelSelector(handleModelSettingsPress)}
                                    </View>
                                )}

                                {/* Send/Voice button - aligned with first row */}
                                <View
                                    style={[
                                        styles.sendButton,
                                        primaryIsStop
                                            ? styles.sendButtonStop
                                            : (hasText || props.isSending || (props.onMicPress && !props.isMicActive))
                                                ? styles.sendButtonActive
                                                : styles.sendButtonInactive
                                    ]}
                                >
                                    <Pressable
                                        testID="composer-primary-action"
                                        accessibilityLabel={primaryIsStop ? t('agentInput.stopHold') : undefined}
                                        style={(p) => ({
                                            width: '100%',
                                            height: '100%',
                                            alignItems: 'center',
                                            justifyContent: 'center',
                                            opacity: p.pressed ? 0.7 : 1,
                                        })}
                                        hitSlop={{ top: 5, bottom: 10, left: 0, right: 0 }}
                                        delayLongPress={500}
                                        onLongPress={primaryIsStop ? () => { void handleAbortPress(); } : undefined}
                                        onPress={primaryIsStop ? undefined : () => {
                                            hapticsLight();
                                            if (hasText) {
                                                props.onSend();
                                            } else {
                                                props.onMicPress?.();
                                            }
                                        }}
                                        disabled={props.isSending || (props.isSendDisabled && !primaryIsStop) || (!hasText && !props.onMicPress && !primaryIsStop)}
                                    >
                                        {props.isSending || (primaryIsStop && isAborting) ? (
                                            <ActivityIndicator
                                                size="small"
                                                color={theme.colors.text}
                                            />
                                        ) : primaryIsStop ? (
                                            <View testID="composer-stop-glyph" style={styles.stopGlyph} />
                                        ) : hasText ? (
                                            <Octicons
                                                name="arrow-up"
                                                size={16}
                                                color={theme.colors.button.primary.tint}
                                                style={[
                                                    styles.sendButtonIcon,
                                                    { marginTop: Platform.OS === 'web' ? 2 : 0 }
                                                ]}
                                            />
                                        ) : props.onMicPress && !props.isMicActive ? (
                                            <Image
                                                source={require('@/assets/images/icon-voice-white.png')}
                                                style={{
                                                    width: 24,
                                                    height: 24,
                                                }}
                                                tintColor={theme.colors.button.primary.tint}
                                            />
                                        ) : (
                                            <Octicons
                                                name="arrow-up"
                                                size={16}
                                                color={theme.colors.button.primary.tint}
                                                style={[
                                                    styles.sendButtonIcon,
                                                    { marginTop: Platform.OS === 'web' ? 2 : 0 }
                                                ]}
                                            />
                                        )}
                                    </Pressable>
                                </View>
                            </View>
                        </View>
                    </View>
                </View>
            </View>
        </View>
    );
}));

export const SANDBOX_ISOLATION_LABELS: Record<SandboxIsolationLevel, string> = {
    'off': 'Off',
    'strict': 'Strict (project only)',
    'workspace': 'Workspace',
    'custom': 'Custom',
};

/** Sandbox indicator button — green shield-check when active, grey outline when off.
 *  In wizard mode (onPress provided), it opens the isolation picker.
 *  In session view (no onPress), it's a read-only status indicator. */
function SandboxIndicatorButton({ isolation, onPress }: { isolation: SandboxIsolationLevel; onPress?: () => void }) {
    const { theme } = useUnistyles();
    const isActive = isolation !== 'off';
    const interactive = !!onPress;

    return (
        <Pressable
            style={(p) => ({
                flexDirection: 'row',
                alignItems: 'center',
                paddingHorizontal: 2,
                paddingVertical: 0,
                height: 14,
                opacity: p.pressed ? 0.7 : 1,
            })}
            hitSlop={{ top: 5, bottom: 5, left: 2, right: 2 }}
            disabled={!interactive}
            onPress={interactive ? () => {
                hapticsLight();
                onPress();
            } : undefined}
        >
            <Octicons
                name={isActive ? "shield-check" : "shield"}
                size={12}
                color={isActive ? theme.colors.success : theme.colors.button.secondary.tint}
            />
        </Pressable>
    );
}
