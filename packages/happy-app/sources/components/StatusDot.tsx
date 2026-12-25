import * as React from 'react';
import { View, ViewStyle } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import Animated, { useSharedValue, useAnimatedStyle, withRepeat, withTiming } from 'react-native-reanimated';

export interface StatusDotProps {
    color: string;
    isPulsing?: boolean;
    size?: number;
    style?: ViewStyle;
    /** Draws this glyph instead of a plain dot, keeping the same colour and pulse. */
    icon?: React.ComponentProps<typeof Ionicons>['name'];
}

/**
 * The resting dot: a plain view with no Reanimated mapper. Sidebar rows render one of these per
 * host group; when a mapper is mounted, Reanimated evaluates it on every animation frame even if
 * the dot is not pulsing, so a single active shimmer elsewhere would otherwise wake every row's
 * mapper sixty times a second.
 */
function StaticStatusDot({ color, size = 6, style, icon }: {
    color: string;
    size: number;
    style?: ViewStyle;
    icon?: React.ComponentProps<typeof Ionicons>['name'];
}) {
    if (icon) {
        return (
            <View style={style}>
                <Ionicons name={icon} size={size} color={color} />
            </View>
        );
    }
    return (
        <View
            style={[
                {
                    width: size,
                    height: size,
                    borderRadius: size / 2,
                    backgroundColor: color,
                },
                style,
            ]}
        />
    );
}

/** The pulsing dot. Only this branch mounts the Reanimated mapper. */
function PulsingStatusDot({ color, size, style, icon }: {
    color: string;
    size: number;
    style?: ViewStyle;
    icon?: React.ComponentProps<typeof Ionicons>['name'];
}) {
    const opacity = useSharedValue(1);

    React.useEffect(() => {
        opacity.value = withRepeat(
            withTiming(0.3, { duration: 1000 }),
            -1, // infinite
            true // reverse
        );
    }, [opacity]);

    const animatedStyle = useAnimatedStyle(() => ({
        opacity: opacity.value,
    }));

    if (icon) {
        return (
            <Animated.View style={[animatedStyle, style]}>
                <Ionicons name={icon} size={size} color={color} />
            </Animated.View>
        );
    }

    const baseStyle: ViewStyle = {
        width: size,
        height: size,
        borderRadius: size / 2,
        backgroundColor: color,
    };

    return (
        <Animated.View
            style={[
                baseStyle,
                animatedStyle,
                style
            ]}
        />
    );
}

export const StatusDot = React.memo(({ color, isPulsing, size = 6, style, icon }: StatusDotProps) => {
    if (isPulsing) {
        return <PulsingStatusDot color={color} size={size} style={style} icon={icon} />;
    }
    return <StaticStatusDot color={color} size={size} style={style} icon={icon} />;
});
