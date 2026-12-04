import * as React from 'react';
import { Animated, Modal, Pressable, Text, View, useWindowDimensions } from 'react-native';
import * as Clipboard from 'expo-clipboard';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Typography } from '@/constants/Typography';
import { hapticsLight } from './haptics';
import { t } from '@/text';

export type CopyMenuAnchor = { x: number; y: number };

/**
 * The native client's long-press copy card (`ChatCopyMenu`): one Copy row in a
 * small surface laid over the message, at the finger, closed by a tap anywhere
 * else. It is not a system edit menu and not a sheet.
 */
export const MessageCopyMenu = React.memo(function MessageCopyMenu(props: {
    visible: boolean;
    text: string;
    anchor: CopyMenuAnchor;
    onClose: () => void;
}) {
    const styles = stylesheet;
    const { theme } = useUnistyles();
    const { width, height } = useWindowDimensions();
    const opacity = React.useRef(new Animated.Value(0)).current;

    React.useEffect(() => {
        if (!props.visible) return;
        opacity.setValue(0);
        Animated.timing(opacity, {
            toValue: 1,
            duration: 120,
            useNativeDriver: true,
        }).start();
    }, [props.visible, opacity]);

    const copy = React.useCallback(async () => {
        if (!props.text) return;
        await Clipboard.setStringAsync(props.text);
        hapticsLight();
        props.onClose();
    }, [props.text, props.onClose]);

    if (!props.visible) {
        return null;
    }

    const menuWidth = 132;
    const menuHeight = 44;
    const left = Math.min(Math.max(8, props.anchor.x - menuWidth / 2), Math.max(8, width - menuWidth - 8));
    const above = props.anchor.y > menuHeight + 24;
    const top = above
        ? props.anchor.y - menuHeight - 12
        : Math.min(props.anchor.y + 12, height - menuHeight - 12);

    return (
        <Modal
            transparent
            visible
            animationType="none"
            onRequestClose={props.onClose}
            statusBarTranslucent
        >
            <Pressable style={styles.backdrop} onPress={props.onClose} accessibilityLabel={t('common.cancel')}>
                <Animated.View
                    testID="message-copy-menu"
                    style={[styles.card, { left, top, width: menuWidth, opacity }]}
                >
                    <Pressable
                        testID="message-copy-action"
                        onPress={() => { void copy(); }}
                        style={({ pressed }) => [styles.item, pressed && { backgroundColor: theme.colors.surfaceSelected }]}
                        accessibilityRole="button"
                        accessibilityLabel={t('common.copy')}
                    >
                        <Ionicons name="copy-outline" size={18} color={theme.colors.text} />
                        <Text style={styles.label}>{t('common.copy')}</Text>
                    </Pressable>
                </Animated.View>
            </Pressable>
        </Modal>
    );
});

const stylesheet = StyleSheet.create((theme) => ({
    backdrop: {
        flex: 1,
    },
    card: {
        position: 'absolute',
        height: 44,
        borderRadius: 12,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.colors.divider,
        backgroundColor: theme.colors.surface,
        shadowColor: theme.colors.shadow.color,
        shadowOffset: { width: 0, height: 6 },
        shadowRadius: 16,
        shadowOpacity: 0.18,
        elevation: 8,
        overflow: 'hidden',
    },
    item: {
        flex: 1,
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        paddingHorizontal: 14,
    },
    label: {
        fontSize: 16,
        lineHeight: 22,
        color: theme.colors.text,
        ...Typography.ui('medium'),
    },
}));
