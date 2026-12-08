import { useAuth } from '@/auth/AuthContext';
import * as React from 'react';
import { Drawer } from 'expo-router/drawer';
import { useHasSidebar } from '@/utils/responsive';
import { SidebarView } from './SidebarView';
import { Slot } from 'expo-router';
import { Platform, View, useWindowDimensions } from 'react-native';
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
    const isCollapsed = sidebar?.isCollapsed ?? false;
    const sidebarWidth = sidebar?.width ?? DESKTOP_SIDEBAR_WIDTH;

    if (!auth.isAuthenticated) {
        return <Slot />;
    }

    return (
        <View style={{ flex: 1, flexDirection: 'row' }}>
            {!isCollapsed && (
                <View style={{ width: sidebarWidth }}>
                    <SidebarView />
                </View>
            )}
            <View style={{ flex: 1 }}>
                <Slot />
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
    if (Platform.OS === 'web') {
        return <DesktopLayout />;
    }
    return <DrawerLayout />;
});
