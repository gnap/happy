import * as React from 'react';
import {
    Animated as RNAnimated,
    Easing as RNEasing,
    Platform,
    StyleSheet,
    Text,
    View,
    type StyleProp,
    type TextStyle,
    type ViewStyle,
} from 'react-native';
import { useUnistyles } from 'react-native-unistyles';
import MaskedView from '@react-native-masked-view/masked-view';
import { LinearGradient } from 'expo-linear-gradient';
import Animated, {
    Easing,
    interpolate,
    useAnimatedStyle,
    useSharedValue,
    withRepeat,
    withTiming,
    type AnimatedStyle,
    type SharedValue,
} from 'react-native-reanimated';

export type ShimmerTextProps = {
    children: React.ReactNode;
    style?: StyleProp<TextStyle>;
    numberOfLines?: number;
    testID?: string;
    /** One sweep, in milliseconds. */
    durationMs?: number;
    /** The pale band that crosses the letters; defaults to the surface mixed with 15% ink. */
    highlightColor?: string;
};

const LAYOUT_KEYS = [
    'flex', 'flexGrow', 'flexShrink', 'flexBasis', 'alignSelf',
    'width', 'minWidth', 'maxWidth', 'height', 'minHeight', 'maxHeight',
    'margin', 'marginHorizontal', 'marginVertical', 'marginTop', 'marginBottom', 'marginLeft', 'marginRight',
] as const;

function splitStyle(style: StyleProp<TextStyle>): { layout: ViewStyle; text: TextStyle } {
    const flat = (StyleSheet.flatten(style) ?? {}) as TextStyle & ViewStyle;
    const layout: Record<string, unknown> = {};
    const text: Record<string, unknown> = { ...flat };
    for (const key of LAYOUT_KEYS) {
        if (key in text) {
            layout[key] = text[key];
            delete text[key];
        }
    }
    return { layout: layout as ViewStyle, text: text as TextStyle };
}

