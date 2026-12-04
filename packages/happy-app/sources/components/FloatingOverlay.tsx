import * as React from 'react';
import { Platform, StyleSheet as RNStyleSheet } from 'react-native';
import Animated from 'react-native-reanimated';
import { BlurView } from 'expo-blur';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';

const stylesheet = StyleSheet.create((theme, runtime) => ({
    container: {
        borderRadius: 12,
        overflow: 'hidden',
        backgroundColor: theme.colors.surface,
        borderWidth: Platform.OS === 'web' ? 0 : 0.5,
        borderColor: theme.colors.modal.border,
        shadowColor: theme.colors.shadow.color,
        shadowOffset: { width: 0, height: 2 },
        shadowRadius: 3.84,
        shadowOpacity: theme.colors.shadow.opacity,
        elevation: 5,
    },
    glassContainer: {
        borderRadius: 24,
        backgroundColor: Platform.OS === 'ios' ? 'transparent' : theme.colors.surface,
        shadowOffset: { width: 0, height: 8 },
        shadowRadius: 24,
        shadowOpacity: 0.18,
        elevation: 12,
    },
}));

interface FloatingOverlayProps {
    children: React.ReactNode;
    maxHeight?: number;
    showScrollIndicator?: boolean;
    keyboardShouldPersistTaps?: boolean | 'always' | 'never' | 'handled';
    /** Menus use the system's translucent material; sheets keep the opaque surface. */
    variant?: 'surface' | 'glass';
}

export const FloatingOverlay = React.memo((props: FloatingOverlayProps) => {
    const styles = stylesheet;
    const { theme } = useUnistyles();
    const { 
        children, 
        maxHeight = 240, 
        showScrollIndicator = false, 
        keyboardShouldPersistTaps = 'handled',
        variant = 'surface',
    } = props;
    const glass = variant === 'glass';

    return (
        <Animated.View style={[styles.container, glass && styles.glassContainer, { maxHeight }]}>
            {glass && Platform.OS === 'ios' && (
                <BlurView
                    tint={theme.dark ? 'systemUltraThinMaterialDark' : 'systemUltraThinMaterialLight'}
                    intensity={75}
                    style={RNStyleSheet.absoluteFill}
                    pointerEvents="none"
                />
            )}
            <Animated.ScrollView
                style={{ maxHeight }}
                contentContainerStyle={glass ? { paddingVertical: 8 } : undefined}
                keyboardShouldPersistTaps={keyboardShouldPersistTaps}
                showsVerticalScrollIndicator={showScrollIndicator}
            >
                {children}
            </Animated.ScrollView>
        </Animated.View>
    );
});