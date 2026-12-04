import { ChannelIcons } from '@/components/ChannelIcons';
import { useSocketStatus, useProfile } from '@/sync/storage';
import * as React from 'react';
import { Text, View, Pressable, useWindowDimensions } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useRouter } from 'expo-router';
import { Typography } from '@/constants/Typography';
import { MainView } from './MainView';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { t } from '@/text';
import { getDisplayName } from '@/sync/profile';
import { Ionicons } from '@expo/vector-icons';

const stylesheet = StyleSheet.create((theme, runtime) => ({
    container: {
        flex: 1,
        backgroundColor: theme.colors.surface,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.divider,
    },
    header: {
        height: 56,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingHorizontal: 16,
        gap: 8,
    },
    headerText: {
        flex: 1,
        minWidth: 0,
        justifyContent: 'center',
    },
    composeButton: {
        width: 32,
        height: 32,
        borderRadius: 16,
        alignItems: 'center',
        justifyContent: 'center',
    },
    accountButton: {
        flexDirection: 'row',
        alignItems: 'center',
        alignSelf: 'flex-start',
        height: 28,
        gap: 6,
        maxWidth: '100%',
    },
    accountName: {
        fontSize: 15,
        lineHeight: 20,
        letterSpacing: -0.15,
        color: theme.colors.text,
        flexShrink: 1,
        ...Typography.ui('extraBold'),
    },
    statusRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
        height: 16,
    },
    statusText: {
        fontSize: 11,
        lineHeight: 14,
        ...Typography.ui('medium'),
    },
    body: {
        flex: 1,
    },
    list: {
        flex: 1,
    },
}));

export const SidebarView = React.memo(() => {
    const styles = stylesheet;
    const { theme } = useUnistyles();
    const safeArea = useSafeAreaInsets();
    const { width, height } = useWindowDimensions();
    const landscape = width > height;
    const router = useRouter();
    const socketStatus = useSocketStatus();
    const profile = useProfile();
    const accountName = getDisplayName(profile) ?? t('sidebar.sessionsTitle');

    const connectionStatus = (() => {
        const { status } = socketStatus;
        switch (status) {
            case 'connected':
                return { color: theme.colors.status.connected, text: t('status.connected') };
            case 'connecting':
                return { color: theme.colors.status.connecting, text: t('status.connecting') };
            case 'disconnected':
                return { color: theme.colors.status.disconnected, text: t('status.disconnected') };
            case 'error':
                return { color: theme.colors.status.error, text: t('status.error') };
            case 'auth_error':
                return { color: theme.colors.status.error, text: t('status.auth_error') };
            default:
                return { color: theme.colors.status.default, text: '' };
        }
    })();

    return (
        <View style={[styles.container, {
            paddingTop: landscape ? 0 : safeArea.top,
            paddingLeft: safeArea.left,
            paddingRight: safeArea.right,
            paddingBottom: landscape ? 0 : safeArea.bottom,
        }]}>
            <View style={styles.header}>
                <View style={styles.headerText}>
                    <Pressable
                        onPress={() => router.push('/settings')}
                        style={({ pressed }) => [styles.accountButton, { opacity: pressed ? 0.6 : 1 }]}
                        accessibilityRole="button"
                        accessibilityLabel={t('tabs.settings')}
                    >
                        <Text style={styles.accountName} numberOfLines={1}>{accountName}</Text>
                        <Ionicons name="chevron-down" size={12} color={theme.colors.textSecondary} />
                    </Pressable>
                    {connectionStatus.text ? (
                        <View style={styles.statusRow}>
                            <ChannelIcons />
                            <Text style={[styles.statusText, { color: connectionStatus.color }]} numberOfLines={1}>
                                {connectionStatus.text}
                            </Text>
                        </View>
                    ) : null}
                </View>
                <Pressable
                    testID="sidebar-new-chat"
                    onPress={() => router.push('/new')}
                    style={({ pressed }) => [styles.composeButton, { opacity: pressed ? 0.6 : 1 }]}
                    accessibilityRole="button"
                    accessibilityLabel={t('newSession.title')}
                >
                    <Ionicons name="create-outline" size={18} color={theme.colors.text} />
                </Pressable>
            </View>

            <View style={styles.body}>
                <View style={styles.list}>
                    <MainView variant="sidebar" />
                </View>
            </View>

        </View>
    );
});
