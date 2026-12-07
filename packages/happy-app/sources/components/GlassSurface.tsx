import * as React from 'react';
import { StyleSheet, View } from 'react-native';
import { useUnistyles } from 'react-native-unistyles';
import type { GlassGroupProps, GlassSurfaceProps } from './GlassSurface.types';

/**
 * Fallback material for platforms without a native glass primitive. It is a
 * tonal surface, not a fake blur: Android has no general SDK blur view, and a
 * hand-built blur would cost more than the opaque surface it replaces.
 */
export const GlassSurface = React.memo(function GlassSurface(props: GlassSurfaceProps) {
    const { theme } = useUnistyles();
    const radius = props.radius ?? 0;

    return (
        <View
            testID={props.testID}
            pointerEvents={props.pointerEvents}
            style={[
                styles.base,
                styles.outlined,
                {
                    borderRadius: radius,
                    borderColor: theme.colors.glass.border,
                    backgroundColor: theme.colors.glass.fill,
                },
                props.style,
            ]}
        >
            {props.children}
        </View>
    );
});

export const GlassGroup = React.memo(function GlassGroup(props: GlassGroupProps) {
    return (
        <View testID={props.testID} style={props.style} pointerEvents={props.pointerEvents}>
            {props.children}
        </View>
    );
});

const styles = StyleSheet.create({
    base: {
        overflow: 'hidden',
    },
    outlined: {
        borderWidth: StyleSheet.hairlineWidth,
    },
});
