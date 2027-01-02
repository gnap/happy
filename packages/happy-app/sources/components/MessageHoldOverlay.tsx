import * as React from 'react';
import { Platform, Pressable, ScrollView, Text, TextInput, View, useWindowDimensions } from 'react-native';
import { Image } from 'expo-image';
import { BlurView } from 'expo-blur';
import * as Clipboard from 'expo-clipboard';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Typography } from '@/constants/Typography';
import { t } from '@/text';
import { Modal } from './PlatformModal';
import { hapticsLight } from './haptics';

export type HoldAnchor = { x: number; y: number; width: number; height: number };

const MENU_WIDTH = 220;
const MENU_ROW = 42;
const MENU_PADDING = 10;
const MENU_GAP = 10;

/**
 * The official client's hold interaction, in one place: the message lifts out
 * of the chat and the Copy/Select menu appears beside it. Choosing Select keeps
 * the same lifted frame and starts with its text already selected (the system
 * handles, not a pushed selection page); Copy takes the whole message.
 */
export const MessageHoldOverlay = React.memo(function MessageHoldOverlay(props: {
    visible: boolean;
    text: string;
    anchor: HoldAnchor;
    /** A capture of the row, so the lift keeps its exact message rendering. */
    snapshot?: { uri: string; width: number; height: number };
    align?: 'left' | 'right';
    onClose: () => void;
}) {
    const styles = stylesheet;
    const { theme } = useUnistyles();
    const { width, height } = useWindowDimensions();
    const [selecting, setSelecting] = React.useState(false);
    const inputRef = React.useRef<TextInput>(null);
    const [selection, setSelection] = React.useState<{ start: number; end: number } | null>(null);
    const [cardHeight, setCardHeight] = React.useState(0);

    React.useEffect(() => {
        if (props.visible) {
            setSelecting(false);
            setSelection(null);
        }
    }, [props.visible]);

    // Select means the text is already selected when the menu steps aside:
    // focus the lifted field and put the whole message in the selection.
    React.useEffect(() => {
        if (!selecting) return;
        setSelection({ start: 0, end: props.text.length });
        const timer = setTimeout(() => {
            inputRef.current?.focus();
        }, 60);
        return () => clearTimeout(timer);
    }, [selecting, props.text.length]);

    const copy = React.useCallback(async () => {
        if (!props.text) return;
        await Clipboard.setStringAsync(props.text);
        hapticsLight();
        props.onClose();
    }, [props.text, props.onClose]);

    if (!props.visible) {
        return null;
    }

    const menuHeight = MENU_PADDING * 2 + MENU_ROW * 2 + 20;
    const cardWidth = Math.min(
        Math.max(240, props.anchor.width || width - 24),
        width - 24,
    );
    const left = props.align === 'right'
        ? Math.min(Math.max(12, props.anchor.x + props.anchor.width - cardWidth), width - cardWidth - 12)
        : Math.max(12, Math.min(props.anchor.x, width - cardWidth - 12));
    const top = Math.max(70, Math.min(props.anchor.y, height * 0.45));
    const cardBottom = top + (cardHeight || Math.min(props.anchor.height, height * 0.4));
    const menuTop = Math.min(
        cardBottom + MENU_GAP,
        height - menuHeight - 12,
    );
    const menuLeft = Math.min(
        Math.max(12, left + cardWidth - MENU_WIDTH),
        width - MENU_WIDTH - 12,
    );

    return (
        <Modal
            transparent
            visible
            animationType="fade"
            onRequestClose={props.onClose}
            statusBarTranslucent
        >
            <View style={styles.backdrop}>
                <Pressable style={StyleSheet.absoluteFill} onPress={props.onClose} accessibilityLabel={t('common.cancel')} />
                <View
                    testID="message-lift-card"
                    onLayout={(event) => setCardHeight(event.nativeEvent.layout.height)}
                    style={[
                        styles.card,
                        {
                            left,
                            top,
                            width: cardWidth,
                            maxHeight: Math.max(120, height * 0.45),
                        },
                    ]}
                >
                    {props.snapshot && !selecting ? (
                        <Image
                            testID="message-lift-snapshot"
                            source={{ uri: props.snapshot.uri }}
                            contentFit="contain"
                            style={{
                                width: cardWidth,
                                height: Math.min(height * 0.4, cardWidth * (props.snapshot.height / Math.max(1, props.snapshot.width))),
                                backgroundColor: theme.colors.surface,
                            }}
                        />
                    ) : (
                    <ScrollView
                        style={styles.cardScroll}
                        contentContainerStyle={styles.cardContent}
                        showsVerticalScrollIndicator={false}
                    >
                        {selecting ? (
                            <TextInput
                                ref={inputRef}
                                testID="message-lift-selection"
                                value={props.text}
                                multiline
                                autoFocus
                                selectTextOnFocus
                                caretHidden
                                showSoftInputOnFocus={false}
                                selectionColor={theme.colors.textLink}
                                selection={selection ?? undefined}
                                onSelectionChange={(event) => setSelection(event.nativeEvent.selection)}
                                style={[styles.text, styles.selectText]}
                            />
                        ) : (
                            <Text selectable={false} style={styles.text}>{props.text}</Text>
                        )}
                    </ScrollView>
                    )}
                </View>

                {!selecting ? (
                    <View
                        testID="message-hold-menu"
                        style={[styles.menu, { left: menuLeft, top: menuTop, width: MENU_WIDTH, height: menuHeight }]}
                    >
                        <BlurView
                            tint={theme.dark ? 'systemMaterialDark' : 'systemMaterialLight'}
                            intensity={100}
                            style={StyleSheet.absoluteFill}
                        />
                        <View
                            pointerEvents="none"
                            style={[StyleSheet.absoluteFill, { backgroundColor: Platform.OS === 'macos' ? theme.colors.surface : theme.dark ? 'rgba(30,30,30,0.78)' : 'rgba(250,250,250,0.78)' }]}
                        />
                        <Pressable
                            testID="message-copy-action"
                            onPress={() => { void copy(); }}
                            style={({ pressed }) => [styles.item, pressed && { backgroundColor: theme.colors.surfacePressedOverlay }]}
                            accessibilityRole="button"
                            accessibilityLabel={t('common.copy')}
                        >
                            <View style={styles.iconBox}>
                                <Ionicons name="copy-outline" size={24} color={theme.colors.text} />
                            </View>
                            <Text style={styles.label}>{t('common.copy')}</Text>
                        </Pressable>
                        <View style={styles.separatorWrap}>
                            <View style={styles.separator} />
                        </View>
                        <Pressable
                            testID="message-select-action"
                            onPress={() => {
                                hapticsLight();
                                setSelecting(true);
                            }}
                            style={({ pressed }) => [styles.item, pressed && { backgroundColor: theme.colors.surfacePressedOverlay }]}
                            accessibilityRole="button"
                            accessibilityLabel={t('textSelection.select')}
                        >
                            <View style={styles.iconBox}>
                                <Ionicons name="text-outline" size={24} color={theme.colors.text} />
                            </View>
                            <Text style={styles.label}>{t('textSelection.select')}</Text>
                        </Pressable>
                    </View>
                ) : null}
            </View>
        </Modal>
    );
});

