import * as React from 'react';
import { ActivityIndicator, Pressable, ScrollView, View, type LayoutChangeEvent, type NativeScrollEvent, type NativeSyntheticEvent } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Text } from '@/components/StyledText';
import { Typography } from '@/constants/Typography';
import { t } from '@/text';
import { GlassSurface } from './GlassSurface';
import { layout } from './layout';
import { StatusDot } from './StatusDot';
import { HarnessIcon } from './HarnessIcon';
import { ShimmerText } from './ShimmerText';
import type { ProjectChat } from '@/utils/projectHomeList';
import { getSessionName } from '@/utils/sessionUtils';
import { sessionIsWorking } from '@/utils/sessionDisplayState';

const PILL_HEIGHT = 40;
const PILL_RADIUS = PILL_HEIGHT / 2;
const GAP_ABOVE = 10;
const GAP_BELOW = 6;
const TAB_SCROLL_MARGIN = 8;
const PENDING_TAB_ID = '__pending__';

/** What the strip costs the layout, margins included. */
export const WORKTREE_TAB_STRIP_HEIGHT = PILL_HEIGHT + GAP_ABOVE + GAP_BELOW;

/** Kept across mounts so switching chats does not slide the strip back to the start. */
const stripOffsets = new Map<string, number>();

const stylesheet = StyleSheet.create((theme) => ({
    // Mirrors the header's own box, so the capsule's edges land under the back
    // control on the left and the right-hand control on the right.
    wrapper: {
        width: '100%',
        alignItems: 'center',
        marginTop: GAP_ABOVE,
        marginBottom: GAP_BELOW,
    },
    row: {
        width: '100%',
        maxWidth: layout.headerMaxWidth,
        paddingHorizontal: 16,
    },
    pill: {
        height: PILL_HEIGHT,
        borderRadius: PILL_RADIUS,
        flexDirection: 'row',
        alignItems: 'center',
        overflow: 'hidden',
    },
    scroll: {
        flex: 1,
    },
    tabs: {
        alignItems: 'center',
        paddingHorizontal: 4,
        gap: 2,
    },
    tab: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        height: PILL_HEIGHT - 8,
        paddingHorizontal: 10,
        borderRadius: (PILL_HEIGHT - 8) / 2,
        maxWidth: 200,
    },
    // Translucent on purpose: an opaque chip would punch a hole in the capsule.
    tabSelected: {
        backgroundColor: theme.dark ? 'rgba(255, 255, 255, 0.14)' : 'rgba(0, 0, 0, 0.07)',
    },
    tabPressed: {
        opacity: 0.55,
    },
    tabLabel: {
        flexShrink: 1,
        minWidth: 0,
    },
    tabText: {
        fontSize: 14,
        lineHeight: 18,
        flexShrink: 1,
        minWidth: 0,
        color: theme.colors.textSecondary,
        ...Typography.default(),
    },
    tabTextSelected: {
        color: theme.colors.text,
        ...Typography.default('semiBold'),
    },
    divider: {
        width: StyleSheet.hairlineWidth,
        height: 20,
        backgroundColor: theme.colors.divider,
    },
    addButton: {
        width: 40,
        alignSelf: 'stretch',
        alignItems: 'center',
        justifyContent: 'center',
    },
    addButtonPressed: {
        opacity: 0.55,
    },
}));

interface WorktreeTabStripProps {
    tabs: ProjectChat[];
    selectedSessionId: string;
    /** Identifies the checkout, so the strip resumes where it was last scrolled. */
    checkoutId: string;
    onSelect: (sessionId: string) => void;
    /** Long press on a tab: archived chat action (the page shows the action menu and navigates). */
    onTabLongPress?: (sessionId: string, event?: unknown) => void;
    /** Short press on `+`: start a sibling chat with this chat's configuration. */
    onAdd?: () => void;
    /** Long press on `+`: open the full new-chat composer. */
    onAddLongPress?: () => void;
    /** The sibling start is in flight; the `+` shows a spinner. */
    adding?: boolean;
}

/**
 * The chats of one checkout as a floating capsule under the session header.
 * Grouped by project, the home list stops at checkouts; this is where the
 * other chats in the same directory are reached. Switching a tab changes the
 * route's session in place, so back still returns to the home list.
 */
