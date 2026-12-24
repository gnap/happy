import * as React from 'react';
import { View, type ViewStyle } from 'react-native';

export type PanelIconKind = 'sidebar-collapse' | 'sidebar-expand' | 'panel-collapse' | 'panel-expand';

interface PanelIconProps {
    kind: PanelIconKind;
    size?: number;
    color: string;
}

/**
 * Happy desktop's drawn panel affordance: a 14×12 ink box on a 16px grid with a 1px stroke and
 * round joins. The sidebar glyphs live on the left; the panel glyphs mirror the same shape for a
 * right-hand pane.
 *
 * Drawn from four Views rather than an SVG so it renders identically through the macOS Fabric
 * host without depending on the SVG module.
 */
export const PanelIcon = React.memo(({ kind, size = 16, color }: PanelIconProps) => {
    const mirrored = kind === 'panel-collapse' || kind === 'panel-expand';
    const collapsed = kind === 'sidebar-expand' || kind === 'panel-expand';
    const scale = size / 16;
    const stroke = Math.max(1, scale);
    const frame: ViewStyle = {
        position: 'absolute',
        left: 1 * scale,
        top: 2 * scale,
        width: 14 * scale,
        height: 12 * scale,
        borderWidth: stroke,
        borderColor: color,
        borderRadius: 2 * scale,
    };
    const divider: ViewStyle = {
        position: 'absolute',
        left: (collapsed ? 3 : 5) * scale,
        top: (collapsed ? 4 : 2) * scale,
        bottom: (collapsed ? 4 : 2) * scale,
        width: stroke,
        borderRadius: stroke / 2,
        backgroundColor: color,
    };
    return (
        <View
            pointerEvents="none"
            style={{
                width: size,
                height: size,
                transform: mirrored ? [{ scaleX: -1 }] : undefined,
            }}
        >
            <View style={frame} />
            <View style={divider} />
        </View>
    );
});
