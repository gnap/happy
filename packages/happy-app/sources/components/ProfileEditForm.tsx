import React from 'react';
import { ActivityIndicator, View, Text, Pressable, ScrollView, TextInput, ViewStyle, Linking, Platform } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import * as Clipboard from 'expo-clipboard';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Typography } from '@/constants/Typography';
import { t } from '@/text';
import { AIBackendProfile } from '@/sync/settings';
import {
    agentChoiceOf,
    compatibilityForAgent,
    getBuiltInProfileDocumentation,
    type ProfileAgentChoice,
} from '@/sync/profileUtils';
import { EnvironmentVariablesList } from '@/components/EnvironmentVariablesList';
import {
    ContextActionMenu,
    contextActionAnchor,
    type ContextActionAnchor,
    type ContextActionItem,
} from '@/components/ContextActionMenu';
import { storage, useAllMachines, useRelayRoutes } from '@/sync/storage';
import { sync } from '@/sync/sync';
import { collectProxyRoutes, DIRECT_ROUTE } from '@/sync/proxyRoutes';
import { isRunningInTauri } from '@/utils/platform';
import {
    codexLoginCancel,
    codexLoginCloseWindow,
    codexLoginFinish,
    codexLoginOpenWindow,
    codexLoginPreflight,
    codexLoginStart,
} from '@/sync/codexLogin';
import {
    agyLoginCancel,
    agyLoginCloseWindow,
    agyLoginFinish,
    agyLoginOpenWindow,
    agyLoginPreflight,
    agyLoginStart,
    agyLoginSubmitCode,
} from '@/sync/agyLogin';
import {
    grokLoginCancel,
    grokLoginCloseWindow,
    grokLoginFinish,
    grokLoginOpenWindow,
    grokLoginPreflight,
    grokLoginStart,
} from '@/sync/grokLogin';

/**
 * Who the login belongs to, for the status line only.
 *
 * The access token is a JWT and carries the account and plan; decoding it here is a display
 * convenience, never a verification — the profile stores the file and Codex decides whether it is
 * still good.
 */
export interface ProfileEditFormProps {
    profile: AIBackendProfile;
    onSave: (profile: AIBackendProfile) => void;
    onCancel: () => void;
    containerStyle?: ViewStyle;
}

