import * as React from 'react';
import { Platform, Pressable, Text, View } from 'react-native';
import { Ionicons } from '@expo/vector-icons';
import { Image } from 'expo-image';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Typography } from '@/constants/Typography';
import { formatMessageTime } from '@/sync/messageDividers';
import { t } from '@/text';
import { TraceControlContent, traceControlText } from './TraceToggle';
import { measureDisclosureTop, useDisclosureAnchor } from './disclosureAnchor';

/**
 * Which harness produced a turn. The icon is that harness's own mark, so a
 * reader can tell Claude from Codex from Cursor without opening anything.
 */
export function agentPresentation(flavor: string | null | undefined): {
    name: string;
    icon: number | null;
    tint: 'text' | null;
} {
    switch (flavor) {
        case 'claude':
            return { name: 'Claude', icon: require('@/assets/images/icon-claude.png'), tint: null };
        case 'codex':
            return { name: 'Codex', icon: require('@/assets/images/icon-gpt.png'), tint: 'text' };
        case 'cursor':
        case 'acp-cursor':
            return { name: 'Cursor', icon: require('@/assets/images/icon-cursor.png'), tint: null };
        case 'gemini':
            return { name: 'Gemini', icon: require('@/assets/images/icon-gemini.png'), tint: null };
        case 'agy':
            return { name: 'Antigravity', icon: require('@/assets/images/icon-gemini.png'), tint: null };
        case 'grok':
            return { name: 'Grok', icon: null, tint: null };
        case 'happy-agent':
        case 'happy':
            return { name: 'Happy', icon: require('@/assets/images/logo-black.png'), tint: 'text' };
        case 'opencode':
            return { name: 'OpenCode', icon: null, tint: null };
        case 'acp':
            return { name: 'ACP', icon: null, tint: null };
        default:
            return { name: flavor ? flavor.charAt(0).toUpperCase() + flavor.slice(1) : 'Agent', icon: null, tint: null };
    }
}

type IoniconName = React.ComponentProps<typeof Ionicons>['name'];

/**
 * The glyph for a turn nobody typed.
 *
 * A tool round, a cron continuation and a background-task wake-up are real turns, but they are
 * not conversation turns a person started. Their origin rides on the turn-start; the mark says
 * which kind, so a short injected round is not read as an unexplained Claude answer.
 */
function originMark(origin: string | undefined): { name: IoniconName; label: string } | null {
    switch (origin) {
        case 'cron':
        case 'auto-continuation':
            return { name: 'alarm-outline', label: t('session.activityScheduled') };
        case 'background-task':
        case 'background':
            return { name: 'timer-outline', label: t('session.backgroundTasks') };
        case 'tool':
        case 'synthetic':
            return { name: 'construct-outline', label: t('session.callingTools') };
        case 'peer':
            return { name: 'people-outline', label: t('session.peerMessage') };
        case 'subagent':
            return { name: 'git-branch-outline', label: t('session.subagents') };
        case 'meta':
            return { name: 'information-circle-outline', label: t('session.backgroundTasks') };
        default:
            return null;
    }
}

/**
 * Desktop's turn-start identity line: the harness mark and name, and — for a
 * settled turn that has tool rows — the trace toggle. The toggle lives here,
 * where the turn begins, rather than on the line that closes it.
 */