function parseColor(value: string): [number, number, number] | null {
    const hex = value.trim().match(/^#([0-9a-f]{3}|[0-9a-f]{6})$/i);
    if (hex) {
        const digits = hex[1].length === 3
            ? hex[1].split('').map((digit) => digit + digit).join('')
            : hex[1];
        return [0, 2, 4].map((offset) => parseInt(digits.slice(offset, offset + 2), 16)) as [number, number, number];
    }
    const rgb = value.match(/^rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/);
    if (rgb) {
        return [Number(rgb[1]), Number(rgb[2]), Number(rgb[3])];
    }
    return null;
}

/** Mix two colours; `t = 0` is the base ink and `t = 1` is the highlight. */
function mixColor(base: string, highlight: string, t: number): string {
    const a = parseColor(base);
    const b = parseColor(highlight);
    if (!a || !b) return highlight;
    const mix = (index: number) => Math.round(a[index] + (b[index] - a[index]) * t);
    return `rgb(${mix(0)}, ${mix(1)}, ${mix(2)})`;
}

/** The desktop sheen's highlight: mostly the ground, tinted a little with the text ink. */
function sheenHighlight(ink: string, ground: string): string {
    return mixColor(ground, ink, 0.15);
}

function WebShimmerText({ children, style, numberOfLines, testID, durationMs, highlightColor }: ShimmerTextProps) {
    const { theme } = useUnistyles();
    const ref = React.useRef<Text>(null);
    const flat = (StyleSheet.flatten(style) ?? {}) as TextStyle;
    const ink = (flat.color as string | undefined) ?? theme.colors.text;
    const ground = theme.colors.surface;
    const highlight = highlightColor ?? sheenHighlight(ink, ground);
    const duration = durationMs ?? 1600;

    React.useEffect(() => {
        const node = ref.current as unknown as { animate?: (frames: unknown[], options: unknown) => Animation } | null;
        if (!node || typeof node.animate !== 'function') return;
        const animation = node.animate(
            [
                { backgroundPosition: '0% 0' },
                { backgroundPosition: '100% 0' },
            ],
            { duration, iterations: Infinity, easing: 'linear' },
        );
        return () => animation.cancel();
    }, [duration]);

    const gradientStyle = {
        color: 'transparent',
        backgroundImage: `linear-gradient(90deg, ${ink} 0%, ${ink} 40%, ${highlight} 50%, ${ink} 60%, ${ink} 100%)`,
        backgroundSize: '300% 100%',
        backgroundRepeat: 'no-repeat',
        backgroundPosition: '0% 0',
        backgroundClip: 'text',
        WebkitBackgroundClip: 'text',
        WebkitTextFillColor: 'transparent',
        // RN Web passes unknown / vendor-prefixed CSS through to the DOM node.
    } as unknown as TextStyle;

    return (
        <Text
            ref={ref}
            testID={testID}
            numberOfLines={numberOfLines}
            style={[style, gradientStyle]}
        >
            {children}
        </Text>
    );
}

const MAC_SLICES = [
    { fraction: 1, mix: 0.22 },
    { fraction: 0.62, mix: 0.5 },
    { fraction: 0.28, mix: 1 },
] as const;

/**
 * macOS shimmer: native-driven clipped copies of the glyphs paint a travelling sheen.
 *
 * Driving a Reanimated transform here ran a Fabric ShadowTree commit every frame (the whole
 * row/tree was diffed just to move one overlay), which showed up as constant CPU even when only a
 * sidebar title was shimmering. The sheen still has to be glyph-shaped — a translucent band across
 * the whole row is not the effect — so each slice is a native-animated clip window over a copy of
 * the text, and the copy counter-translates so it stays registered with the stationary glyphs.
 * Both transforms run on the native driver; no frame reaches JS or Fabric.
 */
function MacShimmerText({ children, style, numberOfLines, testID, durationMs, highlightColor }: ShimmerTextProps) {
    const { theme } = useUnistyles();
    const { layout, text } = React.useMemo(() => splitStyle(style), [style]);
    const [width, setWidth] = React.useState(0);
    const progress = React.useRef(new RNAnimated.Value(0)).current;
    const duration = durationMs ?? 1600;
    const ink = (text.color as string | undefined) ?? theme.colors.text;
    const highlight = highlightColor ?? sheenHighlight(ink, theme.colors.surface);

    React.useEffect(() => {
        if (width <= 0) {
            return;
        }
        progress.setValue(0);
        const animation = RNAnimated.loop(
            RNAnimated.timing(progress, {
                toValue: 1,
                duration,
                easing: RNEasing.linear,
                useNativeDriver: true,
            }),
        );
        animation.start();
        return () => animation.stop();
    }, [duration, width, progress]);

    const slices = React.useMemo(() => {
        if (width <= 0) {
            return [];
        }
        const bandWidth = Math.max(Math.round(width * 0.6), 36);
        return MAC_SLICES.map((slice) => {
            const sliceWidth = Math.max(1, Math.round(bandWidth * slice.fraction));
            const offset = Math.round((bandWidth - sliceWidth) / 2);
            return {
                fraction: slice.fraction,
                sliceWidth,
                color: mixColor(ink, highlight, slice.mix),
                windowTranslateX: progress.interpolate({
                    inputRange: [0, 1],
                    outputRange: [-bandWidth + offset, width + bandWidth + offset],
                }),
                textTranslateX: progress.interpolate({
                    inputRange: [0, 1],
                    outputRange: [bandWidth - offset, -(width + bandWidth + offset)],
                }),
            };
        });
    }, [width, progress, ink, highlight]);

    return (
        <View
            style={[layout, styles.wrapper]}
            onLayout={(event) => {
                const nextWidth = Math.round(event.nativeEvent.layout.width);
                if (nextWidth !== width) setWidth(nextWidth);
            }}
        >
            <Text testID={testID} style={text} numberOfLines={numberOfLines}>
                {children}
            </Text>
            {slices.length > 0 ? (
                <View pointerEvents="none" style={[styles.absoluteFill, styles.macClip]}>
                    {slices.map((slice) => (
                        <RNAnimated.View
                            key={slice.fraction}
                            style={[
                                styles.macSliceWindow,
                                { width: slice.sliceWidth, transform: [{ translateX: slice.windowTranslateX }] },
                            ]}
                        >
                            <RNAnimated.View style={{ width, transform: [{ translateX: slice.textTranslateX }] }}>
                                <Text
                                    style={[text, { color: slice.color, width }]}
                                    numberOfLines={numberOfLines}
                                >
                                    {children}
                                </Text>
                            </RNAnimated.View>
                        </RNAnimated.View>
                    ))}
                </View>
            ) : null}
        </View>
    );
}

function ReanimatedShimmerText({ children, style, numberOfLines, testID, durationMs, highlightColor }: ShimmerTextProps) {
    const { theme } = useUnistyles();
    const { layout, text } = React.useMemo(() => splitStyle(style), [style]);
    const [width, setWidth] = React.useState(0);
    const progress = useSharedValue(0);
    const duration = durationMs ?? 1600;
    const ink = (text.color as string | undefined) ?? theme.colors.text;
    const highlight = highlightColor ?? sheenHighlight(ink, theme.colors.surface);
    const bandWidth = Math.max(Math.round(width * 0.6), 36);

    React.useEffect(() => {
        progress.value = 0;
        progress.value = withRepeat(
            withTiming(1, { duration, easing: Easing.linear }),
            -1,
            false,
        );
    }, [duration, width, progress]);

    const bandStyle = useAnimatedStyle(() => ({
        transform: [{
            translateX: interpolate(progress.value, [0, 1], [-bandWidth, width + bandWidth]),
        }],
    }), [bandWidth, width]);

    return (
        <View
            style={[layout, styles.wrapper]}
            onLayout={(event) => {
                const nextWidth = Math.round(event.nativeEvent.layout.width);
                if (nextWidth !== width) setWidth(nextWidth);
            }}
        >
            <Text testID={testID} style={text} numberOfLines={numberOfLines}>
                {children}
            </Text>
            {width > 0 ? (
                <MaskedView
                    pointerEvents="none"
                    style={styles.absoluteFill}
                    maskElement={
                        <View style={styles.mask}>
                            <Text style={text} numberOfLines={numberOfLines}>
                                {children}
                            </Text>
                        </View>
                    }
                >
                    <Animated.View style={[styles.band, { width: bandWidth }, bandStyle]}>
                        <LinearGradient
                            colors={['transparent', highlight, 'transparent']}
                            start={{ x: 0, y: 0 }}
                            end={{ x: 1, y: 0 }}
                            style={styles.absoluteFill}
                        />
                    </Animated.View>
                </MaskedView>
            ) : null}
        </View>
    );
}

function NativeShimmerText(props: ShimmerTextProps) {
    if (Platform.OS === 'macos') {
        return <MacShimmerText {...props} />;
    }
    return <ReanimatedShimmerText {...props} />;
}

/**
 * A sheen sweeping through a line of text while work runs.
 *
 * Mirrors desktop's C-254 ShimmerText and the new iOS sidebar: the letters stay exactly where
 * they are and keep their colour; only a pale band passes through them. Web/Tauri uses a CSS
 * gradient clip animated with the Web Animations API; native masks an animated band with the
 * same glyphs.
 */
export const ShimmerText = React.memo(function ShimmerText(props: ShimmerTextProps) {
    if (Platform.OS === 'web') {
        return <WebShimmerText {...props} />;
    }
    return <NativeShimmerText {...props} />;
});

const styles = StyleSheet.create({
    wrapper: {
        position: 'relative',
    },
    absoluteFill: {
        position: 'absolute',
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
    },
    mask: {
        flex: 1,
        backgroundColor: 'transparent',
    },
    band: {
        position: 'absolute',
        top: 0,
        bottom: 0,
        left: 0,
    },
    macClip: {
        overflow: 'hidden',
    },
    macSliceWindow: {
        position: 'absolute',
        top: 0,
        bottom: 0,
        left: 0,
        overflow: 'hidden',
    },
    macSlice: {
        position: 'absolute',
        top: 0,
        bottom: 0,
        overflow: 'hidden',
    },
});
