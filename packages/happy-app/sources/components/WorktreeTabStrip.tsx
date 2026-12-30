import * as React from 'react';
import { ActivityIndicator, Platform, Pressable, ScrollView, View, type LayoutChangeEvent, type NativeScrollEvent, type NativeSyntheticEvent } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { LinearGradient } from 'expo-linear-gradient';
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
import { clearTitlebarInteractiveRects, setTitlebarInteractiveRects, type TitlebarInteractiveRect } from '@/utils/windowChrome';
import { useSidebar } from './SidebarContext';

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
    scrollFrame: {
        flex: 1,
        minWidth: 0,
        position: 'relative',
    },
    desktopScrollFrame: {
        flex: 1,
        minWidth: 0,
        position: 'relative',
        height: 40,
    },
    scroll: {
        flex: 1,
    },
    desktopScroll: {
        flex: 1,
        height: 40,
    },
    edgeFade: {
        position: 'absolute',
        top: 0,
        bottom: 0,
        width: 24,
    },
    edgeFadeLeft: {
        left: 0,
    },
    edgeFadeRight: {
        right: 0,
    },
    tabs: {
        alignItems: 'center',
        paddingHorizontal: 4,
        gap: 2,
    },
    desktopTabs: {
        alignItems: 'stretch',
        height: 40,
        paddingHorizontal: 0,
        gap: 0,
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
    tabHovered: {
        backgroundColor: theme.dark ? 'rgba(255, 255, 255, 0.08)' : 'rgba(0, 0, 0, 0.04)',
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
    addButtonHovered: {
        backgroundColor: theme.colors.surfaceRipple,
    },
    addButtonPressed: {
        opacity: 0.55,
    },
    desktopRoot: {
        width: '100%',
        height: 40,
    },
    desktopRow: {
        width: '100%',
        height: 40,
        flexDirection: 'row',
        alignItems: 'stretch',
    },
    desktopBar: {
        flex: 1,
        height: 40,
        flexDirection: 'row',
        alignItems: 'stretch',
        borderRadius: 0,
        borderWidth: 0,
        borderColor: 'transparent',
        backgroundColor: 'transparent',
    },
    desktopTab: {
        position: 'relative',
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        height: 40,
        paddingHorizontal: 10,
        maxWidth: 220,
    },
    desktopTabIcon: {
        width: 16,
        height: 16,
        alignItems: 'center',
        justifyContent: 'center',
        flexShrink: 0,
    },
    desktopTabText: {
        fontSize: 13,
        lineHeight: 18,
        flexShrink: 1,
        minWidth: 0,
        color: theme.colors.textSecondary,
        ...Typography.ui('medium'),
    },
    desktopTabTextSelected: {
        color: theme.colors.text,
        ...Typography.ui('medium'),
    },
    desktopTabHoverText: {
        color: theme.colors.text,
    },
    desktopTabUnderline: {
        position: 'absolute',
        left: 0,
        right: 0,
        bottom: 0,
        height: 2,
        backgroundColor: theme.colors.text,
    },
    desktopAddButton: {
        width: 28,
        height: 28,
        borderRadius: 6,
        alignSelf: 'center',
        alignItems: 'center',
        justifyContent: 'center',
        marginLeft: 4,
        marginRight: 6,
        flexShrink: 0,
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
    /**
     * `floating` is the pill under the chat header. `titlebar` is the flat 40pt desktop tab bar
     * inside the workspace card; its tab and add buttons report their window rectangles to the
     * native host so clicks on them are not treated as window drags.
     */
    variant?: 'floating' | 'titlebar';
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
    variant = 'floating',
}: WorktreeTabStripProps) => {
    const styles = stylesheet;
    const { theme } = useUnistyles();
    const sidebar = useSidebar();
    const isTitlebar = variant === 'titlebar';
    const interactiveRectOwner = React.useState(() => Symbol('worktree-tab-strip'))[0];
    const tabsRef = React.useRef(tabs);
    tabsRef.current = tabs;
    const tabBoxes = React.useRef<Record<string, { x: number; width: number }>>({});
    const scrollX = React.useRef(0);
    const scrollFrameRef = React.useRef<View>(null);
    const addButtonRef = React.useRef<View>(null);
    const viewportRectRef = React.useRef<TitlebarInteractiveRect | null>(null);
    const addRectRef = React.useRef<TitlebarInteractiveRect | null>(null);
    const measureGeneration = React.useRef(0);
    const lastRectsKey = React.useRef('');
    const measureTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null);
    const [contentWidth, setContentWidth] = React.useState(0);
    const [contentMeasured, setContentMeasured] = React.useState(false);
    const [scrollEdges, setScrollEdges] = React.useState({ left: false, right: false });
    const [hoveredTabId, setHoveredTabId] = React.useState<string | null>(null);
    const [addHovered, setAddHovered] = React.useState(false);

    /**
     * Tab rectangles are derived synchronously from the (scroll-independent) scroll viewport
     * and each tab's content offset. Measuring every tab asynchronously made clicks fail after
     * animated scrolling or a sidebar resize: older measure callbacks could land last and leave
     * the native drag monitor with stale rectangles.
     */
    const publishInteractiveRects = React.useCallback(() => {
        if (!isTitlebar) return;
        const viewport = viewportRectRef.current;
        if (!viewport || viewport.width <= 0 || viewport.height <= 0) {
            if (lastRectsKey.current !== '') {
                lastRectsKey.current = '';
                clearTitlebarInteractiveRects(interactiveRectOwner);
            }
            return;
        }
        const rects: TitlebarInteractiveRect[] = [];
        const offset = scrollX.current;
        const viewportRight = viewport.x + viewport.width;
        for (const chat of tabsRef.current) {
            const box = tabBoxes.current[chat.session.id];
            if (!box || box.width <= 0) continue;
            const left = Math.max(viewport.x, viewport.x + box.x - offset);
            const right = Math.min(viewportRight, viewport.x + box.x - offset + box.width);
            if (right <= left) continue;
            rects.push({
                x: left,
                y: viewport.y,
                width: right - left,
                height: viewport.height,
            });
        }
        const addRect = addRectRef.current;
        if (addRect && addRect.width > 0 && addRect.height > 0) {
            rects.push(addRect);
        }
        rects.sort((a, b) => a.x - b.x || a.y - b.y || a.width - b.width);
        const key = rects.map((r) => `${r.x},${r.y},${r.width},${r.height}`).join(';');
        if (key === lastRectsKey.current) return;
        lastRectsKey.current = key;
        if (rects.length > 0) {
            setTitlebarInteractiveRects(interactiveRectOwner, rects);
        } else {
            clearTitlebarInteractiveRects(interactiveRectOwner);
        }
    }, [interactiveRectOwner, isTitlebar]);

    const collectInteractiveLayout = React.useCallback(() => {
        if (!isTitlebar) return;
        const generation = ++measureGeneration.current;
        const viewportNode = scrollFrameRef.current;
        const addNode = addButtonRef.current;
        let remaining = (viewportNode ? 1 : 0) + (addNode ? 1 : 0);
        if (remaining === 0) {
            viewportRectRef.current = null;
            addRectRef.current = null;
            publishInteractiveRects();
            return;
        }
        const finishOne = () => {
            remaining -= 1;
            if (remaining === 0 && generation === measureGeneration.current) {
                publishInteractiveRects();
            }
        };
        if (viewportNode) {
            viewportNode.measureInWindow((x, y, width, height) => {
                if (generation === measureGeneration.current) {
                    viewportRectRef.current = width > 0 && height > 0 ? { x, y, width, height } : null;
                }
                finishOne();
            });
        }
        if (addNode) {
            addNode.measureInWindow((x, y, width, height) => {
                if (generation === measureGeneration.current) {
                    addRectRef.current = width > 0 && height > 0 ? { x, y, width, height } : null;
                }
                finishOne();
            });
        }
    }, [isTitlebar, publishInteractiveRects]);

    const scheduleMeasure = React.useCallback(() => {
        if (!isTitlebar) return;
        // Trailing debounce: layout events arrive in bursts (sidebar drag, resize). Measure once
        // the burst settles, and let generation ordering discard any older async callback.
        if (measureTimer.current) {
            clearTimeout(measureTimer.current);
        }
        measureTimer.current = setTimeout(() => {
            measureTimer.current = null;
            collectInteractiveLayout();
        }, 32);
    }, [collectInteractiveLayout, isTitlebar]);

    React.useLayoutEffect(() => {
        if (!isTitlebar) return;
        collectInteractiveLayout();
        scheduleMeasure();
        return () => {
            measureGeneration.current += 1;
            if (measureTimer.current) {
                clearTimeout(measureTimer.current);
                measureTimer.current = null;
            }
            viewportRectRef.current = null;
            addRectRef.current = null;
            lastRectsKey.current = '';
            clearTitlebarInteractiveRects(interactiveRectOwner);
        };
    }, [collectInteractiveLayout, interactiveRectOwner, isTitlebar, scheduleMeasure]);

    const updateScrollEdges = React.useCallback((x: number, viewport: number, content: number) => {
        if (!isTitlebar || !contentMeasured || viewport <= 0) return;
        const left = x > 1;
        const right = content > viewport + 1 && x + viewport < content - 1;
        setScrollEdges((previous) => (
            previous.left === left && previous.right === right
                ? previous
                : { left, right }
        ));
    }, [contentMeasured, isTitlebar]);

    // Long press also cues a release on some platforms; swallow that one onPress.
    const longPressed = React.useRef(false);
    const longPressedTab = React.useRef<string | null>(null);
    const handleTabPressIn = React.useCallback((sessionId: string) => {
        // A fresh press is a new gesture: an earlier long-press release guard — kept for the
        // short window after pointer-up — must not swallow the click that follows it.
        if (longPressedTab.current === sessionId) {
            longPressedTab.current = null;
        }
    }, []);
    const handleAddPressIn = React.useCallback(() => {
        longPressed.current = false;
    }, []);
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
    const [stripWidth, setStripWidth] = React.useState(0);
    const stripWidthRef = React.useRef(0);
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
        publishInteractiveRects();
        scheduleMeasure();
    }, [publishInteractiveRects, scheduleMeasure, scrollToTab]);

    const handleScroll = React.useCallback((event: NativeSyntheticEvent<NativeScrollEvent>) => {
        const x = event.nativeEvent.contentOffset.x;
        scrollX.current = x;
        stripOffsets.set(checkoutId, x);
        updateScrollEdges(x, stripWidth, contentWidth);
        // Horizontal scrolling moves the tabs, never the viewport; update the drag rectangles
        // synchronously so a click right after the scroll cannot fall through a stale rect.
        publishInteractiveRects();
    }, [checkoutId, contentWidth, publishInteractiveRects, stripWidth, updateScrollEdges]);

    const handleStripLayout = React.useCallback((event: LayoutChangeEvent) => {
        stripWidthRef.current = event.nativeEvent.layout.width;
        setStripWidth(event.nativeEvent.layout.width);
        collectInteractiveLayout();
        scheduleMeasure();
    }, [collectInteractiveLayout, scheduleMeasure]);

    const restored = React.useRef(false);
    const handleContentSizeChange = React.useCallback((width: number) => {
        if (isTitlebar) {
            setContentWidth(Math.max(1, Math.ceil(width)));
            setContentMeasured(true);
            publishInteractiveRects();
            scheduleMeasure();
        }
        if (restored.current) return;
        restored.current = true;
        if (initialX > 0) scrollRef.current?.scrollTo({ x: initialX, animated: false });
    }, [initialX, isTitlebar, publishInteractiveRects, scheduleMeasure]);

    React.useEffect(() => {
        scrollToTab(selectedSessionId);
    }, [scrollToTab, selectedSessionId, stripWidth]);

    React.useEffect(() => {
        if (adding) scrollToTab(PENDING_TAB_ID);
    }, [adding, scrollToTab, stripWidth]);

    React.useEffect(() => {
        if (!isTitlebar) return;
        updateScrollEdges(scrollX.current, stripWidth, contentWidth);
        scheduleMeasure();
    }, [
        isTitlebar,
        updateScrollEdges,
        scheduleMeasure,
        stripWidth,
        contentWidth,
        adding,
        tabs.length,
        sidebar?.isCollapsed,
        sidebar?.width,
    ]);

    return (
        <View
            testID="worktree-tabs"
            style={isTitlebar ? styles.desktopRoot : styles.wrapper}
            pointerEvents="box-none"
        >
            <View style={isTitlebar ? styles.desktopRow : styles.row} pointerEvents="box-none">
                <GlassSurface
                    radius={isTitlebar ? 0 : PILL_RADIUS}
                    style={isTitlebar ? styles.desktopBar : styles.pill}
                >
                    <View ref={scrollFrameRef} style={isTitlebar ? styles.desktopScrollFrame : styles.scrollFrame}>
                        <ScrollView
                            ref={scrollRef}
                            horizontal
                            showsHorizontalScrollIndicator={false}
                            contentContainerStyle={isTitlebar ? styles.desktopTabs : styles.tabs}
                            contentOffset={{ x: initialX, y: 0 }}
                            onContentSizeChange={handleContentSizeChange}
                            onLayout={handleStripLayout}
                            onScroll={handleScroll}
                            scrollEventThrottle={16}
                            style={isTitlebar ? styles.desktopScroll : styles.scroll}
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
                                        onPressIn={() => handleTabPressIn(chat.session.id)}
                                        onLongPress={onTabLongPress ? (event) => handleTabLongPress(chat.session.id, event) : undefined}
                                        onPressOut={() => handleTabPressOut(chat.session.id)}
                                        delayLongPress={400}
                                        accessibilityRole="tab"
                                        accessibilityState={{ selected }}
                                        accessibilityLabel={getSessionName(chat.session)}
                                        aria-selected={selected}
                                        {...(Platform.OS === 'macos' ? { tooltip: getSessionName(chat.session) } : {})}
                                        onHoverIn={() => setHoveredTabId(chat.session.id)}
                                        onHoverOut={() => setHoveredTabId((current) => (current === chat.session.id ? null : current))}
                                        style={({ pressed }) => [
                                            isTitlebar ? styles.desktopTab : styles.tab,
                                            !isTitlebar && selected && styles.tabSelected,
                                            !isTitlebar && hoveredTabId === chat.session.id && !selected && styles.tabHovered,
                                            pressed && !selected && styles.tabPressed,
                                        ]}
                                    >
                                        {isTitlebar ? (
                                            <View style={styles.desktopTabIcon}>
                                                <HarnessIcon
                                                    flavor={chat.session.metadata?.flavor}
                                                    size={14}
                                                    muted={!selected}
                                                    testID={`worktree-tab-harness-${chat.session.id}`}
                                                />
                                            </View>
                                        ) : (
                                            <HarnessIcon
                                                flavor={chat.session.metadata?.flavor}
                                                size={14}
                                                muted={!selected}
                                                testID={`worktree-tab-harness-${chat.session.id}`}
                                            />
                                        )}
                                        <View style={styles.tabLabel}>
                                            {working ? (
                                                <ShimmerText
                                                    testID={`worktree-tab-title-${chat.session.id}`}
                                                    numberOfLines={1}
                                                    style={[
                                                        isTitlebar ? styles.desktopTabText : styles.tabText,
                                                        selected
                                                            ? (isTitlebar ? styles.desktopTabTextSelected : styles.tabTextSelected)
                                                            : (isTitlebar && hoveredTabId === chat.session.id ? styles.desktopTabHoverText : null),
                                                    ]}
                                                >
                                                    {getSessionName(chat.session)}
                                                </ShimmerText>
                                            ) : (
                                                <Text
                                                    testID={`worktree-tab-title-${chat.session.id}`}
                                                    numberOfLines={1}
                                                    style={[
                                                        isTitlebar ? styles.desktopTabText : styles.tabText,
                                                        selected
                                                            ? (isTitlebar ? styles.desktopTabTextSelected : styles.tabTextSelected)
                                                            : (isTitlebar && hoveredTabId === chat.session.id ? styles.desktopTabHoverText : null),
                                                    ]}
                                                >
                                                    {getSessionName(chat.session)}
                                                </Text>
                                            )}
                                        </View>
                                        {blocked ? (
                                            <StatusDot color="#FF9500" isPulsing size={7} />
                                        ) : null}
                                        {isTitlebar && selected ? (
                                            <View pointerEvents="none" style={styles.desktopTabUnderline} />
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
                                    style={isTitlebar ? styles.desktopTab : styles.tab}
                                >
                                    <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                                    <View style={styles.tabLabel}>
                                        <Text numberOfLines={1} style={isTitlebar ? styles.desktopTabText : styles.tabText}>
                                            {t('newSession.startingSession')}
                                        </Text>
                                    </View>
                                </View>
                            </View>
                        ) : null}
                        </ScrollView>
                        {isTitlebar && scrollEdges.left ? (
                            <LinearGradient
                                pointerEvents="none"
                                colors={[theme.colors.surface, theme.dark ? 'rgba(33, 33, 33, 0)' : 'rgba(255, 255, 255, 0)']}
                                start={{ x: 0, y: 0.5 }}
                                end={{ x: 1, y: 0.5 }}
                                style={[styles.edgeFade, styles.edgeFadeLeft]}
                            />
                        ) : null}
                        {isTitlebar && scrollEdges.right ? (
                            <LinearGradient
                                pointerEvents="none"
                                colors={[theme.dark ? 'rgba(33, 33, 33, 0)' : 'rgba(255, 255, 255, 0)', theme.colors.surface]}
                                start={{ x: 0, y: 0.5 }}
                                end={{ x: 1, y: 0.5 }}
                                style={[styles.edgeFade, styles.edgeFadeRight]}
                            />
                        ) : null}
                    </View>
                    {onAdd ? (
                        <>
                            {!isTitlebar ? <View style={styles.divider} /> : null}
                            <Pressable
                                ref={addButtonRef}
                                testID="worktree-new-chat"
                                onLayout={scheduleMeasure}
                                onPress={handleAddPress}
                                onPressIn={handleAddPressIn}
                                onLongPress={handleAddLongPress}
                                onPressOut={handleAddPressOut}
                                delayLongPress={420}
                                disabled={adding}
                                hitSlop={isTitlebar ? 4 : 8}
                                accessibilityRole="button"
                                accessibilityLabel={t('sidebar.newChat')}
                                {...(Platform.OS === 'macos' ? { tooltip: t('sidebar.newChat') } : {})}
                                onHoverIn={() => setAddHovered(true)}
                                onHoverOut={() => setAddHovered(false)}
                                style={({ pressed }) => [
                                    isTitlebar ? styles.desktopAddButton : styles.addButton,
                                    addHovered && !adding && styles.addButtonHovered,
                                    pressed && !adding && styles.addButtonPressed,
                                ]}
                            >
                                {adding ? (
                                    <ActivityIndicator size="small" color={theme.colors.textSecondary} />
                                ) : (
                                    <Ionicons
                                        name="add-outline"
                                        size={16}
                                        color={isTitlebar && addHovered ? theme.colors.text : (isTitlebar ? theme.colors.textSecondary : theme.colors.header.tint)}
                                    />
                                )}
                            </Pressable>
                        </>
                    ) : null}
                </GlassSurface>
            </View>
        </View>
    );
});
