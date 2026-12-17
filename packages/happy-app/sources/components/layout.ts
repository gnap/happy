import { Dimensions, Platform } from 'react-native';
import { getDeviceType } from '@/utils/responsive';
import { isRunningOnMac } from '@/utils/platform';

/**
 * The width every page reads at.
 *
 * Desktop's main lane is an 880px column, centred in whatever the sidebars leave. A web window
 * and the Tauri shell draw that same desktop surface, so they take the same measure; an iPad
 * keeps the native iOS client's 800px column. Phones use their own screen width.
 */
const CONTENT_MEASURE = 880;
const HEADER_MEASURE = 1120;
const TABLET_MEASURE = 800;

// Calculate max width based on device type
function getMaxWidth(): number {
    const deviceType = getDeviceType();

    // For phones, use the max dimension (width or height)
    if (deviceType === 'phone' && Platform.OS !== 'web') {
        const { width, height } = Dimensions.get('window');
        return Math.max(width, height);
    }

    if (isRunningOnMac() || Platform.OS === 'web') {
        return HEADER_MEASURE;
    }

    // Tablets keep the native iOS content column.
    return TABLET_MEASURE;
}

// Calculate max width based on device type
function getMaxLayoutWidth(): number {
    const deviceType = getDeviceType();

    // For phones, use the max dimension (width or height)
    if (deviceType === 'phone' && Platform.OS !== 'web') {
        const { width, height } = Dimensions.get('window');
        return Math.max(width, height);
    }

    if (isRunningOnMac() || Platform.OS === 'web') {
        return CONTENT_MEASURE;
    }

    // Tablets keep the native iOS content column.
    return TABLET_MEASURE;
}

export const layout = {
    maxWidth: getMaxLayoutWidth(),
    headerMaxWidth: getMaxWidth(),
    /**
     * The tabbed inspector's default width in the wide, landscape layout.
     *
     * Desktop's shell opens its panels at 288 and its sidebar at the same width; the inspector
     * holds the activity list, the session summary, files and a diff, so the narrow 240 rail no
     * longer fits the tab strip and the file rows it now carries.
     */
    activityRailWidth: 288,
}