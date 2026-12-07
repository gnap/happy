import * as React from 'react';
import { View, Text, Pressable } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { ChannelIcons } from '@/components/ChannelIcons';
import { Image } from 'expo-image';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useRouter } from 'expo-router';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { SessionsListWrapper } from './SessionsListWrapper';
import { Typography } from '@/constants/Typography';
import { layout } from './layout';
import { useProfile, useSettingMutable } from '@/sync/storage';
import { getDisplayName } from '@/sync/profile';
import { GlassSurface } from '@/components/GlassSurface';
import { t } from '@/text';

/**
 * The native client's phone home chrome: the account as a pill at the left,
 * settings as a pill at the right, and compose floating over the list. There
 * is no bottom tab bar; a tab bar would sit where the conversations and the
 * floating compose want to be.
 */
export const IosHome = React.memo(() => {
    const styles = stylesheet;
    const { theme } = useUnistyles();
    const router = useRouter();
    const insets = useSafeAreaInsets();
    const profile = useProfile();
    const accountName = getDisplayName(profile) ?? t('sidebar.sessionsTitle');
    const [grouping, setGrouping] = useSettingMutable('sessionListGrouping');
    const [filterOpen, setFilterOpen] = React.useState(false);

    return (
        <View style={[styles.container, { paddingTop: insets.top + 8 }]}>
            <View style={styles.topBar}>
                <Pressable
                    testID="home-account-pill"
                    onPress={() => router.push('/settings/account')}
                    style={({ pressed }) => [styles.accountPill, { opacity: pressed ? 0.7 : 1 }]}
                    accessibilityRole="button"
                    accessibilityLabel={t('settings.account')}
                >
                    <Image
                        source={require('@/assets/images/icon-mac.png')}
                        contentFit="cover"
                        style={styles.accountIcon}
                    />
                    <Text style={styles.accountName} numberOfLines={1}>
                        {accountName}
                    </Text>
                    <ChannelIcons />
                    <Ionicons name="chevron-down" size={12} color={theme.colors.textSecondary} />
                </Pressable>

                <View style={styles.actionsPill}>
                    <Pressable
                        testID="home-filter"
                        onPress={() => setFilterOpen((open) => !open)}
                        style={({ pressed }) => [styles.iconButton, { opacity: pressed ? 0.6 : 1 }]}
                        accessibilityRole="button"
                        accessibilityLabel={t('session.groupingTitle')}
                    >
                        <Ionicons name="filter-outline" size={20} color={theme.colors.text} />
                    </Pressable>
                    <Pressable
                        testID="home-settings"
                        onPress={() => router.push('/settings')}
                        style={({ pressed }) => [styles.iconButton, { opacity: pressed ? 0.6 : 1 }]}
                        accessibilityRole="button"
                        accessibilityLabel={t('tabs.settings')}
                    >
                        <Ionicons name="settings-outline" size={22} color={theme.colors.text} />
                    </Pressable>
                </View>
            </View>

            {filterOpen && (
                <>
                    <Pressable
                        testID="home-filter-backdrop"
                        onPress={() => setFilterOpen(false)}
                        style={styles.filterBackdrop}
                    />
                    <View testID="home-filter-menu" style={[styles.filterMenu, { top: insets.top + 60 }]}>
                        <Text style={styles.filterMenuTitle}>{t('session.groupingTitle')}</Text>
                        {([
                            { key: 'flat' as const, label: t('session.flatList') },
                            { key: 'project' as const, label: t('session.groupByProject') },
                        ]).map((option) => (
                            <Pressable
                                key={option.key}
                                testID={`filter-group-${option.key}`}
                                onPress={() => {
                                    setGrouping(option.key);
                                    setFilterOpen(false);
                                }}
                                accessibilityRole="button"
                                accessibilityState={{ selected: grouping === option.key }}
                                style={({ pressed }) => [styles.filterOption, { opacity: pressed ? 0.6 : 1 }]}
                            >
                                <View style={styles.filterCheckSlot}>
                                    {grouping === option.key && (
                                        <Ionicons name="checkmark" size={16} color={theme.colors.text} />
                                    )}
                                </View>
                                <Text style={styles.filterOptionLabel}>{option.label}</Text>
                            </Pressable>
                        ))}
                    </View>
                </>
            )}

            <View style={styles.list}>
                <SessionsListWrapper />
            </View>

            <Pressable
                testID="home-compose"
                onPress={() => router.push('/new')}
                style={({ pressed }) => [
                    styles.composeButton,
                    {
                        bottom: insets.bottom + 16,
                        // Never put opacity on a glass parent: it stops the
                        // native material rendering. Scale is the touch echo.
                        transform: [{ scale: pressed ? 0.96 : 1 }],
                    },
                ]}
                accessibilityRole="button"
                accessibilityLabel={t('newSession.title')}
            >
                <GlassSurface radius={26} style={styles.compose}>
                    <Ionicons name="create-outline" size={24} color={theme.colors.text} />
                </GlassSurface>
            </Pressable>
        </View>
    );
});

