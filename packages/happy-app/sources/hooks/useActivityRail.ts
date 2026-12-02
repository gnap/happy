import { useWindowDimensions } from 'react-native';
import { useDeviceType, useHasSidebar, useIsLandscape } from '@/utils/responsive';
import { useSidebar } from '@/components/SidebarContext';

/**
 * Whether the session screen has room for the activity rail.
 *
 * A phone in landscape is wide (≈844pt) but has no width to give: a 260pt rail would take a
 * third of the conversation. A tablet or desktop window gets it only while the remaining
 * conversation column stays comfortable — and a navigation sidebar has already spent part of
 * the window's width, so the threshold moves up when one is present.
 */
export function useActivityRailVisible(): boolean {
    const isLandscape = useIsLandscape();
    const deviceType = useDeviceType();
    const supportsNavigationSidebar = useHasSidebar();
    const navigationSidebar = useSidebar();
    const navigationSidebarOpen = supportsNavigationSidebar && !(navigationSidebar?.isCollapsed ?? false);
    const { width } = useWindowDimensions();
    // The sidebar's own width is part of the window; once it is collapsed that width is the
    // conversation's, and the rail can appear at a lower threshold. This is what makes the top
    // header and the rail follow the navigation sidebar instead of using a single fixed cutoff.
    return isLandscape
        && deviceType !== 'phone'
        && width >= (navigationSidebarOpen ? 1180 : 900);
}
