import * as React from 'react';
import { View, Text, StyleSheet, Platform, Pressable, useWindowDimensions } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { Ionicons, Octicons } from '@expo/vector-icons';
import { useRouter } from 'expo-router';
import { Avatar } from '@/components/Avatar';
import { Typography } from '@/constants/Typography';
import { useHeaderHeight, useHasSidebar } from '@/utils/responsive';
import { useUnistyles } from 'react-native-unistyles';
import { useSidebar } from './SidebarContext';
import { GlassGroup, GlassSurface } from './GlassSurface';
import { StatusDot } from './StatusDot';
import { ShimmerText } from './ShimmerText';
import { CHANNEL_ICONS } from '@/sync/machinePresence';
import type { SessionChannel } from '@/sync/lan/types';
import { t } from '@/text';

interface ChatHeaderViewProps {
    title: string;
    subtitle?: string;
    /** The model actually answering; shown at the capsule's right. */
    modelLabel?: string;
    /** The answering model differs from the configured (init) one; draw it as a warning. */
    modelMismatch?: boolean;
    onBackPress?: () => void;
    onAvatarPress?: () => void;
    avatarId?: string;
    /** Extra controls after the avatar (the activity drawer toggle). */
    rightActions?: React.ReactNode;
    backgroundColor?: string;
    tintColor?: string;
    /**
     * Whether to draw the session as one that is here.
     *
     * Not quite "connected": a restart this App asked for has no connection yet and is not an
     * ended session either, and the avatar going monochrome is how "ended" reads.
     */
    isLive?: boolean;
    flavor?: string | null;
    /** How the session is being reached, shown beside the online state in the capsule. */
    channel?: { kind: SessionChannel; pinned: boolean; link?: 'connected' | 'connecting' | 'off' | null } | null;
    /** A foreground turn is in flight, so the title carries the live sheen. */
    working?: boolean;
}

/**
 * The header of the conversation column.
 *
 * It stretches across that column and nothing more: the activity rail is a sibling column, so the
 * avatar and the panel toggle end at the rail's edge instead of floating over it. The header has
 * its own layout — back control at the left, title and model across the row, controls at the
 * right — and deliberately does not try to line up with the centered message list, which is a
 * narrower container of its own.
 */