const stylesheet = StyleSheet.create((theme) => ({
    container: {
        flex: 1,
        backgroundColor: theme.colors.groupped.background,
    },
    topBar: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingHorizontal: 16,
        gap: 12,
    },
    accountPill: {
        flexDirection: 'row',
        alignItems: 'center',
        height: 44,
        maxWidth: '68%',
        paddingLeft: 7,
        paddingRight: 14,
        gap: 8,
        borderRadius: 22,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.divider,
        backgroundColor: theme.colors.surface,
    },
    accountIcon: {
        width: 28,
        height: 28,
        borderRadius: 14,
    },
    accountName: {
        flexShrink: 1,
        fontSize: 17,
        color: theme.colors.text,
        ...Typography.ui('semiBold'),
    },
    actionsPill: {
        flexDirection: 'row',
        alignItems: 'center',
        height: 44,
        paddingHorizontal: 4,
        borderRadius: 22,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.divider,
        backgroundColor: theme.colors.surface,
    },
    iconButton: {
        width: 36,
        height: 36,
        alignItems: 'center',
        justifyContent: 'center',
        borderRadius: 18,
    },
    /** The home filter's popover, under the actions pill; the backdrop dismisses it. */
    filterBackdrop: {
        ...StyleSheet.absoluteFillObject,
        zIndex: 10,
    },
    filterMenu: {
        position: 'absolute',
        right: 16,
        width: 224,
        zIndex: 11,
        paddingVertical: 6,
        borderRadius: 16,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.divider,
        backgroundColor: theme.colors.surface,
        shadowColor: theme.colors.shadow.color,
        shadowOffset: { width: 0, height: 6 },
        shadowOpacity: 0.16,
        shadowRadius: 16,
        elevation: 8,
    },
    filterMenuTitle: {
        paddingHorizontal: 14,
        paddingTop: 8,
        paddingBottom: 6,
        fontSize: 11,
        letterSpacing: 0.6,
        textTransform: 'uppercase',
        color: theme.colors.textSecondary,
        ...Typography.ui('semiBold'),
    },
    filterOption: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        height: 40,
        paddingHorizontal: 14,
    },
    filterCheckSlot: {
        width: 16,
        alignItems: 'center',
    },
    filterOptionLabel: {
        fontSize: 15,
        color: theme.colors.text,
        ...Typography.ui('medium'),
    },
    list: {
        flex: 1,
        width: '100%',
        maxWidth: layout.maxWidth,
        alignSelf: 'center',
        paddingTop: 16,
    },
    composeButton: {
        position: 'absolute',
        right: 16,
        width: 52,
        height: 52,
        shadowColor: theme.colors.shadow.color,
        shadowOffset: { width: 0, height: 4 },
        shadowOpacity: 0.12,
        shadowRadius: 12,
        elevation: 6,
    },
    compose: {
        width: 52,
        height: 52,
        alignItems: 'center',
        justifyContent: 'center',
    },
}));
