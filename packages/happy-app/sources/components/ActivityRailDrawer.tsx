import * as React from 'react';
import { Animated, Pressable, StyleSheet, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useUnistyles } from 'react-native-unistyles';
import { t } from '@/text';

/**
 * The activity rail as a panel over the conversation, for the widths where
 * three columns would squeeze the chat below a readable measure.
 *
 * It is our own instead of `react-native-drawer-layout` because that drawer
 * settled at a few points of its width in iOS landscape: the gesture and the
 * header toggle both left the same sliver, and the conversation stayed dimmed.
 * A timing animation with a fixed panel width is what this surface needs.
 */
export const ActivityRailDrawer = React.memo(function ActivityRailDrawer(props: {
    open: boolean;
    onClose: () => void;
    /** Panel width without the right safe-area strip. */
    width: number;
    drawer: React.ReactNode;
    children: React.ReactNode;
}) {
    const { theme } = useUnistyles();
    const insets = useSafeAreaInsets();
    const panelWidth = props.width + insets.right;
    const progress = React.useRef(new Animated.Value(props.open ? 1 : 0)).current;

    React.useEffect(() => {
        Animated.timing(progress, {
            toValue: props.open ? 1 : 0,
            duration: props.open ? 220 : 180,
            useNativeDriver: true,
        }).start();
    }, [props.open, progress]);

    const translateX = progress.interpolate({
        inputRange: [0, 1],
        outputRange: [panelWidth, 0],
    });
    const backdropOpacity = progress.interpolate({
        inputRange: [0, 1],
        outputRange: [0, 0.38],
    });

    return (
        <View style={styles.container}>
            {props.children}
            <Animated.View
                pointerEvents={props.open ? 'auto' : 'none'}
                style={[styles.backdrop, { opacity: backdropOpacity }]}
            >
                <Pressable
                    style={StyleSheet.absoluteFill}
                    onPress={props.onClose}
                    accessibilityRole="button"
                    accessibilityLabel={t('session.activityPanel')}
                />
            </Animated.View>
            <Animated.View
                testID="activity-rail-drawer"
                pointerEvents={props.open ? 'auto' : 'none'}
                style={[
                    styles.panel,
                    {
                        width: panelWidth,
                        paddingRight: insets.right,
                        backgroundColor: theme.colors.groupped.background,
                        transform: [{ translateX }],
                    },
                ]}
            >
                {props.drawer}
            </Animated.View>
        </View>
    );
});

const styles = StyleSheet.create({
    container: {
        flex: 1,
    },
    backdrop: {
        position: 'absolute',
        top: 0,
        left: 0,
        right: 0,
        bottom: 0,
        backgroundColor: '#000',
        zIndex: 200,
    },
    panel: {
        position: 'absolute',
        top: 0,
        bottom: 0,
        right: 0,
        zIndex: 201,
        shadowColor: '#000',
        shadowOffset: { width: -4, height: 0 },
        shadowOpacity: 0.12,
        shadowRadius: 12,
    },
});