export function ProfileEditForm({
    profile,
    onSave,
    onCancel,
    containerStyle
}: ProfileEditFormProps) {
    const { theme } = useUnistyles();

    const profileDocs = React.useMemo(() => {
        if (!profile.isBuiltIn) return null;
        return getBuiltInProfileDocumentation(profile.id);
    }, [profile.isBuiltIn, profile.id]);

    const [environmentVariables, setEnvironmentVariables] = React.useState<Array<{ name: string; value: string }>>(
        profile.environmentVariables || []
    );

    const [name, setName] = React.useState(profile.name || '');

    /**
     * The one CLI this profile is for.
     *
     * A profile's environment is written for a particular CLI — Anthropic variables for Claude,
     * CODEX_HOME and a provider key for Codex — so "supports several" only ever meant one of them
     * would be handed settings written for another. Existing multi-agent profiles open on their
     * first agent and are narrowed when saved.
     */
    const [agent, setAgent] = React.useState<ProfileAgentChoice>(() => agentChoiceOf(profile));
    const agentOptions = React.useMemo(() => ([
        { value: 'claude' as const, label: t('sessionInfo.aiProviderName.claude') },
        { value: 'codex' as const, label: t('sessionInfo.aiProviderName.codex') },
        { value: 'cursor' as const, label: t('sessionInfo.aiProviderName.cursor') },
        { value: 'gemini' as const, label: t('sessionInfo.aiProviderName.gemini') },
        { value: 'agy' as const, label: t('sessionInfo.aiProviderName.agy') },
        { value: 'grok' as const, label: t('sessionInfo.aiProviderName.grok') },
    ]), []);
    const selectedAgentLabel = agentOptions.find((option) => option.value === agent)?.label ?? '';

    // A Codex endpoint is stated as URL/key/model, not as a hand-managed CODEX_HOME. Happy writes
    // the home itself for the session; these three are the only things a person has to know.
    const [codexBaseUrl, setCodexBaseUrl] = React.useState(profile.codexConfig?.baseUrl ?? '');
    const [codexApiKey, setCodexApiKey] = React.useState(profile.codexConfig?.apiKey ?? '');
    const [codexModel, setCodexModel] = React.useState(profile.codexConfig?.model ?? '');

    // An Antigravity profile either signs in with Google (the unified token file) or states an
    // API key/endpoint. The managed Gemini directory is written by the CLI for each session.
    const [agyBaseUrl, setAgyBaseUrl] = React.useState(profile.agyConfig?.baseUrl ?? '');
    const [agyApiKey, setAgyApiKey] = React.useState(profile.agyConfig?.apiKey ?? '');
    const [agyAuth, setAgyAuth] = React.useState(profile.agyConfig?.auth);
    const [agyAuthMethod, setAgyAuthMethod] = React.useState<'apiKey' | 'google'>(
        profile.agyConfig?.auth ? 'google' : 'apiKey',
    );
    const [agyLogin, setAgyLogin] = React.useState<{
        phase: 'idle' | 'starting' | 'waiting' | 'error';
        message?: string;
        url?: string;
    }>({ phase: 'idle' });
    const [agyLinkCopied, setAgyLinkCopied] = React.useState(false);
    const [agyCodeInput, setAgyCodeInput] = React.useState('');
    const agyLoginCancelled = React.useRef(false);
    const canSignInToAgy = Platform.OS === 'macos' || (Platform.OS === 'web' && isRunningInTauri());

    // A Grok profile either signs in through the official CLI's device-code flow or states an
    // xAI API key/endpoint. The login becomes an account document; the session materialises a
    // managed GROK_HOME from it.
    const [grokBaseUrl, setGrokBaseUrl] = React.useState(profile.grokConfig?.baseUrl ?? '');
    const [grokApiKey, setGrokApiKey] = React.useState(profile.grokConfig?.apiKey ?? '');
    const [grokModel, setGrokModel] = React.useState(profile.grokConfig?.model ?? '');
    const [grokAuth, setGrokAuth] = React.useState(profile.grokConfig?.auth);
    const [grokAuthMethod, setGrokAuthMethod] = React.useState<'apiKey' | 'account'>(
        profile.grokConfig?.auth ? 'account' : 'apiKey',
    );
    const [grokLogin, setGrokLogin] = React.useState<{
        phase: 'idle' | 'starting' | 'waiting' | 'error';
        code?: string;
        url?: string;
        proxyUrl?: string;
        message?: string;
    }>({ phase: 'idle' });
    const [grokCodeCopied, setGrokCodeCopied] = React.useState(false);
    const [grokLinkCopied, setGrokLinkCopied] = React.useState(false);
    const grokLoginCancelled = React.useRef(false);
    const canSignInToGrok = Platform.OS === 'macos' || (Platform.OS === 'web' && isRunningInTauri());

    // The profile's egress is the named route. The old "traffic through relay" switch was a
    // second control that the route branch ignored, so it is not offered here any more: a person
    // chooses a route, and the machine that serves it owns the hop.
    // A route the relay defines and the machine serves on a fixed port. The name is the whole
    // profile-side contract.
    const [proxyRoute, setProxyRoute] = React.useState(profile.proxyRoute ?? '');
    // The names the relay offers to this account, unioned with what the known machines publish.
    // The profile is account-level, so which of them a given session can actually use is decided
    // on that machine, and refused there rather than approximated here.
    const machines = useAllMachines();
    const relayRoutes = useRelayRoutes();
    const knownRoutes = React.useMemo(
        () => collectProxyRoutes(machines, profile.proxyRoute, relayRoutes),
        [machines, profile.proxyRoute, relayRoutes],
    );
    React.useEffect(() => {
        void sync.refreshRelayRoutes();
    }, []);
    // The list stays collapsed until asked for: it is a choice, not a menu to read every time.

    // A ChatGPT login is the alternative to an endpoint: one credential file instead of a URL and
    // key. The sign-in runs in the desktop app because only it can put the provider's page and the
    // CLI on the same route out of this machine.
    const [codexAuth, setCodexAuth] = React.useState(profile.codexConfig?.auth);
    const [codexAuthMethod, setCodexAuthMethod] = React.useState<'apiKey' | 'chatgpt'>(
        profile.codexConfig?.auth ? 'chatgpt' : 'apiKey',
    );
    const [codexLogin, setCodexLogin] = React.useState<{
        phase: 'idle' | 'starting' | 'waiting' | 'error';
        code?: string;
        message?: string;
    }>({ phase: 'idle' });
    const codexLoginCancelled = React.useRef(false);
    const canSignInToCodex = Platform.OS === 'macos' || (Platform.OS === 'web' && isRunningInTauri());

    const [choiceMenu, setChoiceMenu] = React.useState<{ anchor?: ContextActionAnchor; items: ContextActionItem[] } | null>(null);
    const openChoiceMenu = React.useCallback((event: unknown, items: ContextActionItem[]) => {
        setChoiceMenu({ anchor: contextActionAnchor(event), items });
    }, []);

    const cancelCodexLogin = React.useCallback(async () => {
        codexLoginCancelled.current = true;
        await codexLoginCancel().catch(() => {});
        await codexLoginCloseWindow().catch(() => {});
        setCodexLogin({ phase: 'idle' });
    }, []);

    const startCodexLogin = React.useCallback(async () => {
        if (codexLogin.phase === 'starting' || codexLogin.phase === 'waiting') return;
        codexLoginCancelled.current = false;
        setCodexLogin({ phase: 'starting' });
        // The route is the whole safety story here: the CLI's polling and the page must leave this
        // machine the same way, or the account looks like it is being used from two places at once.
        const route = proxyRoute.trim() || DIRECT_ROUTE;
        try {
            const preflight = await codexLoginPreflight(route);
            if (!preflight.ok) {
                setCodexLogin({ phase: 'error', message: preflight.error ?? t('profiles.codexLoginFailed') });
                return;
            }
            const started = await codexLoginStart(route);
            if (codexLoginCancelled.current) {
                await codexLoginCancel().catch(() => {});
                return;
            }
            setCodexLogin({ phase: 'waiting', code: started.code });
            await codexLoginOpenWindow(started.url, started.proxyUrl, started.code);
            const result = await codexLoginFinish();
            if (codexLoginCancelled.current) return;
            // The login token belongs to the account document, not this profile: publish it
            // (wrapped to every verified machine) and keep only the non-secret reference.
            const reference = await sync.publishCodexLogin(result.authJson, result.savedAt);
            if (codexLoginCancelled.current) return;
            setCodexAuth(reference);
            setCodexLogin({ phase: 'idle' });
        } catch (error) {
            if (codexLoginCancelled.current) {
                setCodexLogin({ phase: 'idle' });
                return;
            }
            // A failure after the CLI started (the page would not open, the wait broke) must not
            // leave it polling behind a dialog nobody can complete.
            await codexLoginCancel().catch(() => {});
            setCodexLogin({
                phase: 'error',
                message: error instanceof Error ? error.message : String(error),
            });
        } finally {
            await codexLoginCloseWindow().catch(() => {});
        }
    }, [codexLogin.phase, proxyRoute]);

    const cancelAgyLogin = React.useCallback(async () => {
        agyLoginCancelled.current = true;
        await agyLoginCancel().catch(() => {});
        await agyLoginCloseWindow().catch(() => {});
        setAgyLogin({ phase: 'idle' });
        setAgyCodeInput('');
        setAgyLinkCopied(false);
    }, []);

    const startAgyLogin = React.useCallback(async () => {
        if (agyLogin.phase === 'starting' || agyLogin.phase === 'waiting') return;
        agyLoginCancelled.current = false;
        setAgyLogin({ phase: 'starting' });
        setAgyCodeInput('');
        setAgyLinkCopied(false);
        const route = proxyRoute.trim() || DIRECT_ROUTE;
        try {
            const preflight = await agyLoginPreflight(route);
            if (!preflight.ok) {
                setAgyLogin({ phase: 'error', message: preflight.error ?? t('profiles.agyLoginFailed') });
                return;
            }
            const started = await agyLoginStart(route);
            if (agyLoginCancelled.current) {
                await agyLoginCancel().catch(() => {});
                return;
            }
            setAgyLogin({ phase: 'waiting', url: started.url });
            await agyLoginOpenWindow(started.url, started.proxyUrl);
            const result = await agyLoginFinish();
            if (agyLoginCancelled.current) return;
            // Publish the token to the account document immediately (wrapped to the account and
            // every verified daemon), then keep only the non-secret reference in the profile.
            const reference = await sync.publishAgyLogin(result.tokenJson, result.savedAt, {
                ...(result.email ? { email: result.email } : {}),
                ...(result.tier ? { tier: result.tier } : {}),
            });
            if (agyLoginCancelled.current) return;
            setAgyAuth(reference);
            // Persist the reference right away for an existing profile: closing the editor
            // without tapping Save must not lose the sign-in.
            const storedProfiles = storage.getState().settings.profiles ?? [];
            const storedIndex = storedProfiles.findIndex((candidate) => candidate.id === profile.id);
            if (storedIndex >= 0) {
                const updatedProfiles = [...storedProfiles];
                updatedProfiles[storedIndex] = {
                    ...updatedProfiles[storedIndex],
                    agyConfig: { auth: reference },
                    updatedAt: Date.now(),
                };
                sync.applySettings({ profiles: updatedProfiles });
            }
            setAgyLogin({ phase: 'idle' });
        } catch (error) {
            if (agyLoginCancelled.current) {
                setAgyLogin({ phase: 'idle' });
                return;
            }
            await agyLoginCancel().catch(() => {});
            setAgyLogin({
                phase: 'error',
                message: error instanceof Error ? error.message : String(error),
            });
        } finally {
            await agyLoginCloseWindow().catch(() => {});
        }
    }, [agyLogin.phase, profile.id, proxyRoute]);

    const copyAgyLoginLink = React.useCallback(async () => {
        if (!agyLogin.url) return;
        try {
            await Clipboard.setStringAsync(agyLogin.url);
            setAgyLinkCopied(true);
        } catch {
            setAgyLinkCopied(false);
        }
    }, [agyLogin.url]);

    const submitAgyCode = React.useCallback(async () => {
        if (!agyCodeInput.trim()) return;
        try {
            await agyLoginSubmitCode(agyCodeInput);
            setAgyCodeInput('');
        } catch (error) {
            setAgyLogin({
                phase: 'error',
                message: error instanceof Error ? error.message : String(error),
            });
        }
    }, [agyCodeInput]);

    const cancelGrokLogin = React.useCallback(async () => {
        grokLoginCancelled.current = true;
        await grokLoginCancel().catch(() => {});
        await grokLoginCloseWindow().catch(() => {});
        setGrokLogin({ phase: 'idle' });
        setGrokCodeCopied(false);
        setGrokLinkCopied(false);
    }, []);

    const startGrokLogin = React.useCallback(async () => {
        if (grokLogin.phase === 'starting' || grokLogin.phase === 'waiting') return;
        grokLoginCancelled.current = false;
        setGrokLogin({ phase: 'starting' });
        setGrokCodeCopied(false);
        setGrokLinkCopied(false);
        const route = proxyRoute.trim() || DIRECT_ROUTE;
        try {
            const preflight = await grokLoginPreflight(route);
            if (!preflight.ok) {
                setGrokLogin({ phase: 'error', message: preflight.error ?? t('profiles.grokLoginFailed') });
                return;
            }
            const started = await grokLoginStart(route);
            if (grokLoginCancelled.current) {
                await grokLoginCancel().catch(() => {});
                return;
            }
            setGrokLogin({
                phase: 'waiting',
                code: started.code,
                url: started.url,
                proxyUrl: started.proxyUrl,
            });
            await grokLoginOpenWindow(started.url, started.proxyUrl, started.code);
            const result = await grokLoginFinish();
            if (grokLoginCancelled.current) return;
            const reference = await sync.publishGrokLogin(result.authJson, result.savedAt);
            if (grokLoginCancelled.current) return;
            setGrokAuth(reference);
            // A completed sign-in must not be lost if the editor is closed without tapping Save.
            const storedProfiles = storage.getState().settings.profiles ?? [];
            const storedIndex = storedProfiles.findIndex((candidate) => candidate.id === profile.id);
            if (storedIndex >= 0) {
                const updatedProfiles = [...storedProfiles];
                updatedProfiles[storedIndex] = {
                    ...updatedProfiles[storedIndex],
                    grokConfig: { ...updatedProfiles[storedIndex].grokConfig, auth: reference },
                    updatedAt: Date.now(),
                };
                sync.applySettings({ profiles: updatedProfiles });
            }
            setGrokLogin({ phase: 'idle' });
        } catch (error) {
            if (grokLoginCancelled.current) {
                setGrokLogin({ phase: 'idle' });
                return;
            }
            await grokLoginCancel().catch(() => {});
            setGrokLogin({
                phase: 'error',
                message: error instanceof Error ? error.message : String(error),
            });
        } finally {
            await grokLoginCloseWindow().catch(() => {});
        }
    }, [grokLogin.phase, profile.id, proxyRoute]);

    const copyGrokCode = React.useCallback(async () => {
        if (!grokLogin.code) return;
        try {
            await Clipboard.setStringAsync(grokLogin.code);
            setGrokCodeCopied(true);
        } catch {
            setGrokCodeCopied(false);
        }
    }, [grokLogin.code]);

    const copyGrokLoginLink = React.useCallback(async () => {
        if (!grokLogin.url) return;
        try {
            await Clipboard.setStringAsync(grokLogin.url);
            setGrokLinkCopied(true);
        } catch {
            setGrokLinkCopied(false);
        }
    }, [grokLogin.url]);

    const reopenGrokLoginWindow = React.useCallback(async () => {
        if (!grokLogin.url) return;
        try {
            await grokLoginOpenWindow(grokLogin.url, grokLogin.proxyUrl, grokLogin.code);
        } catch (error) {
            setGrokLogin({
                phase: 'error',
                message: error instanceof Error ? error.message : String(error),
            });
        }
    }, [grokLogin.url, grokLogin.proxyUrl, grokLogin.code]);

    const handleSave = () => {
        if (!name.trim()) return;
        const route = proxyRoute.trim();
        // The endpoint belongs to the agent that reads it. Switching a profile to another agent
        // drops it rather than leaving a key behind that nothing will ever use.
        // The selected method decides what is stored: a login file, or an endpoint and key. The
        // other one is dropped, so a profile never carries two credentials that disagree.
        const storedAuth = codexAuthMethod === 'chatgpt' ? codexAuth : undefined;
        const codexConfig = agent === 'codex' && (storedAuth || codexBaseUrl.trim() || codexApiKey.trim() || codexModel.trim())
            ? {
                ...(storedAuth
                    ? { auth: storedAuth }
                    : {
                        ...(codexBaseUrl.trim() ? { baseUrl: codexBaseUrl.trim() } : {}),
                        ...(codexApiKey.trim() ? { apiKey: codexApiKey.trim() } : {}),
                    }),
                ...(codexModel.trim() ? { model: codexModel.trim() } : {}),
            }
            : undefined;
        const storedAgyAuth = agyAuthMethod === 'google' ? agyAuth : undefined;
        const agyConfig = agent === 'agy' && (storedAgyAuth || agyBaseUrl.trim() || agyApiKey.trim())
            ? {
                ...(storedAgyAuth
                    ? { auth: storedAgyAuth }
                    : {
                        ...(agyBaseUrl.trim() ? { baseUrl: agyBaseUrl.trim() } : {}),
                        ...(agyApiKey.trim() ? { apiKey: agyApiKey.trim() } : {}),
                    }),
            }
            : undefined;
        const storedGrokAuth = grokAuthMethod === 'account' ? grokAuth : undefined;
        const grokConfig = agent === 'grok' && (storedGrokAuth || grokBaseUrl.trim() || grokApiKey.trim() || grokModel.trim())
            ? {
                ...(storedGrokAuth
                    ? { auth: storedGrokAuth }
                    : {
                        ...(grokBaseUrl.trim() ? { baseUrl: grokBaseUrl.trim() } : {}),
                        ...(grokApiKey.trim() ? { apiKey: grokApiKey.trim() } : {}),
                    }),
                ...(grokModel.trim() ? { model: grokModel.trim() } : {}),
            }
            : undefined;
        onSave({
            ...profile,
            name: name.trim(),
            environmentVariables,
            codexConfig,
            agyConfig,
            grokConfig,
            compatibility: compatibilityForAgent(agent),
            proxyRoute: route ? route : undefined,
            updatedAt: Date.now(),
        });
    };

    return (
        <ScrollView
            style={[formStyles.scrollView, containerStyle]}
            contentContainerStyle={formStyles.scrollContent}
            keyboardShouldPersistTaps="handled"
        >
            <View style={formStyles.formContainer}>
                {/* Profile Name */}
                <Text style={formStyles.sectionTitle}>
                    {t('profiles.profileName')}
                </Text>
                <TextInput
                    style={formStyles.textInput}
                    placeholder={t('profiles.enterName')}
                    placeholderTextColor={theme.colors.input.placeholder}
                    value={name}
                    onChangeText={setName}
                />

                {/* Built-in Profile Docs */}
                {profile.isBuiltIn && profileDocs && (
                    <View style={formStyles.docsBox}>
                        <View style={formStyles.docsHeader}>
                            <Ionicons name="information-circle" size={16} color={theme.colors.button.primary.tint} style={{ marginRight: 6 }} />
                            <Text style={formStyles.docsTitle}>Setup Instructions</Text>
                        </View>
                        <Text style={formStyles.docsText}>{profileDocs.description}</Text>
                        {profileDocs.setupGuideUrl && (
                            <Pressable
                                onPress={async () => {
                                    try {
                                        if (Platform.OS === 'web') {
                                            window.open(profileDocs.setupGuideUrl!, '_blank');
                                        } else {
                                            await Linking.openURL(profileDocs.setupGuideUrl!);
                                        }
                                    } catch { /* ignore */ }
                                }}
                                style={formStyles.docsButton}
                            >
                                <Ionicons name="book-outline" size={14} color={theme.colors.button.primary.tint} style={{ marginRight: 6 }} />
                                <Text style={formStyles.docsButtonText}>View Official Setup Guide</Text>
                                <Ionicons name="open-outline" size={12} color={theme.colors.button.primary.tint} />
                            </Pressable>
                        )}
                    </View>
                )}

                {/* Supported agents */}
                {!profile.isBuiltIn && (
                    <View>
                        <Text style={formStyles.sectionTitle}>
                            {t('profiles.profileAgent')}
                        </Text>
                        <Text style={formStyles.switchDescription}>
                            {t('profiles.profileAgentDescription')}
                        </Text>
                        <View style={{ height: 8 }} />
                        <View style={formStyles.routeFieldBlock}>
                            <Pressable
                                testID="profile-agent-picker"
                                style={formStyles.routeField}
                                onPress={(event) => openChoiceMenu(
                                    event,
                                    agentOptions.map((option) => ({
                                        id: option.value,
                                        label: option.label,
                                        checked: option.value === agent,
                                        onSelect: () => setAgent(option.value),
                                    })),
                                )}
                            >
                                <Text style={formStyles.routeFieldText}>
                                    {selectedAgentLabel}
                                </Text>
                                <Ionicons
                                    name="chevron-down"
                                    size={18}
                                    color={theme.colors.textSecondary}
                                />
                            </Pressable>
                                                    </View>
                    </View>
                )}

                {/* Codex credential — a ChatGPT login or an endpoint; the home is managed by Happy */}
                {!profile.isBuiltIn && agent === 'codex' && (
                    <View>
                        <Text style={formStyles.sectionTitle}>
                            {t('sessionInfo.aiProviderName.codex')}
                        </Text>
                        <Text style={formStyles.switchDescription}>
                            {t('profiles.codexConfigDescription')}
                        </Text>
                        <View style={{ height: 8 }} />

                        <Text style={formStyles.sectionTitle}>{t('profiles.codexAuthMethod')}</Text>
                        <Text style={formStyles.switchDescription}>{t('profiles.codexAuthMethodDescription')}</Text>
                        <View style={formStyles.routeFieldBlock}>
                            <Pressable
                                style={formStyles.routeField}
                                onPress={(event) => openChoiceMenu(
                                    event,
                                    (['apiKey', 'chatgpt'] as const).map((method) => ({
                                        id: method,
                                        label: method === 'chatgpt'
                                            ? t('profiles.codexAuthMethodChatGPT')
                                            : t('profiles.codexAuthMethodApiKey'),
                                        checked: codexAuthMethod === method,
                                        onSelect: () => setCodexAuthMethod(method),
                                    })),
                                )}
                            >
                                <Text style={formStyles.routeFieldText}>
                                    {codexAuthMethod === 'chatgpt'
                                        ? t('profiles.codexAuthMethodChatGPT')
                                        : t('profiles.codexAuthMethodApiKey')}
                                </Text>
                                <Ionicons
                                    name="chevron-down"
                                    size={18}
                                    color={theme.colors.textSecondary}
                                />
                            </Pressable>
                                                    </View>

                        {codexAuthMethod === 'chatgpt' ? (
                            (codexAuth || canSignInToCodex) ? (
                            <View style={formStyles.codexAuthBox}>
                                {codexAuth ? (
                                    <>
                                        <Text style={formStyles.codexAuthText}>{t('profiles.codexSignedIn')}</Text>
                                        {(codexAuth.email || codexAuth.planType) && (
                                            <Text style={formStyles.codexAuthText}>
                                                {[codexAuth.email, codexAuth.planType].filter(Boolean).join(' · ')}
                                            </Text>
                                        )}
                                        <View style={{ height: 8 }} />
                                        <Pressable
                                            style={formStyles.codexAuthButton}
                                            onPress={() => setCodexAuth(undefined)}
                                        >
                                            <Ionicons name="log-out-outline" size={16} color={theme.colors.button.primary.tint} />
                                            <Text style={formStyles.codexAuthButtonText}>{t('profiles.codexSignOut')}</Text>
                                        </Pressable>
                                    </>
                                ) : codexLogin.phase === 'waiting' ? (
                                    <>
                                        <Text style={formStyles.codexAuthText}>{t('profiles.codexEnterCode')}</Text>
                                        {codexLogin.code && <Text style={formStyles.codexAuthCode}>{codexLogin.code}</Text>}
                                        <Text style={formStyles.codexAuthText}>{t('profiles.codexWaiting')}</Text>
                                        <View style={{ height: 8 }} />
                                        <Pressable
                                            style={formStyles.codexAuthButton}
                                            onPress={async () => { await cancelCodexLogin(); }}
                                        >
                                            <Ionicons name="close-outline" size={16} color={theme.colors.button.primary.tint} />
                                            <Text style={formStyles.codexAuthButtonText}>{t('common.cancel')}</Text>
                                        </Pressable>
                                    </>
                                ) : (
                                    <>
                                        <Text style={formStyles.codexAuthText}>{t('profiles.codexLoginDescription')}</Text>
                                        <View style={{ height: 8 }} />
                                        <Pressable
                                            style={formStyles.codexAuthButton}
                                            onPress={startCodexLogin}
                                            disabled={codexLogin.phase === 'starting'}
                                        >
                                            {codexLogin.phase === 'starting'
                                                ? <ActivityIndicator size="small" color={theme.colors.button.primary.tint} />
                                                : <Ionicons name="log-in-outline" size={16} color={theme.colors.button.primary.tint} />}
                                            <Text style={formStyles.codexAuthButtonText}>{t('profiles.codexSignIn')}</Text>
                                        </Pressable>
                                    </>
                                )}
                                {codexLogin.phase === 'error' && codexLogin.message && (
                                    <Text style={formStyles.codexAuthError}>
                                        {t('profiles.codexLoginFailed')}: {codexLogin.message}
                                    </Text>
                                )}
                                {codexLogin.phase === 'error' && codexLogin.message?.includes('403') && (
                                    <Text style={formStyles.codexAuthError}>
                                        {t('profiles.codexLoginEgressBlocked')}
                                    </Text>
                                )}
                            </View>
                            ) : (
                                <Text style={formStyles.switchDescription}>{t('profiles.codexDesktopOnly')}</Text>
                            )
                        ) : (
                            <>
                                <Text style={formStyles.sectionTitle}>{t('profiles.baseURL')}</Text>
                                <TextInput
                                    style={formStyles.textInput}
                                    value={codexBaseUrl}
                                    onChangeText={setCodexBaseUrl}
                                    autoCapitalize="none"
                                    autoCorrect={false}
                                    keyboardType="url"
                                />
                                <Text style={formStyles.sectionTitle}>{t('profiles.authToken')}</Text>
                                <TextInput
                                    style={formStyles.textInput}
                                    value={codexApiKey}
                                    onChangeText={setCodexApiKey}
                                    placeholder={t('profiles.enterToken')}
                                    placeholderTextColor={theme.colors.input.placeholder}
                                    autoCapitalize="none"
                                    autoCorrect={false}
                                    secureTextEntry
                                />
                            </>
                        )}
                        <Text style={formStyles.sectionTitle}>{t('profiles.model')}</Text>
                        <TextInput
                            style={formStyles.textInput}
                            value={codexModel}
                            onChangeText={setCodexModel}
                            placeholder={t('profiles.defaultModel')}
                            placeholderTextColor={theme.colors.input.placeholder}
                            autoCapitalize="none"
                            autoCorrect={false}
                        />
                    </View>
                )}

                {/* Antigravity credential — a Google login or an API key/endpoint */}
                {!profile.isBuiltIn && agent === 'agy' && (
                    <View>
                        <Text style={formStyles.sectionTitle}>
                            {t('sessionInfo.aiProviderName.agy')}
                        </Text>
                        <Text style={formStyles.switchDescription}>
                            {t('profiles.agyConfigDescription')}
                        </Text>
                        <View style={{ height: 8 }} />

                        <Text style={formStyles.sectionTitle}>{t('profiles.agyAuthMethod')}</Text>
                        <Text style={formStyles.switchDescription}>{t('profiles.agyAuthMethodDescription')}</Text>
                        <View style={formStyles.routeFieldBlock}>
                            <Pressable
                                style={formStyles.routeField}
                                onPress={(event) => openChoiceMenu(
                                    event,
                                    (['apiKey', 'google'] as const).map((method) => ({
                                        id: method,
                                        label: method === 'google'
                                            ? t('profiles.agyAuthMethodGoogle')
                                            : t('profiles.agyAuthMethodApiKey'),
                                        checked: agyAuthMethod === method,
                                        onSelect: () => setAgyAuthMethod(method),
                                    })),
                                )}
                            >
                                <Text style={formStyles.routeFieldText}>
                                    {agyAuthMethod === 'google'
                                        ? t('profiles.agyAuthMethodGoogle')
                                        : t('profiles.agyAuthMethodApiKey')}
                                </Text>
                                <Ionicons
                                    name="chevron-down"
                                    size={18}
                                    color={theme.colors.textSecondary}
                                />
                            </Pressable>
                                                    </View>

                        {agyAuthMethod === 'google' ? (
                            (agyAuth || canSignInToAgy) ? (
                            <View style={formStyles.codexAuthBox}>
                                {agyAuth ? (
                                    <>
                                        <Text style={formStyles.codexAuthText}>{t('profiles.agySignedIn')}</Text>
                                        {(agyAuth.email || agyAuth.tier) && (
                                            <Text style={formStyles.codexAuthText}>
                                                {[agyAuth.email, agyAuth.tier].filter(Boolean).join(' · ')}
                                            </Text>
                                        )}
                                        <View style={{ height: 8 }} />
                                        <Pressable
                                            style={formStyles.codexAuthButton}
                                            onPress={() => setAgyAuth(undefined)}
                                        >
                                            <Ionicons name="log-out-outline" size={16} color={theme.colors.button.primary.tint} />
                                            <Text style={formStyles.codexAuthButtonText} numberOfLines={1}>{t('profiles.agySignOut')}</Text>
                                        </Pressable>
                                    </>
                                ) : agyLogin.phase === 'waiting' ? (
                                    <>
                                        <Text style={formStyles.codexAuthText}>{t('profiles.agyWaiting')}</Text>
                                        {agyLogin.url && (
                                            <>
                                                <View style={{ height: 8 }} />
                                                <Pressable
                                                    testID="agy-copy-login-link"
                                                    style={formStyles.codexAuthButton}
                                                    onPress={copyAgyLoginLink}
                                                >
                                                    <Ionicons
                                                        name={agyLinkCopied ? 'checkmark-outline' : 'copy-outline'}
                                                        size={16}
                                                        color={theme.colors.button.primary.tint}
                                                    />
                                                    <Text style={formStyles.codexAuthButtonText} numberOfLines={1}>
                                                        {agyLinkCopied ? t('common.copied') : t('profiles.agyCopyLoginLink')}
                                                    </Text>
                                                </Pressable>
                                            </>
                                        )}
                                        <Text style={formStyles.codexAuthText}>{t('profiles.agyPasteCodeLabel')}</Text>
                                        <TextInput
                                            style={formStyles.textInput}
                                            value={agyCodeInput}
                                            onChangeText={setAgyCodeInput}
                                            placeholder={t('profiles.agyPasteCodePlaceholder')}
                                            placeholderTextColor={theme.colors.input.placeholder}
                                            autoCapitalize="none"
                                            autoCorrect={false}
                                        />
                                        <View style={{ height: 8 }} />
                                        <Pressable
                                            style={formStyles.codexAuthButton}
                                            onPress={submitAgyCode}
                                            disabled={!agyCodeInput.trim()}
                                        >
                                            <Ionicons name="checkmark-outline" size={16} color={theme.colors.button.primary.tint} />
                                            <Text style={formStyles.codexAuthButtonText} numberOfLines={1}>{t('profiles.agySubmitCode')}</Text>
                                        </Pressable>
                                        <View style={{ height: 8 }} />
                                        <Pressable
                                            style={formStyles.codexAuthButton}
                                            onPress={async () => { await cancelAgyLogin(); }}
                                        >
                                            <Ionicons name="close-outline" size={16} color={theme.colors.button.primary.tint} />
                                            <Text style={formStyles.codexAuthButtonText}>{t('common.cancel')}</Text>
                                        </Pressable>
                                    </>
                                ) : (
                                    <>
                                        <Text style={formStyles.codexAuthText}>{t('profiles.agyLoginDescription')}</Text>
                                        <View style={{ height: 8 }} />
                                        <Pressable
                                            style={formStyles.codexAuthButton}
                                            onPress={startAgyLogin}
                                            disabled={agyLogin.phase === 'starting'}
                                        >
                                            {agyLogin.phase === 'starting'
                                                ? <ActivityIndicator size="small" color={theme.colors.button.primary.tint} />
                                                : <Ionicons name="log-in-outline" size={16} color={theme.colors.button.primary.tint} />}
                                            <Text style={formStyles.codexAuthButtonText} numberOfLines={1}>{t('profiles.agySignIn')}</Text>
                                        </Pressable>
                                    </>
                                )}
                                {agyLogin.phase === 'error' && agyLogin.message && (
                                    <Text style={formStyles.codexAuthError}>
                                        {t('profiles.agyLoginFailed')}: {agyLogin.message}
                                    </Text>
                                )}
                            </View>
                            ) : (
                                <Text style={formStyles.switchDescription}>{t('profiles.agyDesktopOnly')}</Text>
                            )
                        ) : (
                            <>
                                <Text style={formStyles.sectionTitle}>{t('profiles.baseURL')}</Text>
                                <TextInput
                                    style={formStyles.textInput}
                                    value={agyBaseUrl}
                                    onChangeText={setAgyBaseUrl}
                                    autoCapitalize="none"
                                    autoCorrect={false}
                                    keyboardType="url"
                                />
                                <Text style={formStyles.sectionTitle}>{t('profiles.authToken')}</Text>
                                <TextInput
                                    style={formStyles.textInput}
                                    value={agyApiKey}
                                    onChangeText={setAgyApiKey}
                                    placeholder={t('profiles.enterToken')}
                                    placeholderTextColor={theme.colors.input.placeholder}
                                    autoCapitalize="none"
                                    autoCorrect={false}
                                    secureTextEntry
                                />
                            </>
                        )}
                    </View>
                )}

                {/* Grok credential — a device-code login or an API key/endpoint */}
                {!profile.isBuiltIn && agent === 'grok' && (
                    <View>
                        <Text style={formStyles.sectionTitle}>
                            {t('sessionInfo.aiProviderName.grok')}
                        </Text>
                        <Text style={formStyles.switchDescription}>
                            {t('profiles.grokConfigDescription')}
                        </Text>
                        <View style={{ height: 8 }} />

                        <Text style={formStyles.sectionTitle}>{t('profiles.grokAuthMethod')}</Text>
                        <Text style={formStyles.switchDescription}>{t('profiles.grokAuthMethodDescription')}</Text>
                        <View style={formStyles.routeFieldBlock}>
                            <Pressable
                                testID="grok-auth-method"
                                style={formStyles.routeField}
                                onPress={(event) => openChoiceMenu(
                                    event,
                                    (['apiKey', 'account'] as const).map((method) => ({
                                        id: method,
                                        label: method === 'account'
                                            ? t('profiles.grokAuthMethodAccount')
                                            : t('profiles.grokAuthMethodApiKey'),
                                        checked: grokAuthMethod === method,
                                        onSelect: () => setGrokAuthMethod(method),
                                    })),
                                )}
                            >
                                <Text style={formStyles.routeFieldText}>
                                    {grokAuthMethod === 'account'
                                        ? t('profiles.grokAuthMethodAccount')
                                        : t('profiles.grokAuthMethodApiKey')}
                                </Text>
                                <Ionicons
                                    name="chevron-down"
                                    size={18}
                                    color={theme.colors.textSecondary}
                                />
                            </Pressable>
                        </View>

                        {grokAuthMethod === 'account' ? (
                            (grokAuth || canSignInToGrok) ? (
                            <View style={formStyles.codexAuthBox}>
                                {grokAuth ? (
                                    <>
                                        <Text style={formStyles.codexAuthText}>{t('profiles.grokSignedIn')}</Text>
                                        {(grokAuth.userId || grokAuth.email) && (
                                            <Text style={formStyles.codexAuthText}>
                                                {[grokAuth.userId, grokAuth.email].filter(Boolean).join(' · ')}
                                            </Text>
                                        )}
                                        <View style={{ height: 8 }} />
                                        <Pressable
                                            testID="grok-sign-out"
                                            style={formStyles.codexAuthButton}
                                            onPress={() => setGrokAuth(undefined)}
                                        >
                                            <Ionicons name="log-out-outline" size={16} color={theme.colors.button.primary.tint} />
                                            <Text style={formStyles.codexAuthButtonText}>{t('profiles.grokSignOut')}</Text>
                                        </Pressable>
                                    </>
                                ) : grokLogin.phase === 'waiting' ? (
                                    <>
                                        <Text style={formStyles.codexAuthText}>{t('profiles.grokEnterCode')}</Text>
                                        {grokLogin.code && (
                                            <Text testID="grok-auth-code" style={formStyles.codexAuthCode}>
                                                {grokLogin.code}
                                            </Text>
                                        )}
                                        <Text style={formStyles.codexAuthText}>{t('profiles.grokWaiting')}</Text>
                                        {grokLogin.code && (
                                            <>
                                                <View style={{ height: 8 }} />
                                                <Pressable
                                                    testID="grok-copy-code"
                                                    style={formStyles.codexAuthButton}
                                                    onPress={copyGrokCode}
                                                >
                                                    <Ionicons
                                                        name={grokCodeCopied ? 'checkmark-outline' : 'copy-outline'}
                                                        size={16}
                                                        color={theme.colors.button.primary.tint}
                                                    />
                                                    <Text style={formStyles.codexAuthButtonText} numberOfLines={1}>
                                                        {grokCodeCopied ? t('common.copied') : t('profiles.grokCopyCode')}
                                                    </Text>
                                                </Pressable>
                                            </>
                                        )}
                                        {grokLogin.url && (
                                            <>
                                                <View style={{ height: 8 }} />
                                                <Pressable
                                                    testID="grok-copy-login-link"
                                                    style={formStyles.codexAuthButton}
                                                    onPress={copyGrokLoginLink}
                                                >
                                                    <Ionicons
                                                        name={grokLinkCopied ? 'checkmark-outline' : 'copy-outline'}
                                                        size={16}
                                                        color={theme.colors.button.primary.tint}
                                                    />
                                                    <Text style={formStyles.codexAuthButtonText} numberOfLines={1}>
                                                        {grokLinkCopied ? t('common.copied') : t('profiles.grokCopyLoginLink')}
                                                    </Text>
                                                </Pressable>
                                                <View style={{ height: 8 }} />
                                                <Pressable
                                                    testID="grok-reopen-window"
                                                    style={formStyles.codexAuthButton}
                                                    onPress={reopenGrokLoginWindow}
                                                >
                                                    <Ionicons name="open-outline" size={16} color={theme.colors.button.primary.tint} />
                                                    <Text style={formStyles.codexAuthButtonText} numberOfLines={1}>
                                                        {t('profiles.grokReopenWindow')}
                                                    </Text>
                                                </Pressable>
                                            </>
                                        )}
                                        <View style={{ height: 8 }} />
                                        <Pressable
                                            testID="grok-cancel"
                                            style={formStyles.codexAuthButton}
                                            onPress={async () => { await cancelGrokLogin(); }}
                                        >
                                            <Ionicons name="close-outline" size={16} color={theme.colors.button.primary.tint} />
                                            <Text style={formStyles.codexAuthButtonText}>{t('common.cancel')}</Text>
                                        </Pressable>
                                    </>
                                ) : (
                                    <>
                                        <Text style={formStyles.codexAuthText}>{t('profiles.grokLoginDescription')}</Text>
                                        <View style={{ height: 8 }} />
                                        <Pressable
                                            testID="grok-sign-in"
                                            style={formStyles.codexAuthButton}
                                            onPress={startGrokLogin}
                                            disabled={grokLogin.phase === 'starting'}
                                        >
                                            {grokLogin.phase === 'starting'
                                                ? <ActivityIndicator size="small" color={theme.colors.button.primary.tint} />
                                                : <Ionicons name="log-in-outline" size={16} color={theme.colors.button.primary.tint} />}
                                            <Text style={formStyles.codexAuthButtonText} numberOfLines={1}>
                                                {t('profiles.grokSignIn')}
                                            </Text>
                                        </Pressable>
                                    </>
                                )}
                                {grokLogin.phase === 'error' && grokLogin.message && (
                                    <Text testID="grok-error" style={formStyles.codexAuthError}>
                                        {t('profiles.grokLoginFailed')}: {grokLogin.message}
                                    </Text>
                                )}
                            </View>
                            ) : (
                                <Text style={formStyles.switchDescription}>{t('profiles.grokDesktopOnly')}</Text>
                            )
                        ) : (
                            <>
                                <Text style={formStyles.sectionTitle}>{t('profiles.baseURL')}</Text>
                                <TextInput
                                    style={formStyles.textInput}
                                    value={grokBaseUrl}
                                    onChangeText={setGrokBaseUrl}
                                    autoCapitalize="none"
                                    autoCorrect={false}
                                    keyboardType="url"
                                />
                                <Text style={formStyles.sectionTitle}>{t('profiles.authToken')}</Text>
                                <TextInput
                                    style={formStyles.textInput}
                                    value={grokApiKey}
                                    onChangeText={setGrokApiKey}
                                    placeholder={t('profiles.enterToken')}
                                    placeholderTextColor={theme.colors.input.placeholder}
                                    autoCapitalize="none"
                                    autoCorrect={false}
                                    secureTextEntry
                                />
                            </>
                        )}
                        <Text style={formStyles.sectionTitle}>{t('profiles.model')}</Text>
                        <TextInput
                            style={formStyles.textInput}
                            value={grokModel}
                            onChangeText={setGrokModel}
                            placeholder={t('profiles.defaultModel')}
                            placeholderTextColor={theme.colors.input.placeholder}
                            autoCapitalize="none"
                            autoCorrect={false}
                        />
                    </View>
                )}

                {/* Environment Variables */}
                <EnvironmentVariablesList
                    environmentVariables={environmentVariables}
                    profileDocs={profileDocs}
                    onChange={setEnvironmentVariables}
                />

                {/* Named relay route */}
                <Text style={formStyles.sectionTitle}>
                    {t('profiles.proxyRoute')}
                </Text>
                <Text style={formStyles.switchDescription}>
                    {t('profiles.proxyRouteDescription')}
                </Text>
                {knownRoutes.length > 0 ? (
                    <View style={formStyles.routeFieldBlock}>
                        <Pressable
                            style={formStyles.routeField}
                            onPress={(event) => {
                                const current = proxyRoute.trim() || DIRECT_ROUTE;
                                openChoiceMenu(
                                    event,
                                    [DIRECT_ROUTE, ...knownRoutes.filter((name) => name !== DIRECT_ROUTE)].map((route) => ({
                                        id: route,
                                        label: route === DIRECT_ROUTE ? t('profiles.proxyRouteNone') : route,
                                        checked: current === route,
                                        onSelect: () => setProxyRoute(route),
                                    })),
                                );
                            }}
                        >
                            <Text style={formStyles.routeFieldText}>
                                {proxyRoute.trim() || t('profiles.proxyRouteNone')}
                            </Text>
                            <Ionicons
                                name="chevron-down"
                                size={18}
                                color={theme.colors.textSecondary}
                            />
                        </Pressable>
                                            </View>
                ) : (
                    // Nothing published yet — a newer relay route or a machine that has not
                    // reported in. Accept the name as typed; the session refuses it if unknown.
                    <TextInput
                        style={formStyles.textInput}
                        placeholder={t('profiles.proxyRoutePlaceholder')}
                        placeholderTextColor={theme.colors.input.placeholder}
                        value={proxyRoute}
                        onChangeText={setProxyRoute}
                        autoCapitalize="none"
                        autoCorrect={false}
                    />
                )}

                {/* Actions */}
                <View style={formStyles.actions}>
                    <Pressable style={formStyles.cancelButton} onPress={onCancel}>
                        <Text style={formStyles.cancelText}>{t('common.cancel')}</Text>
                    </Pressable>
                    <Pressable style={formStyles.saveButton} onPress={handleSave}>
                        <Text style={formStyles.saveText}>
                            {profile.isBuiltIn ? t('common.saveAs') : t('common.save')}
                        </Text>
                    </Pressable>
                </View>
            </View>
            <ContextActionMenu
                visible={choiceMenu !== null}
                anchor={choiceMenu?.anchor}
                items={choiceMenu?.items ?? []}
                onClose={() => setChoiceMenu(null)}
                testID="profile-choice-menu"
            />
        </ScrollView>
    );
}

