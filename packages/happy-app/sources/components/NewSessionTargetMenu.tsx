import * as React from 'react';
import { Platform, Pressable, ScrollView, Text, View, useWindowDimensions } from 'react-native';
import { BlurView } from 'expo-blur';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Modal } from './PlatformModal';

export type TargetMenuAnchor = { x: number; y: number; width: number; height: number };

export type TargetMenuItem = {
    key: string;
    title: string;
    subtitle?: string;
    /** Optional group heading; consecutive items sharing it sit under one label. */
    section?: string;
    icon?: React.ReactNode;
    checked?: boolean;
    disabled?: boolean;
};

/**
 * The new-session target menu: the official client's `UIMenu` on a Machine or
 * Project row, drawn in place over the compose screen instead of pushing a
 * picker route. The system material is the one the hold menu uses.
 */
export const NewSessionTargetMenu = React.memo(function NewSessionTargetMenu(props: {
    visible: boolean;
    anchor: TargetMenuAnchor | null;
    title?: string;
    items: TargetMenuItem[];
    onSelect: (key: string) => void;
    onClose: () => void;
}) {
    const styles = stylesheet;
    const { theme } = useUnistyles();
    const { width, height } = useWindowDimensions();

    if (!props.visible || !props.anchor) {
        return null;
    }

    const menuWidth = Math.min(320, width - 24);
    const maxHeight = Math.min(420, height * 0.6);
    const left = Math.min(Math.max(12, props.anchor.x), width - menuWidth - 12);
    const below = props.anchor.y + props.anchor.height + 8;
    const top = below <= height - maxHeight - 12
        ? below
        : Math.max(12, props.anchor.y - maxHeight - 8);

    return (
        <Modal
            transparent
            visible
            animationType="fade"
            onRequestClose={props.onClose}
            statusBarTranslucent
        >
            <Pressable style={styles.backdrop} onPress={props.onClose}>
                <Pressable
                    testID="new-session-target-menu"
                    onPress={() => { }}
                    style={[styles.card, { left, top, width: menuWidth, maxHeight }]}
                >
                    <BlurView
                        tint={theme.dark ? 'systemMaterialDark' : 'systemMaterialLight'}
                        intensity={100}
                        style={StyleSheet.absoluteFill}
                    />
                    <View
                        pointerEvents="none"
                        style={[StyleSheet.absoluteFill, { backgroundColor: Platform.OS === 'macos' ? theme.colors.surface : theme.dark ? 'rgba(30,30,30,0.82)' : 'rgba(250,250,250,0.82)' }]}
                    />
                    {props.title ? (
                        <Text style={styles.title}>{props.title.toUpperCase()}</Text>
                    ) : null}
                    <ScrollView
                        style={styles.scroll}
                        contentContainerStyle={styles.scrollContent}
                        showsVerticalScrollIndicator={false}
                        bounces={false}
                    >
                        {props.items.map((item, index) => {
                            const showSection = item.section !== undefined
                                && item.section !== props.items[index - 1]?.section;
                            return (
                                <React.Fragment key={item.key}>
                                    {showSection ? (
                                        <Text
                                            testID={`target-menu-section-${index}`}
                                            style={styles.section}
                                        >
                                            {item.section}
                                        </Text>
                                    ) : null}
                                    <Pressable
                                        testID={`target-menu-${item.key}`}
                                        disabled={item.disabled}
                                        onPress={() => {
                                            props.onSelect(item.key);
                                            props.onClose();
                                        }}
                                        style={({ pressed }) => [
                                            styles.item,
                                            pressed && !item.disabled && { backgroundColor: theme.colors.surfacePressedOverlay },
                                            item.disabled && { opacity: 0.45 },
                                        ]}
                                        accessibilityRole="button"
                                        accessibilityLabel={item.title}
                                        accessibilityState={{ selected: item.checked === true, disabled: item.disabled === true }}
                                    >
                                        <View style={styles.iconBox}>
                                            {item.icon ?? null}
                                        </View>
                                        <View style={styles.labels}>
                                            <Text style={styles.itemTitle} numberOfLines={1}>{item.title}</Text>
                                            {item.subtitle ? (
                                                <Text style={styles.itemSubtitle} numberOfLines={2}>{item.subtitle}</Text>
                                            ) : null}
                                        </View>
                                        {item.checked ? (
                                            <Ionicons name="checkmark" size={20} color={theme.colors.text} />
                                        ) : null}
                                    </Pressable>
                                </React.Fragment>
                            );
                        })}
                    </ScrollView>
                </Pressable>
            </Pressable>
        </Modal>
    );
});

const stylesheet = StyleSheet.create((theme) => ({
    backdrop: {
        flex: 1,
        backgroundColor: 'rgba(0,0,0,0.15)',
    },
    card: {
        position: 'absolute',
        borderRadius: 20,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.dark ? 'rgba(255,255,255,0.14)' : 'rgba(0,0,0,0.08)',
        overflow: 'hidden',
        shadowColor: theme.colors.shadow.color,
        shadowOffset: { width: 0, height: 10 },
        shadowRadius: 26,
        shadowOpacity: 0.18,
        elevation: 14,
    },
    title: {
        paddingHorizontal: 16,
        paddingTop: 12,
        paddingBottom: 4,
        fontSize: 13,
        lineHeight: 18,
        color: theme.colors.textSecondary,
    },
    scroll: {
        flexGrow: 0,
    },
    scrollContent: {
        paddingVertical: 6,
    },
    section: {
        paddingHorizontal: 16,
        paddingTop: 10,
        paddingBottom: 2,
        fontSize: 11,
        lineHeight: 15,
        fontWeight: '600',
        color: theme.colors.textSecondary,
    },
    item: {
        minHeight: 44,
        flexDirection: 'row',
        alignItems: 'center',
        paddingHorizontal: 16,
        paddingVertical: 6,
    },
    iconBox: {
        width: 28,
        alignItems: 'center',
        justifyContent: 'center',
        marginRight: 10,
    },
    labels: {
        flex: 1,
        minWidth: 0,
    },
    itemTitle: {
        // A UIMenu: system font 17, not the app face.
        fontSize: 17,
        lineHeight: 22,
        color: theme.colors.text,
    },
    itemSubtitle: {
        fontSize: 13,
        lineHeight: 17,
        color: theme.colors.textSecondary,
    },
}));
