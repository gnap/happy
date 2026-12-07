import * as React from 'react';
import { StyleSheet, View } from 'react-native';
import { BlurView } from 'expo-blur';
import { useUnistyles } from 'react-native-unistyles';
import { useReduceTransparency } from '@/hooks/useReduceTransparency';
import type { GlassGroupProps, GlassSurfaceProps } from './GlassSurface.types';

function isTauri(): boolean {
    return typeof window !== 'undefined'
        && Boolean((window as unknown as { __TAURI_INTERNALS__?: unknown }).__TAURI_INTERNALS__);
}

function isChromium(): boolean {
    return typeof navigator !== 'undefined' && /Chrome|Chromium/i.test(navigator.userAgent);
}

/**
 * Web glass is the browser's own `backdrop-filter`, not a layered blur.
 *
 * Tauri on macOS runs in WebKit, which re-samples a moving backdrop every
 * frame; the chat scrolls under the chrome, so that path uses the tonal
 * surface instead. Chromium (the web app and a Chromium-based Tauri webview)
 * can composite the blur cheaply enough for the small fixed controls.
 */
export const GlassSurface = React.memo(function GlassSurface(props: GlassSurfaceProps) {
    const { theme } = useUnistyles();
    const reduceTransparency = useReduceTransparency();
    const radius = props.radius ?? 0;
    const { style, children, pointerEvents, testID } = props;
    const useBlur = !reduceTransparency && !isTauri() && isChromium();
    const border = { borderColor: theme.colors.glass.border };

    if (useBlur) {
        return (
            <BlurView
                testID={testID}
                pointerEvents={pointerEvents}
                tint={theme.dark ? 'systemThinMaterialDark' : 'systemThinMaterialLight'}
                intensity={100}
                style={[
                    styles.base,
                    styles.outlined,
                    { borderRadius: radius },
                    border,
                    style,
                ]}
            >
                <View
                    pointerEvents="none"
                    style={[StyleSheet.absoluteFill, { backgroundColor: theme.colors.glass.fill }]}
                />
                {children}
            </BlurView>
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
                    backgroundColor: theme.colors.glass.fill,
                },
                border,
                style,
            ]}
        >
            {children}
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
