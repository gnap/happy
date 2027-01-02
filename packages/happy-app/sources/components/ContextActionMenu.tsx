import * as React from 'react';
import { Platform, Pressable, Text, View, useWindowDimensions } from 'react-native';
import { BlurView } from 'expo-blur';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Modal } from './PlatformModal';
import { hapticsLight } from './haptics';
import {
    CONTEXT_ACTION_MENU_PADDING_Y,
    CONTEXT_ACTION_MENU_SEPARATOR_HEIGHT,
    contextActionMenuHeight,
    contextActionMenuLayout,
    contextActionRowHeight,
    type ContextActionAnchor,
    type ContextActionItem,
} from '@/utils/contextActionMenu';

export {
    contextActionAnchor,
    contextActionMenuHeight,
    contextActionMenuLayout,
    type ContextActionAnchor,
    type ContextActionItem,
} from '@/utils/contextActionMenu';

/**
 * A native-style action menu card, matching the system UIMenu look used elsewhere in the App:
 * system material over the content, icon rows, destructive tint, anchored under the pressed row.
 */
export const ContextActionMenu = React.memo(function ContextActionMenu(props: {
    visible: boolean;
    anchor?: ContextActionAnchor;
    items: readonly ContextActionItem[];
    onClose: () => void;
    testID?: string;
}) {
    const { theme } = useUnistyles();
    const viewport = useWindowDimensions();

    if (!props.visible) {
        return null;
    }

    const height = contextActionMenuHeight(props.items);
    const layout = contextActionMenuLayout(props.anchor, viewport, height);
    const menuTestID = props.testID ?? 'context-action-menu';

    return (
        <Modal
            transparent
            visible
            animationType="fade"
            onRequestClose={props.onClose}
            statusBarTranslucent
        >
            <View style={styles.root}>
                <Pressable
                    testID={`${menuTestID}-backdrop`}
                    style={[StyleSheet.absoluteFill, styles.backdrop]}
                    onPress={props.onClose}
                />
                <View
                    testID={menuTestID}
                    style={[styles.card, { left: layout.left, top: layout.top, width: layout.width }]}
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
                    {(() => {
                        const hasIcons = props.items.some((item) => !('separator' in item) && item.icon != null);
                        return props.items.map((item, index) => {
                            if ('separator' in item) {
                                return (
                                    <View key={`separator-${index}`} style={styles.separatorWrap}>
                                        <View style={styles.separator} />
                                    </View>
                                );
                            }
                            const color = item.disabled
                                ? theme.colors.textSecondary
                                : item.destructive
                                    ? theme.colors.textDestructive
                                    : theme.colors.text;
                            return (
                                <Pressable
                                    key={item.id}
                                    testID={`${menuTestID}-${item.id}`}
                                    disabled={item.disabled}
                                    onPress={() => {
                                        if (item.disabled) return;
                                        hapticsLight();
                                        props.onClose();
                                        item.onSelect();
                                    }}
                                    style={({ pressed }) => [
                                        styles.item,
                                        { minHeight: contextActionRowHeight(item) },
                                        pressed && !item.disabled && { backgroundColor: theme.colors.surfacePressedOverlay },
                                        item.disabled && { opacity: 0.45 },
                                    ]}
                                    accessibilityRole="button"
                                    accessibilityLabel={item.label}
                                    accessibilityState={{ disabled: item.disabled === true, selected: item.checked === true }}
                                >
                                    {hasIcons ? (
                                        <View style={styles.iconBox}>{item.icon}</View>
                                    ) : null}
                                    <View style={styles.labels}>
                                        <Text style={[styles.label, { color }]} numberOfLines={1}>{item.label}</Text>
                                        {item.subtitle ? (
                                            <Text style={styles.subtitle} numberOfLines={1}>{item.subtitle}</Text>
                                        ) : null}
                                    </View>
                                    <View style={styles.checkBox}>
                                        {item.checked ? (
                                            <Ionicons name="checkmark" size={19} color={theme.colors.text} />
                                        ) : null}
                                    </View>
                                </Pressable>
                            );
                        });
                    })()}
                </View>
            </View>
        </Modal>
    );
});

const styles = StyleSheet.create((theme) => ({
    root: {
        flex: 1,
    },
    backdrop: {
        backgroundColor: 'rgba(0,0,0,0.14)',
    },
    card: {
        position: 'absolute',
        paddingVertical: CONTEXT_ACTION_MENU_PADDING_Y,
        borderRadius: 20,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.dark ? 'rgba(255,255,255,0.14)' : 'rgba(0,0,0,0.08)',
        overflow: 'hidden',
        shadowColor: theme.colors.shadow.color,
        shadowOffset: { width: 0, height: 10 },
        shadowRadius: 26,
        shadowOpacity: 0.18,
        elevation: 16,
    },
    item: {
        flexDirection: 'row',
        alignItems: 'center',
        paddingHorizontal: 16,
        paddingVertical: 6,
    },
    iconBox: {
        width: 24,
        height: 24,
        alignItems: 'center',
        justifyContent: 'center',
        marginRight: 14,
    },
    labels: {
        flex: 1,
        minWidth: 0,
    },
    label: {
        // A UIMenu uses the system font at 17, not the App face.
        fontSize: 17,
        lineHeight: 22,
    },
    subtitle: {
        fontSize: 13,
        lineHeight: 17,
        marginTop: 1,
        color: theme.colors.textSecondary,
    },
    checkBox: {
        width: 24,
        height: 24,
        alignItems: 'center',
        justifyContent: 'center',
        marginLeft: 8,
    },
    separatorWrap: {
        height: CONTEXT_ACTION_MENU_SEPARATOR_HEIGHT,
        justifyContent: 'center',
    },
    separator: {
        height: StyleSheet.hairlineWidth,
        marginHorizontal: 18,
        backgroundColor: theme.colors.divider,
    },
}));
