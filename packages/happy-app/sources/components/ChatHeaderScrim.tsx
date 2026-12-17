import * as React from 'react';
import { Animated, StyleSheet } from 'react-native';
import { LinearGradient } from 'expo-linear-gradient';
import { useUnistyles } from 'react-native-unistyles';

/**
 * The new iOS header's edge: content scrolls under a transparent bar, and this
 * fade appears only once it has. The native stops hold the ground near the top
 * and ease out over the bar's foot; at rest the scrim is invisible.
 */
export const ChatHeaderScrim = React.memo(function ChatHeaderScrim(props: {
    /** Scroll distance; the native presence ramps from 0 to 1 over 8 points. */
    progress: Animated.Value;
    height: number;
}) {
    const { theme } = useUnistyles();
    return (
        <Animated.View
            pointerEvents="none"
            style={[
                styles.container,
                {
                    height: props.height,
                    opacity: props.progress.interpolate({
                        inputRange: [0, 8],
                        outputRange: [0, 0.85],
                        extrapolate: 'clamp',
                    }),
                },
            ]}
        >
            <LinearGradient
                colors={[theme.colors.surface, theme.colors.surface, `${theme.colors.surface}00`]}
                locations={[0, 0.55, 1]}
                style={StyleSheet.absoluteFill}
            />
        </Animated.View>
    );
});

const styles = StyleSheet.create({
    container: {
        position: 'absolute',
        top: 0,
        left: 0,
        right: 0,
        zIndex: 999,
    },
});
