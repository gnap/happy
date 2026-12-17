import React from 'react';
import { ActivityIndicator, View, Text, Pressable, ScrollView, TextInput, ViewStyle, Linking, Platform } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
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
import { useAllMachines } from '@/sync/storage';
import { collectProxyRoutes, DIRECT_ROUTE } from '@/sync/proxyRoutes';
import { nativeMenuAnchor, showNativeMenuOrFallback, type NativeMenuItem } from '@/utils/nativeMenu';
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

/**
 * Who the login belongs to, for the status line only.
 *
 * The access token is a JWT and carries the account and plan; decoding it here is a display
 * convenience, never a verification — the profile stores the file and Codex decides whether it is
 * still good.
 */
function claimsOfCodexAuth(authJson: string): { accountId?: string; email?: string; planType?: string } {
    try {
        const tokens = JSON.parse(authJson)?.tokens as { account_id?: unknown; access_token?: unknown } | undefined;
        const claims: { accountId?: string; email?: string; planType?: string } = {};
        if (typeof tokens?.account_id === 'string' && tokens.account_id) claims.accountId = tokens.account_id;
        if (typeof tokens?.access_token !== 'string') return claims;
        const encoded = tokens.access_token.split('.')[1];
        if (!encoded) return claims;
        const normalized = encoded.replace(/-/g, '+').replace(/_/g, '/');
        const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
        const payload = JSON.parse(atob(padded)) as {
            email?: unknown;
            'https://api.openai.com/auth'?: { chatgpt_account_id?: unknown; chatgpt_plan_type?: unknown };
        };
        if (typeof payload.email === 'string') claims.email = payload.email;
        const auth = payload['https://api.openai.com/auth'];
        if (typeof auth?.chatgpt_account_id === 'string') claims.accountId ??= auth.chatgpt_account_id;
        if (typeof auth?.chatgpt_plan_type === 'string') claims.planType = auth.chatgpt_plan_type;
        return claims;
    } catch {
        return {};
    }
}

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
    const [agentPickerOpen, setAgentPickerOpen] = React.useState(false);
    const agentOptions = React.useMemo(() => ([
        { value: 'claude' as const, label: t('sessionInfo.aiProviderName.claude') },
        { value: 'codex' as const, label: t('sessionInfo.aiProviderName.codex') },
        { value: 'cursor' as const, label: t('sessionInfo.aiProviderName.cursor') },
        { value: 'gemini' as const, label: t('sessionInfo.aiProviderName.gemini') },
        { value: 'agy' as const, label: t('sessionInfo.aiProviderName.agy') },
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
    const [agyAuthMethodOpen, setAgyAuthMethodOpen] = React.useState(false);
    const [agyLogin, setAgyLogin] = React.useState<{
        phase: 'idle' | 'starting' | 'waiting' | 'error';
        message?: string;
    }>({ phase: 'idle' });
    const [agyCodeInput, setAgyCodeInput] = React.useState('');
    const agyLoginCancelled = React.useRef(false);
    const canSignInToAgy = Platform.OS === 'web' && isRunningInTauri();

    // The profile's egress is the named route. The old "traffic through relay" switch was a
    // second control that the route branch ignored, so it is not offered here any more: a person
    // chooses a route, and the machine that serves it owns the hop.
    // A route the relay defines and the machine serves on a fixed port. The name is the whole
    // profile-side contract.
    const [proxyRoute, setProxyRoute] = React.useState(profile.proxyRoute ?? '');
    // The names the known machines publish. The profile is account-level, so this is a union:
    // which of them a given session can actually use is decided on that machine, and refused
    // there rather than approximated here.
    const machines = useAllMachines();
    const knownRoutes = React.useMemo(
        () => collectProxyRoutes(machines, profile.proxyRoute),
        [machines, profile.proxyRoute],
    );
    // The list stays collapsed until asked for: it is a choice, not a menu to read every time.
    const [routePickerOpen, setRoutePickerOpen] = React.useState(false);

    // A ChatGPT login is the alternative to an endpoint: one credential file instead of a URL and
    // key. The sign-in runs in the desktop app because only it can put the provider's page and the
    // CLI on the same route out of this machine.
    const [codexAuth, setCodexAuth] = React.useState(profile.codexConfig?.auth);
    const [codexAuthMethod, setCodexAuthMethod] = React.useState<'apiKey' | 'chatgpt'>(
        profile.codexConfig?.auth ? 'chatgpt' : 'apiKey',
    );
    const [codexAuthMethodOpen, setCodexAuthMethodOpen] = React.useState(false);
    const [codexLogin, setCodexLogin] = React.useState<{
        phase: 'idle' | 'starting' | 'waiting' | 'error';
        code?: string;
        message?: string;
    }>({ phase: 'idle' });
    const codexLoginCancelled = React.useRef(false);
    const canSignInToCodex = Platform.OS === 'web' && isRunningInTauri();

    const openChoiceMenu = React.useCallback((event: unknown, items: NativeMenuItem[], fallback: () => void) => {
        showNativeMenuOrFallback(items, nativeMenuAnchor(event), fallback);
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
            setCodexAuth({
                authJson: result.authJson,
                savedAt: result.savedAt,
                ...claimsOfCodexAuth(result.authJson),
            });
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
    }, []);

    const startAgyLogin = React.useCallback(async () => {
        if (agyLogin.phase === 'starting' || agyLogin.phase === 'waiting') return;
        agyLoginCancelled.current = false;
        setAgyLogin({ phase: 'starting' });
        setAgyCodeInput('');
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
            setAgyLogin({ phase: 'waiting' });
            await agyLoginOpenWindow(started.url, started.proxyUrl);
            const result = await agyLoginFinish();
            if (agyLoginCancelled.current) return;
            setAgyAuth({
                tokenJson: result.tokenJson,
                savedAt: result.savedAt,
                ...(result.email ? { email: result.email } : {}),
                ...(result.tier ? { tier: result.tier } : {}),
            });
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
    }, [agyLogin.phase, proxyRoute]);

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
        onSave({
            ...profile,
            name: name.trim(),
            environmentVariables,
            codexConfig,
            agyConfig,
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
                                    () => setAgentPickerOpen((open) => !open),
                                )}
                            >
                                <Text style={formStyles.routeFieldText}>
                                    {selectedAgentLabel}
                                </Text>
                                <Ionicons
                                    name={agentPickerOpen ? 'chevron-up' : 'chevron-down'}
                                    size={18}
                                    color={theme.colors.textSecondary}
                                />
                            </Pressable>
                            {agentPickerOpen && (
                                <View style={formStyles.routeList}>
                                    {agentOptions.map((option) => {
                                        const selected = option.value === agent;
                                        return (
                                            <Pressable
                                                key={option.value}
                                                testID={`profile-agent-${option.value}`}
                                                style={[formStyles.routeOption, selected && formStyles.routeOptionActive]}
                                                onPress={() => {
                                                    setAgent(option.value);
                                                    setAgentPickerOpen(false);
                                                }}
                                            >
                                                <Text style={formStyles.routeOptionText}>
                                                    {option.label}
                                                </Text>
                                                {selected && (
                                                    <Ionicons name="checkmark" size={18} color={theme.colors.button.primary.tint} />
                                                )}
                                            </Pressable>
                                        );
                                    })}
                                </View>
                            )}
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
                                    () => setCodexAuthMethodOpen((open) => !open),
                                )}
                            >
                                <Text style={formStyles.routeFieldText}>
                                    {codexAuthMethod === 'chatgpt'
                                        ? t('profiles.codexAuthMethodChatGPT')
                                        : t('profiles.codexAuthMethodApiKey')}
                                </Text>
                                <Ionicons
                                    name={codexAuthMethodOpen ? 'chevron-up' : 'chevron-down'}
                                    size={18}
                                    color={theme.colors.textSecondary}
                                />
                            </Pressable>
                            {codexAuthMethodOpen && (
                                <View style={formStyles.routeList}>
                                    {(['apiKey', 'chatgpt'] as const).map((method) => {
                                        const selected = codexAuthMethod === method;
                                        return (
                                            <Pressable
                                                key={method}
                                                style={[formStyles.routeOption, selected && formStyles.routeOptionActive]}
                                                onPress={() => {
                                                    setCodexAuthMethod(method);
                                                    setCodexAuthMethodOpen(false);
                                                }}
                                            >
                                                <Text style={formStyles.routeOptionText}>
                                                    {method === 'chatgpt'
                                                        ? t('profiles.codexAuthMethodChatGPT')
                                                        : t('profiles.codexAuthMethodApiKey')}
                                                </Text>
                                                {selected && (
                                                    <Ionicons name="checkmark" size={18} color={theme.colors.button.primary.tint} />
                                                )}
                                            </Pressable>
                                        );
                                    })}
                                </View>
                            )}
                        </View>

                        {codexAuthMethod === 'chatgpt' ? (
                            canSignInToCodex ? (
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
                                    () => setAgyAuthMethodOpen((open) => !open),
                                )}
                            >
                                <Text style={formStyles.routeFieldText}>
                                    {agyAuthMethod === 'google'
                                        ? t('profiles.agyAuthMethodGoogle')
                                        : t('profiles.agyAuthMethodApiKey')}
                                </Text>
                                <Ionicons
                                    name={agyAuthMethodOpen ? 'chevron-up' : 'chevron-down'}
                                    size={18}
                                    color={theme.colors.textSecondary}
                                />
                            </Pressable>
                            {agyAuthMethodOpen && (
                                <View style={formStyles.routeList}>
                                    {(['apiKey', 'google'] as const).map((method) => {
                                        const selected = agyAuthMethod === method;
                                        return (
                                            <Pressable
                                                key={method}
                                                style={[formStyles.routeOption, selected && formStyles.routeOptionActive]}
                                                onPress={() => {
                                                    setAgyAuthMethod(method);
                                                    setAgyAuthMethodOpen(false);
                                                }}
                                            >
                                                <Text style={formStyles.routeOptionText}>
                                                    {method === 'google'
                                                        ? t('profiles.agyAuthMethodGoogle')
                                                        : t('profiles.agyAuthMethodApiKey')}
                                                </Text>
                                                {selected && (
                                                    <Ionicons name="checkmark" size={18} color={theme.colors.button.primary.tint} />
                                                )}
                                            </Pressable>
                                        );
                                    })}
                                </View>
                            )}
                        </View>

                        {agyAuthMethod === 'google' ? (
                            canSignInToAgy ? (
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
                                    () => setRoutePickerOpen((open) => !open),
                                );
                            }}
                        >
                            <Text style={formStyles.routeFieldText}>
                                {proxyRoute.trim() || t('profiles.proxyRouteNone')}
                            </Text>
                            <Ionicons
                                name={routePickerOpen ? 'chevron-up' : 'chevron-down'}
                                size={18}
                                color={theme.colors.textSecondary}
                            />
                        </Pressable>
                        {routePickerOpen && (
                            <View style={formStyles.routeList}>
                                {[DIRECT_ROUTE, ...knownRoutes.filter((name) => name !== DIRECT_ROUTE)].map((route) => {
                                    const current = proxyRoute.trim() || DIRECT_ROUTE;
                                    const selected = current === route;
                                    return (
                                        <Pressable
                                            key={route}
                                            style={[formStyles.routeOption, selected && formStyles.routeOptionActive]}
                                            onPress={() => {
                                                setProxyRoute(route);
                                                setRoutePickerOpen(false);
                                            }}
                                        >
                                            <Text style={formStyles.routeOptionText}>
                                                {route === DIRECT_ROUTE ? t('profiles.proxyRouteNone') : route}
                                            </Text>
                                            {selected && (
                                                <Ionicons name="checkmark" size={18} color={theme.colors.button.primary.tint} />
                                            )}
                                        </Pressable>
                                    );
                                })}
                            </View>
                        )}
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
