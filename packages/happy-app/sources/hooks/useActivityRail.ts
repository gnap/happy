import { useWindowDimensions } from 'react-native';
import { useDeviceType, useHasSidebar, useIsLandscape } from '@/utils/responsive';
import { useSidebar } from '@/components/SidebarContext';

/**
 * Whether the session screen has room for the activity rail.
 *
 * A phone in portrait has no width to give. On its side, once the desktop
 * split has put the session sidebar out, the activity column is what Desktop
 * draws beside the conversation: both stay while the chat keeps a workable
 * column. A tablet or desktop window gets it at a higher threshold, since its
 * navigation sidebar is permanent even in portrait.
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
    if (!isLandscape) return false;
    if (deviceType === 'phone') {
        // The phone's landscape split is already the desktop shape; the rail
        // is its right column. Below this the three columns stop being usable.
        return supportsNavigationSidebar && width >= 820;
    }
    return width >= (navigationSidebarOpen ? 1180 : 900);
}
