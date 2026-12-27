import * as React from 'react';
import { Pressable, Text, View, type StyleProp, type TextStyle, type ViewStyle } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Typography } from '@/constants/Typography';
import { t } from '@/text';
import { formatCompactTokenCount } from '@/utils/tokenCount';
import { measureDisclosureTop, useDisclosureAnchor } from './disclosureAnchor';

/**
 * One settled turn's trace control, shared by the desktop identity row and
 * the native fold row. The visible text is `View traces` / `Hide traces`
 * followed by the tool count (`3 tools`, `1 tool`); Desktop also appends the
 * turn's token total (`3 tools · 12k tokens`) when the session envelope
 * reported one. The accessible name joins title and stats with a comma.
 */
export function traceControlText(hidden: boolean, toolCount: number, totalTokens?: number): {
    title: string;
    count: string | null;
    tokens: string | null;
    accessibilityLabel: string;
} {
    const title = hidden ? t('session.viewTraces') : t('session.hideTraces');
    const count = toolCount > 0 ? t('session.tracesToolCount', { count: toolCount }) : null;
    const tokens = totalTokens !== undefined && totalTokens > 0
        ? t('usage.tokensCount', { tokens: formatCompactTokenCount(totalTokens) })
        : null;
    const stats = [count, tokens].filter((part): part is string => part !== null);
    return {
        title,
        count,
        tokens,
        accessibilityLabel: stats.length > 0 ? `${title}, ${stats.join(' · ')}` : title,
    };
}

export const TraceControlContent = React.memo(function TraceControlContent(props: {
    hidden: boolean;
    toolCount: number;
    totalTokens?: number;
    textStyle?: StyleProp<TextStyle>;
}) {
    const { theme } = useUnistyles();
    const { title, count, tokens } = traceControlText(props.hidden, props.toolCount, props.totalTokens);
    return (
        <View style={styles.content}>
            <Text testID="agent-turn-traces-label" style={[styles.label, props.textStyle]}>{title}</Text>
            {count !== null && (
                <>
                    <View style={[styles.dot, { backgroundColor: theme.colors.divider }]} />
                    <Text testID="agent-turn-traces-count" style={[styles.label, props.textStyle]}>{count}</Text>
                </>
            )}
            {tokens !== null && (
                <>
                    <View style={[styles.dot, { backgroundColor: theme.colors.divider }]} />
                    <Text testID="agent-turn-traces-tokens" style={[styles.label, props.textStyle]}>{tokens}</Text>
                </>
            )}
        </View>
    );
});

/** The native iOS fold row: no author identity, just the shared trace meta. */
export const TraceToggle = React.memo(function TraceToggle(props: {
    hidden: boolean;
    toolCount: number;
    totalTokens?: number;
    onToggle: () => void;
    style?: StyleProp<ViewStyle>;
}) {
    const { accessibilityLabel } = traceControlText(props.hidden, props.toolCount, props.totalTokens);
    const holdPlace = useDisclosureAnchor();
    const nodeRef = React.useRef<View>(null);
    const handleToggle = React.useCallback(() => {
        const node = nodeRef.current;
        if (!holdPlace || !node) {
            props.onToggle();
            return;
        }
        measureDisclosureTop(node, (top) => {
            if (top !== null) holdPlace(node, top);
            props.onToggle();
        });
    }, [holdPlace, props.onToggle]);
    return (
        <Pressable
            ref={nodeRef}
            testID="agent-turn-traces"
            onPress={handleToggle}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel={accessibilityLabel}
            accessibilityState={{ expanded: !props.hidden }}
            style={({ pressed }) => [styles.toggle, props.style, { opacity: pressed ? 0.5 : 1 }]}
        >
            <TraceControlContent hidden={props.hidden} toolCount={props.toolCount} totalTokens={props.totalTokens} />
        </Pressable>
    );
});

const styles = StyleSheet.create((theme) => ({
    content: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 6,
    },
    label: {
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
    },
    toggle: {
        flexDirection: 'row',
        alignItems: 'center',
        minHeight: 28,
        paddingVertical: 6,
        marginLeft: 16,
        marginRight: 16,
    },
}));
