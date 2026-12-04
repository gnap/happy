import * as React from 'react';
import { View, Text } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';
import { Typography } from '@/constants/Typography';
import { t } from '@/text';

/** Desktop's TurnSummary: the quiet line that closes one turn. */
export const TurnSummary = React.memo(function TurnSummary({
    durationMs,
    steered,
}: {
    /** Absent when the turn's prompt is older than the loaded window. */
    durationMs?: number;
    /** A prompt sent into this turn while it was still running. */
    steered?: boolean;
}) {
    const styles = stylesheet;

    const total = durationMs === undefined ? undefined : Math.max(0, Math.floor(durationMs / 1000));
    const duration = total === undefined
        ? undefined
        : total < 60
            ? `${total}s`
            : total < 3600
                ? `${Math.floor(total / 60)}m ${total % 60}s`
                : `${Math.floor(total / 3600)}h ${Math.floor(total / 60) % 60}m`;

    return (
        <View testID="turn-summary" style={styles.container}>
            <Text style={styles.label}>
                {duration === undefined
                    ? steered ? t('session.turnSteered') : t('session.turnCompleted')
                    : steered
                        ? t('session.turnSteeredAfter', { duration })
                        : t('session.turnCompletedIn', { duration })}
            </Text>
        </View>
    );
});

const stylesheet = StyleSheet.create((theme) => ({
    container: {
        flexDirection: 'row',
        alignItems: 'center',
        minHeight: 32,
        marginHorizontal: 16,
    },
    label: {
        fontSize: 16,
        lineHeight: 24,
        color: theme.colors.textSecondary,
        ...Typography.ui('regular'),
    },
}));