export const AgentTurnRow = React.memo(function AgentTurnRow(props: {
    flavor: string | null | undefined;
    createdAt: number;
    /** Present for an injected turn; absent for a turn a user prompt opened. */
    origin?: string;
    traces?: { hidden: boolean; toolCount: number; totalTokens?: number; onToggle: () => void };
}) {
    const styles = stylesheet;
    const { theme } = useUnistyles();
    const agent = agentPresentation(props.flavor);
    const origin = originMark(props.origin);
    const originName = props.origin;
    const [hovered, setHovered] = React.useState(false);
    // Desktop reveals the trace toggle and the turn's clock together after the
    // author. A phone has no hover, so both stay in place.
    const showMeta = Platform.OS !== 'web' || hovered;
    const traces = props.traces;
    const holdPlace = useDisclosureAnchor();
    const containerRef = React.useRef<View>(null);
    const toggleTraces = React.useCallback(() => {
        if (!traces) return;
        const node = containerRef.current;
        if (!holdPlace || !node) {
            traces.onToggle();
            return;
        }
        measureDisclosureTop(node, (top) => {
            if (top !== null) holdPlace(node, top);
            traces.onToggle();
        });
    }, [holdPlace, traces]);
    const hoverProps = Platform.OS === 'web'
        ? ({
            onPointerEnter: () => setHovered(true),
            onPointerLeave: () => setHovered(false),
        } as any)
        : undefined;

    return (
        <View ref={containerRef} testID="agent-turn-row" style={styles.container} {...hoverProps}>
            <View style={styles.iconBox}>
                {agent.icon !== null ? (
                    <Image
                        source={agent.icon}
                        contentFit="contain"
                        tintColor={agent.tint === 'text' ? theme.colors.text : undefined}
                        style={{ width: 12, height: 12 }}
                    />
                ) : (
                    <Ionicons name="terminal-outline" size={12} color={theme.colors.textSecondary} />
                )}
            </View>
            <Text style={styles.name} numberOfLines={1}>{agent.name}</Text>
            {origin && (
                <View testID={`agent-turn-origin-${originName}`} style={styles.origin}>
                    <Ionicons
                        name={origin.name}
                        size={12}
                        color={theme.colors.textSecondary}
                        accessibilityRole="image"
                        accessibilityLabel={origin.label}
                    />
                </View>
            )}
            <View testID="agent-turn-meta" style={[styles.meta, { opacity: showMeta ? 1 : 0 }]}>
                {traces && (() => {
                    const { accessibilityLabel } = traceControlText(traces.hidden, traces.toolCount, traces.totalTokens);
                    return (
                        <Pressable
                            testID="agent-turn-traces"
                            onPress={toggleTraces}
                            hitSlop={8}
                            accessibilityRole="button"
                            accessibilityLabel={accessibilityLabel}
                            accessibilityState={{ expanded: !traces.hidden }}
                        >
                            {({ pressed }) => (
                                <View style={{ opacity: pressed ? 0.5 : 1 }}>
                                    <TraceControlContent hidden={traces.hidden} toolCount={traces.toolCount} totalTokens={traces.totalTokens} />
                                </View>
                            )}
                        </Pressable>
                    );
                })()}
                {traces && <View style={styles.dot} />}
                <Text style={styles.metaLabel}>{formatMessageTime(props.createdAt, undefined, t('time.yesterday'))}</Text>
            </View>
        </View>
    );
});

const stylesheet = StyleSheet.create((theme) => ({
    /** Desktop's identity row: the mark sits in the 16px gutter left of the text column,
        and the name aligns with the message body. */
    container: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
        height: 20,
        marginLeft: 16,
        marginRight: (Platform.OS === 'web' || Platform.OS === 'macos') ? 50 : 16,
        marginBottom: (Platform.OS === 'web' || Platform.OS === 'macos') ? 5 : 6,
    },
    iconBox: (Platform.OS === 'web' || Platform.OS === 'macos')
        ? {
            position: 'absolute',
            left: -16,
            top: 0,
            width: 16,
            height: 20,
            alignItems: 'flex-start',
            justifyContent: 'center',
        }
        : {
            width: 16,
            height: 16,
            alignItems: 'center',
            justifyContent: 'center',
        },
    name: {
        flexShrink: 1,
        fontSize: 14,
        lineHeight: 20,
        color: theme.colors.text,
        ...Typography.ui('semiBold'),
    },
    origin: {
        width: 16,
        height: 16,
        alignItems: 'center',
        justifyContent: 'center',
    },
    meta: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
    },
    metaLabel: {
        fontSize: 11,
        lineHeight: 16,
        color: theme.colors.textSecondary,
        ...Typography.mono('regular'),
        fontWeight: '500',
    },
    dot: {
        width: 2,
        height: 2,
        borderRadius: 1,
        backgroundColor: theme.colors.divider,
    },
}));