export const ChatHeaderView: React.FC<ChatHeaderViewProps> = ({
    title,
    subtitle,
    modelLabel,
    modelMismatch,
    onBackPress,
    onAvatarPress,
    avatarId,
    rightActions,
    isLive = true,
    flavor,
    channel,
    working = false,
}) => {
    const { theme } = useUnistyles();
    const router = useRouter();
    const insets = useSafeAreaInsets();
    const { width, height } = useWindowDimensions();
    const landscape = width > height;
    const headerHeight = useHeaderHeight();
    const hasSidebar = useHasSidebar();
    const sidebar = useSidebar();

    const handleBackPress = () => {
        if (onBackPress) {
            onBackPress();
        } else {
            router.back();
        }
    };

    const handleSidebarToggle = React.useCallback(() => {
        sidebar?.toggleSidebar();
    }, [sidebar]);

    const hasAvatar = !!(avatarId && onAvatarPress);
    const channelLink = channel?.link ?? null;
    const channelTint = channelLink === 'connected' ? theme.colors.status.connected
        : channelLink === 'connecting' ? theme.colors.status.connecting
            : channelLink === 'off' ? theme.colors.status.disconnected
                : null;
    /** The model's natural width, mirrored on the left so the capsule stays centred. */
    const [modelWidth, setModelWidth] = React.useState(0);
    /** The right cluster's width, mirrored on the left so the desktop title is column-centred. */
    const [desktopRightWidth, setDesktopRightWidth] = React.useState(0);
    /**
     * Below this the model chip would starve the centred title of width. The chip drops out and
     * the selected model stays in the composer's selector; the title keeps the centre.
     */
    const compactDesktopHeader = width < 900;

    /**
     * The phone chat header of the unified design: a glass back circle, the centred title
     * capsule with its online status, and the circular compose action. The activity drawer
     * keeps its own circle beside compose; it is our capability, not in the official header.
     *
     * Landscape keeps this header even when the navigation sidebar is out: the split is
     * Mac-shaped, but the controls are still the iOS ones, not a desktop toolbar.
     */
    if (Platform.OS === 'ios' && (!hasSidebar || landscape)) {
        return (
            <View style={[styles.phoneContainer, { paddingTop: landscape ? Math.max(insets.top, 20) : insets.top }]}>
                <GlassGroup spacing={0} style={styles.phoneRow}>
                    <View style={styles.phoneLeft}>
                    {hasSidebar && sidebar ? (
                        <Pressable
                            onPress={handleSidebarToggle}
                            style={styles.phoneButton}
                            hitSlop={8}
                            accessibilityRole="button"
                            accessibilityLabel={t('sidebar.toggle')}
                        >
                            <GlassSurface radius={20} style={styles.phoneCircle}>
                                <Octicons
                                    name={sidebar.isCollapsed ? 'sidebar-expand' : 'sidebar-collapse'}
                                    size={19}
                                    color={theme.colors.text}
                                />
                            </GlassSurface>
                        </Pressable>
                    ) : (
                        <Pressable
                            testID="chat-back"
                            onPress={handleBackPress}
                            style={styles.phoneButton}
                            hitSlop={8}
                            accessibilityRole="button"
                            accessibilityLabel={t('common.back')}
                        >
                            <GlassSurface radius={20} style={styles.phoneCircle}>
                                <Ionicons name="chevron-back" size={22} color={theme.colors.text} />
                            </GlassSurface>
                        </Pressable>
                    )}
                    {/* Mirror the model's width on the left so the capsule stays centred while
                        the model sits to the left of the sidebar toggle. */}
                    {modelLabel ? <View style={{ width: modelWidth + 2 }} /> : null}
                    </View>

                    <View pointerEvents="box-none" style={styles.phoneTitleWrap}>
                        <Pressable
                            testID="chat-title"
                            onPress={onAvatarPress}
                            disabled={!onAvatarPress}
                            accessibilityRole="button"
                            accessibilityLabel={title}
                        >
                            <GlassSurface
                                testID="chat-title-glass"
                                radius={18}
                                style={styles.phoneTitleCapsule}
                            >
                                {working ? (
                                    <ShimmerText
                                        numberOfLines={1}
                                        style={[styles.phoneTitle, { color: theme.colors.text }]}
                                    >
                                        {title}
                                    </ShimmerText>
                                ) : (
                                    <Text numberOfLines={1} ellipsizeMode="tail" style={[styles.phoneTitle, { color: theme.colors.text }]}>
                                        {title}
                                    </Text>
                                )}
                                <View style={styles.phoneStatusRow}>
                                    {channel ? (
                                        <View style={styles.phoneChannelGlyph}>
                                            <StatusDot
                                                color={channelTint ?? (isLive ? theme.colors.success : theme.colors.textSecondary)}
                                                isPulsing={channelLink === 'connecting'}
                                                size={12}
                                                icon={CHANNEL_ICONS[channel.kind]}
                                            />
                                        </View>
                                    ) : null}
                                    <Text style={[styles.phoneStatus, { color: isLive ? theme.colors.success : theme.colors.textSecondary }]}>
                                        {isLive ? t('status.online') : t('status.offline')}
                                    </Text>
                                </View>
                            </GlassSurface>
                        </Pressable>
                    </View>

                    <View style={styles.phoneRight}>
                        {modelLabel ? (
                            <Text
                                testID="chat-model"
                                numberOfLines={1}
                                onLayout={(event) => setModelWidth(Math.ceil(event.nativeEvent.layout.width))}
                                style={[styles.phoneModel, {
                                    color: modelMismatch ? theme.colors.textDestructive : theme.colors.textSecondary,
                                    // A long provider id must give way to the title capsule; the
                                    // cap grows with the window but never squeezes the 96pt capsule.
                                    maxWidth: Math.min(160, Math.max(96, Math.round(width * 0.22))),
                                }]}
                            >
                                {modelLabel}
                            </Text>
                        ) : null}
                        {rightActions ? (
                            <GlassSurface radius={20} style={styles.phoneCircle}>
                                {rightActions}
                            </GlassSurface>
                        ) : null}
                    </View>
                </GlassGroup>
            </View>
        );
    }

    const backControl = hasSidebar && sidebar ? (
        <Pressable
            onPress={handleSidebarToggle}
            style={styles.backButton}
            hitSlop={15}
            accessibilityRole="button"
            accessibilityLabel={t('sidebar.toggle')}
        >
            <Octicons
                name={sidebar.isCollapsed ? 'sidebar-expand' : 'sidebar-collapse'}
                size={20}
                color={theme.colors.header.tint}
                style={{ opacity: sidebar.isCollapsed ? 0.55 : 1 }}
            />
        </Pressable>
    ) : (
        <Pressable testID="chat-back" onPress={handleBackPress} style={styles.backButton} hitSlop={15}>
            <Ionicons
                name={Platform.OS === 'ios' ? 'chevron-back' : 'arrow-back'}
                size={Platform.select({ ios: 28, default: 24 })}
                color={theme.colors.header.tint}
            />
        </Pressable>
    );

    const statusColor = isLive ? theme.colors.success : theme.colors.textSecondary;
    const statusGlyphColor = channelTint ?? statusColor;

    return (
        <View
            testID="chat-header"
            style={[styles.container, {
                // The web/Tauri content card already starts below the window chrome; the
                // browser's safe-area inset here was adding 20px of dead band above the bubble.
                paddingTop: Platform.OS === 'web'
                    ? 0
                    : (landscape ? Math.max(insets.top, 20) : insets.top),
                // The title bubble and the model chip are the chrome; the column's own surface
                // shows through instead of a separate header band painted over it.
                backgroundColor: 'transparent',
            }]}
        >
            <View style={[styles.content, { height: headerHeight }]}>
                <View style={[styles.desktopLeft, { width: Math.max(36, desktopRightWidth) }]}>
                    <GlassSurface radius={18} style={styles.desktopActionCircle}>
                        {backControl}
                    </GlassSurface>
                </View>
                <View style={styles.desktopTitleWrap}>
                    <Pressable
                        testID="chat-title"
                        onPress={onAvatarPress}
                        disabled={!onAvatarPress}
                        accessibilityRole="button"
                        accessibilityLabel={title}
                        style={styles.desktopTitlePressable}
                    >
                        <GlassSurface
                            testID="chat-title-glass"
                            radius={22}
                            style={styles.desktopTitleCapsule}
                        >
                            <View style={styles.desktopTitleRow}>
                                {hasAvatar ? (
                                    <Avatar
                                        id={avatarId!}
                                        size={24}
                                        monochrome={!isLive}
                                        flavor={flavor}
                                    />
                                ) : null}
                                {working ? (
                                    <ShimmerText
                                        numberOfLines={1}
                                        style={[styles.desktopTitle, { color: theme.colors.header.tint }]}
                                    >
                                        {title}
                                    </ShimmerText>
                                ) : (
                                    <Text
                                        numberOfLines={1}
                                        ellipsizeMode="tail"
                                        style={[styles.desktopTitle, { color: theme.colors.header.tint }]}
                                    >
                                        {title}
                                    </Text>
                                )}
                                <View testID="chat-status" style={styles.desktopStatus}>
                                    {channel ? (
                                        <StatusDot
                                            color={statusGlyphColor}
                                            isPulsing={channelLink === 'connecting'}
                                            size={12}
                                            icon={CHANNEL_ICONS[channel.kind]}
                                        />
                                    ) : (
                                        <StatusDot color={statusColor} size={6} />
                                    )}
                                    <Text style={[styles.desktopStatusText, { color: statusColor }]}>
                                        {isLive ? t('status.online') : t('status.offline')}
                                    </Text>
                                </View>
                            </View>
                            {subtitle ? (
                                <Text
                                    numberOfLines={1}
                                    ellipsizeMode="tail"
                                    style={[styles.desktopSubtitle, {
                                        color: theme.colors.header.tint,
                                        marginLeft: hasAvatar ? 32 : 0,
                                    }]}
                                >
                                    {subtitle}
                                </Text>
                            ) : null}
                        </GlassSurface>
                    </Pressable>
                </View>
                <View
                    style={styles.desktopRight}
                    onLayout={(event) => setDesktopRightWidth(Math.ceil(event.nativeEvent.layout.width))}
                >
                    {!compactDesktopHeader && modelLabel ? (
                        <View
                            testID="chat-model"
                            style={[styles.desktopModelChip, { backgroundColor: theme.colors.surfacePressed }]}
                        >
                            <Ionicons
                                name="hardware-chip-outline"
                                size={13}
                                color={modelMismatch ? theme.colors.textDestructive : theme.colors.textSecondary}
                            />
                            <Text
                                numberOfLines={1}
                                style={[styles.desktopModelText, {
                                    color: modelMismatch ? theme.colors.textDestructive : theme.colors.textSecondary,
                                }]}
                            >
                                {modelLabel}
                            </Text>
                        </View>
                    ) : null}
                    {rightActions ? (
                        <GlassSurface radius={18} style={styles.desktopActionCircle}>
                            {rightActions}
                        </GlassSurface>
                    ) : null}
                </View>
            </View>
        </View>
    );
};

