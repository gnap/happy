import * as React from 'react';
import { Platform, View, Text, Pressable } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';
import { Ionicons } from '@expo/vector-icons';
import * as Clipboard from 'expo-clipboard';
import { Typography } from '@/constants/Typography';
import { t } from '@/text';

/** Desktop's TurnSummary: the quiet line that closes one turn. */
export const TurnSummary = React.memo(function TurnSummary({
    durationMs,
    steered,
    steeredAfterMs,
    reason,
    copyText,
}: {
    /** Absent when the turn's prompt is older than the loaded window. */
    durationMs?: number;
    /** A prompt sent into this turn while it was still running. */
    steered?: boolean;
    /** When that prompt was sent, measured from the turn's start. */
    steeredAfterMs?: number;
    /** Why the turn ended: completed, aborted, error, steering, compaction. */
    reason?: string;
    /** The turn's final answer, which the leading copy button copies. */
    copyText?: string;
}) {
    const styles = stylesheet;
    const { theme } = useUnistyles();
    const [copied, setCopied] = React.useState(false);
    const copiedTimer = React.useRef<ReturnType<typeof setTimeout> | null>(null);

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
    const normalized = (reason ?? '').toLowerCase();
    const stopped = normalized === 'aborted' || normalized === 'abort' || normalized === 'cancelled';
    const failed = normalized === 'error' || normalized === 'failed';
    const compaction = normalized === 'compaction';

    /**
     * A settled turn says how it settled, even when it was steered. Reporting only the steer time
     * made the quiet line read like a pending intervention and hid the outcome; the reader had to
     * know that a summary is history. Both facts are kept where both exist.
     */
    const completed = stopped
        ? duration === undefined
            ? t('session.turnStopped')
            : t('session.turnStoppedIn', { duration })
        : failed
            ? duration === undefined
                ? t('session.turnFailed')
                : t('session.turnFailedIn', { duration })
            : compaction
                ? duration === undefined
                    ? t('session.turnCompleted')
                    : t('session.workedFor', { duration })
                : duration === undefined
                    ? t('session.turnCompleted')
                    : t('session.turnCompletedIn', { duration });
    const steer = steered
        ? steeredAfter
            ? t('session.turnSteeredAfter', { duration: steeredAfter })
            : t('session.turnSteered')
        : null;

    const handleCopy = React.useCallback(async () => {
        if (!copyText) return;
        try {
            await Clipboard.setStringAsync(copyText);
            setCopied(true);
            if (copiedTimer.current) clearTimeout(copiedTimer.current);
            copiedTimer.current = setTimeout(() => setCopied(false), 1600);
        } catch {
            // Clipboard permission is the browser's to give; leave the action retryable.
        }
    }, [copyText]);
    React.useEffect(() => () => {
        if (copiedTimer.current) clearTimeout(copiedTimer.current);
    }, []);

    return (
        <View testID="turn-summary" style={styles.container}>
            {copyText !== undefined && !stopped && !failed ? (
                <Pressable
                    testID="turn-summary-copy"
                    onPress={() => { void handleCopy(); }}
                    hitSlop={8}
                    accessibilityRole="button"
                    accessibilityLabel={t('common.copy')}
                    style={({ pressed }) => [styles.copyButton, { opacity: pressed ? 0.5 : 1 }]}
                >
                    <Ionicons name={copied ? 'checkmark-outline' : 'copy-outline'} size={16} color={copied ? theme.colors.success : theme.colors.textSecondary} />
                </Pressable>
            ) : null}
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
        gap: 8,
        minHeight: 32,
        marginLeft: 16,
        marginRight: (Platform.OS === 'web' || Platform.OS === 'macos') ? 50 : 16,
        // Desktop's closing message keeps 4px under its prose; our markdown block carries 8px
        // bottom margin and the message 10px, so pull the closing line up to the same 4px foot.
        // New iOS keeps its tighter native rhythm.
        marginTop: (Platform.OS === 'web' || Platform.OS === 'macos') ? -14 : -6,
    },
    copyButton: {
        width: 20,
        height: 20,
        marginLeft: -2,
        alignItems: 'center',
        justifyContent: 'center',
    },
    label: {
        fontSize: 16,
        lineHeight: 24,
        color: theme.colors.textSecondary,
        ...Typography.ui('regular'),
    },
}));
