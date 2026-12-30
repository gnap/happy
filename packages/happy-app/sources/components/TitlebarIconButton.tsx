import * as React from 'react';
import { Platform, Pressable, View, useWindowDimensions } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';
import { clearTitlebarInteractiveRects, setTitlebarInteractiveRects } from '@/utils/windowChrome';

interface TitlebarIconButtonProps {
    icon: React.ReactNode;
    onPress: () => void;
    accessibilityLabel: string;
    testID?: string;
}

const stylesheet = StyleSheet.create((theme) => ({
    button: {
        width: 28,
        height: 28,
        borderRadius: 6,
        alignItems: 'center',
        justifyContent: 'center',
    },
    hovered: {
        backgroundColor: theme.colors.surfaceRipple,
    },
    pressed: {
        opacity: 0.6,
    },
}));

/**
 * Compact icon button for the macOS window titlebar's right-hand actions. It reports its window
 * rectangle to the native host so clicks reach the App instead of starting a window drag.
 */
export const TitlebarIconButton = React.memo(({
    icon,
    onPress,
    accessibilityLabel,
    testID,
}: TitlebarIconButtonProps) => {
    const styles = stylesheet;
    const { width: windowWidth, height: windowHeight } = useWindowDimensions();
    const [hovered, setHovered] = React.useState(false);
    const buttonRef = React.useRef<View>(null);
    const owner = React.useState(() => Symbol('titlebar-icon-button'))[0];
    const lastRect = React.useRef('');
    const generation = React.useRef(0);
    const active = Platform.OS === 'macos';

    const publish = React.useCallback(() => {
        if (!active) return;
        const node = buttonRef.current;
        if (!node) return;
        const requested = ++generation.current;
        node.measureInWindow((x, y, width, height) => {
            if (requested !== generation.current) return;
            const key = width > 0 && height > 0 ? `${x},${y},${width},${height}` : '';
            if (key === lastRect.current) return;
            lastRect.current = key;
            if (key) {
                setTitlebarInteractiveRects(owner, [{ x, y, width, height }]);
            } else {
                clearTitlebarInteractiveRects(owner);
            }
        });
    }, [active, owner]);

    React.useLayoutEffect(() => {
        if (!active) return;
        publish();
        return () => {
            generation.current += 1;
            lastRect.current = '';
            clearTitlebarInteractiveRects(owner);
        };
    }, [active, owner, publish]);

    React.useEffect(() => {
        if (!active) return;
        const timer = setTimeout(publish, 32);
        return () => clearTimeout(timer);
    }, [active, publish, windowWidth, windowHeight]);

    return (
        <Pressable
            ref={buttonRef}
            testID={testID}
            onPress={onPress}
            onLayout={publish}
            onHoverIn={() => setHovered(true)}
            onHoverOut={() => setHovered(false)}
            accessibilityRole="button"
            accessibilityLabel={accessibilityLabel}
            {...(active ? { tooltip: accessibilityLabel } : {})}
            style={({ pressed }) => [
                styles.button,
                hovered && styles.hovered,
                pressed && styles.pressed,
            ]}
        >
            {icon}
        </Pressable>
    );
});
