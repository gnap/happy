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
import { t } from '@/text';

interface ChatHeaderViewProps {
    title: string;
    subtitle?: string;
    rightSubtitle?: string;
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
    rightSubtitle,
    onBackPress,
    onAvatarPress,
    avatarId,
    rightActions,
    isLive = true,
    flavor,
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
                                <Text numberOfLines={1} ellipsizeMode="tail" style={[styles.phoneTitle, { color: theme.colors.text }]}>
                                    {title}
                                </Text>
                                <Text style={[styles.phoneStatus, { color: isLive ? theme.colors.success : theme.colors.textSecondary }]}>
                                    {isLive ? t('status.online') : t('status.offline')}
                                </Text>
                            </GlassSurface>
                        </Pressable>
                    </View>

                    <View style={styles.phoneRight}>
                        {rightSubtitle ? (
                            <Text
                                testID="chat-model"
                                numberOfLines={1}
                                ellipsizeMode="tail"
                                style={[styles.phoneModel, { color: theme.colors.textSecondary }]}
                            >
                                {rightSubtitle}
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
        <Pressable onPress={handleBackPress} style={styles.backButton} hitSlop={15}>
            <Ionicons
                name={Platform.OS === 'ios' ? 'chevron-back' : 'arrow-back'}
                size={Platform.select({ ios: 28, default: 24 })}
                color={theme.colors.header.tint}
            />
        </Pressable>
    );

    const textBlock = (
        <View style={styles.titleContainer}>
            <Text
                testID="chat-title"
                numberOfLines={1}
                ellipsizeMode="tail"
                style={[
                    styles.title,
                    {
                        color: theme.colors.header.tint,
                        ...Typography.default('semiBold')
                    }
                ]}
            >
                {title}
            </Text>
            {(subtitle || rightSubtitle) && (
                <View style={styles.subtitleRow}>
                    {subtitle && (
                        <Text
                            numberOfLines={1}
                            ellipsizeMode="tail"
                            style={[
                                styles.subtitle,
                                { flex: 1 },
                                {
                                    color: theme.colors.header.tint,
                                    opacity: 0.7,
                                    ...Typography.default()
                                }
                            ]}
                        >
                            {subtitle}
                        </Text>
                    )}
                    {rightSubtitle && (
                        <Text
                            numberOfLines={1}
                            style={[
                                styles.subtitle,
                                {
                                    color: theme.colors.header.tint,
                                    opacity: 0.5,
                                    ...Typography.default()
                                }
                            ]}
                        >
                            {rightSubtitle}
                        </Text>
                    )}
                </View>
            )}
        </View>
    );

    return (
        <View style={[styles.container, { paddingTop: landscape ? Math.max(insets.top, 20) : insets.top, backgroundColor: theme.colors.header.background }]}>
            <View style={[styles.content, { height: headerHeight }]}>
                {backControl}
                {textBlock}
                {hasAvatar ? (
                    <Pressable
                        onPress={onAvatarPress}
                        hitSlop={15}
                        style={styles.avatarButton}
                    >
                        <Avatar
                            id={avatarId!}
                            size={32}
                            monochrome={!isLive}
                            flavor={flavor}
                        />
                    </Pressable>
                ) : null}
                {rightActions}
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
        marginRight: 8,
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
        gap: 8,
        flexShrink: 0,
    },
    phoneModel: {
        maxWidth: 96,
        textAlign: 'right',
        fontSize: 11,
        lineHeight: 15,
        ...Typography.default('regular'),
    },
    phoneTitleWrap: {
        flex: 1,
        minWidth: 0,
        alignItems: 'center',
        justifyContent: 'center',
        paddingHorizontal: 8,
    },
    phoneTitleCapsule: {
        maxWidth: 240,
        minWidth: 96,
        alignItems: 'center',
        paddingHorizontal: 16,
        paddingVertical: 4,
    },
    phoneTitle: {
        fontSize: 16,
        lineHeight: 20,
        ...Typography.default('semiBold'),
    },
    phoneStatus: {
        fontSize: 11,
        lineHeight: 14,
        ...Typography.default('regular'),
    },
});