const formStyles = StyleSheet.create((theme) => ({
    scrollView: {
        maxHeight: '100%',
    },
    scrollContent: {
        padding: theme.margins.md,
        flexGrow: 1,
    },
    formContainer: {
        borderRadius: theme.borderRadius.xl,
        padding: theme.margins.md,
        width: '100%',
    },
    sectionTitle: {
        fontSize: 13,
        fontWeight: '600',
        color: theme.colors.text,
        marginBottom: 6,
        ...Typography.default('semiBold'),
    },
    textInput: {
        backgroundColor: theme.colors.input.background,
        borderRadius: theme.borderRadius.lg,
        paddingHorizontal: theme.margins.sm,
        paddingVertical: 10,
        fontSize: 15,
        color: theme.colors.text,
        marginBottom: theme.margins.md,
        borderWidth: 1,
        borderColor: theme.colors.textSecondary,
    },
    codexAuthBox: {
        backgroundColor: theme.colors.surfaceHigh,
        borderRadius: theme.borderRadius.md,
        padding: theme.margins.sm,
        marginBottom: theme.margins.md,
        borderWidth: 1,
        borderColor: theme.colors.textSecondary,
    },
    codexAuthText: {
        fontSize: 13,
        color: theme.colors.text,
        lineHeight: 18,
        ...Typography.default(),
    },
    codexAuthCode: {
        fontSize: 20,
        letterSpacing: 2,
        color: theme.colors.text,
        marginVertical: 6,
        ...Typography.default('semiBold'),
    },
    codexAuthButton: {
        flexDirection: 'row',
        alignItems: 'center',
        alignSelf: 'flex-start',
        gap: 6,
        backgroundColor: theme.colors.button.primary.background,
        borderRadius: theme.borderRadius.md,
        paddingHorizontal: 12,
        paddingVertical: 8,
    },
    codexAuthButtonText: {
        fontSize: 13,
        color: theme.colors.button.primary.tint,
        ...Typography.default('semiBold'),
    },
    codexAuthError: {
        fontSize: 12,
        color: theme.colors.textDestructive,
        marginTop: 8,
        ...Typography.default(),
    },
    docsBox: {
        backgroundColor: theme.colors.surfaceHigh,
        borderRadius: theme.borderRadius.md,
        padding: theme.margins.sm,
        marginBottom: theme.margins.md,
        borderWidth: 1,
        borderColor: theme.colors.button.primary.background,
    },
    docsHeader: {
        flexDirection: 'row',
        alignItems: 'center',
        marginBottom: 6,
    },
    docsTitle: {
        fontSize: 13,
        fontWeight: '600',
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    docsText: {
        fontSize: 12,
        color: theme.colors.text,
        marginBottom: 8,
        lineHeight: 17,
        ...Typography.default(),
    },
    docsButton: {
        flexDirection: 'row',
        alignItems: 'center',
        backgroundColor: theme.colors.button.primary.background,
        borderRadius: theme.borderRadius.sm,
        paddingHorizontal: theme.margins.sm,
        paddingVertical: 8,
    },
    docsButtonText: {
        fontSize: 12,
        color: theme.colors.button.primary.tint,
        fontWeight: '600',
        flex: 1,
        ...Typography.default('semiBold'),
    },
    routeFieldBlock: {
        marginBottom: theme.margins.md,
    },
    routeField: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        backgroundColor: theme.colors.input.background,
        borderRadius: theme.borderRadius.lg,
        borderWidth: 1,
        borderColor: theme.colors.textSecondary,
        paddingHorizontal: theme.margins.sm,
        paddingVertical: 10,
    },
    routeFieldText: {
        fontSize: 15,
        color: theme.colors.text,
        ...Typography.default(),
    },
    routeList: {
        borderRadius: theme.borderRadius.lg,
        borderWidth: 1,
        borderColor: theme.colors.textSecondary,
        overflow: 'hidden',
        marginTop: 6,
    },
    routeOption: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingHorizontal: theme.margins.sm,
        paddingVertical: 10,
    },
    routeOptionActive: {
        backgroundColor: theme.colors.surfaceHigh,
    },
    routeOptionText: {
        fontSize: 15,
        color: theme.colors.text,
        ...Typography.default(),
    },
    switchRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 12,
        marginBottom: theme.margins.md,
    },
    switchText: {
        flex: 1,
    },
    switchDescription: {
        fontSize: 12,
        color: theme.colors.textSecondary,
        lineHeight: 17,
        ...Typography.default(),
    },
    actions: {
        flexDirection: 'row',
        gap: 10,
    },
    cancelButton: {
        flex: 1,
        backgroundColor: theme.colors.surfaceHigh,
        borderRadius: theme.borderRadius.sm,
        paddingVertical: 10,
        alignItems: 'center',
    },
    cancelText: {
        fontSize: 15,
        fontWeight: '600',
        color: theme.colors.button.secondary.tint,
        ...Typography.default('semiBold'),
    },
    saveButton: {
        flex: 1,
        backgroundColor: theme.colors.button.primary.background,
        borderRadius: theme.borderRadius.sm,
        paddingVertical: 10,
        alignItems: 'center',
    },
    saveText: {
        fontSize: 15,
        fontWeight: '600',
        color: theme.colors.button.primary.tint,
        ...Typography.default('semiBold'),
    },
}));
