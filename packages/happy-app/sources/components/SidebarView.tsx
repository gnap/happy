import { ChannelIcons } from '@/components/ChannelIcons';
import { useProfile } from '@/sync/storage';
import * as React from 'react';
import { Text, View, Pressable, Platform } from 'react-native';
import { Image } from 'expo-image';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useRouter } from 'expo-router';
import { Typography } from '@/constants/Typography';
import { MainView } from './MainView';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { t } from '@/text';
import { getDisplayName } from '@/sync/profile';
import { Gesture, GestureDetector } from 'react-native-gesture-handler';
import { useSidebar } from './SidebarContext';
import { Ionicons } from '@expo/vector-icons';

const stylesheet = StyleSheet.create((theme) => ({
    container: {
        flex: 1,
        backgroundColor: theme.dark ? '#1E1E1E' : '#F5F5F5',
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.divider,
    },
    /** macOS shell: the sidebar is the window ground with no card or edge. */
    macContainer: {
        backgroundColor: 'transparent',
        borderWidth: 0,
    },
    header: {
        height: 56,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingHorizontal: 16,
        gap: 8,
    },
    macHeader: {
        height: 40,
    },
    headerText: {
        flex: 1,
        minWidth: 0,
        justifyContent: 'center',
    },
    macNewChatRow: {
        height: 32,
        marginTop: 6,
        marginLeft: 6,
        marginRight: 8,
        paddingLeft: 6,
        paddingRight: 10,
        borderRadius: 6,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
    },
    macNewChatLabel: {
        fontSize: 13,
        lineHeight: 16,
        color: theme.colors.textSecondary,
        ...Typography.ui('medium'),
    },
    macFooter: {
        height: 40,
        flexDirection: 'row',
        alignItems: 'center',
        paddingLeft: 6,
        paddingRight: 6,
        gap: 8,
    },
    macFooterAccount: {
        flex: 1,
        minWidth: 0,
        height: 28,
        paddingHorizontal: 6,
        borderRadius: 6,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
    },
    macAccountIcon: {
        width: 20,
        height: 20,
        borderRadius: 10,
    },
    macAccountName: {
        fontSize: 13,
        lineHeight: 16,
        color: theme.colors.textSecondary,
        flexShrink: 1,
        ...Typography.ui('medium'),
    },
    hoverFill: {
        backgroundColor: theme.colors.surfaceRipple,
    },
    composeButton: {
        width: 32,
        height: 32,
        borderRadius: 16,
        alignItems: 'center',
        justifyContent: 'center',
    },
    resizeHandle: {
        position: 'absolute',
        top: 0,
        right: 0,
        bottom: 0,
        width: 32,
        zIndex: 20,
        alignItems: 'flex-end',
        justifyContent: 'center',
    },
    macResizeHandle: {
        top: 40,
        width: 10,
    },
    accountButton: {
        flexDirection: 'row',
        alignItems: 'center',
        alignSelf: 'flex-start',
        height: 28,
        gap: 6,
        maxWidth: '100%',
    },
    accountIcon: {
        width: 24,
        height: 24,
        borderRadius: 12,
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
    const router = useRouter();
    const profile = useProfile();
    const sidebar = useSidebar();
    const isMacShell = Platform.OS === 'macos';
    const accountName = getDisplayName(profile) ?? t('sidebar.sessionsTitle');
    const headerTint = theme.dark ? '#8E8E93' : '#666666';
    const [accountHovered, setAccountHovered] = React.useState(false);
    const [composeHovered, setComposeHovered] = React.useState(false);
    const [newChatHovered, setNewChatHovered] = React.useState(false);
    const widthRef = React.useRef(0);
    const dragStart = React.useRef(0);
    const webHandleRef = React.useRef<View>(null);
    const sidebarRef = React.useRef(sidebar);
    sidebarRef.current = sidebar;
    const resize = React.useMemo(() => Gesture.Pan()
        .runOnJS(true)
        .minDistance(2)
        .shouldCancelWhenOutside(false)
        .onStart(() => {
            dragStart.current = widthRef.current;
        })
        .onUpdate((event) => {
            if (!sidebar) return;
            sidebar.setWidth(Math.min(360, Math.max(250, Math.round(dragStart.current + event.translationX))));
        }), [sidebar]);
    /**
     * The desktop webview takes a pointer drag more reliably than RNW's
     * responder system. The window listeners keep the drag while the pointer
     * leaves the handle, which is what resizing a column needs.
     */
    React.useEffect(() => {
        if (Platform.OS !== 'web') return;
        const node = webHandleRef.current as unknown as HTMLElement | null;
        if (!node) return;
        let active = false;
        let startX = 0;
        let startWidth = 0;
        const move = (event: PointerEvent) => {
            if (!active) return;
            const width = Math.min(360, Math.max(250, Math.round(startWidth + event.clientX - startX)));
            sidebarRef.current?.setWidth(width);
        };
        const up = () => {
            if (!active) return;
            active = false;
            document.body.style.cursor = '';
            window.removeEventListener('pointermove', move);
            window.removeEventListener('pointerup', up);
        };
        const down = (event: PointerEvent) => {
            if (event.button !== 0) return;
            event.preventDefault();
            event.stopPropagation();
            active = true;
            startX = event.clientX;
            startWidth = widthRef.current;
            document.body.style.cursor = 'col-resize';
            window.addEventListener('pointermove', move);
            window.addEventListener('pointerup', up);
        };
        node.addEventListener('pointerdown', down);
        return () => {
            node.removeEventListener('pointerdown', down);
            up();
        };
    }, []);

    const headerAccountButton = (
        <Pressable
            onPress={() => router.push('/settings')}
            style={({ pressed }) => [styles.accountButton, { opacity: pressed ? 0.6 : 1 }]}
            accessibilityRole="button"
            accessibilityLabel={t('tabs.settings')}
        >
            <Image
                source={require('@/assets/images/icon-mac.png')}
                contentFit="cover"
                style={styles.accountIcon}
            />
            <Text style={[styles.accountName, { color: headerTint }]} numberOfLines={1}>{accountName}</Text>
            <Ionicons name="chevron-down" size={12} color={theme.colors.textSecondary} />
        </Pressable>
    );
    const headerComposeButton = (
        <Pressable
            testID="sidebar-new-chat"
            onPress={() => router.push('/new')}
            style={({ pressed }) => [styles.composeButton, { opacity: pressed ? 0.6 : 1 }]}
            accessibilityRole="button"
            accessibilityLabel={t('newSession.title')}
        >
            <Ionicons name="create-outline" size={18} color={headerTint} />
        </Pressable>
    );

    return (
        <View
            testID="sidebar"
            onLayout={(event) => { widthRef.current = event.nativeEvent.layout.width; }}
            style={[styles.container, isMacShell && styles.macContainer, {
                // Landscape is not "no safe area" on an iPad: its status bar and
                // home indicator are still there. On an iPhone in landscape both
                // are zero, so the same insets do the right thing on each.
                paddingTop: isMacShell ? 0 : safeArea.top,
                paddingLeft: safeArea.left,
                paddingRight: safeArea.right,
                paddingBottom: safeArea.bottom,
            }]}
        >
            {isMacShell ? (
                <View style={styles.macHeader} />
            ) : (
                <View style={styles.header}>
                    <View style={styles.headerText}>
                        {headerAccountButton}
                        <View style={styles.statusRow}>
                            <ChannelIcons />
                        </View>
                    </View>
                    {headerComposeButton}
                </View>
            )}

            <View style={styles.body}>
                {isMacShell ? (
                    <Pressable
                        testID="sidebar-new-chat"
                        onPress={() => router.push('/new')}
                        onHoverIn={() => setNewChatHovered(true)}
                        onHoverOut={() => setNewChatHovered(false)}
                        style={({ pressed }) => [
                            styles.macNewChatRow,
                            newChatHovered && styles.hoverFill,
                            { opacity: pressed ? 0.6 : 1 },
                        ]}
                        accessibilityRole="button"
                        accessibilityLabel={t('sidebar.newChat')}
                        {...(isMacShell ? { tooltip: t('sidebar.newChat') } : {})}
                    >
                        <Ionicons
                            name="add-outline"
                            size={16}
                            color={newChatHovered ? theme.colors.text : theme.colors.textSecondary}
                        />
                        <Text
                            numberOfLines={1}
                            style={[
                                styles.macNewChatLabel,
                                newChatHovered && { color: theme.colors.text },
                            ]}
                        >
                            {t('sidebar.newChat')}
                        </Text>
                    </Pressable>
                ) : null}
                <View style={styles.list}>
                    <MainView variant="sidebar" />
                </View>
            </View>

            {isMacShell ? (
                <View style={styles.macFooter}>
                    <Pressable
                        onPress={() => router.push('/settings')}
                        onHoverIn={() => setAccountHovered(true)}
                        onHoverOut={() => setAccountHovered(false)}
                        style={({ pressed }) => [
                            styles.macFooterAccount,
                            accountHovered && styles.hoverFill,
                            { opacity: pressed ? 0.6 : 1 },
                        ]}
                        accessibilityRole="button"
                        accessibilityLabel={t('tabs.settings')}
                        {...(isMacShell ? { tooltip: t('tabs.settings') } : {})}
                    >
                        <Image
                            source={require('@/assets/images/icon-mac.png')}
                            contentFit="cover"
                            style={styles.macAccountIcon}
                        />
                        <Text
                            numberOfLines={1}
                            style={[
                                styles.macAccountName,
                                accountHovered && { color: theme.colors.text },
                            ]}
                        >
                            {accountName}
                        </Text>
                        <Ionicons name="chevron-down" size={11} color={theme.colors.textSecondary} />
                    </Pressable>
                    <ChannelIcons />
                </View>
            ) : null}

            {Platform.OS === 'web' ? (
                <View
                    ref={webHandleRef}
                    testID="sidebar-resize"
                    style={[styles.resizeHandle, { cursor: 'col-resize' } as any]}
                />
            ) : (
                <GestureDetector gesture={resize}>
                    <View
                        testID="sidebar-resize"
                        style={[
                            styles.resizeHandle,
                            isMacShell && styles.macResizeHandle,
                        ]}
                    />
                </GestureDetector>
            )}
        </View>
    );
});
