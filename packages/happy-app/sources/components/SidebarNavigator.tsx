import { useAuth } from '@/auth/AuthContext';
import * as React from 'react';
import { Drawer } from 'expo-router/drawer';
import { useHasSidebar } from '@/utils/responsive';
import { SidebarView } from './SidebarView';
import { Slot } from 'expo-router';
import { Platform, View, useWindowDimensions } from 'react-native';
import { useWindowChrome } from '@/utils/windowChrome';
import { useUnistyles } from 'react-native-unistyles';
import { useSidebar } from './SidebarContext';

// Shared constant — also imported by ChatHeaderView for the Tauri resize delta.
/**
 * Desktop's navigation column opens at 288, the same measure as the inspector on the opposite
 * edge. The two panels mirror each other; 280 left the pair visibly off by eight pixels.
 */
export const DESKTOP_SIDEBAR_WIDTH = 288;

// ─── Desktop layout (web / Tauri) ────────────────────────────────────────────
//
// Standard side-by-side layout: [sidebar | content].
// On Wayland, window position cannot be controlled by the app, so we don't
// attempt to resize or reposition the window. The sidebar simply shows/hides
// and the content area takes the remaining space — the same behaviour as most
// desktop apps (VS Code, Slack, etc.).
//
const DesktopLayout = React.memo(() => {
    const auth = useAuth();
    const sidebar = useSidebar();
    const { theme } = useUnistyles();
    const { width } = useWindowDimensions();
    const windowChrome = useWindowChrome();
    const isCollapsed = sidebar?.isCollapsed ?? false;
    const sidebarWidth = sidebar?.width ?? DESKTOP_SIDEBAR_WIDTH;
    const macTitlebarInset = Platform.OS === 'macos' ? windowChrome.titlebarHeight : 0;
    // The desktop shell needs room for a rail plus a workable conversation.
    // Narrow browser windows keep the previous flat split.
    const shell = width >= 1000;

    if (!auth.isAuthenticated) {
        return <Slot />;
    }

    if (!shell) {
        return (
            <View style={{ flex: 1, flexDirection: 'row' }}>
                {!isCollapsed && (
                    <View style={{ width: sidebarWidth }}>
                        <SidebarView />
                    </View>
                )}
                <View style={{ flex: 1, paddingTop: macTitlebarInset }}>
                    <Slot />
                </View>
            </View>
        );
    }

    return (
        <View style={{ flex: 1, flexDirection: 'row', backgroundColor: theme.colors.surfaceHighest }}>
            {!isCollapsed && (
                <View style={{ width: sidebarWidth }}>
                    <SidebarView />
                </View>
            )}
            {/*
             * The official desktop's 56pt left rail is a list of Happy Agent
             * connections. We don't have that connection model yet, so the
             * sidebar starts at the window edge instead of inventing a rail of
             * app destinations. The workspace keeps the card inset and radius.
             *
             * On macOS the hidden titlebar floats over the top of the window; reserve its height
             * above the card so the traffic lights never sit on the content.
             */}
            <View style={{ flex: 1, paddingTop: macTitlebarInset + 8, paddingRight: 8, paddingBottom: 8, paddingLeft: 0 }}>
                <View testID="desktop-content-card" style={{
                    flex: 1,
                    borderRadius: 10,
                    overflow: 'hidden',
                    backgroundColor: theme.colors.surface,
                }}>
                    <Slot />
                </View>
            </View>
        </View>
    );
});

// ─── Tablet / phone layout (iOS / Android) ───────────────────────────────────
//
// Uses expo-router's Drawer in permanent mode for tablet, hidden for phone.
// Toggling the sidebar reflows the content, which is fine on touch devices.
//
const DrawerLayout = React.memo(() => {
    const auth = useAuth();
    const hasSidebar = useHasSidebar();
    const sidebar = useSidebar();
    const isCollapsed = sidebar?.isCollapsed ?? false;
    const sidebarWidth = sidebar?.width ?? DESKTOP_SIDEBAR_WIDTH;
    const showPermanentDrawer = auth.isAuthenticated && hasSidebar && !isCollapsed;
    const { width: windowWidth } = useWindowDimensions();

    const drawerWidth = React.useMemo(() => {
        if (!showPermanentDrawer) return 280;
        if (sidebar?.width != null) return sidebar.width;
        // Cap at the desktop column's 288: on an iPad in landscape 30% was
        // 358pt, which took the width out of the conversation. The navigation
        // column mirrors the inspector now, as it does on a desktop window.
        return Math.min(Math.max(Math.floor(windowWidth * 0.3), 250), DESKTOP_SIDEBAR_WIDTH);
    }, [windowWidth, showPermanentDrawer, sidebar?.width]);

    const drawerNavigationOptions = React.useMemo(() => {
        if (!showPermanentDrawer) {
            return {
                lazy: false,
                headerShown: false,
                drawerType: 'front' as const,
                swipeEnabled: false,
                drawerStyle: { width: 0, display: 'none' as const },
            };
        }
        return {
            lazy: false,
            headerShown: false,
            drawerType: 'permanent' as const,
            drawerStyle: { backgroundColor: 'white', borderRightWidth: 0, width: drawerWidth },
            swipeEnabled: false,
            drawerActiveTintColor: 'transparent',
            drawerInactiveTintColor: 'transparent',
            drawerItemStyle: { display: 'none' as const },
            drawerLabelStyle: { display: 'none' as const },
        };
    }, [showPermanentDrawer, drawerWidth]);

    const drawerContent = React.useCallback(() => <SidebarView />, []);

    return (
        <Drawer
            screenOptions={drawerNavigationOptions}
            drawerContent={showPermanentDrawer ? drawerContent : undefined}
        />
    );
});

// ─── Root export ─────────────────────────────────────────────────────────────

export const SidebarNavigator = React.memo(() => {
    if (Platform.OS === 'web' || Platform.OS === 'macos') {
        return <DesktopLayout />;
    }
    return <DrawerLayout />;
});
