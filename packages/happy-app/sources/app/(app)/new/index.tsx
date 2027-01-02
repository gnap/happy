import React from 'react';
import { View, Text, Platform, Pressable, useWindowDimensions, ScrollView, TextInput, Switch } from 'react-native';
import Constants from 'expo-constants';
import { Typography } from '@/constants/Typography';
import { useAllMachines, useMachinesMap, storage, getSessions, useMachineCapabilitySnapshot, useMachinePresenceMap, useSetting, useSettingMutable, useSessions, useLocalSetting } from '@/sync/storage';
import { Ionicons, Octicons } from '@expo/vector-icons';
import { ItemGroup } from '@/components/ItemGroup';
import { Item } from '@/components/Item';
import { useRouter, useLocalSearchParams } from 'expo-router';
import { useUnistyles } from 'react-native-unistyles';
import { layout } from '@/components/layout';
import { ProfileVaultConflictNotice } from '@/components/ProfileVaultConflictNotice';
import { t } from '@/text';
import { KeyboardAvoidingView, useKeyboardState } from 'react-native-keyboard-controller';
import { useHeaderHeight } from '@/utils/responsive';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Modal } from '@/modal';
import { sync } from '@/sync/sync';
import { SessionTypeSelector } from '@/components/SessionTypeSelector';
import { createWorktree } from '@/utils/createWorktree';
import { getTempData, type NewSessionData } from '@/utils/tempDataStore';
import type { PermissionMode, ModelMode } from '@/components/PermissionModeSelector';
import {
    getAvailableModels,
    getAvailablePermissionModes,
    getDefaultModelKey,
    getDefaultPermissionModeKey,
    resolveCurrentOption,
} from '@/components/modelModeOptions';
import { AIBackendProfile, getProfileEnvironmentVariables, validateProfileForAgent } from '@/sync/settings';
import { getSmartProfileChoices, smartProfileHarnessFromId } from '@/sync/smartProfiles';
import { compatibilityForAgent, getBuiltInProfile, DEFAULT_PROFILES } from '@/sync/profileUtils';
import { AgentInput } from '@/components/AgentInput';
import { StyleSheet } from 'react-native-unistyles';
import { randomUUID } from 'expo-crypto';
import { harnessStatusForAgent, profileSupportFromDetection, useCLIDetection } from '@/hooks/useCLIDetection';
import type { ProfileHarnessSupport } from '@/sync/harnessSupport';
import { NewSessionTarget } from '@/components/NewSessionTarget';
import { NewSessionConfigRows } from '@/components/NewSessionConfigRows';
import { NewSessionTargetMenu, type TargetMenuAnchor, type TargetMenuItem } from '@/components/NewSessionTargetMenu';
import { newSessionLaunchState } from '@/utils/newSessionLaunch';
import { useEnvironmentVariables, resolveEnvVarSubstitution, extractEnvVarReferences } from '@/hooks/useEnvironmentVariables';
import { formatPathRelativeToHome } from '@/utils/sessionUtils';
import { normalizeWorkspacePath, resolveAbsolutePath } from '@/utils/pathUtils';
import { MultiTextInput } from '@/components/MultiTextInput';
import { machineIsReachable } from '@/utils/machineUtils';
import { StatusDot } from '@/components/StatusDot';
import { SearchableListSelector, SelectorConfig } from '@/components/SearchableListSelector';
import { clearNewSessionDraft, loadNewSessionDraft, saveNewSessionDraft, type NewSessionAgentType } from '@/sync/persistence';
import { canonicalMachineId, collectMachineChoices, machineChoiceFor, type MachineChoice } from '@/sync/machineChoices';

// Simple temporary state for passing selections back from picker screens
export let onMachineSelected: (machineId: string) => void = () => { };
export let onPathSelected: (path: string) => void = () => { };
let onProfileSaved: (profile: AIBackendProfile) => void = () => { };

export const callbacks = {
    onMachineSelected: (machineId: string) => {
        onMachineSelected(machineId);
    },
    onProfileSaved: (profile: AIBackendProfile) => {
        onProfileSaved(profile);
    }
}

// Optimized profile lookup utility
const useProfileMap = (profiles: AIBackendProfile[]) => {
    return React.useMemo(() =>
        new Map(profiles.map(p => [p.id, p])),
        [profiles]
    );
};

// Environment variable transformation helper
// Returns ALL profile environment variables - daemon will use them as-is
const transformProfileToEnvironmentVars = (profile: AIBackendProfile, agentType: NewSessionAgentType = 'claude') => {
    // getProfileEnvironmentVariables already returns ALL env vars from profile
    // including custom environmentVariables array and provider-specific configs
    return getProfileEnvironmentVariables(profile);
};

// Helper function to get the most recent path for a machine
// Returns the path from the most recently CREATED session for this machine. `machineIds` carries
// every registration of the same computer (Happy CLI + Happy Agent), whose sessions share a target.
const getRecentPathForMachine = (
    machineId: string | null,
    recentPaths: Array<{ machineId: string; path: string }>,
    machineIds?: string[],
): string => {
    if (!machineId) return '';

    const machine = storage.getState().machines[machineId];
    const defaultPath = machine?.metadata?.homeDir || '';
    const ids = new Set(machineIds && machineIds.length > 0 ? machineIds : [machineId]);

    // Get all sessions for this machine, sorted by creation time (most recent first)
    const sessions = Object.values(getSessions());
    const pathsWithTimestamps: Array<{ path: string; timestamp: number }> = [];

    sessions.forEach(session => {
        const sessionMachineId = session.metadata?.machineId;
        if (sessionMachineId && ids.has(sessionMachineId) && session.metadata?.path) {
            pathsWithTimestamps.push({
                path: session.metadata.path,
                timestamp: session.createdAt // Use createdAt, not updatedAt
            });
        }
    });

    // Sort by creation time (most recently created first)
    pathsWithTimestamps.sort((a, b) => b.timestamp - a.timestamp);

    // Return the most recently created session's path, or default
    return pathsWithTimestamps[0]?.path || defaultPath;
};

// Configuration constants
const RECENT_PATHS_DEFAULT_VISIBLE = 5;
const STATUS_ITEM_GAP = 11; // Spacing between status items (machine, CLI) - ~2 character spaces at 11px font

const styles = StyleSheet.create((theme, rt) => ({
    container: {
        flex: 1,
        justifyContent: Platform.OS === 'web' ? 'center' : 'flex-end',
        paddingTop: Platform.OS === 'web' ? 0 : 40,
    },
    /**
     * The App Store client's new-session screen: a white surface with a
     * back chevron, the target block centred between it and the composer,
     * and the chat composer riding the keyboard at the foot. This is the
     * empty-conversation compose (`NewWorkPanel`), not the home dock.
     */
    screen: {
        flex: 1,
        backgroundColor: theme.colors.surface,
    },
    backButton: {
        position: 'absolute',
        left: 16,
        width: 40,
        height: 40,
        borderRadius: 20,
        alignItems: 'center',
        justifyContent: 'center',
        backgroundColor: theme.colors.surface,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.divider,
        zIndex: 10,
        shadowColor: theme.colors.shadow.color,
        shadowOffset: { width: 0, height: 2 },
        shadowOpacity: 0.12,
        shadowRadius: 8,
        elevation: 4,
    },
    screenBody: {
        flex: 1,
    },
    blockScroll: {
        flex: 1,
    },
    /** Native `NewWorkLayout`: block at most 256 wide, centred between bar and composer. */
    blockArea: {
        flexGrow: 1,
        justifyContent: 'center',
        paddingHorizontal: 24,
        paddingVertical: 12,
    },
    block: {
        width: '100%',
        maxWidth: 256,
        alignSelf: 'center',
    },
    sessionNote: {
        fontSize: 13,
        lineHeight: 18,
        color: theme.colors.textSecondary,
        textAlign: 'center',
        marginBottom: 16,
        ...Typography.ui('regular'),
    },
    composerWrap: {},
    /** Native `START_PROGRESS_ROW_HEIGHT`; the block leaves this room open. */
    progressRow: {
        height: 22,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        paddingHorizontal: 16,
    },
    progressDot: {
        width: 6,
        height: 6,
        borderRadius: 3,
        backgroundColor: theme.colors.status.connecting,
    },
    progressText: {
        fontSize: 11,
        color: theme.colors.textSecondary,
        ...Typography.ui('regular'),
    },
    blockReason: {
        fontSize: 12,
        lineHeight: 16,
        color: theme.colors.textDestructive,
        textAlign: 'center',
        paddingHorizontal: 16,
        marginBottom: 6,
        ...Typography.ui('regular'),
    },
    scrollContainer: {
        flex: 1,
    },
    contentContainer: {
        width: '100%',
        alignSelf: 'center',
        paddingTop: rt.insets.top,
        paddingBottom: 16,
    },
    wizardContainer: {
        backgroundColor: theme.colors.surface,
        borderRadius: 16,
        marginHorizontal: 16,
        padding: 16,
        marginBottom: 16,
    },
    sectionHeader: {
        fontSize: 14,
        fontWeight: '600',
        color: theme.colors.text,
        marginBottom: 8,
        marginTop: 12,
        ...Typography.default('semiBold')
    },
    sectionDescription: {
        fontSize: 12,
        color: theme.colors.textSecondary,
        marginBottom: 12,
        lineHeight: 18,
        ...Typography.default()
    },
    profileListItem: {
        backgroundColor: theme.colors.input.background,
        borderRadius: 12,
        padding: 8,
        marginBottom: 8,
        flexDirection: 'row',
        alignItems: 'center',
        borderWidth: 2,
        borderColor: 'transparent',
    },
    profileListItemSelected: {
        borderWidth: 2,
        borderColor: theme.colors.text,
    },
    profileIcon: {
        width: 20,
        height: 20,
        borderRadius: 10,
        backgroundColor: theme.colors.button.primary.background,
        justifyContent: 'center',
        alignItems: 'center',
        marginRight: 10,
    },
    profileListName: {
        fontSize: 13,
        fontWeight: '600',
        color: theme.colors.text,
        ...Typography.default('semiBold')
    },
    profileListDetails: {
        fontSize: 12,
        color: theme.colors.textSecondary,
        marginTop: 2,
        ...Typography.default()
    },
    addProfileButton: {
        backgroundColor: theme.colors.surface,
        borderRadius: 12,
        padding: 12,
        marginBottom: 12,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
    },
    addProfileButtonText: {
        fontSize: 13,
        fontWeight: '600',
        color: theme.colors.button.secondary.tint,
        marginLeft: 8,
        ...Typography.default('semiBold')
    },
    selectorButton: {
        backgroundColor: theme.colors.input.background,
        borderRadius: 8,
        padding: 10,
        marginBottom: 12,
        borderWidth: 1,
        borderColor: theme.colors.divider,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
    },
    selectorButtonText: {
        color: theme.colors.text,
        fontSize: 13,
        flex: 1,
        ...Typography.default()
    },
    advancedHeader: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingVertical: 12,
    },
    advancedHeaderText: {
        fontSize: 13,
        fontWeight: '500',
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    permissionGrid: {
        flexDirection: 'row',
        flexWrap: 'wrap',
        justifyContent: 'space-between',
        marginBottom: 16,
    },
    permissionButton: {
        width: '48%',
        backgroundColor: theme.colors.input.background,
        borderRadius: 12,
        padding: 16,
        marginBottom: 12,
        alignItems: 'center',
        borderWidth: 2,
        borderColor: 'transparent',
    },
    permissionButtonSelected: {
        borderColor: theme.colors.button.primary.background,
        backgroundColor: theme.colors.button.primary.background + '10',
    },
    permissionButtonText: {
        fontSize: 14,
        fontWeight: '600',
        color: theme.colors.text,
        marginTop: 8,
        textAlign: 'center',
        ...Typography.default('semiBold')
    },
    permissionButtonTextSelected: {
        color: theme.colors.button.primary.background,
    },
    permissionButtonDesc: {
        fontSize: 11,
        color: theme.colors.textSecondary,
        marginTop: 4,
        textAlign: 'center',
        ...Typography.default()
    },
}));