const styles = StyleSheet.create({
    container: {
        position: 'relative',
        zIndex: 100,
    },
    content: {
        flexDirection: 'row',
        alignItems: 'center',
        paddingHorizontal: Platform.OS === 'ios' ? 8 : 16,
        width: '100%',
    },
    backButton: {
        marginRight: 0,
    },
    desktopLeft: {
        flexDirection: 'row',
        alignItems: 'center',
        flexShrink: 0,
    },
    desktopTitleWrap: {
        flex: 1,
        minWidth: 0,
        alignItems: 'center',
        justifyContent: 'center',
        paddingHorizontal: 8,
    },
    desktopTitlePressable: {
        maxWidth: '100%',
    },
    desktopTitleCapsule: {
        maxWidth: 560,
        minHeight: 44,
        paddingHorizontal: 12,
        paddingVertical: 5,
        justifyContent: 'center',
        gap: 1,
        flexShrink: 1,
    },
    desktopTitleRow: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        minWidth: 0,
    },
    desktopTitle: {
        fontSize: 15,
        lineHeight: 19,
        flexShrink: 1,
        ...Typography.default('semiBold'),
    },
    desktopStatus: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 3,
        flexShrink: 0,
    },
    desktopStatusText: {
        fontSize: 11,
        lineHeight: 14,
        ...Typography.default('regular'),
    },
    desktopSubtitle: {
        fontSize: 11,
        lineHeight: 14,
        opacity: 0.65,
        ...Typography.default('regular'),
    },
    desktopRight: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        marginLeft: 8,
        minWidth: 36,
        flexShrink: 0,
    },
    desktopModelChip: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 5,
        height: 28,
        borderRadius: 14,
        paddingHorizontal: 9,
        maxWidth: 190,
    },
    desktopModelText: {
        fontSize: 12,
        lineHeight: 16,
        flexShrink: 1,
        ...Typography.default('regular'),
    },
    desktopActionCircle: {
        width: 36,
        height: 36,
        alignItems: 'center',
        justifyContent: 'center',
    },
    titleContainer: {
        flex: 1,
        justifyContent: 'center',
        alignItems: 'flex-start',
    },
    title: {
        fontSize: Platform.select({
            ios: 15,
            android: 15,
            default: 16
        }),
        fontWeight: '600',
        marginBottom: 1,
        width: '100%',
    },
    subtitle: {
        fontSize: 12,
        fontWeight: '400',
        lineHeight: 14,
    },
    subtitleRow: {
        flexDirection: 'row',
        width: '100%',
    },
    avatarButton: {
        width: 44,
        height: 44,
        alignItems: 'center',
        justifyContent: 'center',
    },
    /** The phone's floating header; the chat runs underneath it. */
    phoneContainer: {
        backgroundColor: 'transparent',
    },
    phoneRow: {
        height: 48,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'space-between',
        paddingHorizontal: 12,
    },
    phoneLeft: {
        flexDirection: 'row',
        alignItems: 'center',
        flexShrink: 0,
    },
    phoneButton: {
        width: 40,
        height: 40,
        shadowColor: '#000',
        shadowOffset: { width: 0, height: 2 },
        shadowOpacity: 0.12,
        shadowRadius: 8,
        elevation: 4,
    },
    phoneCircle: {
        width: 40,
        height: 40,
        alignItems: 'center',
        justifyContent: 'center',
    },
    phoneRight: {
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'flex-end',
        gap: 2,
        flexShrink: 0,
        // Match the left control's width so the title capsule sits in the screen's centre even
        // when the activity toggle is absent.
        minWidth: 40,
    },
    phoneTitleWrap: {
        flex: 1,
        minWidth: 0,
        alignItems: 'center',
        justifyContent: 'center',
        paddingHorizontal: 8,
    },
    phoneTitleCapsule: {
        maxWidth: 200,
        minWidth: 96,
        alignItems: 'center',
        paddingHorizontal: 8,
        paddingVertical: 4,
    },
    phoneTitle: {
        fontSize: 15,
        lineHeight: 19,
        textAlign: 'center',
        ...Typography.default('semiBold'),
    },
    phoneModel: {
        flexShrink: 1,
        minWidth: 0,
        fontSize: 10,
        lineHeight: 14,
        textAlign: 'right',
        ...Typography.default('regular'),
    },
    phoneStatusRow: {
        height: 14,
        flexDirection: 'row',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 4,
    },
    /** A fixed 12×14 box centres the glyph's line box on the status text's. */
    phoneChannelGlyph: {
        width: 12,
        height: 14,
        alignItems: 'center',
        justifyContent: 'center',
    },
    phoneStatus: {
        fontSize: 11,
        lineHeight: 14,
        textAlign: 'center',
        ...Typography.default('regular'),
    },
});
