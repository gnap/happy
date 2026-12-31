import React from 'react';
import { View, KeyboardAvoidingView, Platform } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { useSettingMutable } from '@/sync/storage';
import { StyleSheet } from 'react-native-unistyles';
import { useUnistyles } from 'react-native-unistyles';
import { t } from '@/text';
import { Modal } from '@/modal';
import { layout } from '@/components/layout';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { AIBackendProfile } from '@/sync/settings';
import { compatibilityForAgent, getBuiltInProfile, DEFAULT_PROFILES } from '@/sync/profileUtils';
import { ProfileEditForm } from '@/components/ProfileEditForm';
import { ProfileVaultConflictNotice } from '@/components/ProfileVaultConflictNotice';
import {
    ContextActionMenu,
    contextActionAnchor,
    type ContextActionAnchor,
    type ContextActionItem,
} from '@/components/ContextActionMenu';
import { Item } from '@/components/Item';
import { ItemGroup } from '@/components/ItemGroup';
import { ItemList } from '@/components/ItemList';
import { randomUUID } from 'expo-crypto';

interface ProfileDisplay {
    id: string;
    name: string;
    isBuiltIn: boolean;
}

interface ProfileManagerProps {
    onProfileSelect?: (profile: AIBackendProfile | null) => void;
    selectedProfileId?: string | null;
}

// Profile utilities now imported from @/sync/profileUtils