function NewSessionWizard() {
    const { theme, rt } = useUnistyles();
    const keyboardState = useKeyboardState();
    const router = useRouter();
    const safeArea = useSafeAreaInsets();
    const { prompt, dataId, machineId: machineIdParam, path: pathParam } = useLocalSearchParams<{
        prompt?: string;
        dataId?: string;
        machineId?: string;
        path?: string;
    }>();

    // Try to get data from temporary store first
    const tempSessionData = React.useMemo(() => {
        if (dataId) {
            return getTempData<NewSessionData>(dataId);
        }
        return null;
    }, [dataId]);

    // Load persisted draft state (survives remounts/screen navigation)
    const persistedDraft = React.useRef(loadNewSessionDraft()).current;

    // Settings and state
    const recentMachinePaths = useSetting('recentMachinePaths');
    const lastUsedAgent = useSetting('lastUsedAgent');

    // A/B Test Flag - determines which wizard UI to show
    // Control A (false): Simpler AgentInput-driven layout
    // Variant B (true): Enhanced profile-first wizard with sections
    const useEnhancedSessionWizard = useSetting('useEnhancedSessionWizard');
    const lastUsedPermissionMode = useSetting('lastUsedPermissionMode');
    // Local device setting takes precedence; falls back to server value on cold start (when local is null).
    const lastUsedModelModeLocal = useLocalSetting('lastUsedModelMode');
    const lastUsedModelModeServer = useSetting('lastUsedModelMode');
    const lastUsedModelMode = lastUsedModelModeLocal ?? lastUsedModelModeServer;
    const lastUsedMaxMode = useLocalSetting('lastUsedMaxMode');
    const experimentsEnabled = useSetting('experiments');
    const [profiles, setProfiles] = useSettingMutable('profiles');
    const lastUsedProfile = useSetting('lastUsedProfile');
    const lastUsedSmartProfile = useSetting('lastUsedSmartProfile');
    const [favoriteDirectories, setFavoriteDirectories] = useSettingMutable('favoriteDirectories');
    const [favoriteMachines, setFavoriteMachines] = useSettingMutable('favoriteMachines');
    const [dismissedCLIWarnings, setDismissedCLIWarnings] = useSettingMutable('dismissedCLIWarnings');

    // Track which profiles exist (built-in profiles not in here have been deleted)
    const profileIds = React.useMemo(() => new Set(profiles.map(p => p.id)), [profiles]);

    // Combined profiles: only include built-in profiles that haven't been deleted
    const allProfiles = React.useMemo(() => {
        const builtInProfiles = DEFAULT_PROFILES
            .map(bp => getBuiltInProfile(bp.id)!)
            .filter(bp => profileIds.has(bp.id));
        return [...builtInProfiles, ...profiles];
    }, [profiles, profileIds]);

    const profileMap = useProfileMap(allProfiles);
    const machines = useAllMachines();
    const machinesById = useMachinesMap();
    const sessions = useSessions();
    /** One entry per machine; the machine list is live, so inactive entries are dropped. */
    const machineChoices = React.useMemo(() => {
        const activeIds = new Set(machines.map((machine) => machine.id));
        return collectMachineChoices(Object.values(machinesById))
            .filter((choice) => choice.machineIds.some((id) => activeIds.has(id)));
    }, [machinesById, machines]);

    // The selected computer.
    const [selectedMachineId, setSelectedMachineId] = React.useState<string | null>(() => {
        if (typeof machineIdParam === 'string') {
            const canonical = canonicalMachineId(machineIdParam, machineChoices);
            if (canonical && machines.some(m => m.id === canonical)) {
                return canonical;
            }
        }
        if (machines.length > 0) {
            if (recentMachinePaths.length > 0) {
                for (const recent of recentMachinePaths) {
                    const canonical = canonicalMachineId(recent.machineId, machineChoices);
                    if (canonical && machines.find(m => m.id === canonical)) {
                        return canonical;
                    }
                }
            }
            return canonicalMachineId(machines[0].id, machineChoices) ?? machines[0].id;
        }
        return null;
    });
    const selectedMachineChoice = React.useMemo(
        () => machineChoiceFor(selectedMachineId, machineChoices),
        [selectedMachineId, machineChoices],
    );
    // Wizard state
    const [selectedProfileId, setSelectedProfileId] = React.useState<string | null>(() => {
        if (tempSessionData?.profileId !== undefined) {
            const wanted = tempSessionData.profileId;
            if (wanted === null) return null;
            if (profileMap.has(wanted) || getBuiltInProfile(wanted)) {
                return wanted;
            }
        }
        if (lastUsedProfile === null) return null; // User chose "No Profile" last time
        if (lastUsedProfile && profileMap.has(lastUsedProfile)) {
            return lastUsedProfile;
        }
        return 'anthropic'; // Default to Anthropic
    });
    const [selectedSmartProfileId, setSelectedSmartProfileId] = React.useState<string | null>(() => {
        if (tempSessionData?.smartProfileId !== undefined) {
            return tempSessionData.smartProfileId;
        }
        const wanted = lastUsedSmartProfile;
        if (!wanted || !smartProfileHarnessFromId(wanted)) return null;
        return wanted;
    });
    const selectedProfile = React.useMemo(() => {
        if (!selectedProfileId) {
            return null;
        }
        // Check custom profiles first
        if (profileMap.has(selectedProfileId)) {
            return profileMap.get(selectedProfileId)!;
        }
        // Check built-in profiles
        return getBuiltInProfile(selectedProfileId);
    }, [selectedProfileId, profileMap]);
    const selectedProfileEnv = React.useMemo(() => (
        selectedProfile ? getProfileEnvironmentVariables(selectedProfile) : undefined
    ), [selectedProfile]);
    const [agentType, setAgentType] = React.useState<NewSessionAgentType>(() => {
        // Check if agent type was provided in temp data
        if (tempSessionData?.agentType) {
            // Only allow gemini if experiments are enabled
            if ((tempSessionData.agentType === 'gemini' || tempSessionData.agentType === 'agy') && !experimentsEnabled) {
                return 'claude';
            }
            if (tempSessionData.agentType === 'happy-agent') {
                return 'happy-agent';
            }
            return tempSessionData.agentType as 'claude' | 'codex' | 'cursor' | 'gemini' | 'agy' | 'grok';
        }
        if (lastUsedAgent === 'claude' || lastUsedAgent === 'codex' || lastUsedAgent === 'cursor' || lastUsedAgent === 'grok' || lastUsedAgent === 'happy-agent') {
            return lastUsedAgent;
        }
        // Only allow gemini if experiments are enabled
        if ((lastUsedAgent === 'gemini' || lastUsedAgent === 'agy') && experimentsEnabled) {
            return lastUsedAgent;
        }
        return 'claude';
    });

    // Agent cycling handler (for cycling through claude -> codex -> cursor -> gemini)
    // Note: Does NOT persist immediately - persistence is handled by useEffect below
    const handleAgentClick = React.useCallback(() => {
        setAgentType(prev => {
            const order: NewSessionAgentType[] = [
                'claude',
                'codex',
                'cursor',
                'grok' as const,
                ...(experimentsEnabled ? ['gemini' as const, 'agy' as const] : []),
                'happy-agent' as const,
            ];
            const index = order.indexOf(prev);
            return order[(index + 1) % order.length] ?? 'claude';
        });
    }, [experimentsEnabled]);

    /** The harness picker's choices, in the client's own names. */
    const agentOptions = React.useMemo(() => {
        const options: Array<{
            value: NewSessionAgentType;
            label: string;
        }> = [
            { value: 'claude', label: t('agentInput.agent.claude') },
            { value: 'codex', label: t('agentInput.agent.codex') },
            { value: 'cursor', label: t('agentInput.agent.cursor') },
            { value: 'grok', label: t('agentInput.agent.grok') },
        ];
        if (experimentsEnabled) {
            options.push({ value: 'gemini', label: t('agentInput.agent.gemini') });
            options.push({ value: 'agy', label: t('agentInput.agent.agy') });
        }
        options.push({ value: 'happy-agent', label: t('agentInput.agent.happyAgent') });
        return options;
    }, [experimentsEnabled]);

    /** The sandbox row's choices, in the same order as Session info. */
    const sandboxOptions = React.useMemo(() => ([
        { key: 'off' as const, label: t('sandbox.isolation.off') },
        { key: 'strict' as const, label: t('sandbox.isolation.strict') },
        { key: 'workspace' as const, label: t('sandbox.isolation.workspace') },
        { key: 'custom' as const, label: t('sandbox.isolation.custom') },
    ]), []);

    /**
     * The harness row's picker.
     *
     * The row replaces the composer's cycling agent chip: the native client keeps the harness
     * beside the machine and directory, not inside the input. Cycling on every tap hid the other
     * choices; the alert names all of them.
     */
    const handleAgentRowPress = React.useCallback((anchor?: TargetMenuAnchor) => {
        if (!anchor) return;
        setTargetMenu({ kind: 'agent', anchor });
    }, []);

    /** Leave the dialog; a deep link with no history still lands on home. */
    const closeNewSession = React.useCallback(() => {
        if (router.canGoBack()) {
            router.back();
        } else {
            router.replace('/');
        }
    }, [router]);

    // Persist agent selection changes (separate from setState to avoid race condition)
    // This runs after agentType state is updated, ensuring the value is stable
    React.useEffect(() => {
        sync.applySettings({ lastUsedAgent: agentType });
    }, [agentType]);

    const [sessionType, setSessionType] = React.useState<'simple' | 'worktree'>(() => (
        tempSessionData?.sessionType === 'worktree' ? 'worktree' : 'simple'
    ));
    const availableModes = React.useMemo(() => (
        getAvailablePermissionModes(agentType, null, t)
    ), [agentType]);
    const happyAgentProfileEnv = agentType === 'happy-agent' ? selectedProfileEnv : undefined;
    const availableModels = React.useMemo(() => (
        getAvailableModels(agentType, null, t, happyAgentProfileEnv)
    ), [agentType, happyAgentProfileEnv]);
    const defaultPermissionModeKey = getDefaultPermissionModeKey(agentType);
    const defaultModelModeKey = getDefaultModelKey(agentType, happyAgentProfileEnv);

    const [permissionMode, setPermissionMode] = React.useState<PermissionMode>(() => {
        return resolveCurrentOption(availableModes, [
            tempSessionData?.permissionMode,
            lastUsedPermissionMode,
            defaultPermissionModeKey,
        ]) ?? availableModes[0];
    });

    const [modelMode, setModelMode] = React.useState<ModelMode | null>(() => {
        return resolveCurrentOption(availableModels, [
            tempSessionData?.modelMode,
            lastUsedModelMode,
            defaultModelModeKey,
        ]);
    });
    const [maxMode, setMaxMode] = React.useState(() => tempSessionData?.maxMode ?? lastUsedMaxMode);

    // A prefilled model/permission from a sibling chat can arrive before the catalog exists.
    // Apply it once the matching option is available.
    const prefillConfigApplied = React.useRef(false);
    React.useEffect(() => {
        if (prefillConfigApplied.current) return;
        if (availableModes.length === 0 || availableModels.length === 0) return;
        prefillConfigApplied.current = true;
        const wantedPermission = tempSessionData?.permissionMode;
        if (wantedPermission) {
            const option = resolveCurrentOption(availableModes, [wantedPermission]);
            if (option && option.key !== permissionMode.key) {
                setPermissionMode(option);
            }
        }
        const wantedModel = tempSessionData?.modelMode;
        if (wantedModel) {
            const option = resolveCurrentOption(availableModels, [wantedModel]);
            if (option && option.key !== modelMode?.key) {
                setModelMode(option);
            }
        }
    }, [availableModes, availableModels, permissionMode.key, modelMode?.key]);

    // Sandbox isolation level — session-level, defaults to off
    const [sandboxIsolation, setSandboxIsolation] = React.useState<'off' | 'strict' | 'workspace' | 'custom'>(() => {
        const wanted = tempSessionData?.sandboxIsolation;
        return wanted === 'strict' || wanted === 'workspace' || wanted === 'custom' ? wanted : 'off';
    });
    /**
     * Whether this session declares the GUI capability requirement. The choice is a requirement,
     * not a provider choice: the daemon picks the holder (currently the GUI sidecar) when it
     * starts or restarts the session, and refuses with a capability error when none is available.
     */
    const [requiresDesktop, setRequiresDesktop] = React.useState(false);
    const selectedMachineCapabilities = useMachineCapabilitySnapshot(selectedMachineId ?? undefined);
    const guiCapability = selectedMachineCapabilities?.capabilities.find((capability) => capability.id === 'gui');
    const desktopRequirementUnavailable = guiCapability?.state === 'unavailable' || guiCapability?.state === 'unsupported';
    const desktopRequirementUnavailableReason = desktopRequirementUnavailable
        ? t('sessionInfo.needsDesktop')
        : undefined;
    React.useEffect(() => {
        if (desktopRequirementUnavailable && requiresDesktop) {
            setRequiresDesktop(false);
        }
    }, [desktopRequirementUnavailable, requiresDesktop]);

    // Session details state

    const handlePermissionModeChange = React.useCallback((mode: PermissionMode) => {
        setPermissionMode(mode);
        sync.applySettings({ lastUsedPermissionMode: mode.key });
    }, []);

    const handleModelModeChange = React.useCallback((mode: ModelMode) => {
        setModelMode(mode);
        storage.getState().applyLocalSettings({ lastUsedModelMode: mode.key });
    }, []);

    const handleMaxModeChange = React.useCallback((enabled: boolean) => {
        setMaxMode(enabled);
        storage.getState().applyLocalSettings({ lastUsedMaxMode: enabled });
    }, []);

    //
    // Path selection
    //

    const [selectedPath, setSelectedPath] = React.useState<string>(() => {
        if (typeof pathParam === 'string' && pathParam.trim()) {
            return pathParam.trim();
        }
        if (tempSessionData?.path?.trim()) {
            return tempSessionData.path.trim();
        }
        return getRecentPathForMachine(
            selectedMachineId,
            recentMachinePaths,
            machineChoiceFor(selectedMachineId, machineChoices)?.machineIds,
        );
    });
    /** The machine/folder/sandbox row whose in-place target menu is open. */
    const [targetMenu, setTargetMenu] = React.useState<{ kind: 'machine' | 'path' | 'sandbox' | 'agent' | 'worktree' | 'desktop'; anchor: TargetMenuAnchor } | null>(null);
    const [sessionPrompt, setSessionPrompt] = React.useState(() => {
        return tempSessionData?.prompt || prompt || persistedDraft?.input || '';
    });
    const [isCreating, setIsCreating] = React.useState(false);
    const [showAdvanced, setShowAdvanced] = React.useState(false);

    // Route params seed the dialog once. They must not re-apply when the person edits a field
    // afterwards: a sibling chat's prefill is a starting point, not a lock, and keeping the
    // original path after the workspace picker changed it was exactly what made edits look ignored.
    const appliedMachineParamRef = React.useRef<string | null>(null);
    const appliedPathParamRef = React.useRef<string | null>(null);

    // Handle machineId route param from picker screens (main's navigation pattern)
    React.useEffect(() => {
        if (typeof machineIdParam !== 'string' || machines.length === 0) {
            return;
        }
        if (appliedMachineParamRef.current === machineIdParam) {
            return;
        }
        const canonical = canonicalMachineId(machineIdParam, machineChoices);
        if (!canonical || !machines.some(m => m.id === canonical)) {
            return;
        }
        appliedMachineParamRef.current = machineIdParam;
        if (canonical !== selectedMachineId) {
            setSelectedMachineId(canonical);
            // A sibling prefill may name both the machine and an explicit directory; keep that
            // directory. Only a picker route that named no path falls back to a recent one.
            const explicitPath = typeof pathParam === 'string' ? pathParam.trim() : '';
            if (!explicitPath) {
                const bestPath = getRecentPathForMachine(
                    canonical,
                    recentMachinePaths,
                    machineChoiceFor(canonical, machineChoices)?.machineIds,
                );
                setSelectedPath(bestPath);
            }
        }
    }, [machineIdParam, machines, machineChoices, recentMachinePaths, selectedMachineId, pathParam]);

    // Handle path route param from picker screens (main's navigation pattern)
    React.useEffect(() => {
        if (typeof pathParam !== 'string') {
            return;
        }
        const trimmedPath = pathParam.trim();
        if (!trimmedPath || appliedPathParamRef.current === trimmedPath) {
            return;
        }
        appliedPathParamRef.current = trimmedPath;
        setSelectedPath(trimmedPath);
    }, [pathParam]);

    // Path selection state - initialize with formatted selected path

    // Refs for scrolling to sections
    const scrollViewRef = React.useRef<ScrollView>(null);
    const profileSectionRef = React.useRef<View>(null);
    const machineSectionRef = React.useRef<View>(null);
    const pathSectionRef = React.useRef<View>(null);
    const permissionSectionRef = React.useRef<View>(null);

    // CLI Detection - automatic, non-blocking detection of installed CLIs on selected machine
    const cliAvailability = useCLIDetection(selectedMachineId, allProfiles);
    const profileSupportMap = React.useMemo(() => {
        if (!cliAvailability.profiles) return undefined;
        const map: Record<string, ProfileHarnessSupport> = {};
        for (const profile of allProfiles) {
            const support = profileSupportFromDetection(cliAvailability, profile.id, agentType);
            if (support) map[profile.id] = support;
        }
        return Object.keys(map).length > 0 ? map : undefined;
    }, [cliAvailability.profiles, allProfiles, agentType]);

    // Auto-correct invalid agent selection only once when detection first completes.
    // So: when Claude is available we don't keep forcing Claude; user can switch to Cursor and stay there.
    const lastCorrectedTimestampRef = React.useRef(0);
    React.useEffect(() => {
        // The in-CLI happy-agent harness is not detected as a CLI.
        if (agentType === 'happy-agent') {
            lastCorrectedTimestampRef.current = 0;
            return;
        }
        if (cliAvailability.timestamp === 0) {
            lastCorrectedTimestampRef.current = 0;
            return;
        }
        // Only correct once per detection result (same timestamp = already corrected)
        if (lastCorrectedTimestampRef.current === cliAvailability.timestamp) return;
        lastCorrectedTimestampRef.current = cliAvailability.timestamp;

        const agentAvailable = cliAvailability[agentType as keyof typeof cliAvailability];
        if (agentAvailable === false) {
            const availableAgent: 'claude' | 'codex' | 'cursor' | 'gemini' | 'agy' | 'grok' =
                cliAvailability.claude === true ? 'claude' :
                cliAvailability.codex === true ? 'codex' :
                cliAvailability.cursor === true ? 'cursor' :
                cliAvailability.grok === true ? 'grok' :
                (cliAvailability.gemini === true && experimentsEnabled) ? 'gemini' :
                (cliAvailability.agy === true && experimentsEnabled) ? 'agy' :
                'claude';
            console.warn(`[AgentSelection] ${agentType} not available, switching to ${availableAgent}`);
            setAgentType(availableAgent);
        }
    }, [cliAvailability.timestamp, cliAvailability.claude, cliAvailability.codex, cliAvailability.cursor, cliAvailability.grok, cliAvailability.gemini, cliAvailability.agy, agentType, experimentsEnabled]);

    // Extract all ${VAR} references from profiles to query daemon environment
    const envVarRefs = React.useMemo(() => {
        const refs = new Set<string>();
        allProfiles.forEach(profile => {
            extractEnvVarReferences(profile.environmentVariables || [])
                .forEach(ref => refs.add(ref));
        });
        return Array.from(refs);
    }, [allProfiles]);

    // Query daemon environment for ${VAR} resolution
    const { variables: daemonEnv } = useEnvironmentVariables(selectedMachineId, envVarRefs);

    // Temporary banner dismissal (X button) - resets when component unmounts or machine changes
    const [hiddenBanners, setHiddenBanners] = React.useState<{ claude: boolean; codex: boolean; cursor: boolean; gemini: boolean }>({ claude: false, codex: false, cursor: false, gemini: false });

    // Helper to check if CLI warning has been dismissed (checks both global and per-machine)
    const isWarningDismissed = React.useCallback((cli: 'claude' | 'codex' | 'cursor' | 'gemini'): boolean => {
        // Check global dismissal first
        if (dismissedCLIWarnings.global?.[cli] === true) return true;
        // Check per-machine dismissal
        if (!selectedMachineId) return false;
        return dismissedCLIWarnings.perMachine?.[selectedMachineId]?.[cli] === true;
    }, [selectedMachineId, dismissedCLIWarnings]);

    // Unified dismiss handler for all CLI banner button types (easy to use correctly, hard to use incorrectly)
    const handleCLIBannerDismiss = React.useCallback((cli: 'claude' | 'codex' | 'cursor' | 'gemini', type: 'temporary' | 'machine' | 'global') => {
        if (type === 'temporary') {
            // X button: Hide for current session only (not persisted)
            setHiddenBanners(prev => ({ ...prev, [cli]: true }));
        } else if (type === 'global') {
            // [any machine] button: Permanent dismissal across all machines
            setDismissedCLIWarnings({
                ...dismissedCLIWarnings,
                global: {
                    ...dismissedCLIWarnings.global,
                    [cli]: true,
                },
            });
        } else {
            // [this machine] button: Permanent dismissal for current machine only
            if (!selectedMachineId) return;
            const machineWarnings = dismissedCLIWarnings.perMachine?.[selectedMachineId] || {};
            setDismissedCLIWarnings({
                ...dismissedCLIWarnings,
                perMachine: {
                    ...dismissedCLIWarnings.perMachine,
                    [selectedMachineId]: {
                        ...machineWarnings,
                        [cli]: true,
                    },
                },
            });
        }
    }, [selectedMachineId, dismissedCLIWarnings, setDismissedCLIWarnings]);

    // Helper to check if profile is available (compatible + CLI detected)
    const isProfileAvailable = React.useCallback((profile: AIBackendProfile): { available: boolean; reason?: string } => {
        const daemonSupport = profileSupportFromDetection(cliAvailability, profile.id, agentType);
        if (daemonSupport) {
            return daemonSupport.supported
                ? { available: true }
                : { available: false, reason: daemonSupport.reason ?? t('newSession.failedToStart') };
        }
        const profileAgent = agentType;
        if (agentType === 'happy-agent') {
            return { available: true };
        }
        // Check profile compatibility with selected agent type
        if (!validateProfileForAgent(profile, profileAgent)) {
            // Build list of agents this profile supports (excluding current)
            // Uses Object.entries to iterate over compatibility flags - scales automatically with new agents
            const supportedAgents = (Object.entries(profile.compatibility) as [string, boolean][])
                .filter(([agent, supported]) => supported && agent !== agentType)
                .map(([agent]) => agent.charAt(0).toUpperCase() + agent.slice(1)); // 'claude' -> 'Claude'
            const required = supportedAgents.join(' or ') || 'another agent';
            return {
                available: false,
                reason: `requires-agent:${required}`,
            };
        }

        // Check if required CLI is detected on machine (only if detection completed)
        // Determine required CLI: if profile supports exactly one CLI, that CLI is required
        // Uses Object.entries to iterate - scales automatically when new agents are added
        const supportedCLIs = (Object.entries(profile.compatibility) as [string, boolean][])
            .filter(([, supported]) => supported)
            .map(([agent]) => agent);
        const requiredCLI = supportedCLIs.length === 1 ? supportedCLIs[0] as 'claude' | 'codex' | 'cursor' | 'gemini' | 'agy' | 'grok' : null;
        // An Antigravity session needs `agy`, not the retired `gemini` CLI its profile
        // compatibility points at.
        const requiredCLIKey = agentType === 'agy' ? 'agy' : requiredCLI;

        if (requiredCLIKey && cliAvailability[requiredCLIKey as keyof typeof cliAvailability] === false) {
            return {
                available: false,
                reason: `cli-not-detected:${requiredCLI}`,
            };
        }

        // Optimistic: If detection hasn't completed (null) or profile supports both, assume available
        return { available: true };
    }, [agentType, cliAvailability]);

    // Computed values
    const compatibleProfiles = React.useMemo(() => (
        allProfiles.filter(profile => validateProfileForAgent(profile, agentType))
    ), [allProfiles, agentType]);

    // A profile selected for one agent is not a valid choice for another. Cycling the agent must
    // drop it rather than carry its environment into a CLI it was not written for.
    React.useEffect(() => {
        if (selectedProfile && !validateProfileForAgent(selectedProfile, agentType)) {
            setSelectedProfileId(null);
        }
    }, [agentType, selectedProfile]);

    /** Every registration of the selected computer; recent paths belong to the computer, not one daemon. */
    const selectedMachineIds = React.useMemo(
        () => selectedMachineChoice?.machineIds ?? (selectedMachineId ? [selectedMachineId] : []),
        [selectedMachineChoice, selectedMachineId],
    );
    const selectedMachine = React.useMemo(() => {
        if (!selectedMachineId) return null;
        return machines.find(m => m.id === selectedMachineId)
            ?? selectedMachineChoice?.machines[0]
            ?? null;
    }, [selectedMachineId, selectedMachineChoice, machines]);
    const smartProfilesSupported = selectedMachine?.daemonState?.smartProfile === true;
    React.useEffect(() => {
        if (!selectedSmartProfileId) return;
        const choices = getSmartProfileChoices(agentType, profiles);
        if (!choices.some((choice) => choice.id === selectedSmartProfileId)) {
            setSelectedSmartProfileId(null);
        }
    }, [selectedSmartProfileId, profiles, agentType]);

    // Get recent paths for the selected machine
    // Recent machines computed from sessions (for inline machine selection)
    const recentMachines = React.useMemo(() => {
        const seen = new Set<string>();
        const choicesWithTimestamp: Array<{ machine: MachineChoice; timestamp: number }> = [];

        sessions?.forEach(item => {
            if (typeof item === 'string') return; // Skip section headers
            const session = item as any;
            if (!session.metadata?.machineId) return;
            const choice = machineChoiceFor(session.metadata.machineId, machineChoices);
            if (choice && !seen.has(choice.id)) {
                seen.add(choice.id);
                choicesWithTimestamp.push({
                    machine: choice,
                    timestamp: session.updatedAt || session.createdAt
                });
            }
        });

        return choicesWithTimestamp
            .sort((a, b) => b.timestamp - a.timestamp)
            .map(item => item.machine);
    }, [sessions, machineChoices]);

    const recentPaths = React.useMemo(() => {
        if (!selectedMachineId) return [];
        const selectedIds = new Set(selectedMachineIds);

        const paths: string[] = [];
        const pathSet = new Set<string>();

        // First, add paths from recentMachinePaths (these are the most recent)
        recentMachinePaths.forEach(entry => {
            if (selectedIds.has(entry.machineId) && !pathSet.has(entry.path)) {
                paths.push(entry.path);
                pathSet.add(entry.path);
            }
        });

        // Then add paths from sessions if we need more
        if (sessions) {
            const pathsWithTimestamps: Array<{ path: string; timestamp: number }> = [];

            sessions.forEach(item => {
                if (typeof item === 'string') return; // Skip section headers

                const session = item as any;
                if (session.metadata?.machineId && selectedIds.has(session.metadata.machineId) && session.metadata?.path) {
                    const path = session.metadata.path;
                    if (!pathSet.has(path)) {
                        pathSet.add(path);
                        pathsWithTimestamps.push({
                            path,
                            timestamp: session.updatedAt || session.createdAt
                        });
                    }
                }
            });

            // Sort session paths by most recent first and add them
            pathsWithTimestamps
                .sort((a, b) => b.timestamp - a.timestamp)
                .forEach(item => paths.push(item.path));
        }

        return paths;
    }, [sessions, selectedMachineId, selectedMachineIds, recentMachinePaths]);

    const selectProfile = React.useCallback((profileId: string | null) => {
        setSelectedProfileId(profileId);
        setSelectedSmartProfileId(null);
    }, []);
    const selectSmartProfile = React.useCallback((smartProfileId: string | null) => {
        setSelectedSmartProfileId(smartProfileId);
    }, []);

    // Ensure permission mode is valid for current agent, falling back when needed.
    React.useEffect(() => {
        const resolvedPermissionMode = resolveCurrentOption(availableModes, [
            permissionMode?.key,
            defaultPermissionModeKey,
        ]);
        if (resolvedPermissionMode && resolvedPermissionMode.key !== permissionMode?.key) {
            setPermissionMode(resolvedPermissionMode);
        }
    }, [permissionMode?.key, availableModes, defaultPermissionModeKey]);

    // Ensure model mode is valid for current agent, falling back when needed.
    React.useEffect(() => {
        const resolvedModelMode = resolveCurrentOption(availableModels, [
            modelMode?.key,
            defaultModelModeKey,
        ]);
        if (resolvedModelMode?.key !== modelMode?.key) {
            setModelMode(resolvedModelMode);
        }
    }, [modelMode?.key, availableModels, defaultModelModeKey]);

    // Scroll to section helpers - for AgentInput button clicks
    const scrollToSection = React.useCallback((ref: React.RefObject<View | Text | null>) => {
        if (!ref.current || !scrollViewRef.current) return;

        // Use requestAnimationFrame to ensure layout is painted before measuring
        requestAnimationFrame(() => {
            if (ref.current && scrollViewRef.current) {
                ref.current.measureLayout(
                    scrollViewRef.current as any,
                    (x, y) => {
                        scrollViewRef.current?.scrollTo({ y: y - 20, animated: true });
                    },
                    () => {
                        console.warn('measureLayout failed');
                    }
                );
            }
        });
    }, []);

    const handleAgentInputProfileClick = React.useCallback(() => {
        scrollToSection(profileSectionRef);
    }, [scrollToSection]);

    const handleAgentInputMachineClick = React.useCallback(() => {
        scrollToSection(machineSectionRef);
    }, [scrollToSection]);

    const handleAgentInputPathClick = React.useCallback(() => {
        scrollToSection(pathSectionRef);
    }, [scrollToSection]);

    const handleAgentInputPermissionChange = React.useCallback((mode: PermissionMode) => {
        setPermissionMode(mode);
        sync.applySettings({ lastUsedPermissionMode: mode.key });
        scrollToSection(permissionSectionRef);
    }, [scrollToSection]);

    const handleAgentInputAgentClick = React.useCallback(() => {
        scrollToSection(profileSectionRef); // Agent tied to profile section
    }, [scrollToSection]);

    const handleAddProfile = React.useCallback(() => {
        const newProfile: AIBackendProfile = {
            id: randomUUID(),
            name: '',
            anthropicConfig: {},
            environmentVariables: [],
            compatibility: compatibilityForAgent(agentType === 'happy-agent' ? 'claude' : agentType),
            isBuiltIn: false,
            createdAt: Date.now(),
            updatedAt: Date.now(),
            version: '1.0.0',
        };
        const profileData = encodeURIComponent(JSON.stringify(newProfile));
        router.push(`/new/pick/profile-edit?profileData=${profileData}`);
    }, [router, agentType]);

    const handleEditProfile = React.useCallback((profile: AIBackendProfile) => {
        const profileData = encodeURIComponent(JSON.stringify(profile));
        const machineId = selectedMachineId || '';
        router.push(`/new/pick/profile-edit?profileData=${profileData}&machineId=${machineId}`);
    }, [router, selectedMachineId]);

    const handleDuplicateProfile = React.useCallback((profile: AIBackendProfile) => {
        const duplicatedProfile: AIBackendProfile = {
            ...profile,
            id: randomUUID(),
            name: `${profile.name} (Copy)`,
            isBuiltIn: false,
            createdAt: Date.now(),
            updatedAt: Date.now(),
        };
        const profileData = encodeURIComponent(JSON.stringify(duplicatedProfile));
        router.push(`/new/pick/profile-edit?profileData=${profileData}`);
    }, [router]);

    // Helper to get meaningful subtitle text for profiles
    const getProfileSubtitle = React.useCallback((profile: AIBackendProfile): string => {
        const parts: string[] = [];
        const availability = isProfileAvailable(profile);

        // Add "Built-in" indicator first for built-in profiles
        if (profile.isBuiltIn) {
            parts.push('Built-in');
        }

        // Add CLI type second (before warnings/availability)
        const comp = profile.compatibility;
        const cliNames: string[] = [];
        if (comp.claude) cliNames.push('Claude');
        if (comp.codex) cliNames.push('Codex');
        if (comp.cursor) cliNames.push('Cursor');
        if (comp.gemini) cliNames.push('Gemini');
        if (comp.grok) cliNames.push('Grok');
        if (cliNames.length > 0) parts.push(cliNames.join(' & ') + ' CLI');

        // Add availability warning if unavailable
        if (!availability.available && availability.reason) {
            if (availability.reason.startsWith('requires-agent:')) {
                const required = availability.reason.split(':')[1];
                parts.push(`⚠️ This profile uses ${required} CLI only`);
            } else if (availability.reason.startsWith('cli-not-detected:')) {
                const cli = availability.reason.split(':')[1];
                const cliName = cli === 'claude' ? 'Claude' : cli === 'codex' ? 'Codex' : cli === 'cursor' ? 'Cursor' : cli === 'gemini' ? 'Gemini' : cli === 'agy' ? 'Antigravity' : cli === 'grok' ? 'Grok' : cli;
                parts.push(`⚠️ ${cliName} CLI not detected (this profile needs it)`);
            } else {
                parts.push(`⚠️ ${availability.reason}`);
            }
        }

        // Get model name - check both anthropicConfig and environmentVariables
        let modelName: string | undefined;
        if (profile.anthropicConfig?.model) {
            // User set in GUI - literal value, no evaluation needed
            modelName = profile.anthropicConfig.model;
        } else if (profile.openaiConfig?.model) {
            modelName = profile.openaiConfig.model;
        } else {
            // Check environmentVariables - may need ${VAR} evaluation
            const modelEnvVar = profile.environmentVariables?.find(ev => ev.name === 'ANTHROPIC_MODEL');
            if (modelEnvVar) {
                const resolved = resolveEnvVarSubstitution(modelEnvVar.value, daemonEnv);
                if (resolved) {
                    // Show as "VARIABLE: value" when evaluated from ${VAR}
                    const varName = modelEnvVar.value.match(/^\$\{(.+)\}$/)?.[1];
                    modelName = varName ? `${varName}: ${resolved}` : resolved;
                } else {
                    // Show raw ${VAR} if not resolved (machine not selected or var not set)
                    modelName = modelEnvVar.value;
                }
            }
        }

        if (modelName) {
            parts.push(modelName);
        }

        // Add base URL if exists in environmentVariables
        const baseUrlEnvVar = profile.environmentVariables?.find(ev => ev.name === 'ANTHROPIC_BASE_URL');
        if (baseUrlEnvVar) {
            const resolved = resolveEnvVarSubstitution(baseUrlEnvVar.value, daemonEnv);
            if (resolved) {
                // Extract hostname and show with variable name
                const varName = baseUrlEnvVar.value.match(/^\$\{([A-Z_][A-Z0-9_]*)/)?.[1];
                try {
                    const url = new URL(resolved);
                    const display = varName ? `${varName}: ${url.hostname}` : url.hostname;
                    parts.push(display);
                } catch {
                    // Not a valid URL, show as-is with variable name
                    parts.push(varName ? `${varName}: ${resolved}` : resolved);
                }
            } else {
                // Show raw ${VAR} if not resolved (machine not selected or var not set)
                parts.push(baseUrlEnvVar.value);
            }
        }

        return parts.join(', ');
    }, [agentType, isProfileAvailable, daemonEnv]);

    const handleDeleteProfile = React.useCallback((profile: AIBackendProfile) => {
        Modal.alert(
            t('profiles.delete.title'),
            t('profiles.delete.message', { name: profile.name }),
            [
                { text: t('profiles.delete.cancel'), style: 'cancel' },
                {
                    text: t('profiles.delete.confirm'),
                    style: 'destructive',
                    onPress: () => {
                        const updatedProfiles = profiles.filter(p => p.id !== profile.id);
                        setProfiles(updatedProfiles); // Use mutable setter for persistence
                        if (selectedProfileId === profile.id) {
                            setSelectedProfileId('anthropic'); // Default to Anthropic
                        }
                    }
                }
            ]
        );
    }, [profiles, selectedProfileId, setProfiles]);

    // Handle machine and path selection callbacks
    React.useEffect(() => {
        let handler = (machineId: string) => {
            const choice = machineChoiceFor(machineId, machineChoices);
            const canonical = choice?.id ?? machineId;
            let machine = storage.getState().machines[canonical];
            if (machine) {
                setSelectedMachineId(canonical);
                const bestPath = getRecentPathForMachine(canonical, recentMachinePaths, choice?.machineIds);
                setSelectedPath(bestPath);
            }
        };
        onMachineSelected = handler;
        return () => {
            onMachineSelected = () => { };
        };
    }, [recentMachinePaths, machineChoices]);

    React.useEffect(() => {
        let handler = (path: string) => {
            setSelectedPath(path.trim());
        };
        onPathSelected = handler;
        return () => {
            onPathSelected = () => { };
        };
    }, []);

    React.useEffect(() => {
        let handler = (savedProfile: AIBackendProfile) => {
            // Handle saved profile from profile-edit screen

            // Check if this is a built-in profile being edited
            const isBuiltIn = DEFAULT_PROFILES.some(bp => bp.id === savedProfile.id);
            let profileToSave = savedProfile;

            // For built-in profiles, create a new custom profile instead of modifying the built-in
            if (isBuiltIn) {
                profileToSave = {
                    ...savedProfile,
                    id: randomUUID(), // Generate new UUID for custom profile
                    isBuiltIn: false,
                };
            }

            const existingIndex = profiles.findIndex(p => p.id === profileToSave.id);
            let updatedProfiles: AIBackendProfile[];

            if (existingIndex >= 0) {
                // Update existing profile
                updatedProfiles = [...profiles];
                updatedProfiles[existingIndex] = profileToSave;
            } else {
                // Add new profile
                updatedProfiles = [...profiles, profileToSave];
            }

            setProfiles(updatedProfiles); // Use mutable setter for persistence
            setSelectedProfileId(profileToSave.id);
        };
        onProfileSaved = handler;
        return () => {
            onProfileSaved = () => { };
        };
    }, [profiles, setProfiles]);

    const handleMachineClick = React.useCallback((anchor: TargetMenuAnchor) => {
        setTargetMenu({ kind: 'machine', anchor });
    }, []);

    const handlePathClick = React.useCallback((anchor: TargetMenuAnchor) => {
        if (selectedMachineId) {
            setTargetMenu({ kind: 'path', anchor });
        }
    }, [selectedMachineId]);

    const handleSandboxRowPress = React.useCallback((anchor: TargetMenuAnchor) => {
        setTargetMenu({ kind: 'sandbox', anchor });
    }, []);

    const handleWorktreeClick = React.useCallback((anchor?: TargetMenuAnchor) => {
        if (!anchor) return;
        setTargetMenu({ kind: 'worktree', anchor });
    }, []);

    const handleDesktopSessionRowPress = React.useCallback((anchor: TargetMenuAnchor) => {
        setTargetMenu({ kind: 'desktop', anchor });
    }, []);
    const CUSTOM_PATH_KEY = '__custom_path__';
    const handleTargetMenuSelect = React.useCallback((key: string) => {
        if (!targetMenu) return;
        if (targetMenu.kind === 'machine') {
            setSelectedMachineId(key);
            // The GUI requirement belongs to the selected machine; a different machine starts
            // from no requirement so an unavailable capability is never carried across silently.
            setRequiresDesktop(false);
            setSelectedPath(getRecentPathForMachine(
                key,
                recentMachinePaths,
                machineChoiceFor(key, machineChoices)?.machineIds,
            ));
            return;
        }
        if (targetMenu.kind === 'desktop') {
            setRequiresDesktop(key === 'yes' && !desktopRequirementUnavailable);
            return;
        }
        if (targetMenu.kind === 'sandbox') {
            setSandboxIsolation(key as 'off' | 'strict' | 'workspace' | 'custom');
            return;
        }
        if (targetMenu.kind === 'agent') {
            setAgentType(key as typeof agentType);
            return;
        }
        if (targetMenu.kind === 'worktree') {
            setSessionType(key === 'worktree' ? 'worktree' : 'simple');
            return;
        }
        if (key === CUSTOM_PATH_KEY) {
            void Modal.prompt(
                t('machineLauncher.enterCustomPath'),
                undefined,
                { placeholder: '~/project', confirmText: t('common.ok') },
            ).then((value) => {
                const normalized = value?.trim()
                    ? normalizeWorkspacePath(value, selectedMachine?.metadata?.homeDir)
                    : '';
                if (normalized) setSelectedPath(normalized);
            });
            return;
        }
        setSelectedPath(key);
    }, [targetMenu, recentMachinePaths, machineChoices, selectedMachine?.metadata?.homeDir, desktopRequirementUnavailable]);

    // Session creation
    const handleCreateSession = React.useCallback(async () => {
        if (!selectedMachineId) {
            Modal.alert(t('common.error'), t('newSession.noMachineSelected'));
            return;
        }
        if (!selectedPath) {
            Modal.alert(t('common.error'), t('newSession.noPathSelected'));
            return;
        }

        setIsCreating(true);

        try {
            // One canonical directory crosses the wire: a `~`, `$HOME` or trailing-slash spelling
            // is expanded against the selected machine's home before the daemon sees it.
            const normalizedSelectedPath = normalizeWorkspacePath(
                selectedPath,
                selectedMachine?.metadata?.homeDir,
            );
            if (!normalizedSelectedPath) {
                Modal.alert(t('common.error'), t('newSession.noPathSelected'));
                setIsCreating(false);
                return;
            }
            let actualPath = normalizedSelectedPath;

            // Handle worktree creation
            if (sessionType === 'worktree') {
                const worktreeResult = await createWorktree(selectedMachineId, normalizedSelectedPath);

                if (!worktreeResult.success) {
                    if (worktreeResult.error === 'Not a Git repository') {
                        Modal.alert(t('common.error'), t('newSession.worktree.notGitRepo'));
                    } else {
                        Modal.alert(t('common.error'), t('newSession.worktree.failed', { error: worktreeResult.error || 'Unknown error' }));
                    }
                    setIsCreating(false);
                    return;
                }

                actualPath = worktreeResult.worktreePath;
            }

            // Save settings.
            const updatedPaths = [{ machineId: selectedMachineId, path: normalizedSelectedPath }, ...recentMachinePaths.filter(rp => rp.machineId !== selectedMachineId)].slice(0, 10);
            sync.applySettings({
                recentMachinePaths: updatedPaths,
                lastUsedProfile: selectedProfileId,
                lastUsedSmartProfile: smartProfilesSupported ? selectedSmartProfileId : null,
                lastUsedAgent: agentType,
                lastUsedPermissionMode: permissionMode.key,
            });
            storage.getState().applyLocalSettings({
                lastUsedModelMode: modelMode?.key ?? null,
                lastUsedMaxMode: maxMode,
            });

            // Get environment variables from selected profile
            let environmentVariables: Record<string, string> | undefined = undefined;
            // Only a profile that opts in sends its traffic through the relay; every other
            // profile keeps the route its own SOCKS5 setting asks for.
            let proxyViaRelay: boolean | undefined = undefined;
            if (selectedProfileId) {
                const profile = profileMap.get(selectedProfileId) ?? getBuiltInProfile(selectedProfileId);
                // Defense in depth: the picker only offers compatible profiles, but a selection
                // can race an agent change. Never hand a profile to a CLI it was not written for.
                if (profile && validateProfileForAgent(profile, agentType)) {
                    environmentVariables = {
                        ...transformProfileToEnvironmentVars(profile, agentType),
                        // The profile id is spawn input, not profile content: it rides in the env map
                        // because both spawn channels already carry that. Without it the session row
                        // has no profile to show until its first message names one.
                        HAPPY_INITIAL_PROFILE_ID: selectedProfileId,
                    };
                    proxyViaRelay = profile.proxyViaRelay ?? false;
                }
            }
            // Pass initial permission/model to the Cursor CLI so it starts with the selected mode.
            if (agentType === 'cursor') {
                environmentVariables = {
                    ...environmentVariables,
                    HAPPY_CURSOR_INITIAL_PERMISSION_MODE: permissionMode.key,
                    ...(modelMode?.key ? { HAPPY_CURSOR_INITIAL_MODEL: modelMode.key } : {}),
                    HAPPY_CURSOR_INITIAL_MAX_MODE: maxMode ? '1' : '0',
                };
            }

            // Build sandbox config from isolation level.
            const sandboxConfig = sandboxIsolation !== 'off' ? {
                enabled: true,
                sessionIsolation: sandboxIsolation as 'strict' | 'workspace' | 'custom',
            } : undefined;

            const spawnOptions = {
                machineId: selectedMachineId,
                directory: actualPath,
                approvedNewDirectoryCreation: true,
                agent: agentType,
                profileId: selectedProfileId,
                ...(smartProfilesSupported && selectedSmartProfileId
                    ? { smartProfileId: selectedSmartProfileId, smartProfileTier: modelMode?.key ?? null }
                    : {}),
                environmentVariables,
                proxyViaRelay,
                sandboxConfig,
                requiresDesktop,
            };

            // Fire spawn in background; navigate back to list immediately so user is not blocked
            const spawnPromise = (async () => {
                let result = await sync.spawnSessionOnMachine(spawnOptions);
                for (let attempt = 0; result.type === 'pending' && attempt < 6; attempt += 1) {
                    const retryAfterMs = result.retryAfterMs;
                    await new Promise((resolve) => setTimeout(
                        resolve,
                        Math.min(10_000, Math.max(250, retryAfterMs)),
                    ));
                    result = await sync.spawnSessionOnMachine(spawnOptions);
                }
                return result;
            })();

            setIsCreating(false);
            router.back();

            spawnPromise
                .then(async (result) => {
                    // Happy Agent answered that it is still opening the session. The row arrives
                    // through the roster; the retry above already used the same request id.
                    if (result.type === 'pending') {
                        Modal.alert(t('common.success'), t('newSession.sessionCreatedPending'));
                        return;
                    }
                    if (result.type === 'error') {
                        const capabilityError = result.capabilityError;
                        const message = capabilityError
                            ? (capabilityError.capability === 'gui' && capabilityError.action === 'login'
                                ? t('sessionInfo.needsDesktop')
                                : capabilityError.message)
                            : result.errorMessage;
                        Modal.alert(t('common.error'), message);
                        return;
                    }
                    // An `accepted` answer is the machine saying it has a process before the
                    // server has named it. Its stable address is the uid; the tag is the fallback
                    // for a machine that predates publishing one. Either is enough to open the
                    // roster row and send to it over the machine's channel.
                    const sessionId = result.type === 'success'
                        ? result.sessionId
                        : result.type === 'accepted'
                            ? (result.sessionUid ?? result.tag)
                            : undefined;
                    if (!sessionId) {
                        throw new Error('Session spawning failed - no session ID returned.');
                    }
                    // The draft is cleared only once the prompt has somewhere to go: clearing it
                    // here lost the text when the session was not ready to be sent to.
                    // Readiness belongs to the sync layer: it knows which channel carried the
                    // spawn, wakes the drivers, and waits for the row and its key in the local
                    // store. Screens do not fetch channel lists themselves.
                    const canSend = await sync.waitForSessionReady(sessionId);
                    storage.getState().updateSessionPermissionMode(
                        sessionId,
                        permissionMode.key,
                    );
                    const nextModelKey = modelMode?.key;
                    if (nextModelKey) {
                        storage.getState().updateSessionModelMode(sessionId, nextModelKey);
                    }
                    if (agentType === 'cursor') {
                        storage.getState().updateSessionMaxMode(sessionId, maxMode);
                    }
                    if (smartProfilesSupported && selectedSmartProfileId) {
                        storage.getState().clearSessionProfileId(sessionId);
                        storage.getState().updateSessionSmartProfileId(sessionId, selectedSmartProfileId);
                    } else if (selectedProfileId) {
                        storage.getState().updateSessionProfileId(sessionId, selectedProfileId);
                    }
                    if (canSend) {
                        clearNewSessionDraft();
                        if (sessionPrompt.trim()) {
                            await sync.sendMessage(sessionId, sessionPrompt);
                        }
                        Modal.alert(t('common.success'), t('newSession.sessionReadyMessage'));
                    } else {
                        // The session exists, but nothing can be sent to it yet. Keep the draft so
                        // the prompt is not silently lost, and say what is happening.
                        Modal.alert(t('common.success'), t('newSession.sessionCreatedPending'));
                    }
                })
                .catch((error) => {
                    console.error('Failed to start session', error);
                    let errorMessage = 'Failed to start session. Make sure the daemon is running on the target machine.';
                    if (error instanceof Error) {
                        if (error.message.includes('timeout')) {
                            errorMessage = 'Session startup timed out. The machine may be slow or the daemon may not be responding.';
                        } else if (error.message.includes('Socket not connected')) {
                            errorMessage = 'Not connected to server. Check your internet connection.';
                        }
                    }
                    Modal.alert(t('common.error'), errorMessage);
                });
        } catch (error) {
            console.error('Failed to start session', error);
            let errorMessage = 'Failed to start session. Make sure the daemon is running on the target machine.';
            if (error instanceof Error) {
                if (error.message.includes('timeout')) {
                    errorMessage = 'Session startup timed out. The machine may be slow or the daemon may not be responding.';
                } else if (error.message.includes('Socket not connected')) {
                    errorMessage = 'Not connected to server. Check your internet connection.';
                }
            }
            Modal.alert(t('common.error'), errorMessage);
            setIsCreating(false);
        }
    }, [selectedMachineId, selectedPath, sessionPrompt, sessionType, experimentsEnabled, agentType, selectedProfileId, permissionMode, modelMode, maxMode, sandboxIsolation, recentMachinePaths, profileMap, router]);

    const screenWidth = useWindowDimensions().width;

    // Machine online status for AgentInput (DRY - reused in info box too)
    const machinePresence = useMachinePresenceMap();
    const connectionStatus = React.useMemo(() => {
        const presenceMachine = selectedMachine;
        if (!presenceMachine) return undefined;
        const isOnline = machineIsReachable(machinePresence[presenceMachine.id] ?? 'offline');

        // Include CLI status only when in wizard AND detection completed. Happy Agent is not one
        // of those CLIs.
        const includeCLI = agentType !== 'happy-agent' && selectedMachineId && cliAvailability.timestamp > 0;

        return {
            text: isOnline ? 'online' : 'offline',
            color: isOnline ? theme.colors.success : theme.colors.textDestructive,
            dotColor: isOnline ? theme.colors.success : theme.colors.textDestructive,
            isPulsing: isOnline,
            cliStatus: includeCLI ? {
                claude: cliAvailability.claude,
                codex: cliAvailability.codex,
                cursor: cliAvailability.cursor,
                ...(experimentsEnabled && { gemini: cliAvailability.gemini }),
                grok: cliAvailability.grok,
            } : undefined,
        };
    }, [selectedMachine, selectedMachineId, agentType, cliAvailability, experimentsEnabled, theme, machinePresence]);

    const machineOnline = selectedMachineChoice
        ? selectedMachineChoice.machineIds.some((id) => machineIsReachable(machinePresence[id] ?? 'offline'))
        : selectedMachine
            ? machineIsReachable(machinePresence[selectedMachine.id] ?? 'offline')
            : false;
    const selectedHarnessStatus = harnessStatusForAgent(cliAvailability, agentType);
    const selectedProfileAvailability = selectedProfile ? isProfileAvailable(selectedProfile) : undefined;
    const agentAvailable = selectedHarnessStatus?.available !== false
        && selectedProfileAvailability?.available !== false;
    const launchState = newSessionLaunchState({
        hasMachine: selectedMachineId !== null,
        hasPath: selectedPath.trim() !== '',
        machineOnline,
        detectionComplete: cliAvailability.timestamp > 0,
        agentAvailable,
        creating: isCreating,
    });
    const launchBlockReason = launchState.block === null
        ? undefined
        : launchState.block === 'no-machine'
            ? t('newSession.noMachineSelected')
            : launchState.block === 'no-path'
                ? t('newSession.noPathSelected')
                : launchState.block === 'agent-unavailable'
                    ? (selectedProfileAvailability && !selectedProfileAvailability.available
                        ? selectedProfileAvailability.reason ?? t('newSession.failedToStart')
                        : selectedHarnessStatus?.status?.reason ?? t('newSession.failedToStart'))
                    : t('newSession.failedToStart');
    /** AgentInput only knows the CLI harnesses; happy-agent draws its own control row above it. */
    const cliAgentType = agentType === 'happy-agent' ? undefined : agentType;
    const agentLabel = agentOptions.find((option) => option.value === agentType)?.label ?? agentType;
    /** The harness the composer asks, in the native client's own words ("Ask Claude Code"). */
    const harnessPlaceholderName = agentType === 'happy-agent'
        ? 'Happy'
        : agentType === 'claude'
            ? 'Claude Code'
            : agentType === 'codex'
                ? 'Codex'
                : agentType === 'gemini'
                    ? 'Gemini'
                    : agentType === 'agy'
                        ? 'Antigravity'
                        : agentType === 'grok'
                            ? 'Grok'
                            : 'Cursor';
    const composerPlaceholder = t('newSession.askAgent', { name: harnessPlaceholderName });
    const targetPathLabel = selectedPath.trim() !== ''
        ? formatPathRelativeToHome(selectedPath, selectedMachine?.metadata?.homeDir)
        : t('newSession.noPathSelected');
    /** The row is a value, not an error: the long "select a directory" sentence is the block reason. */
    const configPathLabel = selectedPath.trim() !== ''
        ? targetPathLabel
        : t('newSession.selectDirectory');
    const targetSummary = (
        <NewSessionTarget
            machineName={selectedMachineChoice?.name || selectedMachine?.metadata?.displayName || selectedMachine?.metadata?.host}
            machineOnline={machineOnline}
            pathLabel={targetPathLabel}
            agentLabel={agentLabel}
            {...(sessionType === 'worktree'
                ? { sessionTypeLabel: t('newSession.sessionType.worktree') }
                : {})}
            {...(launchBlockReason ? { blockReason: launchBlockReason } : {})}
        />
    );

    const configRows = (
        <NewSessionConfigRows
            machineName={selectedMachineChoice?.name || selectedMachine?.metadata?.displayName || selectedMachine?.metadata?.host || t('newSession.selectMachine')}
            machineOnline={machineOnline}
            onMachinePress={handleMachineClick}
            pathLabel={configPathLabel}
            onPathPress={handlePathClick}
            agentLabel={agentLabel}
            onAgentPress={handleAgentRowPress}
            worktreeLabel={sessionType === 'worktree'
                ? t('newSession.sessionType.worktree')
                : t('newSession.noWorktree')}
            onWorktreePress={handleWorktreeClick}
            sandboxLabel={sandboxOptions.find((option) => option.key === sandboxIsolation)?.label}
            onSandboxPress={handleSandboxRowPress}
            desktopSessionLabel={requiresDesktop ? t('common.yes') : t('common.no')}
            onDesktopSessionPress={handleDesktopSessionRowPress}
            {...(!machineOnline ? { offlineBody: t('newSession.failedToStart') } : {})}
        />
    );

    // Persist the current wizard state so it survives remounts and screen navigation
    // Uses debouncing to avoid excessive writes
    const draftSaveTimerRef = React.useRef<ReturnType<typeof setTimeout> | null>(null);
    React.useEffect(() => {
        if (draftSaveTimerRef.current) {
            clearTimeout(draftSaveTimerRef.current);
        }
        draftSaveTimerRef.current = setTimeout(() => {
            saveNewSessionDraft({
                input: sessionPrompt,
                selectedMachineId,
                selectedPath,
                agentType,
                permissionMode: permissionMode.key,
                sessionType,
                updatedAt: Date.now(),
            });
        }, 250);
        return () => {
            if (draftSaveTimerRef.current) {
                clearTimeout(draftSaveTimerRef.current);
            }
        };
    }, [sessionPrompt, selectedMachineId, selectedPath, agentType, permissionMode.key, sessionType]);

    const targetMenuItems: TargetMenuItem[] = targetMenu?.kind === 'machine'
        ? machineChoices.map((choice) => {
            const online = choice.machineIds.some((id) => machineIsReachable(machinePresence[id] ?? 'offline'));
            return {
                key: choice.id,
                title: choice.name,
                subtitle: online ? t('status.online') : t('status.offline'),
                icon: (
                    <View style={{
                        width: 8,
                        height: 8,
                        borderRadius: 4,
                        backgroundColor: online ? theme.colors.success : theme.colors.textSecondary,
                    }} />
                ),
                checked: choice.id === selectedMachineId,
            };
        })
        : targetMenu?.kind === 'path'
            ? [
                ...(selectedMachine?.metadata?.homeDir && !recentPaths.includes(selectedMachine.metadata.homeDir)
                    ? [selectedMachine.metadata.homeDir, ...recentPaths]
                    : recentPaths
                ).map((path) => ({
                    key: path,
                    title: formatPathRelativeToHome(path, selectedMachine?.metadata?.homeDir),
                    checked: path === selectedPath,
                })),
                {
                    key: CUSTOM_PATH_KEY,
                    title: t('machineLauncher.enterCustomPath'),
                    icon: <Ionicons name="pencil-outline" size={18} color={theme.colors.text} />,
                },
            ]
            : targetMenu?.kind === 'sandbox'
                ? sandboxOptions.map((option) => ({
                    key: option.key,
                    title: option.label,
                    checked: option.key === sandboxIsolation,
                }))
                : targetMenu?.kind === 'desktop'
                    ? [
                        { key: 'no', title: t('common.no'), checked: !requiresDesktop },
                        {
                            key: 'yes',
                            title: t('common.yes'),
                            checked: requiresDesktop,
                            disabled: desktopRequirementUnavailable,
                            ...(desktopRequirementUnavailable
                                ? { subtitle: desktopRequirementUnavailableReason ?? t('sessionInfo.needsDesktop') }
                                : {}),
                        },
                    ]
                    : targetMenu?.kind === 'agent'
                    ? (() => {
                        // Offer what this machine can run, then keep the unavailable harnesses
                        // visible in their own group with the concrete reason they cannot start.
                        const items: TargetMenuItem[] = agentOptions.map((option) => {
                            const status = harnessStatusForAgent(cliAvailability, option.value);
                            const unavailable = status?.available === false;
                            return {
                                key: option.value,
                                title: option.label,
                                ...(unavailable ? { subtitle: status?.status?.reason ?? t('newSession.failedToStart') } : {}),
                                checked: option.value === agentType,
                                disabled: unavailable,
                            };
                        });
                        const available = items.filter((item) => item.disabled !== true);
                        const unavailable = items.filter((item) => item.disabled === true);
                        if (unavailable.length === 0) return items;
                        return [
                            ...available.map((item, index) => (
                                index === 0 ? { ...item, section: t('newSession.harnessAvailable') } : item
                            )),
                            ...unavailable.map((item, index) => (
                                index === 0 ? { ...item, section: t('newSession.harnessUnavailable') } : item
                            )),
                        ];
                    })()
                    : targetMenu?.kind === 'worktree'
                        ? [
                            { key: 'simple', title: t('newSession.noWorktree'), checked: sessionType === 'simple' },
                            { key: 'worktree', title: t('newSession.sessionType.worktree'), checked: sessionType === 'worktree' },
                        ]
                        : [];

    // ========================================================================
    // CONTROL A: Simpler AgentInput-driven layout (flag OFF)
    // Shows machine/path selection via chips that navigate to picker screens
    // ========================================================================
    if (!useEnhancedSessionWizard) {
        return (
            <View style={styles.screen} testID="new-session-dialog">
                <Pressable
                    testID="new-session-back"
                    onPress={closeNewSession}
                    hitSlop={8}
                    style={[styles.backButton, { top: safeArea.top + 8 }]}
                    accessibilityRole="button"
                    accessibilityLabel={t('common.back')}
                >
                    <Ionicons name="chevron-back" size={22} color={theme.colors.text} />
                </Pressable>

                <KeyboardAvoidingView
                    behavior={Platform.OS === 'ios' ? 'padding' : undefined}
                    style={styles.screenBody}
                >
                    <ScrollView
                        style={styles.blockScroll}
                        contentContainerStyle={styles.blockArea}
                        keyboardShouldPersistTaps="handled"
                        showsVerticalScrollIndicator={false}
                    >
                        <View style={styles.block} testID="new-session-block">
                            <Text style={styles.sessionNote}>{t('newSession.sessionNote')}</Text>
                            {configRows}
                        </View>
                    </ScrollView>

                    <View
                        style={[styles.composerWrap, {
                            paddingHorizontal: screenWidth > 700 ? 0 : 4,
                            paddingBottom: keyboardState.isVisible ? 4 : Math.max(4, safeArea.bottom - 4),
                        }]}
                        testID="new-session-composer"
                    >
                        {isCreating ? (
                            <View style={styles.progressRow} testID="new-session-progress">
                                <View style={styles.progressDot} />
                                <Text style={styles.progressText} numberOfLines={1}>
                                    {t('newSession.startingSession')}
                                </Text>
                            </View>
                        ) : launchBlockReason ? (
                            <Text style={styles.blockReason} testID="new-session-blocked">
                                {launchBlockReason}
                            </Text>
                        ) : null}
                        <AgentInput
                            value={sessionPrompt}
                            onChangeText={setSessionPrompt}
                            onSend={handleCreateSession}
                            isSendDisabled={!launchState.canCreate}
                            isSending={isCreating}
                            placeholder={composerPlaceholder}
                            autocompletePrefixes={[]}
                            autocompleteSuggestions={async () => []}
                            agentType={cliAgentType}
                            permissionMode={permissionMode}
                            availableModes={availableModes}
                            onPermissionModeChange={handlePermissionModeChange}
                            modelMode={modelMode}
                            availableModels={availableModels}
                            onModelModeChange={handleModelModeChange}
                            maxMode={maxMode}
                            onMaxModeChange={handleMaxModeChange}
                            profileId={selectedProfileId}
                            onProfileChange={selectProfile}
                            smartProfileId={smartProfilesSupported ? selectedSmartProfileId : null}
                            onSmartProfileChange={selectSmartProfile}
                            smartProfileActiveProfileId={smartProfilesSupported ? selectedProfileId : null}
                            smartProfileSupported={smartProfilesSupported}
                            profileSupport={profileSupportMap}
                            showAllProfiles={profileSupportMap !== undefined}
                        />
                    </View>
                </KeyboardAvoidingView>
                <NewSessionTargetMenu
                    visible={targetMenu !== null}
                    anchor={targetMenu?.anchor ?? null}
                    title={targetMenu?.kind === 'machine'
                        ? t('newSession.selectMachine')
                        : targetMenu?.kind === 'sandbox'
                            ? t('sandbox.isolationTitle')
                            : targetMenu?.kind === 'desktop'
                                ? t('newSession.desktopSession')
                                : targetMenu?.kind === 'agent'
                                ? t('profiles.profileAgent')
                                : targetMenu?.kind === 'worktree'
                                    ? t('newSession.sessionType.title')
                                    : t('newSession.selectDirectory')}
                    items={targetMenuItems}
                    onSelect={handleTargetMenuSelect}
                    onClose={() => setTargetMenu(null)}
                />
            </View>
        );
    }

    // ========================================================================
    // VARIANT B: Enhanced profile-first wizard (flag ON)
    // Full wizard with numbered sections, profile management, CLI detection
    // ========================================================================
    return (
        <KeyboardAvoidingView
            behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
            keyboardVerticalOffset={Platform.OS === 'ios' ? Constants.statusBarHeight + useHeaderHeight() : 0}
            style={styles.container}
        >
            <View style={{ flex: 1 }}>
                <ScrollView
                    ref={scrollViewRef}
                    style={styles.scrollContainer}
                    contentContainerStyle={styles.contentContainer}
                    keyboardShouldPersistTaps="handled"
                >
                <View style={[
                    { paddingHorizontal: screenWidth > 700 ? 16 : 8 }
                ]}>
                    <View style={[
                        { maxWidth: layout.maxWidth, flex: 1, width: '100%', alignSelf: 'center' }
                    ]}>
                        {targetSummary}
                        <View ref={profileSectionRef} style={styles.wizardContainer}>
                            {/* CLI Detection Status Banner - shows after detection completes */}
                            {selectedMachineId && cliAvailability.timestamp > 0 && selectedMachine && connectionStatus && (
                                <View style={{
                                    backgroundColor: theme.colors.surfacePressed,
                                    borderRadius: 10,
                                    padding: 10,
                                    paddingRight: 18,
                                    marginBottom: 12,
                                    flexDirection: 'row',
                                    alignItems: 'center',
                                    gap: STATUS_ITEM_GAP,
                                }}>
                                    <Ionicons name="desktop-outline" size={16} color={theme.colors.textSecondary} />
                                    <View style={{ flexDirection: 'row', alignItems: 'center', gap: STATUS_ITEM_GAP, flexWrap: 'wrap' }}>
                                        <Text style={{ fontSize: 11, color: theme.colors.textSecondary, ...Typography.default() }}>
                                            {selectedMachine.metadata?.displayName || selectedMachine.metadata?.host || 'Machine'}:
                                        </Text>
                                        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
                                            <StatusDot
                                                color={connectionStatus.dotColor}
                                                isPulsing={connectionStatus.isPulsing}
                                                size={6}
                                            />
                                            <Text style={{ fontSize: 11, color: connectionStatus.color, ...Typography.default() }}>
                                                {connectionStatus.text}
                                            </Text>
                                        </View>
                                        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
                                            <Text style={{ fontSize: 11, color: cliAvailability.claude ? theme.colors.success : theme.colors.textDestructive, ...Typography.default() }}>
                                                {cliAvailability.claude ? '✓' : '✗'}
                                            </Text>
                                            <Text style={{ fontSize: 11, color: cliAvailability.claude ? theme.colors.success : theme.colors.textDestructive, ...Typography.default() }}>
                                                claude
                                            </Text>
                                        </View>
                                        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
                                            <Text style={{ fontSize: 11, color: cliAvailability.codex ? theme.colors.success : theme.colors.textDestructive, ...Typography.default() }}>
                                                {cliAvailability.codex ? '✓' : '✗'}
                                            </Text>
                                            <Text style={{ fontSize: 11, color: cliAvailability.codex ? theme.colors.success : theme.colors.textDestructive, ...Typography.default() }}>
                                                codex
                                            </Text>
                                        </View>
                                        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
                                            <Text style={{ fontSize: 11, color: cliAvailability.cursor ? theme.colors.success : theme.colors.textDestructive, ...Typography.default() }}>
                                                {cliAvailability.cursor ? '✓' : '✗'}
                                            </Text>
                                            <Text style={{ fontSize: 11, color: cliAvailability.cursor ? theme.colors.success : theme.colors.textDestructive, ...Typography.default() }}>
                                                cursor
                                            </Text>
                                        </View>
                                        {experimentsEnabled && (
                                            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 4 }}>
                                                <Text style={{ fontSize: 11, color: cliAvailability.gemini ? theme.colors.success : theme.colors.textDestructive, ...Typography.default() }}>
                                                    {cliAvailability.gemini ? '✓' : '✗'}
                                                </Text>
                                                <Text style={{ fontSize: 11, color: cliAvailability.gemini ? theme.colors.success : theme.colors.textDestructive, ...Typography.default() }}>
                                                    gemini
                                                </Text>
                                            </View>
                                        )}
                                    </View>
                                </View>
                            )}

                            <ProfileVaultConflictNotice />
                            {/* Section 1: Profile Management */}
                            <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 8, marginTop: 12 }}>
                                <Text style={[styles.sectionHeader, { marginBottom: 0, marginTop: 0 }]}>1.</Text>
                                <Ionicons name="person-outline" size={18} color={theme.colors.text} />
                                <Text style={[styles.sectionHeader, { marginBottom: 0, marginTop: 0 }]}>Choose AI Profile</Text>
                            </View>
                            <Text style={styles.sectionDescription}>
                                Choose which AI backend runs your session (Claude, Codex, Cursor, or Gemini). Create custom profiles for alternative APIs.
                            </Text>

                            {/* Missing CLI Installation Banners */}
                            {selectedMachineId && cliAvailability.claude === false && !isWarningDismissed('claude') && !hiddenBanners.claude && (
                                <View style={{
                                    backgroundColor: theme.colors.box.warning.background,
                                    borderRadius: 10,
                                    padding: 12,
                                    marginBottom: 12,
                                    borderWidth: 1,
                                    borderColor: theme.colors.box.warning.border,
                                }}>
                                    <View style={{ flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between', marginBottom: 6 }}>
                                        <View style={{ flex: 1, flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6, marginRight: 16 }}>
                                            <Ionicons name="warning" size={16} color={theme.colors.warning} />
                                            <Text style={{ fontSize: 13, fontWeight: '600', color: theme.colors.text, ...Typography.default('semiBold') }}>
                                                Claude CLI Not Detected
                                            </Text>
                                            <View style={{ flex: 1, minWidth: 20 }} />
                                            <Text style={{ fontSize: 10, color: theme.colors.textSecondary, ...Typography.default() }}>
                                                Don't show this popup for
                                            </Text>
                                            <Pressable
                                                onPress={() => handleCLIBannerDismiss('claude', 'machine')}
                                                style={{
                                                    borderRadius: 4,
                                                    borderWidth: 1,
                                                    borderColor: theme.colors.textSecondary,
                                                    paddingHorizontal: 8,
                                                    paddingVertical: 3,
                                                }}
                                            >
                                                <Text style={{ fontSize: 10, color: theme.colors.textSecondary, ...Typography.default() }}>
                                                    this machine
                                                </Text>
                                            </Pressable>
                                            <Pressable
                                                onPress={() => handleCLIBannerDismiss('claude', 'global')}
                                                style={{
                                                    borderRadius: 4,
                                                    borderWidth: 1,
                                                    borderColor: theme.colors.textSecondary,
                                                    paddingHorizontal: 8,
                                                    paddingVertical: 3,
                                                }}
                                            >
                                                <Text style={{ fontSize: 10, color: theme.colors.textSecondary, ...Typography.default() }}>
                                                    any machine
                                                </Text>
                                            </Pressable>
                                        </View>
                                        <Pressable
                                            onPress={() => handleCLIBannerDismiss('claude', 'temporary')}
                                            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                                        >
                                            <Ionicons name="close" size={18} color={theme.colors.textSecondary} />
                                        </Pressable>
                                    </View>
                                    <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 4 }}>
                                        <Text style={{ fontSize: 11, color: theme.colors.textSecondary, ...Typography.default() }}>
                                            Install: npm install -g @anthropic-ai/claude-code •
                                        </Text>
                                        <Pressable onPress={() => {
                                            if (Platform.OS === 'web') {
                                                window.open('https://docs.anthropic.com/en/docs/claude-code/installation', '_blank');
                                            }
                                        }}>
                                            <Text style={{ fontSize: 11, color: theme.colors.textLink, ...Typography.default() }}>
                                                View Installation Guide →
                                            </Text>
                                        </Pressable>
                                    </View>
                                </View>
                            )}

                            {selectedMachineId && cliAvailability.cursor === false && agentType === 'cursor' && !isWarningDismissed('cursor') && !hiddenBanners.cursor && (
                                <View style={{
                                    backgroundColor: theme.colors.box.warning.background,
                                    borderRadius: 10,
                                    padding: 12,
                                    marginBottom: 12,
                                    borderWidth: 1,
                                    borderColor: theme.colors.box.warning.border,
                                }}>
                                    <View style={{ flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between', marginBottom: 6 }}>
                                        <View style={{ flex: 1, flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6, marginRight: 16 }}>
                                            <Ionicons name="warning" size={16} color={theme.colors.warning} />
                                            <Text style={{ fontSize: 13, fontWeight: '600', color: theme.colors.text, ...Typography.default('semiBold') }}>
                                                Cursor Not Detected
                                            </Text>
                                            <View style={{ flex: 1, minWidth: 20 }} />
                                            <Text style={{ fontSize: 10, color: theme.colors.textSecondary, ...Typography.default() }}>
                                                Don't show this popup for
                                            </Text>
                                            <Pressable
                                                onPress={() => handleCLIBannerDismiss('cursor', 'machine')}
                                                style={{
                                                    borderRadius: 4,
                                                    borderWidth: 1,
                                                    borderColor: theme.colors.textSecondary,
                                                    paddingHorizontal: 8,
                                                    paddingVertical: 3,
                                                }}
                                            >
                                                <Text style={{ fontSize: 10, color: theme.colors.textSecondary, ...Typography.default() }}>
                                                    this machine
                                                </Text>
                                            </Pressable>
                                            <Pressable
                                                onPress={() => handleCLIBannerDismiss('cursor', 'global')}
                                                style={{
                                                    borderRadius: 4,
                                                    borderWidth: 1,
                                                    borderColor: theme.colors.textSecondary,
                                                    paddingHorizontal: 8,
                                                    paddingVertical: 3,
                                                }}
                                            >
                                                <Text style={{ fontSize: 10, color: theme.colors.textSecondary, ...Typography.default() }}>
                                                    any machine
                                                </Text>
                                            </Pressable>
                                        </View>
                                        <Pressable
                                            onPress={() => handleCLIBannerDismiss('cursor', 'temporary')}
                                            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                                        >
                                            <Ionicons name="close" size={18} color={theme.colors.textSecondary} />
                                        </Pressable>
                                    </View>
                                    <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 4 }}>
                                        <Text style={{ fontSize: 11, color: theme.colors.textSecondary, ...Typography.default() }}>
                                            Install cursor-agent on the machine (e.g. Cursor IDE or set CURSOR_AGENT_PATH).
                                        </Text>
                                        <Pressable onPress={() => {
                                            if (Platform.OS === 'web') {
                                                window.open('https://docs.cursor.com', '_blank');
                                            }
                                        }}>
                                            <Text style={{ fontSize: 11, color: theme.colors.textLink, ...Typography.default() }}>
                                                Cursor Docs →
                                            </Text>
                                        </Pressable>
                                    </View>
                                </View>
                            )}

                            {selectedMachineId && cliAvailability.codex === false && !isWarningDismissed('codex') && !hiddenBanners.codex && (
                                <View style={{
                                    backgroundColor: theme.colors.box.warning.background,
                                    borderRadius: 10,
                                    padding: 12,
                                    marginBottom: 12,
                                    borderWidth: 1,
                                    borderColor: theme.colors.box.warning.border,
                                }}>
                                    <View style={{ flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between', marginBottom: 6 }}>
                                        <View style={{ flex: 1, flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6, marginRight: 16 }}>
                                            <Ionicons name="warning" size={16} color={theme.colors.warning} />
                                            <Text style={{ fontSize: 13, fontWeight: '600', color: theme.colors.text, ...Typography.default('semiBold') }}>
                                                Codex CLI Not Detected
                                            </Text>
                                            <View style={{ flex: 1, minWidth: 20 }} />
                                            <Text style={{ fontSize: 10, color: theme.colors.textSecondary, ...Typography.default() }}>
                                                Don't show this popup for
                                            </Text>
                                            <Pressable
                                                onPress={() => handleCLIBannerDismiss('codex', 'machine')}
                                                style={{
                                                    borderRadius: 4,
                                                    borderWidth: 1,
                                                    borderColor: theme.colors.textSecondary,
                                                    paddingHorizontal: 8,
                                                    paddingVertical: 3,
                                                }}
                                            >
                                                <Text style={{ fontSize: 10, color: theme.colors.textSecondary, ...Typography.default() }}>
                                                    this machine
                                                </Text>
                                            </Pressable>
                                            <Pressable
                                                onPress={() => handleCLIBannerDismiss('codex', 'global')}
                                                style={{
                                                    borderRadius: 4,
                                                    borderWidth: 1,
                                                    borderColor: theme.colors.textSecondary,
                                                    paddingHorizontal: 8,
                                                    paddingVertical: 3,
                                                }}
                                            >
                                                <Text style={{ fontSize: 10, color: theme.colors.textSecondary, ...Typography.default() }}>
                                                    any machine
                                                </Text>
                                            </Pressable>
                                        </View>
                                        <Pressable
                                            onPress={() => handleCLIBannerDismiss('codex', 'temporary')}
                                            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                                        >
                                            <Ionicons name="close" size={18} color={theme.colors.textSecondary} />
                                        </Pressable>
                                    </View>
                                    <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 4 }}>
                                        <Text style={{ fontSize: 11, color: theme.colors.textSecondary, ...Typography.default() }}>
                                            Install: npm install -g codex-cli •
                                        </Text>
                                        <Pressable onPress={() => {
                                            if (Platform.OS === 'web') {
                                                window.open('https://github.com/openai/openai-codex', '_blank');
                                            }
                                        }}>
                                            <Text style={{ fontSize: 11, color: theme.colors.textLink, ...Typography.default() }}>
                                                View Installation Guide →
                                            </Text>
                                        </Pressable>
                                    </View>
                                </View>
                            )}

                            {selectedMachineId && cliAvailability.gemini === false && experimentsEnabled && !isWarningDismissed('gemini') && !hiddenBanners.gemini && (
                                <View style={{
                                    backgroundColor: theme.colors.box.warning.background,
                                    borderRadius: 10,
                                    padding: 12,
                                    marginBottom: 12,
                                    borderWidth: 1,
                                    borderColor: theme.colors.box.warning.border,
                                }}>
                                    <View style={{ flexDirection: 'row', alignItems: 'flex-start', justifyContent: 'space-between', marginBottom: 6 }}>
                                        <View style={{ flex: 1, flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 6, marginRight: 16 }}>
                                            <Ionicons name="warning" size={16} color={theme.colors.warning} />
                                            <Text style={{ fontSize: 13, fontWeight: '600', color: theme.colors.text, ...Typography.default('semiBold') }}>
                                                Gemini CLI Not Detected
                                            </Text>
                                            <View style={{ flex: 1, minWidth: 20 }} />
                                            <Text style={{ fontSize: 10, color: theme.colors.textSecondary, ...Typography.default() }}>
                                                Don't show this popup for
                                            </Text>
                                            <Pressable
                                                onPress={() => handleCLIBannerDismiss('gemini', 'machine')}
                                                style={{
                                                    borderRadius: 4,
                                                    borderWidth: 1,
                                                    borderColor: theme.colors.textSecondary,
                                                    paddingHorizontal: 8,
                                                    paddingVertical: 3,
                                                }}
                                            >
                                                <Text style={{ fontSize: 10, color: theme.colors.textSecondary, ...Typography.default() }}>
                                                    this machine
                                                </Text>
                                            </Pressable>
                                            <Pressable
                                                onPress={() => handleCLIBannerDismiss('gemini', 'global')}
                                                style={{
                                                    borderRadius: 4,
                                                    borderWidth: 1,
                                                    borderColor: theme.colors.textSecondary,
                                                    paddingHorizontal: 8,
                                                    paddingVertical: 3,
                                                }}
                                            >
                                                <Text style={{ fontSize: 10, color: theme.colors.textSecondary, ...Typography.default() }}>
                                                    any machine
                                                </Text>
                                            </Pressable>
                                        </View>
                                        <Pressable
                                            onPress={() => handleCLIBannerDismiss('gemini', 'temporary')}
                                            hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
                                        >
                                            <Ionicons name="close" size={18} color={theme.colors.textSecondary} />
                                        </Pressable>
                                    </View>
                                    <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap', gap: 4 }}>
                                        <Text style={{ fontSize: 11, color: theme.colors.textSecondary, ...Typography.default() }}>
                                            Install gemini CLI if available •
                                        </Text>
                                        <Pressable onPress={() => {
                                            if (Platform.OS === 'web') {
                                                window.open('https://ai.google.dev/gemini-api/docs/get-started', '_blank');
                                            }
                                        }}>
                                            <Text style={{ fontSize: 11, color: theme.colors.textLink, ...Typography.default() }}>
                                                View Gemini Docs →
                                            </Text>
                                        </Pressable>
                                    </View>
                                </View>
                            )}

                            {/* Custom profiles - show first (exclude built-in templates) */}
                            {profiles
                                .filter(p => !DEFAULT_PROFILES.some(bp => bp.id === p.id))
                                .filter(p => validateProfileForAgent(p, agentType))
                                .map((profile) => {
                                const availability = isProfileAvailable(profile);

                                return (
                                    <Pressable
                                        key={profile.id}
                                        style={[
                                            styles.profileListItem,
                                            selectedProfileId === profile.id && styles.profileListItemSelected,
                                            !availability.available && { opacity: 0.5 }
                                        ]}
                                        onPress={() => availability.available && selectProfile(profile.id)}
                                        disabled={!availability.available}
                                    >
                                        <View style={[styles.profileIcon, { backgroundColor: theme.colors.button.secondary.tint }]}>
                                            <Text style={{ fontSize: 16, color: theme.colors.button.primary.tint, ...Typography.default() }}>
                                                {profile.compatibility.claude && profile.compatibility.codex ? '✳꩜' :
                                                 profile.compatibility.claude ? '✳' : '꩜'}
                                            </Text>
                                        </View>
                                        <View style={{ flex: 1 }}>
                                            <Text style={styles.profileListName}>{profile.name}</Text>
                                            <Text style={styles.profileListDetails}>
                                                {getProfileSubtitle(profile)}
                                            </Text>
                                        </View>
                                        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
                                            {selectedProfileId === profile.id && (
                                                <Ionicons name="checkmark-circle" size={20} color={theme.colors.text} />
                                            )}
                                            <Pressable
                                                hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
                                                onPress={(e) => {
                                                    e.stopPropagation();
                                                    handleDeleteProfile(profile);
                                                }}
                                            >
                                                <Ionicons name="trash-outline" size={20} color={theme.colors.deleteAction} />
                                            </Pressable>
                                            <Pressable
                                                hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
                                                onPress={(e) => {
                                                    e.stopPropagation();
                                                    handleDuplicateProfile(profile);
                                                }}
                                            >
                                                <Ionicons name="copy-outline" size={20} color={theme.colors.button.secondary.tint} />
                                            </Pressable>
                                            <Pressable
                                                hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
                                                onPress={(e) => {
                                                    e.stopPropagation();
                                                    handleEditProfile(profile);
                                                }}
                                            >
                                                <Ionicons name="create-outline" size={20} color={theme.colors.button.secondary.tint} />
                                            </Pressable>
                                        </View>
                                    </Pressable>
                                );
                            })}

                            {/* Built-in profiles - show after custom (only those not deleted) */}
                            {DEFAULT_PROFILES
                                .filter(bp => profileIds.has(bp.id))
                                .map((profileDisplay) => {
                                const profile = getBuiltInProfile(profileDisplay.id);
                                if (!profile || !validateProfileForAgent(profile, agentType)) return null;

                                const availability = isProfileAvailable(profile);

                                return (
                                    <Pressable
                                        key={profile.id}
                                        style={[
                                            styles.profileListItem,
                                            selectedProfileId === profile.id && styles.profileListItemSelected,
                                            !availability.available && { opacity: 0.5 }
                                        ]}
                                        onPress={() => availability.available && selectProfile(profile.id)}
                                        disabled={!availability.available}
                                    >
                                        <View style={styles.profileIcon}>
                                            <Text style={{ fontSize: 16, color: theme.colors.button.primary.tint, ...Typography.default() }}>
                                                {profile.compatibility.claude && profile.compatibility.codex ? '✳꩜' :
                                                 profile.compatibility.claude ? '✳' : '꩜'}
                                            </Text>
                                        </View>
                                        <View style={{ flex: 1 }}>
                                            <Text style={styles.profileListName}>{profile.name}</Text>
                                            <Text style={styles.profileListDetails}>
                                                {getProfileSubtitle(profile)}
                                            </Text>
                                        </View>
                                        <View style={{ flexDirection: 'row', alignItems: 'center', gap: 12 }}>
                                            {selectedProfileId === profile.id && (
                                                <Ionicons name="checkmark-circle" size={20} color={theme.colors.text} />
                                            )}
                                            <Pressable
                                                hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}
                                                onPress={(e) => {
                                                    e.stopPropagation();
                                                    handleEditProfile(profile);
                                                }}
                                            >
                                                <Ionicons name="create-outline" size={20} color={theme.colors.button.secondary.tint} />
                                            </Pressable>
                                        </View>
                                    </Pressable>
                                );
                            })}

                            {/* Profile Action Buttons */}
                            <View style={{ flexDirection: 'row', gap: 8, marginBottom: 12 }}>
                                <Pressable
                                    style={[styles.addProfileButton, { flex: 1 }]}
                                    onPress={handleAddProfile}
                                >
                                    <Ionicons name="add-circle-outline" size={20} color={theme.colors.button.secondary.tint} />
                                    <Text style={styles.addProfileButtonText}>
                                        Add
                                    </Text>
                                </Pressable>
                                <Pressable
                                    style={[
                                        styles.addProfileButton,
                                        { flex: 1 },
                                        !selectedProfile && { opacity: 0.4 }
                                    ]}
                                    onPress={() => selectedProfile && handleDuplicateProfile(selectedProfile)}
                                    disabled={!selectedProfile}
                                >
                                    <Ionicons name="copy-outline" size={20} color={theme.colors.button.secondary.tint} />
                                    <Text style={styles.addProfileButtonText}>
                                        Duplicate
                                    </Text>
                                </Pressable>
                                <Pressable
                                    style={[
                                        styles.addProfileButton,
                                        { flex: 1 },
                                        (!selectedProfile || selectedProfile.isBuiltIn) && { opacity: 0.4 }
                                    ]}
                                    onPress={() => selectedProfile && !selectedProfile.isBuiltIn && handleDeleteProfile(selectedProfile)}
                                    disabled={!selectedProfile || selectedProfile.isBuiltIn}
                                >
                                    <Ionicons name="trash-outline" size={20} color={theme.colors.deleteAction} />
                                    <Text style={[styles.addProfileButtonText, { color: theme.colors.deleteAction }]}>
                                        Delete
                                    </Text>
                                </Pressable>
                            </View>

                            {/* Section 2: Machine Selection */}
                            <View ref={machineSectionRef}>
                                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 8, marginTop: 12 }}>
                                    <Text style={[styles.sectionHeader, { marginBottom: 0, marginTop: 0 }]}>2.</Text>
                                    <Ionicons name="desktop-outline" size={18} color={theme.colors.text} />
                                    <Text style={[styles.sectionHeader, { marginBottom: 0, marginTop: 0 }]}>Select Machine</Text>
                                </View>
                            </View>

                            <View style={{ marginBottom: 24 }}>
                                <SearchableListSelector<MachineChoice>
                                    config={{
                                    getItemId: (choice) => choice.id,
                                    getItemTitle: (choice) => choice.name,
                                    getItemSubtitle: undefined,
                                    getItemIcon: () => (
                                        <Ionicons
                                            name="desktop-outline"
                                            size={24}
                                            color={theme.colors.textSecondary}
                                        />
                                    ),
                                    getRecentItemIcon: () => (
                                        <Ionicons
                                            name="time-outline"
                                            size={24}
                                            color={theme.colors.textSecondary}
                                        />
                                    ),
                                    getItemStatus: (choice) => {
                                        const online = choice.machineIds.some((id) =>
                                            machineIsReachable(machinePresence[id] ?? 'offline')
                                        );
                                        return {
                                            text: online ? 'online' : 'offline',
                                            color: online ? theme.colors.status.connected : theme.colors.status.disconnected,
                                            dotColor: online ? theme.colors.status.connected : theme.colors.status.disconnected,
                                            isPulsing: online,
                                        };
                                    },
                                    formatForDisplay: (choice) => choice.name,
                                    parseFromDisplay: (text) => {
                                        return machineChoices.find(choice =>
                                            choice.name === text || choice.id === text || choice.machineIds.includes(text)
                                        ) || null;
                                    },
                                    filterItem: (choice, searchText) => {
                                        const search = searchText.toLowerCase();
                                        return choice.name.toLowerCase().includes(search)
                                            || choice.machines.some(machine =>
                                                (machine.metadata?.host || '').toLowerCase().includes(search)
                                            );
                                    },
                                    searchPlaceholder: "Type to filter machines...",
                                    recentSectionTitle: "Recent Machines",
                                    favoritesSectionTitle: "Favorite Machines",
                                    noItemsMessage: "No machines available",
                                    showFavorites: true,
                                    showRecent: true,
                                    showSearch: true,
                                    allowCustomInput: false,
                                    compactItems: true,
                                }}
                                items={machineChoices}
                                recentItems={recentMachines}
                                favoriteItems={machineChoices.filter(choice =>
                                    choice.machineIds.some(id => favoriteMachines.includes(id))
                                )}
                                selectedItem={selectedMachineChoice || null}
                                onSelect={(choice) => {
                                    setSelectedMachineId(choice.id);
                                    const bestPath = getRecentPathForMachine(choice.id, recentMachinePaths, choice.machineIds);
                                    setSelectedPath(bestPath);
                                }}
                                onToggleFavorite={(choice) => {
                                    const isInFavorites = choice.machineIds.some(id => favoriteMachines.includes(id));
                                    if (isInFavorites) {
                                        setFavoriteMachines(favoriteMachines.filter(id => !choice.machineIds.includes(id)));
                                    } else {
                                        setFavoriteMachines([...favoriteMachines, choice.id]);
                                    }
                                }}
                                />
                            </View>

                            {/* Section 3: Working Directory */}
                            <View ref={pathSectionRef}>
                                <View style={{ flexDirection: 'row', alignItems: 'center', gap: 8, marginBottom: 8, marginTop: 12 }}>
                                    <Text style={[styles.sectionHeader, { marginBottom: 0, marginTop: 0 }]}>3.</Text>
                                    <Ionicons name="folder-outline" size={18} color={theme.colors.text} />
                                    <Text style={[styles.sectionHeader, { marginBottom: 0, marginTop: 0 }]}>Select Working Directory</Text>
                                </View>
                            </View>

                            <View style={{ marginBottom: 24 }}>
                                <SearchableListSelector<string>
                                    config={{
                                    getItemId: (path) => path,
                                    getItemTitle: (path) => formatPathRelativeToHome(path, selectedMachine?.metadata?.homeDir),
                                    getItemSubtitle: undefined,
                                    getItemIcon: (path) => (
                                        <Ionicons
                                            name="folder-outline"
                                            size={24}
                                            color={theme.colors.textSecondary}
                                        />
                                    ),
                                    getRecentItemIcon: (path) => (
                                        <Ionicons
                                            name="time-outline"
                                            size={24}
                                            color={theme.colors.textSecondary}
                                        />
                                    ),
                                    getFavoriteItemIcon: (path) => (
                                        <Ionicons
                                            name={path === selectedMachine?.metadata?.homeDir ? "home-outline" : "star-outline"}
                                            size={24}
                                            color={theme.colors.textSecondary}
                                        />
                                    ),
                                    canRemoveFavorite: (path) => path !== selectedMachine?.metadata?.homeDir,
                                    formatForDisplay: (path) => formatPathRelativeToHome(path, selectedMachine?.metadata?.homeDir),
                                    parseFromDisplay: (text) => {
                                        if (selectedMachine?.metadata?.homeDir) {
                                            return resolveAbsolutePath(text, selectedMachine.metadata.homeDir);
                                        }
                                        return null;
                                    },
                                    filterItem: (path, searchText) => {
                                        const displayPath = formatPathRelativeToHome(path, selectedMachine?.metadata?.homeDir);
                                        return displayPath.toLowerCase().includes(searchText.toLowerCase());
                                    },
                                    searchPlaceholder: "Type to filter or enter custom directory...",
                                    recentSectionTitle: "Recent Directories",
                                    favoritesSectionTitle: "Favorite Directories",
                                    noItemsMessage: "No recent directories",
                                    showFavorites: true,
                                    showRecent: true,
                                    showSearch: true,
                                    allowCustomInput: true,
                                    compactItems: true,
                                }}
                                items={recentPaths}
                                recentItems={recentPaths}
                                favoriteItems={(() => {
                                    if (!selectedMachine?.metadata?.homeDir) return [];
                                    const homeDir = selectedMachine.metadata.homeDir;
                                    // Include home directory plus user favorites
                                    return [homeDir, ...favoriteDirectories.map(fav => resolveAbsolutePath(fav, homeDir))];
                                })()}
                                selectedItem={selectedPath}
                                onSelect={(path) => {
                                    setSelectedPath(path);
                                }}
                                onToggleFavorite={(path) => {
                                    const homeDir = selectedMachine?.metadata?.homeDir;
                                    if (!homeDir) return;

                                    // Don't allow removing home directory (handled by canRemoveFavorite)
                                    if (path === homeDir) return;

                                    // Convert to relative format for storage
                                    const relativePath = formatPathRelativeToHome(path, homeDir);

                                    // Check if already in favorites
                                    const isInFavorites = favoriteDirectories.some(fav =>
                                        resolveAbsolutePath(fav, homeDir) === path
                                    );

                                    if (isInFavorites) {
                                        // Remove from favorites
                                        setFavoriteDirectories(favoriteDirectories.filter(fav =>
                                            resolveAbsolutePath(fav, homeDir) !== path
                                        ));
                                    } else {
                                        // Add to favorites
                                        setFavoriteDirectories([...favoriteDirectories, relativePath]);
                                    }
                                }}
                                    context={{ homeDir: selectedMachine?.metadata?.homeDir }}
                                />
                            </View>

                            {/* Section 4: Permission Mode */}
                            <View ref={permissionSectionRef}>
                                <Text style={styles.sectionHeader}>4. Permission Mode</Text>
                            </View>
                            <ItemGroup title="">
                                {availableModes.map((option, index, array) => {
                                    const iconByKey: Record<string, string> = {
                                        default: 'shield-outline',
                                        acceptEdits: 'checkmark-outline',
                                        plan: 'list-outline',
                                        bypassPermissions: 'flash-outline',
                                        'read-only': 'eye-outline',
                                        'safe-yolo': 'shield-checkmark-outline',
                                        yolo: 'flash-outline',
                                    };
                                    const isSelected = permissionMode.key === option.key;
                                    return (
                                    <Item
                                        key={option.key}
                                        title={option.name}
                                        subtitle={option.description ?? undefined}
                                        leftElement={
                                            <Ionicons
                                                name={(iconByKey[option.key] ?? 'settings-outline') as any}
                                                size={24}
                                                color={isSelected ? theme.colors.button.primary.tint : theme.colors.textSecondary}
                                            />
                                        }
                                        rightElement={isSelected ? (
                                            <Ionicons
                                                name="checkmark-circle"
                                                size={20}
                                                color={theme.colors.button.primary.tint}
                                            />
                                        ) : null}
                                        onPress={() => handlePermissionModeChange(option)}
                                        showChevron={false}
                                        selected={isSelected}
                                        showDivider={index < array.length - 1}
                                        style={isSelected ? {
                                            borderWidth: 2,
                                            borderColor: theme.colors.button.primary.tint,
                                            borderRadius: Platform.select({ ios: 10, default: 16 }),
                                        } : undefined}
                                    />
                                );
                                })}
                            </ItemGroup>

                            {/* Section 5: Advanced Options (Collapsible) */}
                            {experimentsEnabled && (
                                <>
                                    <Pressable
                                        style={styles.advancedHeader}
                                        onPress={() => setShowAdvanced(!showAdvanced)}
                                    >
                                        <Text style={styles.advancedHeaderText}>Advanced Options</Text>
                                        <Ionicons
                                            name={showAdvanced ? "chevron-up" : "chevron-down"}
                                            size={20}
                                            color={theme.colors.text}
                                        />
                                    </Pressable>

                                    {showAdvanced && (
                                        <View style={{ marginBottom: 12 }}>
                                            <SessionTypeSelector
                                                value={sessionType}
                                                onChange={setSessionType}
                                            />
                                        </View>
                                    )}
                                </>
                            )}
                        </View>
                    </View>
                </View>
                </ScrollView>

                {/* Section 5: AgentInput - Sticky at bottom */}
                <View style={{ paddingHorizontal: screenWidth > 700 ? 16 : 8, paddingBottom: Math.max(16, safeArea.bottom) }}>
                    <View style={{ maxWidth: layout.maxWidth, width: '100%', alignSelf: 'center' }}>
                        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 8, paddingBottom: 6 }}>
                            <View style={{ flex: 1, marginRight: 8 }}>
                                <Text style={{ color: theme.colors.textSecondary, fontSize: 13 }}>
                                    {t('newSession.desktopSession')}
                                </Text>
                                {desktopRequirementUnavailableReason ? (
                                    <Text style={{ color: theme.colors.textSecondary, fontSize: 11, marginTop: 2 }} numberOfLines={2}>
                                        {desktopRequirementUnavailableReason}
                                    </Text>
                                ) : null}
                            </View>
                            <Switch
                                testID="new-session-desktop-requirement"
                                value={requiresDesktop}
                                disabled={desktopRequirementUnavailable}
                                onValueChange={(value) => setRequiresDesktop(value && !desktopRequirementUnavailable)}
                            />
                        </View>
                        <AgentInput
                            value={sessionPrompt}
                            onChangeText={setSessionPrompt}
                            onSend={handleCreateSession}
                            isSendDisabled={!launchState.canCreate}
                            isSending={isCreating}
                            placeholder="What would you like to work on?"
                            autocompletePrefixes={[]}
                            autocompleteSuggestions={async () => []}
                            agentType={cliAgentType}
                            onAgentClick={handleAgentClick}
                            permissionMode={permissionMode}
                            availableModes={availableModes}
                            onPermissionModeChange={handleAgentInputPermissionChange}
                            modelMode={modelMode}
                            availableModels={availableModels}
                            onModelModeChange={handleModelModeChange}
                            maxMode={maxMode}
                            onMaxModeChange={handleMaxModeChange}
                            profileId={selectedProfileId}
                            onProfileChange={selectProfile}
                            smartProfileId={smartProfilesSupported ? selectedSmartProfileId : null}
                            onSmartProfileChange={selectSmartProfile}
                            smartProfileActiveProfileId={smartProfilesSupported ? selectedProfileId : null}
                            smartProfileSupported={smartProfilesSupported}
                            profileSupport={profileSupportMap}
                            showAllProfiles={profileSupportMap !== undefined}
                        />
                    </View>
                </View>
            </View>
        </KeyboardAvoidingView>
    );
}

export default React.memo(NewSessionWizard);
