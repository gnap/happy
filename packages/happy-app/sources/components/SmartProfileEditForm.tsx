import React from 'react';
import { Pressable, ScrollView, Text, TextInput, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Typography } from '@/constants/Typography';
import { t } from '@/text';
import { Switch } from '@/components/Switch';
import {
    validateProfileForAgent,
    type AIBackendProfile,
    type SmartProfileGroup,
} from '@/sync/settings';
import type { SmartProfileHarness } from '@/sync/smartProfiles';
import { resolveSmartProfileMemberProfile } from '@/sync/smartProfiles';

export interface SmartProfileEditFormProps {
    group: SmartProfileGroup;
    profiles: readonly AIBackendProfile[];
    onSave: (group: SmartProfileGroup) => void;
    onCancel: () => void;
    testID?: string;
}

const HARNESSES: SmartProfileHarness[] = ['claude', 'codex', 'agy'];

function harnessLabel(harness: SmartProfileHarness): string {
    if (harness === 'claude') return t('sessionInfo.aiProviderName.claude');
    if (harness === 'codex') return t('sessionInfo.aiProviderName.codex');
    return t('sessionInfo.aiProviderName.agy');
}

export function SmartProfileEditForm({ group, profiles, onSave, onCancel, testID }: SmartProfileEditFormProps) {
    const { theme } = useUnistyles();
    const initialHarness = group.harness ?? 'claude';
    const [name, setName] = React.useState(group.name);
    const [harness, setHarness] = React.useState<SmartProfileHarness>(initialHarness);
    const [memberProfileIds, setMemberProfileIds] = React.useState<string[]>(group.memberProfileIds);
    const [enabled, setEnabled] = React.useState(group.enabled !== false);

    const compatibleProfiles = React.useMemo(
        () => profiles.filter((profile) => profile.id !== 'no-profile' && validateProfileForAgent(profile, harness)),
        [profiles, harness],
    );
    const compatibleIds = React.useMemo(
        () => new Set(compatibleProfiles.map((profile) => profile.id)),
        [compatibleProfiles],
    );
    const selectedMembers = React.useMemo(
        () => memberProfileIds
            .map((id) => compatibleProfiles.find((profile) => profile.id === id) ?? null)
            .filter((profile): profile is AIBackendProfile => profile !== null),
        [memberProfileIds, compatibleProfiles],
    );
    const availableProfiles = React.useMemo(
        () => compatibleProfiles.filter((profile) => !memberProfileIds.includes(profile.id)),
        [compatibleProfiles, memberProfileIds],
    );

    const changeHarness = (next: SmartProfileHarness) => {
        setHarness(next);
        setMemberProfileIds((current) => current.filter((id) => {
            const profile = resolveSmartProfileMemberProfile(id, profiles);
            return !!profile && validateProfileForAgent(profile, next);
        }));
    };
    const addMember = (profileId: string) => {
        setMemberProfileIds((current) => current.includes(profileId) ? current : [...current, profileId]);
    };
    const removeMember = (profileId: string) => {
        setMemberProfileIds((current) => current.filter((id) => id !== profileId));
    };
    const moveMember = (profileId: string, direction: -1 | 1) => {
        setMemberProfileIds((current) => {
            const index = current.indexOf(profileId);
            const nextIndex = index + direction;
            if (index === -1 || nextIndex < 0 || nextIndex >= current.length) return current;
            const next = [...current];
            [next[index], next[nextIndex]] = [next[nextIndex]!, next[index]!];
            return next;
        });
    };

    const canSave = name.trim().length > 0 && selectedMembers.length > 0;
    const handleSave = () => {
        if (!canSave) return;
        onSave({
            ...group,
            name: name.trim(),
            harness,
            memberProfileIds: selectedMembers.map((profile) => profile.id),
            strategy: 'priority',
            enabled,
        });
    };

    return (
        <ScrollView style={formStyles.scrollView} contentContainerStyle={formStyles.scrollContent} testID={testID ?? 'smart-profile-edit'}>
            <View style={formStyles.formContainer}>
                <Text style={formStyles.title}>
                    {group.name ? t('profiles.smartProfiles.edit') : t('profiles.smartProfiles.add')}
                </Text>

                <Text style={formStyles.sectionTitle}>{t('profiles.smartProfiles.name')}</Text>
                <TextInput
                    testID="smart-profile-name"
                    style={formStyles.textInput}
                    value={name}
                    onChangeText={setName}
                    placeholder={t('profiles.smartProfiles.namePlaceholder')}
                    placeholderTextColor={theme.colors.input.placeholder}
                    autoCapitalize="words"
                />

                <Text style={formStyles.sectionTitle}>{t('profiles.smartProfiles.harness')}</Text>
                <View style={formStyles.chipRow}>
                    {HARNESSES.map((candidate) => {
                        const active = candidate === harness;
                        return (
                            <Pressable
                                key={candidate}
                                testID={`smart-profile-harness-${candidate}`}
                                onPress={() => changeHarness(candidate)}
                                style={[formStyles.chip, active && formStyles.chipActive]}
                            >
                                <Text style={[formStyles.chipText, active && formStyles.chipTextActive]}>
                                    {harnessLabel(candidate)}
                                </Text>
                            </Pressable>
                        );
                    })}
                </View>

                <View style={formStyles.switchRow}>
                    <View style={formStyles.switchText}>
                        <Text style={formStyles.sectionTitle}>{t('profiles.smartProfiles.enabled')}</Text>
                        <Text style={formStyles.description}>{t('profiles.smartProfiles.enabledDescription')}</Text>
                    </View>
                    <Switch
                        testID="smart-profile-enabled"
                        value={enabled}
                        onValueChange={setEnabled}
                    />
                </View>

                <Text style={formStyles.sectionTitle}>{t('profiles.smartProfiles.members')}</Text>
                <Text style={formStyles.description}>{t('profiles.smartProfiles.membersDescription')}</Text>
                {selectedMembers.length === 0 ? (
                    <Text style={formStyles.emptyText}>{t('profiles.smartProfiles.noMembers')}</Text>
                ) : (
                    <View style={formStyles.memberList}>
                        {selectedMembers.map((profile, index) => (
                            <View key={profile.id} style={formStyles.memberRow}>
                                <Text style={formStyles.priorityText}>{index + 1}</Text>
                                <Text style={formStyles.memberName} numberOfLines={1}>{profile.name}</Text>
                                <Pressable
                                    testID={`smart-profile-member-up-${profile.id}`}
                                    disabled={index === 0}
                                    onPress={() => moveMember(profile.id, -1)}
                                    hitSlop={8}
                                    style={[formStyles.iconButton, index === 0 && formStyles.iconButtonDisabled]}
                                >
                                    <Ionicons name="arrow-up" size={16} color={theme.colors.textSecondary} />
                                </Pressable>
                                <Pressable
                                    testID={`smart-profile-member-down-${profile.id}`}
                                    disabled={index === selectedMembers.length - 1}
                                    onPress={() => moveMember(profile.id, 1)}
                                    hitSlop={8}
                                    style={[formStyles.iconButton, index === selectedMembers.length - 1 && formStyles.iconButtonDisabled]}
                                >
                                    <Ionicons name="arrow-down" size={16} color={theme.colors.textSecondary} />
                                </Pressable>
                                <Pressable
                                    testID={`smart-profile-member-remove-${profile.id}`}
                                    onPress={() => removeMember(profile.id)}
                                    hitSlop={8}
                                    style={formStyles.iconButton}
                                >
                                    <Ionicons name="close" size={18} color={theme.colors.textDestructive} />
                                </Pressable>
                            </View>
                        ))}
                    </View>
                )}

                <Text style={[formStyles.sectionTitle, { marginTop: 16 }]}>{t('profiles.smartProfiles.availableProfiles')}</Text>
                {availableProfiles.length === 0 ? (
                    <Text style={formStyles.emptyText}>{t('profiles.smartProfiles.noAvailableProfiles')}</Text>
                ) : (
                    <View style={formStyles.memberList}>
                        {availableProfiles.map((profile) => (
                            <Pressable
                                key={profile.id}
                                testID={`smart-profile-add-member-${profile.id}`}
                                onPress={() => addMember(profile.id)}
                                style={({ pressed }) => [formStyles.availableRow, pressed && { opacity: 0.7 }]}
                            >
                                <Text style={formStyles.memberName} numberOfLines={1}>{profile.name}</Text>
                                <Ionicons name="add-circle-outline" size={22} color={theme.colors.header.tint} />
                            </Pressable>
                        ))}
                    </View>
                )}

                <View style={formStyles.actions}>
                    <Pressable testID="smart-profile-cancel" style={formStyles.cancelButton} onPress={onCancel}>
                        <Text style={formStyles.cancelText}>{t('common.cancel')}</Text>
                    </Pressable>
                    <Pressable
                        testID="smart-profile-save"
                        style={[formStyles.saveButton, !canSave && formStyles.saveButtonDisabled]}
                        disabled={!canSave}
                        onPress={handleSave}
                    >
                        <Text style={formStyles.saveText}>{t('common.save')}</Text>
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
    title: {
        fontSize: 18,
        color: theme.colors.text,
        marginBottom: theme.margins.md,
        ...Typography.default('semiBold'),
    },
    sectionTitle: {
        fontSize: 13,
        fontWeight: '600',
        color: theme.colors.text,
        marginBottom: 6,
        ...Typography.default('semiBold'),
    },
    description: {
        fontSize: 12,
        color: theme.colors.textSecondary,
        lineHeight: 17,
        marginBottom: 8,
        ...Typography.default(),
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
    chipRow: {
        flexDirection: 'row',
        flexWrap: 'wrap',
        gap: 8,
        marginBottom: theme.margins.md,
    },
    chip: {
        paddingHorizontal: 14,
        paddingVertical: 8,
        borderRadius: theme.borderRadius.lg,
        borderWidth: 1,
        borderColor: theme.colors.textSecondary,
        backgroundColor: theme.colors.input.background,
    },
    chipActive: {
        backgroundColor: theme.colors.button.primary.background,
        borderColor: theme.colors.button.primary.background,
    },
    chipText: {
        fontSize: 14,
        color: theme.colors.text,
        ...Typography.default(),
    },
    chipTextActive: {
        color: theme.colors.button.primary.tint,
        ...Typography.default('semiBold'),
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
    emptyText: {
        fontSize: 13,
        color: theme.colors.textSecondary,
        marginBottom: 12,
        ...Typography.default(),
    },
    memberList: {
        borderRadius: theme.borderRadius.lg,
        borderWidth: 1,
        borderColor: theme.colors.textSecondary,
        overflow: 'hidden',
        marginBottom: theme.margins.md,
    },
    memberRow: {
        flexDirection: 'row',
        alignItems: 'center',
        minHeight: 44,
        paddingHorizontal: 10,
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: theme.colors.divider,
        gap: 6,
    },
    priorityText: {
        width: 18,
        fontSize: 12,
        color: theme.colors.textSecondary,
        ...Typography.default('semiBold'),
    },
    memberName: {
        flex: 1,
        fontSize: 15,
        color: theme.colors.text,
        ...Typography.default(),
    },
    iconButton: {
        width: 30,
        height: 30,
        alignItems: 'center',
        justifyContent: 'center',
    },
    iconButtonDisabled: {
        opacity: 0.3,
    },
    availableRow: {
        flexDirection: 'row',
        alignItems: 'center',
        minHeight: 44,
        paddingHorizontal: 10,
        gap: 8,
        borderBottomWidth: StyleSheet.hairlineWidth,
        borderBottomColor: theme.colors.divider,
    },
    actions: {
        flexDirection: 'row',
        justifyContent: 'flex-end',
        gap: 12,
        marginTop: theme.margins.md,
    },
    cancelButton: {
        paddingHorizontal: 16,
        paddingVertical: 10,
        borderRadius: theme.borderRadius.lg,
        backgroundColor: theme.colors.surfaceHigh,
    },
    cancelText: {
        fontSize: 15,
        color: theme.colors.text,
        ...Typography.default(),
    },
    saveButton: {
        paddingHorizontal: 18,
        paddingVertical: 10,
        borderRadius: theme.borderRadius.lg,
        backgroundColor: theme.colors.button.primary.background,
    },
    saveButtonDisabled: {
        opacity: 0.4,
    },
    saveText: {
        fontSize: 15,
        color: theme.colors.button.primary.tint,
        ...Typography.default('semiBold'),
    },
}));
