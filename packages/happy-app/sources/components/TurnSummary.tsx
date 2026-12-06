import * as React from 'react';
import { View, Text } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';
import { Typography } from '@/constants/Typography';
import { t } from '@/text';

/** Desktop's TurnSummary: the quiet line that closes one turn. */
export const TurnSummary = React.memo(function TurnSummary({
    durationMs,
    steered,
    steeredAfterMs,
}: {
    /** Absent when the turn's prompt is older than the loaded window. */
    durationMs?: number;
    /** A prompt sent into this turn while it was still running. */
    steered?: boolean;
    /** When that prompt was sent, measured from the turn's start. */
    steeredAfterMs?: number;
}) {
    const styles = stylesheet;

    const format = (ms: number | undefined): string | undefined => {
        const total = ms === undefined ? undefined : Math.max(0, Math.floor(ms / 1000));
        return total === undefined
            ? undefined
            : total < 60
                ? `${total}s`
                : total < 3600
                    ? `${Math.floor(total / 60)}m ${total % 60}s`
                    : `${Math.floor(total / 3600)}h ${Math.floor(total / 60) % 60}m`;
    };
    const duration = format(durationMs);
    const steeredAfter = format(steeredAfterMs);
    /**
     * A settled turn says it settled, even when it was steered.
     *
     * Reporting only the steer time made the quiet line read like a pending intervention and
     * hid the completion; the reader had to know that a summary is history. Both facts are
     * kept: how long the turn took and when the steer landed inside it.
     */
    const completed = duration === undefined
        ? t('session.turnCompleted')
        : t('session.turnCompletedIn', { duration });
    const steer = steered
        ? steeredAfter
            ? t('session.turnSteeredAfter', { duration: steeredAfter })
            : t('session.turnSteered')
        : null;

    return (
        <View testID="turn-summary" style={styles.container}>
            <Text style={styles.label}>
                {steer ? `${completed} · ${steer}` : completed}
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