export const WorktreeTabStrip = React.memo(({
    tabs,
    selectedSessionId,
    checkoutId,
    onSelect,
    onTabLongPress,
    onAdd,
    onAddLongPress,
    adding = false,
}: WorktreeTabStripProps) => {
    const styles = stylesheet;
    const { theme } = useUnistyles();
    // Long press also cues a release on some platforms; swallow that one onPress.
    const longPressed = React.useRef(false);
    const longPressedTab = React.useRef<string | null>(null);
    const handleTabPress = React.useCallback((sessionId: string) => {
        if (longPressedTab.current === sessionId) {
            longPressedTab.current = null;
            return;
        }
        if (sessionId !== selectedSessionId) {
            onSelect(sessionId);
        }
    }, [onSelect, selectedSessionId]);
    const handleTabLongPress = React.useCallback((sessionId: string, event?: unknown) => {
        if (!onTabLongPress) return;
        longPressedTab.current = sessionId;
        onTabLongPress(sessionId, event);
    }, [onTabLongPress]);
    const handleTabPressOut = React.useCallback((sessionId: string) => {
        if (longPressedTab.current !== sessionId) return;
        setTimeout(() => {
            if (longPressedTab.current === sessionId) {
                longPressedTab.current = null;
            }
        }, 120);
    }, []);
    const handleAddPress = React.useCallback(() => {
        if (longPressed.current) {
            longPressed.current = false;
            return;
        }
        onAdd?.();
    }, [onAdd]);
    const handleAddLongPress = React.useCallback(() => {
        longPressed.current = true;
        onAddLongPress?.();
    }, [onAddLongPress]);
    const handleAddPressOut = React.useCallback(() => {
        if (!longPressed.current) return;
        setTimeout(() => { longPressed.current = false; }, 120);
    }, []);
    const scrollRef = React.useRef<ScrollView>(null);
    const tabBoxes = React.useRef<Record<string, { x: number; width: number }>>({});
    const [stripWidth, setStripWidth] = React.useState(0);
    const stripWidthRef = React.useRef(0);
    const scrollX = React.useRef(0);
    const initialXRef = React.useRef<number | null>(null);
    const awaitingScroll = React.useRef<string | null>(null);

    if (initialXRef.current === null) {
        initialXRef.current = stripOffsets.get(checkoutId) ?? 0;
        scrollX.current = initialXRef.current;
    }
    const initialX = initialXRef.current;

    const scrollToTab = React.useCallback((id: string) => {
        const box = tabBoxes.current[id];
        const width = stripWidthRef.current;
        if (!box || width === 0) {
            awaitingScroll.current = id;
            return;
        }
        awaitingScroll.current = null;
        const offset = scrollX.current;
        const left = box.x - TAB_SCROLL_MARGIN;
        const right = box.x + box.width + TAB_SCROLL_MARGIN;
        if (left >= offset && right <= offset + width) return;
        scrollRef.current?.scrollTo({
            x: Math.max(0, left < offset ? left : right - width),
            animated: true,
        });
    }, []);

    const handleTabLayout = React.useCallback((id: string, event: LayoutChangeEvent) => {
        const { x, width } = event.nativeEvent.layout;
        tabBoxes.current[id] = { x, width };
        if (awaitingScroll.current === id) scrollToTab(id);
    }, [scrollToTab]);

    const handleScroll = React.useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
        const x = event.nativeEvent.contentOffset.x;
        scrollX.current = x;
        stripOffsets.set(checkoutId, x);
    }, [checkoutId]);

    const handleStripLayout = React.useCallback((event: LayoutChangeEvent) => {
        stripWidthRef.current = event.nativeEvent.layout.width;
        setStripWidth(event.nativeEvent.layout.width);
    }, []);

    const restored = React.useRef(false);
    const handleContentSizeChange = React.useCallback(() => {
        if (restored.current) return;
        restored.current = true;
        if (initialX > 0) scrollRef.current?.scrollTo({ x: initialX, animated: false });
    }, [initialX]);

    React.useEffect(() => {
        scrollToTab(selectedSessionId);
    }, [scrollToTab, selectedSessionId, stripWidth]);

    React.useEffect(() => {
        if (adding) scrollToTab(PENDING_TAB_ID);
    }, [adding, scrollToTab, stripWidth]);

    return (
        <View testID="worktree-tabs" style={styles.wrapper} pointerEvents="box-none">
            <View style={styles.row} pointerEvents="box-none">
                <GlassSurface radius={PILL_RADIUS} style={styles.pill}>
                    <ScrollView
                        ref={scrollRef}
                        horizontal
                        showsHorizontalScrollIndicator={false}
                        contentContainerStyle={styles.tabs}
                        contentOffset={{ x: initialX, y: 0 }}
                        onContentSizeChange={handleContentSizeChange}
                        onLayout={handleStripLayout}
                        onScroll={handleScroll}
                        scrollEventThrottle={16}
                        style={styles.scroll}
                    >
                        {tabs.map((chat) => {
                            const selected = chat.session.id === selectedSessionId;
                            const requests = chat.session.agentState?.requests;
                            const blocked = requests ? Object.keys(requests).length > 0 : false;
                            const working = chat.online && sessionIsWorking(chat.session);
                            return (
                                <View
                                    key={chat.session.id}
                                    onLayout={(event) => handleTabLayout(chat.session.id, event)}
                                >
                                    <Pressable
                                        testID={`worktree-tab-${chat.session.id}`}
                                        onPress={() => handleTabPress(chat.session.id)}
                                        onLongPress={onTabLongPress ? (event) => handleTabLongPress(chat.session.id, event) : undefined}
                                        onPressOut={() => handleTabPressOut(chat.session.id)}
                                        delayLongPress={400}
                                        accessibilityRole="tab"
                                        accessibilityState={{ selected }}
                                        accessibilityLabel={getSessionName(chat.session)}
                                        aria-selected={selected}
                                        style={({ pressed }) => [
                                            styles.tab,
                                            selected && styles.tabSelected,
                                            pressed && !selected && styles.tabPressed,
                                        ]}
                                    >
                                        <HarnessIcon
                                            flavor={chat.session.metadata?.flavor}
                                            size={14}
                                            muted={!selected}
                                            testID={`worktree-tab-harness-${chat.session.id}`}
                                        />
                                        <View style={styles.tabLabel}>
                                            {working ? (
                                                <ShimmerText
                                                    testID={`worktree-tab-title-${chat.session.id}`}
                                                    numberOfLines={1}
                                                    style={[styles.tabText, selected && styles.tabTextSelected]}
                                                >
                                                    {getSessionName(chat.session)}
                                                </ShimmerText>
                                            ) : (
                                                <Text
                                                    testID={`worktree-tab-title-${chat.session.id}`}
                                                    numberOfLines={1}
                                                    style={[styles.tabText, selected && styles.tabTextSelected]}
                                                >
                                                    {getSessionName(chat.session)}
                                                </Text>
                                            )}
                                        </View>
                                        {blocked ? (
                                            <StatusDot color="#FF9500" isPulsing size={7} />
                                        ) : null}
                                    </Pressable>
                                </View>
                            );
                        })}
                        {adding ? (
                            <View onLayout={(event) => handleTabLayout(PENDING_TAB_ID, event)}>
                                <View
                                    testID="worktree-tab-pending"
                                    accessible
                                    accessibilityRole="tab"
                                    accessibilityState={{ busy: true, disabled: true }}
                                    accessibilityLabel={t('newSession.startingSession')}
                                    style={styles.tab}
                                >
                                    <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                                    <View style={styles.tabLabel}>
                                        <Text numberOfLines={1} style={styles.tabText}>
                                            {t('newSession.startingSession')}
                                        </Text>
                                    </View>
                                </View>
                            </View>
                        ) : null}
                    </ScrollView>
                    {onAdd ? (
                        <>
                            <View style={styles.divider} />
                            <Pressable
                                testID="worktree-new-chat"
                                onPress={handleAddPress}
                                onLongPress={handleAddLongPress}
                                onPressOut={handleAddPressOut}
                                delayLongPress={420}
                                disabled={adding}
                                hitSlop={8}
                                accessibilityRole="button"
                                accessibilityLabel={t('sidebar.newChat')}
                                style={({ pressed }) => [
                                    styles.addButton,
                                    pressed && !adding && styles.addButtonPressed,
                                ]}
                            >
                                {adding ? (
                                    <ActivityIndicator size="small" color={theme.colors.header.tint} />
                                ) : (
                                    <Ionicons name="add" size={20} color={theme.colors.header.tint} />
                                )}
                            </Pressable>
                        </>
                    ) : null}
                </GlassSurface>
            </View>
        </View>
    );
});
