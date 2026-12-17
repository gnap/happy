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
        // is its right column. A 874-point iPhone with a 288-point navigation
        // sidebar leaves 298 for the chat when the rail is also 288, which is
        // not a readable column — the rail stays in the header's drawer there.
        return supportsNavigationSidebar && width >= 1000;
    }
    // On a tablet the navigation sidebar is permanent, so the rail needs the
    // chat's column plus both panels: 1050 leaves about 470 for the chat at the
    // 1050–1100 widths common to 10.2- and 10.9-inch iPads in landscape.
    return width >= (navigationSidebarOpen ? 1050 : 860);
}
