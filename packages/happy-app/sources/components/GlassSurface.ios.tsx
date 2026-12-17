import * as React from 'react';
import { StyleSheet, View } from 'react-native';
import { BlurView } from 'expo-blur';
import { useUnistyles } from 'react-native-unistyles';
import { useReduceTransparency } from '@/hooks/useReduceTransparency';
import type { GlassGroupProps, GlassSurfaceProps } from './GlassSurface.types';

type GlassModule = typeof import('expo-glass-effect');

let glassModule: GlassModule | null | undefined;
let glassAvailable: boolean | undefined;

/**
 * Resolve the native module lazily. A binary built before `expo-glass-effect`
 * was added can still run the JS bundle; it falls back to the native blur.
 */
function getGlassModule(): GlassModule | null {
    if (glassModule === undefined) {
        try {
            glassModule = require('expo-glass-effect') as GlassModule;
        } catch {
            glassModule = null;
        }
    }
    return glassModule;
}

function liquidGlassAvailable(): boolean {
    if (glassAvailable !== undefined) {
        return glassAvailable;
    }
    const module = getGlassModule();
    if (!module) {
        glassAvailable = false;
        return glassAvailable;
    }
    try {
        glassAvailable = module.isGlassEffectAPIAvailable() && module.isLiquidGlassAvailable();
    } catch {
        glassAvailable = false;
    }
    return glassAvailable;
}

/**
 * The native material behind a floating control.
 *
 * iOS 26 uses `UIGlassEffect` through `expo-glass-effect`; older iOS uses the
 * native `UIVisualEffectView` material through `expo-blur`. Neither is a
 * layered gradient that imitates glass. When transparency is reduced, or the
 * native effect is unavailable, the tonal theme surface is the fallback.
 */
export const GlassSurface = React.memo(function GlassSurface(props: GlassSurfaceProps) {
    const { theme } = useUnistyles();
    const reduceTransparency = useReduceTransparency();
    const radius = props.radius ?? 0;
    const { style, children, pointerEvents, testID, isInteractive } = props;

    const module = getGlassModule();
    if (!reduceTransparency && module && liquidGlassAvailable()) {
        const GlassView = module.GlassView as React.ComponentType<any>;
        return (
            <GlassView
                testID={testID}
                style={[styles.base, { borderRadius: radius }, style]}
                glassEffectStyle="regular"
                colorScheme={theme.dark ? 'dark' : 'light'}
                isInteractive={isInteractive ?? false}
                pointerEvents={pointerEvents}
            >
                {children}
            </GlassView>
        );
    }

    if (!reduceTransparency) {
        return (
            <View
                testID={testID}
                pointerEvents={pointerEvents}
                style={[
                    styles.base,
                    styles.outlined,
                    {
                        borderRadius: radius,
                        borderColor: theme.colors.glass.border,
                    },
                    style,
                ]}
            >
                <BlurView
                    tint={theme.dark ? 'systemThinMaterialDark' : 'systemThinMaterialLight'}
                    intensity={100}
                    style={StyleSheet.absoluteFill}
                    pointerEvents="none"
                />
                <View
                    pointerEvents="none"
                    style={[StyleSheet.absoluteFill, { backgroundColor: theme.colors.glass.fill }]}
                />
                {children}
            </View>
        );
    }

    return (
        <View
            testID={testID}
            pointerEvents={pointerEvents}
            style={[
                styles.base,
                styles.outlined,
                {
                    borderRadius: radius,
                    borderColor: theme.colors.glass.border,
                    backgroundColor: theme.colors.glass.fill,
                },
                style,
            ]}
        >
            {children}
        </View>
    );
});

/**
 * Group nearby glass controls. On iOS 26 the native container batches them
 * (and merges them according to `spacing`); elsewhere it is a plain layout
 * view holding each control's own fallback material.
 */
export const GlassGroup = React.memo(function GlassGroup(props: GlassGroupProps) {
    const reduceTransparency = useReduceTransparency();
    const module = getGlassModule();

    if (!reduceTransparency && module && liquidGlassAvailable()) {
        const GlassContainer = module.GlassContainer as React.ComponentType<any>;
        return (
            <GlassContainer
                testID={props.testID}
                spacing={props.spacing ?? 0}
                style={props.style}
                pointerEvents={props.pointerEvents}
            >
                {props.children}
            </GlassContainer>
        );
    }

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
