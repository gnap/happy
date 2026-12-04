import * as React from 'react';
import { ActivityIndicator, Text, View } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Typography } from '@/constants/Typography';
import { useElapsedTime } from '@/hooks/useElapsedTime';
import { t } from '@/text';

/** The same duration words the settled line uses. */
function formatDuration(elapsedSeconds: number): string {
    const total = Math.max(0, Math.floor(elapsedSeconds));
    if (total < 60) return `${total}s`;
    if (total < 3600) return `${Math.floor(total / 60)}m ${total % 60}s`;
    return `${Math.floor(total / 3600)}h ${Math.floor(total / 60) % 60}m`;
}

/**
 * Desktop's `AgentWorkingStatus`, in the slot the settled `TurnSummary`
 * takes: a loader, the turn's clock, and what the turn is doing. It ends as
 * the completed line rather than handing the reader a second indicator beside
 * the composer.
 */
export const LiveTurnSummary = React.memo(function LiveTurnSummary(props: {
    startedAt: number;
    label?: string;
}) {
    const styles = stylesheet;
    const { theme } = useUnistyles();
    const elapsed = useElapsedTime(props.startedAt);

    return (
        <View testID="live-turn-summary" style={styles.container}>
            <ActivityIndicator
                size="small"
                color={theme.colors.textSecondary}
                style={styles.spinner}
            />
            <Text style={styles.label} numberOfLines={1}>
                {formatDuration(elapsed)} · {props.label ?? t('session.working')}
            </Text>
        </View>
    );
});

const stylesheet = StyleSheet.create((theme) => ({
    container: {
        flexDirection: 'row',
        alignItems: 'center',
        gap: 8,
        minHeight: 32,
        marginHorizontal: 16,
    },
    spinner: {
        transform: [{ scaleX: 0.8 }, { scaleY: 0.8 }],
    },
    label: {
        flexShrink: 1,
        fontSize: 16,
        lineHeight: 24,
        color: theme.colors.textSecondary,
        ...Typography.ui('regular'),
    },
}));
