import * as React from 'react';
import { Platform, StyleSheet, View } from 'react-native';
import { Slot, usePathname, useRouter } from 'expo-router';
import { Ionicons } from '@expo/vector-icons';
import { useUnistyles } from 'react-native-unistyles';
import { useAuth } from '@/auth/AuthContext';
import { macCollapsedRevealWidth, macTitlebarLeadingInset, useWindowChrome } from '@/utils/windowChrome';
import { t } from '@/text';
import { SidebarView } from './SidebarView';
import { useSidebar } from './SidebarContext';
import { TitlebarProvider, useTitlebarHost } from './TitlebarContext';
import { TitlebarIconButton } from './TitlebarIconButton';
import { PanelIcon } from './PanelIcon';

const DESKTOP_SIDEBAR_WIDTH = 288;
/** Happy desktop's integrated title/navigation band; sidebar header and titlebar controls use it. */
const MAC_BAND_HEIGHT = 40;

/**
 * macOS desktop shell matched to Happy desktop's chrome:
 * - a 40pt integrated band with the sidebar toggle fixed at the traffic-light safe inset;
 * - a flat sidebar on the shell ground and a white 10pt-radius workspace card inset 8pt;
 * - checkout tabs and session actions living in the workspace card's own 40pt tab bar;
 * - the collapsed reveal controls in the top-left corner beside the toggle.
 */
export const MacDesktopLayout = React.memo(() => {
    const auth = useAuth();
    const sidebar = useSidebar();
    const router = useRouter();
    const pathname = usePathname();
    const { theme } = useUnistyles();
    const windowChrome = useWindowChrome();
    const titlebar = useTitlebarHost(Platform.OS === 'macos');
    const isCollapsed = sidebar?.isCollapsed ?? false;
    const sidebarWidth = sidebar?.width ?? DESKTOP_SIDEBAR_WIDTH;

    if (!auth.isAuthenticated) {
        return <Slot />;
    }

    const shellGround = theme.dark ? '#161616' : '#F1F1F2';
    const cardRim = theme.dark ? 'rgba(255, 255, 255, 0.07)' : 'rgba(0, 0, 0, 0.08)';
    const leadingInset = macTitlebarLeadingInset(windowChrome);
    const revealWidth = macCollapsedRevealWidth(windowChrome);
    // The workspace card starts 8pt from the window edge when the sidebar is folded; its tab bar
    // keeps the reveal controls clear and leaves an 8pt gap before the first tab.
    const collapsedTabsInset = revealWidth - 8 + 8;
    // SessionView owns its conversation + right-inspector cards so they stand apart on the shell
    // ground like Happy desktop's task layout; every other route gets the single workspace card.
    const isSessionScreen = /^\/session\/[^/]+$/.test(pathname) && pathname !== '/session/recent';

    const controls = (
        <View
            pointerEvents="box-none"
            style={[
                styles.revealControls,
                { paddingLeft: leadingInset },
            ]}
        >
            <View pointerEvents="box-none" style={styles.revealButtons}>
                <TitlebarIconButton
                    testID="titlebar-sidebar-toggle"
                    accessibilityLabel={t('sidebar.toggle')}
                    onPress={() => sidebar?.toggleSidebar()}
                    icon={(
                        <PanelIcon
                            kind={isCollapsed ? 'sidebar-expand' : 'sidebar-collapse'}
                            size={16}
                            color={theme.colors.header.tint}
                        />
                    )}
                />
                {isCollapsed ? (
                    <TitlebarIconButton
                        testID="titlebar-new-chat"
                        accessibilityLabel={t('sidebar.newChat')}
                        onPress={() => router.push('/new')}
                        icon={(
                            <Ionicons
                                name="create-outline"
                                size={16}
                                color={theme.colors.header.tint}
                                style={{ transform: [{ translateX: 0.5 }, { translateY: -1 }] }}
                            />
                        )}
                    />
                ) : null}
            </View>
        </View>
    );

    return (
        <TitlebarProvider value={titlebar.value}>
            <View style={[styles.shell, { backgroundColor: shellGround }]}>
                {!isCollapsed && (
                    <View style={{ width: sidebarWidth }}>
                        <SidebarView />
                    </View>
                )}
                <View
                    style={[
                        styles.workspace,
                        {
                            paddingLeft: isCollapsed ? 8 : 0,
                        },
                    ]}
                >
                    {isSessionScreen ? (
                        <Slot />
                    ) : (
                        <View
                            testID="desktop-content-card"
                            style={[
                                styles.card,
                                {
                                    backgroundColor: theme.colors.surface,
                                    borderColor: cardRim,
                                },
                            ]}
                        >
                            {titlebar.tabs ? (
                                <View
                                    style={[
                                        styles.tabBar,
                                        {
                                            borderBottomColor: theme.colors.divider,
                                            paddingLeft: isCollapsed ? collapsedTabsInset : 0,
                                        },
                                    ]}
                                >
                                    <View style={styles.tabStrip}>
                                        {titlebar.tabs}
                                    </View>
                                    {titlebar.actions ? (
                                        <View style={styles.tabBarActions}>
                                            {titlebar.actions}
                                        </View>
                                    ) : null}
                                </View>
                            ) : null}
                            <Slot />
                        </View>
                    )}
                </View>
                {controls}
            </View>
        </TitlebarProvider>
    );
});

const styles = StyleSheet.create({
    shell: {
        flex: 1,
        flexDirection: 'row',
    },
    workspace: {
        flex: 1,
        paddingTop: 8,
        paddingRight: 8,
        paddingBottom: 8,
    },
    card: {
        flex: 1,
        borderRadius: 10,
        borderWidth: StyleSheet.hairlineWidth,
        overflow: 'hidden',
    },
    tabBar: {
        height: MAC_BAND_HEIGHT,
        flexDirection: 'row',
        alignItems: 'stretch',
        borderBottomWidth: StyleSheet.hairlineWidth,
    },
    tabStrip: {
        flex: 1,
        minWidth: 0,
    },
    tabBarActions: {
        alignItems: 'center',
        justifyContent: 'center',
        paddingRight: 8,
    },
    revealControls: {
        position: 'absolute',
        top: 0,
        left: 0,
        height: MAC_BAND_HEIGHT,
        zIndex: 300,
        flexDirection: 'row',
        alignItems: 'center',
    },
    revealButtons: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 4,
    },
});
