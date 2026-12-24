import * as React from 'react';
import {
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
 * One clipped slice of the sheen. macOS has no native MaskedView here, so the moving
 * band is built from copies of the glyphs painted in progressively lighter ink inside
 * a narrow window; the window travels across the line while the copy stays registered
 * with the base text.
 */
function MacShimmerSlice(props: {
    progress: SharedValue<number>;
    width: number;
    bandWidth: number;
    offset: number;
    sliceWidth: number;
    color: string;
    textStyle: TextStyle;
    numberOfLines?: number;
    children: React.ReactNode;
}) {
    const { progress, width, bandWidth, offset, sliceWidth, color, textStyle, numberOfLines, children } = props;
    const counterStyle = useAnimatedStyle(() => ({
        transform: [{
            translateX: -interpolate(progress.value, [0, 1], [-bandWidth, width + bandWidth]),
        }],
    }), [bandWidth, width]);

    return (
        <View pointerEvents="none" style={[styles.macSlice, { left: offset, width: sliceWidth }]}>
            <View style={{ width, transform: [{ translateX: -offset }] }}>
                <Animated.View style={[{ width }, counterStyle]}>
                    <Text style={[textStyle, { color, width }]} numberOfLines={numberOfLines}>
                        {children}
                    </Text>
                </Animated.View>
            </View>
        </View>
    );
}

function MacShimmerOverlay(props: {
    progress: SharedValue<number>;
    width: number;
    bandWidth: number;
    bandStyle: AnimatedStyle<ViewStyle>;
    textStyle: TextStyle;
    ink: string;
    highlight: string;
    numberOfLines?: number;
    children: React.ReactNode;
}) {
    const { progress, width, bandWidth, bandStyle, textStyle, ink, highlight, numberOfLines, children } = props;
    return (
        <View pointerEvents="none" style={[styles.absoluteFill, styles.macClip]}>
            <Animated.View style={[styles.macBand, { width: bandWidth }, bandStyle]}>
                {MAC_SLICES.map((slice) => {
                    const sliceWidth = Math.max(1, Math.round(bandWidth * slice.fraction));
                    const offset = Math.round((bandWidth - sliceWidth) / 2);
                    return (
                        <MacShimmerSlice
                            key={slice.fraction}
                            progress={progress}
                            width={width}
                            bandWidth={bandWidth}
                            offset={offset}
                            sliceWidth={sliceWidth}
                            color={mixColor(ink, highlight, slice.mix)}
                            textStyle={textStyle}
                            numberOfLines={numberOfLines}
                        >
                            {children}
                        </MacShimmerSlice>
                    );
                })}
            </Animated.View>
        </View>
    );
}

function NativeShimmerText({ children, style, numberOfLines, testID, durationMs, highlightColor }: ShimmerTextProps) {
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
                const next = Math.round(event.nativeEvent.layout.width);
                if (next !== width) setWidth(next);
            }}
        >
            <Text testID={testID} style={text} numberOfLines={numberOfLines}>
                {children}
            </Text>
            {width > 0 ? (
                Platform.OS === 'macos' ? (
                    <MacShimmerOverlay
                        progress={progress}
                        width={width}
                        bandWidth={bandWidth}
                        bandStyle={bandStyle}
                        textStyle={text}
                        ink={ink}
                        highlight={highlight}
                        numberOfLines={numberOfLines}
                    >
                        {children}
                    </MacShimmerOverlay>
                ) : (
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
                )
            ) : null}
        </View>
    );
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
    macBand: {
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
