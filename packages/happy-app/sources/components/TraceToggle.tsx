import * as React from 'react';
import { Pressable, Text, View, type StyleProp, type TextStyle, type ViewStyle } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Typography } from '@/constants/Typography';
import { t } from '@/text';

/**
 * One settled turn's trace control, shared by the desktop identity row and
 * the native fold row. The visible text is `View traces` / `Hide traces`
 * followed by the tool count (`3 tools`, `1 tool`); the accessible name joins
 * them with a comma, as both upstream clients do.
 */
export function traceControlText(hidden: boolean, toolCount: number): {
    title: string;
    count: string | null;
    accessibilityLabel: string;
} {
    const title = hidden ? t('session.viewTraces') : t('session.hideTraces');
    const count = toolCount > 0 ? t('session.tracesToolCount', { count: toolCount }) : null;
    return {
        title,
        count,
        accessibilityLabel: count ? `${title}, ${count}` : title,
    };
}

export const TraceControlContent = React.memo(function TraceControlContent(props: {
    hidden: boolean;
    toolCount: number;
    textStyle?: StyleProp<TextStyle>;
}) {
    const { theme } = useUnistyles();
    const { title, count } = traceControlText(props.hidden, props.toolCount);
    return (
        <View style={styles.content}>
            <Text testID="agent-turn-traces-label" style={[styles.label, props.textStyle]}>{title}</Text>
            {count !== null && (
                <>
                    <View style={[styles.dot, { backgroundColor: theme.colors.divider }]} />
                    <Text testID="agent-turn-traces-count" style={[styles.label, props.textStyle]}>{count}</Text>
                </>
            )}
        </View>
    );
});

/** The native iOS fold row: no author identity, just the shared trace meta. */
export const TraceToggle = React.memo(function TraceToggle(props: {
    hidden: boolean;
    toolCount: number;
    onToggle: () => void;
    style?: StyleProp<ViewStyle>;
}) {
    const { accessibilityLabel } = traceControlText(props.hidden, props.toolCount);
    return (
        <Pressable
            testID="agent-turn-traces"
            onPress={props.onToggle}
            hitSlop={8}
            accessibilityRole="button"
            accessibilityLabel={accessibilityLabel}
            accessibilityState={{ expanded: !props.hidden }}
            style={({ pressed }) => [styles.toggle, props.style, { opacity: pressed ? 0.5 : 1 }]}
        >
            <TraceControlContent hidden={props.hidden} toolCount={props.toolCount} />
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
