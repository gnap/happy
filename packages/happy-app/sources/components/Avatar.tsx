import * as React from "react";
import { View } from "react-native";
import { Image } from "expo-image";
import { AvatarSkia } from "./AvatarSkia";
import { AvatarGradient } from "./AvatarGradient";
import { AvatarBrutalist } from "./AvatarBrutalist";
import { useSetting } from '@/sync/storage';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';

interface AvatarProps {
    id: string;
    title?: boolean;
    square?: boolean;
    size?: number;
    monochrome?: boolean;
    flavor?: string | null;
    imageUrl?: string | null;
    thumbhash?: string | null;
}

const flavorIcons: Record<string, number> = {
    claude: require('@/assets/images/icon-claude.png'),
    codex: require('@/assets/images/icon-gpt.png'),
    cursor: require('@/assets/images/icon-cursor.png'),
    'acp-cursor': require('@/assets/images/icon-cursor.png'),
    gemini: require('@/assets/images/icon-gemini.png'),
    // Antigravity is the Gemini-family harness.
    agy: require('@/assets/images/icon-gemini.png'),
    // The in-CLI Happy Agent harness wears Happy's own mark.
    'happy-agent': require('@/assets/images/logo-black.png'),
    happy: require('@/assets/images/logo-black.png'),
};

/** Flavours whose mark is a single-colour glyph and must take the theme's ink. */
const tintedFlavorIcons = new Set(['codex', 'happy-agent', 'happy']);

/** A harness mark for a flavour: missing means the session's own flavor (Claude),
 *  an unknown flavour gets no mark rather than borrowing another harness's logo. */
function flavorMark(flavor: string | null | undefined): { icon: number; effectiveFlavor: string; tinted: boolean } | null {
    const effectiveFlavor = flavor || 'claude';
    const icon = flavorIcons[effectiveFlavor];
    if (icon === undefined) return null;
    return { icon, effectiveFlavor, tinted: tintedFlavorIcons.has(effectiveFlavor) };
}

const styles = StyleSheet.create((theme) => ({
    container: {
        position: 'relative',
    },
    flavorIcon: {
        position: 'absolute',
        bottom: -2,
        right: -2,
        backgroundColor: theme.colors.surface,
        borderRadius: 100,
        padding: 2,
        shadowColor: theme.colors.shadow.color,
        shadowOffset: { width: 0, height: 1 },
        shadowOpacity: 0.2,
        shadowRadius: 2,
        elevation: 3,
    },
}));

export const Avatar = React.memo((props: AvatarProps) => {
    const { flavor, size = 48, imageUrl, thumbhash, ...avatarProps } = props;
    const avatarStyle = useSetting('avatarStyle');
    const showFlavorIcons = useSetting('showFlavorIcons');
    const { theme } = useUnistyles();

    // Render custom image if provided
    if (imageUrl) {
        const imageElement = (
            <Image
                source={{ uri: imageUrl, thumbhash: thumbhash || undefined }}
                placeholder={thumbhash ? { thumbhash: thumbhash } : undefined}
                contentFit="cover"
                style={{
                    width: size,
                    height: size,
                    borderRadius: avatarProps.square ? 0 : size / 2
                }}
            />
        );

        // Add flavor icon overlay if enabled
        if (showFlavorIcons && flavor) {
            const mark = flavorMark(flavor);
            if (!mark) return imageElement;
            const { effectiveFlavor, icon: flavorIcon, tinted } = mark;
            const circleSize = Math.round(size * 0.35);
            const iconSize = effectiveFlavor === 'codex'
                ? Math.round(size * 0.25)
                : effectiveFlavor === 'happy-agent' || effectiveFlavor === 'happy'
                    ? Math.round(size * 0.26)
                    : effectiveFlavor === 'cursor' || effectiveFlavor === 'acp-cursor' || effectiveFlavor === 'claude'
                        ? Math.round(size * 0.28)
                        : Math.round(size * 0.35);

            return (
                <View style={[styles.container, { width: size, height: size }]}>
                    {imageElement}
                    <View style={[styles.flavorIcon, {
                        width: circleSize,
                        height: circleSize,
                        alignItems: 'center',
                        justifyContent: 'center'
                    }]}>
                        <Image
                            source={flavorIcon}
                            style={{ width: iconSize, height: iconSize }}
                            contentFit="contain"
                            tintColor={tinted ? theme.colors.text : undefined}
                        />
                    </View>
                </View>
            );
        }

        return imageElement;
    }

    // Original generated avatar logic
    // Determine which avatar variant to render
    let AvatarComponent: React.ComponentType<any>;
    if (avatarStyle === 'pixelated') {
        AvatarComponent = AvatarSkia;
    } else if (avatarStyle === 'brutalist') {
        AvatarComponent = AvatarBrutalist;
    } else {
        AvatarComponent = AvatarGradient;
    }

    // Determine flavor icon for generated avatars
    const mark = flavorMark(flavor);
    if (showFlavorIcons && mark) {
        const { effectiveFlavor, icon: flavorIcon, tinted } = mark;
        const circleSize = Math.round(size * 0.35);
        const iconSize = effectiveFlavor === 'codex'
            ? Math.round(size * 0.25)
            : effectiveFlavor === 'happy-agent' || effectiveFlavor === 'happy'
                ? Math.round(size * 0.26)
                : effectiveFlavor === 'cursor' || effectiveFlavor === 'acp-cursor' || effectiveFlavor === 'claude'
                    ? Math.round(size * 0.28)
                    : Math.round(size * 0.35);
        return (
            <View style={[styles.container, { width: size, height: size }]}>
                <AvatarComponent {...avatarProps} size={size} />
                <View style={[styles.flavorIcon, {
                    width: circleSize,
                    height: circleSize,
                    alignItems: 'center',
                    justifyContent: 'center'
                }]}>
                    <Image
                        source={flavorIcon}
                        style={{ width: iconSize, height: iconSize }}
                        contentFit="contain"
                        tintColor={tinted ? theme.colors.text : undefined}
                    />
                </View>
            </View>
        );
    }

    // Return avatar without wrapper when not showing flavor icons
    return <AvatarComponent {...avatarProps} size={size} />;
});