import * as React from 'react';
import { Platform, View } from 'react-native';
import Animated from 'react-native-reanimated';
import { StyleSheet } from 'react-native-unistyles';
import { GlassSurface } from './GlassSurface';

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
    glassShadow: {
        borderRadius: 24,
        shadowColor: theme.colors.shadow.color,
        shadowOffset: { width: 0, height: 8 },
        shadowRadius: 24,
        shadowOpacity: 0.18,
        elevation: 12,
    },
    glassSurface: {
        width: '100%',
        // The iOS/desktop material gets its opacity from a blur; macOS resolves the
        // tonal fallback without blur, so a translucent menu lets the message behind
        // bleed through the option labels. Use the opaque surface there.
        ...(Platform.OS === 'macos' ? {
            backgroundColor: theme.colors.surface,
            borderColor: theme.colors.modal.border,
        } : {}),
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
    const {
        children,
        maxHeight = 240,
        showScrollIndicator = false,
        keyboardShouldPersistTaps = 'handled',
        variant = 'surface',
    } = props;
    const glass = variant === 'glass';

    if (glass) {
        return (
            <View style={[styles.glassShadow, { maxHeight }]}>
                <GlassSurface
                    testID="floating-overlay-glass"
                    radius={24}
                    style={[styles.glassSurface, { maxHeight }]}
                >
                    <Animated.ScrollView
                        style={{ maxHeight }}
                        contentContainerStyle={{ paddingVertical: 8 }}
                        keyboardShouldPersistTaps={keyboardShouldPersistTaps}
                        showsVerticalScrollIndicator={showScrollIndicator}
                    >
                        {children}
                    </Animated.ScrollView>
                </GlassSurface>
            </View>
        );
    }

    return (
        <Animated.View style={[styles.container, { maxHeight }]}>
            <Animated.ScrollView
                style={{ maxHeight }}
                keyboardShouldPersistTaps={keyboardShouldPersistTaps}
                showsVerticalScrollIndicator={showScrollIndicator}
            >
                {children}
            </Animated.ScrollView>
        </Animated.View>
    );
});