function ProfileManager({ onProfileSelect, selectedProfileId }: ProfileManagerProps) {
    const { theme } = useUnistyles();
    const [profiles, setProfiles] = useSettingMutable('profiles');
    const [lastUsedProfile, setLastUsedProfile] = useSettingMutable('lastUsedProfile');
    const [editingProfile, setEditingProfile] = React.useState<AIBackendProfile | null>(null);
    const [showAddForm, setShowAddForm] = React.useState(false);
    const [actionMenu, setActionMenu] = React.useState<{ profile: AIBackendProfile; anchor?: ContextActionAnchor } | null>(null);
    const safeArea = useSafeAreaInsets();

    // Seed built-in profiles on first load
    const seedProfiles = React.useRef(false);
    if (!seedProfiles.current && profiles.length === 0) {
        seedProfiles.current = true;
        const seeds = DEFAULT_PROFILES
            .map(p => getBuiltInProfile(p.id))
            .filter((p): p is AIBackendProfile => p != null);
        for (const s of seeds) {
            // Check not already present (by id)
            if (!profiles.some(p => p.id === s.id)) {
                profiles.push(s);
            }
        }
        if (seeds.length > 0) {
            setProfiles([...profiles]);
        }
    }

    const handleAddProfile = () => {
        setEditingProfile({
            id: randomUUID(),
            name: '',
            anthropicConfig: {},
            environmentVariables: [],
            compatibility: compatibilityForAgent('claude'),
            isBuiltIn: false,
            createdAt: Date.now(),
            updatedAt: Date.now(),
            version: '1.0.0',
        });
        setShowAddForm(true);
    };

    const handleEditProfile = (profile: AIBackendProfile) => {
        setEditingProfile({ ...profile });
        setShowAddForm(true);
    };

    const handleDeleteProfile = async (profile: AIBackendProfile) => {
        if (profile.id === 'no-profile') {
            return;
        }
        const ok = await Modal.confirm(
            t('profiles.delete.title'),
            t('profiles.delete.message', { name: profile.name }),
            { confirmText: t('profiles.delete.confirm'), destructive: true }
        );
        if (!ok) return;

        const updatedProfiles = profiles.filter(p => p.id !== profile.id);
        setProfiles(updatedProfiles);
        if (lastUsedProfile === profile.id) {
            setLastUsedProfile(null);
        }
        if (selectedProfileId === profile.id && onProfileSelect) {
            onProfileSelect(null);
        }
    };

    const handleCloneProfile = (profile: AIBackendProfile) => {
        const clone: AIBackendProfile = {
            ...profile,
            id: randomUUID(),
            name: `${profile.name} (Copy)`,
            isBuiltIn: false,
            createdAt: Date.now(),
            updatedAt: Date.now(),
        };
        setProfiles([...profiles, clone]);
    };

    const handleLongPressProfile = (profile: AIBackendProfile, event?: unknown) => {
        setActionMenu({ profile, anchor: contextActionAnchor(event) });
    };

    const profileActions = (profile: AIBackendProfile): ContextActionItem[] => [
        {
            id: 'copy',
            label: t('profiles.copyProfile'),
            icon: <Ionicons name="copy-outline" size={21} color={theme.colors.text} />,
            onSelect: () => handleCloneProfile(profile),
        },
        {
            id: 'edit',
            label: t('profiles.editProfile'),
            icon: <Ionicons name="pencil-outline" size={21} color={theme.colors.text} />,
            onSelect: () => handleEditProfile(profile),
        },
        { separator: true },
        {
            id: 'delete',
            label: t('profiles.deleteProfile'),
            icon: <Ionicons name="trash-outline" size={21} color={theme.colors.textDestructive} />,
            destructive: true,
            onSelect: () => { void handleDeleteProfile(profile); },
        },
    ];

    const handleSelectProfile = (profileId: string | null) => {
        const profile = profileId ? profiles.find(p => p.id === profileId) || null : null;
        if (onProfileSelect) {
            onProfileSelect(profile);
        }
        setLastUsedProfile(profileId);
    };

    const handleSaveProfile = (profile: AIBackendProfile) => {
        // Profile validation - ensure name is not empty
        if (!profile.name || profile.name.trim() === '') {
            return;
        }

        // Check for duplicate names (excluding current profile if editing)
        const isDuplicate = profiles.some(p =>
            p.id !== profile.id && p.name.trim() === profile.name.trim()
        );
        if (isDuplicate) return;

        if (profile.isBuiltIn) {
            // Replace built-in template with custom copy
            const newProfile: AIBackendProfile = {
                ...profile,
                id: randomUUID(),
                isBuiltIn: false,
                updatedAt: Date.now(),
            };
            setProfiles(profiles.map(p => p.id === profile.id ? newProfile : p));
        } else {
            const existingIndex = profiles.findIndex(p => p.id === profile.id);
            if (existingIndex >= 0) {
                const updated = [...profiles];
                updated[existingIndex] = profile;
                setProfiles(updated);
            } else {
                setProfiles([...profiles, profile]);
            }
        }

        setShowAddForm(false);
        setEditingProfile(null);
    };

    return (
        <View style={{ flex: 1, backgroundColor: theme.colors.groupped.background }}>
            <ItemList style={{ flex: 1 }}>
                <ProfileVaultConflictNotice />
                <ItemGroup title={t('profiles.title')} footer={t('profiles.subtitle')}>
                    <Item
                        title={t('profiles.noProfile')}
                        subtitle={t('profiles.noProfileDescription')}
                        icon={<Ionicons name="remove" size={20} color={theme.colors.button.secondary.tint} />}
                        onPress={() => handleSelectProfile(null)}
                        showChevron={false}
                        rightElement={selectedProfileId === null
                            ? <Ionicons name="checkmark" size={20} color={theme.colors.header.tint} />
                            : undefined}
                    />
                    {profiles.map((profile) => {
                        // Signed-in OAuth profiles carry their identity in the account reference;
                        // showing that is more useful (and platform-independent) than a default
                        // placeholder, especially where the provider login cannot be started.
                        const oauthSummary = profile.codexConfig?.auth
                            ? [t('profiles.codexSignedIn'), profile.codexConfig.auth.email, profile.codexConfig.auth.planType]
                                .filter(Boolean).join(' · ')
                            : profile.agyConfig?.auth
                                ? [t('profiles.agySignedIn'), profile.agyConfig.auth.email, profile.agyConfig.auth.tier]
                                    .filter(Boolean).join(' · ')
                                : null;
                        return (
                        <Item
                            key={profile.id}
                            title={profile.name}
                            subtitle={oauthSummary
                                || profile.anthropicConfig?.baseUrl
                                || profile.openaiConfig?.baseUrl
                                || profile.azureOpenAIConfig?.endpoint
                                || profile.environmentVariables?.find(v => v.name.includes('URL') || v.name.includes('ENDPOINT'))?.value
                                || t('profiles.defaultModel')}
                            icon={<Ionicons
                                name={profile.isBuiltIn ? 'star' : 'person'}
                                size={20}
                                color={profile.isBuiltIn
                                    ? theme.colors.button.primary.background
                                    : theme.colors.button.secondary.tint}
                            />}
                            onPress={() => handleSelectProfile(profile.id)}
                            onLongPress={(event) => handleLongPressProfile(profile, event)}
                            showChevron={false}
                            rightElement={selectedProfileId === profile.id
                                ? <Ionicons name="checkmark" size={20} color={theme.colors.header.tint} />
                                : undefined}
                        />
                        );
                    })}
                </ItemGroup>

                <ItemGroup>
                    <Item
                        testID="profiles-add"
                        title={t('profiles.addProfile')}
                        icon={<Ionicons name="add" size={20} color={theme.colors.header.tint} />}
                        titleStyle={{ color: theme.colors.header.tint }}
                        onPress={handleAddProfile}
                        showChevron={false}
                    />
                </ItemGroup>

            </ItemList>

            {/* Profile Add/Edit Modal */}
            {showAddForm && editingProfile && (
                <KeyboardAvoidingView
                    style={profileManagerStyles.modalOverlay}
                    behavior={Platform.OS === 'ios' ? 'padding' : undefined}
                    keyboardVerticalOffset={safeArea.top}
                >
                    <View style={profileManagerStyles.modalBackdrop}>
                        <View style={[
                            profileManagerStyles.modalContent,
                            { paddingTop: safeArea.top + 16, paddingBottom: safeArea.bottom + 16 }
                        ]}>
                            <ProfileEditForm
                                profile={editingProfile}
                                onSave={handleSaveProfile}
                                onCancel={() => {
                                    setShowAddForm(false);
                                    setEditingProfile(null);
                                }}
                            />
                        </View>
                    </View>
                </KeyboardAvoidingView>
            )}

            <ContextActionMenu
                visible={actionMenu !== null}
                anchor={actionMenu?.anchor}
                items={actionMenu ? profileActions(actionMenu.profile) : []}
                onClose={() => setActionMenu(null)}
                testID="profile-action-menu"
            />

        </View>
    );
}

// ProfileEditForm now imported from @/components/ProfileEditForm

const profileManagerStyles = StyleSheet.create((theme, rt) => ({
    modalOverlay: {
        position: 'absolute',
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
    },
    modalBackdrop: {
        flex: 1,
        backgroundColor: 'rgba(0, 0, 0, 0.5)',
        justifyContent: 'center',
        alignItems: 'center',
        paddingHorizontal: theme.margins.md,
    },
    modalContent: {
        width: '100%',
        maxWidth: Math.min(layout.maxWidth, 600),
        maxHeight: '90%',
        backgroundColor: theme.colors.surface,
        borderRadius: theme.borderRadius.xl,
        overflow: 'hidden',
    },
}));

export default ProfileManager;