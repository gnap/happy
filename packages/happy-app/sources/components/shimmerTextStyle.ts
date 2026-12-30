import type { TextStyle, ViewStyle } from 'react-native';

const LAYOUT_KEYS = [
    'flex', 'flexGrow', 'flexShrink', 'flexBasis', 'alignSelf',
    'width', 'minWidth', 'maxWidth', 'height', 'minHeight', 'maxHeight',
    'margin', 'marginHorizontal', 'marginVertical', 'marginTop', 'marginBottom', 'marginLeft', 'marginRight',
] as const;

/**
 * Split a flattened shimmer text style into wrapper layout and text style.
 *
 * `StyleSheet.flatten` merges the private `unistyles_*` metadata objects that
 * React Native Unistyles attaches to every style. Passing a flattened object
 * with multiple of those keys to a Unistyles component triggers its
 * multiple-styles warning on every render and can leave theme subscriptions
 * ambiguous. The resolved style values are already present in the flattened
 * object and ShimmerText subscribes to the theme via `useUnistyles`, so drop
 * only the metadata before splitting.
 */
export function splitShimmerTextStyle(
    flattened: TextStyle | ViewStyle | null | undefined,
): { layout: ViewStyle; text: TextStyle } {
    const text: Record<string, unknown> = {};
    const layout: Record<string, unknown> = {};
    for (const [key, value] of Object.entries(flattened ?? {})) {
        if (key.startsWith('unistyles_') || key === 'uni__dependencies') {
            continue;
        }
        if ((LAYOUT_KEYS as readonly string[]).includes(key)) {
            layout[key] = value;
        } else {
            text[key] = value;
        }
    }
    return { layout: layout as ViewStyle, text: text as TextStyle };
}