const stylesheet = StyleSheet.create((theme) => ({
    backdrop: {
        flex: 1,
        backgroundColor: 'rgba(0,0,0,0.22)',
    },
    card: {
        position: 'absolute',
        borderRadius: 20,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.dark ? 'rgba(255,255,255,0.14)' : 'rgba(0,0,0,0.08)',
        backgroundColor: theme.colors.surface,
        overflow: 'hidden',
        shadowColor: theme.colors.shadow.color,
        shadowOffset: { width: 0, height: 12 },
        shadowRadius: 28,
        shadowOpacity: 0.18,
        elevation: 16,
    },
    cardScroll: {
        flexGrow: 0,
    },
    cardContent: {
        paddingHorizontal: 18,
        paddingVertical: 14,
    },
    text: {
        ...Typography.default('regular'),
        fontSize: 16,
        lineHeight: 24,
        color: theme.colors.text,
    },
    selectText: {
        padding: 0,
        borderWidth: 0,
        backgroundColor: 'transparent',
        textAlignVertical: 'top',
    },
    menu: {
        position: 'absolute',
        borderRadius: 30,
        borderWidth: StyleSheet.hairlineWidth,
        borderColor: theme.dark ? 'rgba(255,255,255,0.14)' : 'rgba(0,0,0,0.08)',
        overflow: 'hidden',
        shadowColor: theme.colors.shadow.color,
        shadowOffset: { width: 0, height: 8 },
        shadowRadius: 22,
        shadowOpacity: 0.16,
        elevation: 18,
    },
    item: {
        height: MENU_ROW,
        flexDirection: 'row',
        alignItems: 'center',
        paddingHorizontal: 18,
    },
    iconBox: {
        width: 24,
        height: 24,
        alignItems: 'center',
        justifyContent: 'center',
        marginRight: 18,
    },
    label: {
        // The hold menu is the system's: system font 17, not the app face.
        fontSize: 17,
        lineHeight: 22,
        color: theme.colors.text,
    },
    separatorWrap: {
        height: 20,
        justifyContent: 'center',
    },
    separator: {
        height: StyleSheet.hairlineWidth,
        marginHorizontal: 18,
        backgroundColor: theme.colors.divider,
    },
}));
